-- Phase 10.8: history kept (findings 24-29). Adds only; nothing existing is rewritten.

-- Finding 24: a production run taken back is reversed, not deleted. The run's coil and stock
-- transactions stay; a reversal transaction puts the footage back; the run as it was, who took it
-- back, why and who allowed it are kept in production_run_reversals.
ALTER TYPE coil_txn_type ADD VALUE IF NOT EXISTS 'run_reversal';
ALTER TABLE coil_transactions DROP CONSTRAINT IF EXISTS coil_transactions_lf_check;
ALTER TABLE coil_transactions ADD CONSTRAINT coil_transactions_lf_check CHECK (
  (txn_type::text = 'receive' AND lf_delta > 0)
  OR (txn_type::text IN ('production', 'scrap', 'return_to_vendor') AND lf_delta < 0)
  OR (txn_type::text = 'run_reversal' AND lf_delta > 0)
  OR txn_type::text = 'reweigh_adjust');
ALTER TABLE coil_transactions ADD COLUMN IF NOT EXISTS reversed_run_id int;
ALTER TABLE finished_goods_transactions ADD COLUMN IF NOT EXISTS reversed_run_id int;
CREATE TABLE IF NOT EXISTS production_run_reversals (
  reversal_id       bigserial PRIMARY KEY,
  production_run_id int NOT NULL,
  coil_id           int REFERENCES coils(coil_id),
  order_item_id     int,
  original          jsonb NOT NULL,           -- the run row as it was
  original_txns     jsonb NOT NULL DEFAULT '[]', -- its coil and stock transactions as they were
  reason            text NOT NULL CHECK (btrim(reason) <> ''),
  reversed_by       text NOT NULL,
  authorized_by     text,
  reversed_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS production_run_reversals_coil ON production_run_reversals (coil_id);
CREATE INDEX IF NOT EXISTS production_run_reversals_item ON production_run_reversals (order_item_id);
CREATE OR REPLACE FUNCTION fn_frozen_row() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'This record is kept as history and can''t be changed or deleted.';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS production_run_reversals_frozen ON production_run_reversals;
CREATE TRIGGER production_run_reversals_frozen BEFORE UPDATE OR DELETE ON production_run_reversals
  FOR EACH ROW EXECUTE FUNCTION fn_frozen_row();
ALTER TABLE flat_sheet_transactions DROP CONSTRAINT IF EXISTS flat_sheet_transactions_reason_check;
ALTER TABLE flat_sheet_transactions ADD CONSTRAINT flat_sheet_transactions_reason_check
  CHECK (reason IN ('receive', 'sheared', 'used', 'scrap', 'count', 'run_reversal'));

-- Finding 25: a bundle that went on a shipment is delivery history (signature, photos, who took
-- it): it can't be deleted with an order change any more.
ALTER TABLE shipment_bundles DROP CONSTRAINT IF EXISTS shipment_bundles_bundle_id_fkey;
ALTER TABLE shipment_bundles ADD CONSTRAINT shipment_bundles_bundle_id_fkey
  FOREIGN KEY (bundle_id) REFERENCES order_bundles(bundle_id) ON DELETE RESTRICT;

-- Finding 26: a length check or delivery photo is taken off (kept, marked removed) only by an
-- Admin or Manager, with a reason.
ALTER TABLE order_attachments ADD COLUMN IF NOT EXISTS retire_reason text;

-- Finding 27: one-time data jobs are recorded, so they run once (not at every start, not on a
-- restored copy that already had them).
CREATE TABLE IF NOT EXISTS maintenance_jobs (
  name         text PRIMARY KEY,
  started_at   timestamptz,
  finished_at  timestamptz,
  runs         int NOT NULL DEFAULT 0,
  result       text,
  error        text
);

-- Decision 7 / M3: how each work order was closed, so "done" has one meaning. Set from now on;
-- work orders closed before this keep a blank resolution (history isn't rewritten).
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS resolution text
  CHECK (resolution IN ('qc_passed', 'made', 'from_stock', 'waived', 'superseded', 'order_cancelled'));
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS resolution_reason text;
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS resolved_by text;
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
