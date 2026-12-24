-- Phase 10.7 (Tyler 2026-12-23): financial and business rule corrections. Only adds; changes
-- no existing values.

-- Finding 6: a delivery charge typed by the office (including $0, waived) is kept on later saves.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_charge_manual boolean NOT NULL DEFAULT false;

-- Finding 13: a deposit received outside QuickBooks (cash, check at the counter) is recorded by
-- someone with the credit permission, with how it was paid and a reference. Entries are never
-- changed or deleted; a mistake is corrected by a negative entry with a reason.
-- orders.deposit_amount stays the total of the entries (the order totals and QuickBooks use it).
CREATE TABLE IF NOT EXISTS order_deposits (
  deposit_id   serial PRIMARY KEY,
  order_id     int NOT NULL REFERENCES orders(order_id),
  amount       numeric(12,2) NOT NULL CHECK (amount <> 0),
  method       text NOT NULL CHECK (method IN ('check', 'cash', 'card', 'ach', 'other', 'carried_over', 'correction')),
  reference    text,
  received_on  date NOT NULL,
  note         text,
  entered_by   text NOT NULL,
  entered_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_deposits_order_idx ON order_deposits (order_id);
CREATE OR REPLACE FUNCTION fn_order_deposits_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Deposit entries can''t be changed or deleted; add a correction instead.';
END $$;
DROP TRIGGER IF EXISTS order_deposits_frozen ON order_deposits;
CREATE TRIGGER order_deposits_frozen BEFORE UPDATE OR DELETE ON order_deposits FOR EACH ROW EXECUTE FUNCTION fn_order_deposits_frozen();

-- Deposits typed before this change keep their amount, recorded as carried over (no record of
-- who entered them). Nothing about the order's totals changes.
INSERT INTO order_deposits (order_id, amount, method, received_on, note, entered_by)
SELECT o.order_id, o.deposit_amount, 'carried_over', (o.updated_at AT TIME ZONE 'America/Denver')::date,
  'Entered in the Deposit received box before 2026-12-23; who and how it was paid weren''t recorded.', 'Before Phase 10.7'
FROM orders o
WHERE o.deposit_amount > 0 AND NOT EXISTS (SELECT 1 FROM order_deposits d WHERE d.order_id = o.order_id);

-- Finding 16: production can't be logged on a coil that was rejected and sent back, or scrapped,
-- from any screen (order runs, stock runs). Quarantine was already blocked.
CREATE OR REPLACE FUNCTION production_run_quarantine() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text; t text;
BEGIN
  SELECT status::text, coil_tag INTO s, t FROM coils WHERE coil_id = NEW.coil_id;
  IF s = 'quarantine' THEN
    RAISE EXCEPTION 'Coil % is in quarantine. Someone with receiving approval has to release it first.', t USING ERRCODE = 'P0001';
  END IF;
  IF s IN ('returned', 'scrapped') THEN
    RAISE EXCEPTION 'Coil % was %, so it can''t be used.', t, CASE WHEN s = 'returned' THEN 'sent back to the supplier' ELSE 'scrapped' END USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

-- Finding 17: shearing flat sheets from a coil is a production run like any other (coil checks,
-- cost, usage numbers), recorded against the flat sheet stock it made.
ALTER TABLE production_runs ADD COLUMN IF NOT EXISTS flat_sheet_id int REFERENCES flat_sheets(flat_sheet_id);
ALTER TABLE production_runs DROP CONSTRAINT IF EXISTS production_runs_check;
ALTER TABLE production_runs DROP CONSTRAINT IF EXISTS production_runs_target_check;
ALTER TABLE production_runs ADD CONSTRAINT production_runs_target_check
  CHECK (order_item_id IS NOT NULL OR finished_good_id IS NOT NULL OR flat_sheet_id IS NOT NULL);

-- Finding 20: a change order changed after someone signed it off loses that sign-off; the history
-- of what was cleared is kept here.
CREATE TABLE IF NOT EXISTS change_order_events (
  event_id         bigserial PRIMARY KEY,
  change_order_id  int NOT NULL REFERENCES change_orders(change_order_id),
  action           text NOT NULL,
  detail           text,
  performed_by     text,
  occurred_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS change_order_events_co ON change_order_events (change_order_id);

-- Finding 21: a counter that goes up only when a person's save, a status change or an approved
-- change order changes the order, so a tab opened before can't save over it.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS edit_version int NOT NULL DEFAULT 0;
