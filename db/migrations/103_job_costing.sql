-- Job costing and profitability (Tyler 2026-12-23, Priority 8).
-- Adds only: new tables, new columns with defaults, new scrap reasons. Nothing existing is
-- rewritten except filling the cost a run or a stock use had, from the cost on record now.

-- ---- costs frozen when material is used -----------------------------------------------------
-- What a foot of coil cost when it was run (a later re-cost of the coil doesn't rewrite jobs
-- already made). lf_used already includes scrap_lf (the coil trigger takes lf_used off in all).
ALTER TABLE production_runs
  ADD COLUMN IF NOT EXISTS unit_cost      numeric(12,4),          -- coil cost per LF at the time
  ADD COLUMN IF NOT EXISTS scrap_class    text CHECK (scrap_class IN ('unrecoverable', 'recyclable', 'remnant', 'supplier_claim', 'customer_billable')),
  ADD COLUMN IF NOT EXISTS scrap_width_in numeric(8,3),           -- width wasted when not the whole coil width
  ADD COLUMN IF NOT EXISTS scrap_weight_lb numeric(10,2),
  ADD COLUMN IF NOT EXISTS scrap_recovery numeric(12,2),          -- recycler value, kept apart from cost
  ADD COLUMN IF NOT EXISTS ncr_id         integer;                -- a remake run

CREATE OR REPLACE FUNCTION fn_production_run_cost() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.unit_cost IS NULL THEN
    SELECT cost_per_lf INTO NEW.unit_cost FROM coils WHERE coil_id = NEW.coil_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS production_run_cost ON production_runs;
CREATE TRIGGER production_run_cost BEFORE INSERT ON production_runs FOR EACH ROW EXECUTE FUNCTION fn_production_run_cost();
UPDATE production_runs r SET unit_cost = c.cost_per_lf FROM coils c WHERE c.coil_id = r.coil_id AND r.unit_cost IS NULL AND c.cost_per_lf IS NOT NULL;

-- Supplies used on an order: the average cost at the time, when nothing else was recorded.
CREATE OR REPLACE FUNCTION fn_supply_txn_cost() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.unit_cost IS NULL AND NEW.txn_type = 'order' THEN
    SELECT avg_cost INTO NEW.unit_cost FROM supply_stock WHERE supply_id = NEW.supply_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS supply_txn_cost ON supply_transactions;
CREATE TRIGGER supply_txn_cost BEFORE INSERT ON supply_transactions FOR EACH ROW EXECUTE FUNCTION fn_supply_txn_cost();
UPDATE supply_transactions t SET unit_cost = s.avg_cost FROM supply_stock s
  WHERE s.supply_id = t.supply_id AND t.txn_type = 'order' AND t.unit_cost IS NULL AND s.avg_cost IS NOT NULL;

-- More scrap reasons (the old ones stay).
INSERT INTO scrap_reasons (code, label, sort_order, active) VALUES
  ('coil_change', 'Coil change', 11, true), ('supplier_damage', 'Supplier damage', 12, true),
  ('operator_error', 'Operator error', 13, true), ('cut_list', 'Incorrect cut list', 14, true),
  ('estimating', 'Estimating error', 15, true), ('customer_change', 'Customer change', 16, true),
  ('machine', 'Machine malfunction', 17, true), ('nesting', 'Trim nesting loss', 18, true),
  ('quality', 'Quality rejection', 19, true), ('remake', 'Remake', 20, true)
ON CONFLICT (code) DO NOTHING;
UPDATE scrap_reasons SET label = 'Paint defect or finish damage' WHERE code = 'paint';

-- ---- rates ----------------------------------------------------------------------------------
-- Fully burdened labor cost per hour (wage + taxes + benefits), by person, role, department,
-- work center, or the shop default. The most specific one in effect on the day is used.
CREATE TABLE IF NOT EXISTS labor_rates (
  rate_id         serial PRIMARY KEY,
  person          text,                   -- name as it is on work orders (operator)
  role            text,
  department      text,
  work_center_id  integer REFERENCES work_centers,
  per_hour        numeric(10,2) NOT NULL CHECK (per_hour >= 0),
  effective_from  date NOT NULL DEFAULT current_date,
  note            text,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(person, role, department, work_center_id) <= 1)
);

-- Machine cost per running hour by part. Operating is a direct cost; the rest are overhead,
-- each counted only if it's switched on in app_settings job_overhead_parts.
CREATE TABLE IF NOT EXISTS machine_rates (
  rate_id            serial PRIMARY KEY,
  work_center_id     integer NOT NULL REFERENCES work_centers,
  effective_from     date NOT NULL DEFAULT current_date,
  operating_per_hour numeric(10,2),
  setup_cost         numeric(10,2),          -- per work order started
  maintenance_per_hour numeric(10,2),
  consumables_per_hour numeric(10,2),
  energy_per_hour    numeric(10,2),
  overhead_per_hour  numeric(10,2),
  note               text,
  created_by         text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- ---- more than one person on a work order ---------------------------------------------------
CREATE TABLE IF NOT EXISTS work_order_crew (
  crew_id        bigserial PRIMARY KEY,
  work_order_id  integer NOT NULL REFERENCES work_orders ON DELETE CASCADE,
  person         text NOT NULL,
  joined_at      timestamptz NOT NULL DEFAULT now(),
  left_at        timestamptz,
  added_by       text
);
CREATE INDEX IF NOT EXISTS work_order_crew_wo ON work_order_crew (work_order_id);

-- Time that isn't on a machine: packing, delivering, rework, setup by hand.
CREATE TABLE IF NOT EXISTS order_labor (
  labor_id     bigserial PRIMARY KEY,
  order_id     bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('packaging', 'delivery', 'rework', 'setup', 'other')),
  person       text,
  minutes      numeric(8,1) NOT NULL CHECK (minutes > 0),
  worked_on    date NOT NULL DEFAULT current_date,
  ncr_id       integer,
  note         text,
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Other actual costs and credits on an order (truck, outside processing, supplier credit,
-- a credit given to the customer).
CREATE TABLE IF NOT EXISTS order_costs (
  cost_id      bigserial PRIMARY KEY,
  order_id     bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('delivery', 'outside', 'packaging', 'other', 'supplier_credit', 'customer_credit')),
  amount       numeric(12,2) NOT NULL CHECK (amount >= 0),
  note         text,
  ncr_id       integer,
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Leftover pieces put back into finished stock from a job. They go in at no cost: the job they
-- came from already paid for the coil, so the next job that uses them isn't charged again.
ALTER TABLE finished_goods_transactions ADD COLUMN IF NOT EXISTS from_order_id bigint;

-- ---- remakes and nonconformances ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nonconformances (
  ncr_id          serial PRIMARY KEY,
  ncr_no          integer NOT NULL,
  order_id        bigint NOT NULL REFERENCES orders,
  order_item_id   bigint REFERENCES order_items ON DELETE SET NULL,
  work_order_id   integer REFERENCES work_orders,
  cause_code      text NOT NULL REFERENCES scrap_reasons (code),
  department      text,                     -- the department where it happened (not a person)
  description     text NOT NULL,
  remake          boolean NOT NULL DEFAULT true,
  pieces          numeric(10,2),
  billable        boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'resolved', 'rejected')),
  responsibility  text,                     -- set only by a manager after review
  opened_by       text,
  opened_at       timestamptz NOT NULL DEFAULT now(),
  approved_by     text,
  approved_at     timestamptz,
  resolution      text,
  resolved_by     text,
  resolved_at     timestamptz,
  UNIQUE (order_id, ncr_no)
);
CREATE TABLE IF NOT EXISTS ncr_photos (
  photo_id      bigserial PRIMARY KEY,
  ncr_id        integer NOT NULL REFERENCES nonconformances ON DELETE CASCADE,
  filename      text,
  content_type  text NOT NULL,
  data          bytea NOT NULL,
  uploaded_by   text,
  uploaded_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ncr_events (
  event_id    bigserial PRIMARY KEY,
  ncr_id      integer NOT NULL REFERENCES nonconformances ON DELETE CASCADE,
  action      text NOT NULL,
  detail      text,
  performed_by text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);

-- ---- snapshots and the finished job cost ----------------------------------------------------
-- The estimated cost when the customer's order was taken (and at each approved revision).
-- Never changed afterwards.
CREATE TABLE IF NOT EXISTS order_cost_snapshots (
  snapshot_id  bigserial PRIMARY KEY,
  order_id     bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
  rev          integer,
  method       text NOT NULL,
  reason       text NOT NULL,             -- ordered / revision / finalized
  data         jsonb NOT NULL,
  taken_by     text,
  taken_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_cost_snapshots_order ON order_cost_snapshots (order_id, taken_at);
CREATE OR REPLACE FUNCTION fn_cost_snapshot_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Cost snapshots can''t be changed.';
END $$;
DROP TRIGGER IF EXISTS cost_snapshot_frozen ON order_cost_snapshots;
CREATE TRIGGER cost_snapshot_frozen BEFORE UPDATE ON order_cost_snapshots FOR EACH ROW EXECUTE FUNCTION fn_cost_snapshot_frozen();

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cost_finalized_at timestamptz,
  ADD COLUMN IF NOT EXISTS cost_finalized_by text,
  ADD COLUMN IF NOT EXISTS cost_final_note   text;

-- Cached results for the reports (worked out again when stale; finalized ones stay).
CREATE TABLE IF NOT EXISTS profit_cache (
  order_id     bigint PRIMARY KEY REFERENCES orders ON DELETE CASCADE,
  computed_at  timestamptz NOT NULL DEFAULT now(),
  stage        text NOT NULL,
  data         jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS profit_cache_lines (
  order_id       bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
  order_item_id  bigint NOT NULL,
  product_id     integer, category text, profile_id integer, gauge_id smallint, color_id integer, supplier_id integer, work_center_id integer, department text,
  revenue        numeric(14,2) NOT NULL DEFAULT 0,
  est_cost       numeric(14,2),
  material       numeric(14,2), labor numeric(14,2), machine numeric(14,2), overhead numeric(14,2), other numeric(14,2),
  cost           numeric(14,2),
  scrap_cost     numeric(14,2) NOT NULL DEFAULT 0,
  remake_cost    numeric(14,2) NOT NULL DEFAULT 0,
  hours          numeric(10,2) NOT NULL DEFAULT 0,
  missing        boolean NOT NULL DEFAULT false,
  PRIMARY KEY (order_id, order_item_id)
);

-- Related companies (Capitol Roofing and others under the same owner) report apart.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS related_company boolean NOT NULL DEFAULT false;

INSERT INTO app_settings (key, value) VALUES
  ('cost_method', 'inventory'),            -- inventory: what coil on hand cost; replacement: latest supplier price
  ('job_overhead_parts', 'maintenance,consumables,energy,overhead'),
  ('packing_cost_per_order', ''),          -- packing materials per order (blank = not set)
  ('delivery_cost_per_mile', ''),          -- truck cost per mile, both ways (blank = not set)
  ('alert_scrap_pct', '8'), ('alert_labor_over_pct', '25'), ('alert_material_over_pct', '15'),
  ('alert_delivery_pct', '10'), ('alert_variance_pct', '15'), ('alert_remake_cost', '250')
ON CONFLICT (key) DO NOTHING;

