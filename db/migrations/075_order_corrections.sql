-- Tyler, 2026-11-30: a completed (or invoiced) order can be corrected when its measurements
-- or quantities were wrong, without sending it back through the shop. 'Correct this order'
-- opens it for one edit; Save updates the QuickBooks invoice and closes it again.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS correcting boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS order_corrections (
    correction_id  bigserial PRIMARY KEY,
    order_id       bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
    reason         text NOT NULL,
    started_by     text,
    started_at     timestamptz NOT NULL DEFAULT now(),
    total_before   numeric(12,2),
    total_after    numeric(12,2),
    saved_at       timestamptz
);
CREATE INDEX IF NOT EXISTS order_corrections_order ON order_corrections (order_id);

-- Invoiced lines stay locked, except while an order is being corrected.
CREATE OR REPLACE FUNCTION fn_lock_closed_order_lines() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    st order_status;
    fixing boolean;
BEGIN
    SELECT status, correcting INTO st, fixing FROM orders
     WHERE order_id = COALESCE(NEW.order_id, OLD.order_id);
    IF st = 'cancelled' OR (st = 'invoiced' AND NOT fixing) THEN
        RAISE EXCEPTION 'Order is %; lines cannot be changed', st;
    END IF;
    RETURN COALESCE(NEW, OLD);
END $$;
