-- Tyler, 2026-12-22: frozen order revisions and formal change orders.
--
-- * order_revisions: a complete copy of an order (lines, specs, drawings, prices, delivery,
--   the customer's authorization) taken when a quote becomes an order (Rev 1) and each time a
--   change order is approved (Rev 2, 3, ...). Rows can't be changed or deleted.
-- * change_orders: a change to an order after it's ordered. It records what changes (previous
--   and revised values), who asked and why, the shop's sign-off when cut material is affected,
--   the customer's OK when the spec or the price goes up, and the Admin/Manager approval. The
--   order itself (and so the shop and QuickBooks) only changes once it's approved.
-- * order_edits: small edits that don't need a change order (PO #, notes, contact, a later
--   Need by date), logged with the old and new value.
-- * Drawings get a fingerprint (sha256), and on an order they're added or retired through a
--   change order instead of deleted.

ALTER TABLE orders ADD COLUMN IF NOT EXISTS current_rev int;

CREATE TABLE IF NOT EXISTS order_revisions (
    revision_id          bigserial PRIMARY KEY,
    order_id             bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
    rev_no               int NOT NULL,
    kind                 text NOT NULL CHECK (kind IN ('approval', 'change', 'correction', 'backfill')),
    snapshot             jsonb NOT NULL,
    grand_total          numeric(12,2),
    authorized_by        text,
    authorization_method text,
    authorization_note   text,
    authorized_at        timestamptz,
    change_order_id      bigint,
    created_by           text,
    created_at           timestamptz NOT NULL DEFAULT now(),
    UNIQUE (order_id, rev_no)
);

-- Revisions are a permanent record: no edits, and no deletes except with their order.
CREATE OR REPLACE FUNCTION fn_revision_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM orders WHERE order_id = OLD.order_id) THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Order revisions are a permanent record and cannot be changed';
END $$;
DROP TRIGGER IF EXISTS order_revisions_frozen ON order_revisions;
CREATE TRIGGER order_revisions_frozen BEFORE UPDATE OR DELETE ON order_revisions
    FOR EACH ROW EXECUTE FUNCTION fn_revision_frozen();

CREATE TABLE IF NOT EXISTS change_orders (
    change_order_id        bigserial PRIMARY KEY,
    order_id               bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
    co_no                  int NOT NULL,
    kind                   text NOT NULL DEFAULT 'change' CHECK (kind IN ('change', 'correction')),
    status                 text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'rejected', 'withdrawn')),
    base_rev               int,
    reason                 text NOT NULL,
    proposed               jsonb,           -- the edit form's Save, applied on approval (NULL: drawings only)
    before_snapshot        jsonb,
    after_snapshot         jsonb,
    needs_production       boolean NOT NULL DEFAULT false,
    needs_customer         boolean NOT NULL DEFAULT false,
    total_before           numeric(12,2),
    total_after            numeric(12,2),
    requested_by           text,
    requested_at           timestamptz NOT NULL DEFAULT now(),
    production_ack_by      text,
    production_ack_at      timestamptz,
    production_ack_note    text,
    customer_ok_by         text,
    customer_ok_at         timestamptz,
    customer_ok_method     text,
    customer_ok_note       text,
    customer_ok_recorded_by text,
    customer_declined_by   text,
    customer_declined_at   timestamptz,
    customer_decline_note  text,
    approved_by            text,
    approved_at            timestamptz,
    applied_rev            int,
    closed_by              text,
    closed_at              timestamptz,
    close_note             text,
    UNIQUE (order_id, co_no)
);
-- One open change order per order at a time.
CREATE UNIQUE INDEX IF NOT EXISTS change_orders_one_open ON change_orders (order_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS change_order_lines (
    co_line_id       bigserial PRIMARY KEY,
    change_order_id  bigint NOT NULL REFERENCES change_orders ON DELETE CASCADE,
    sort             int NOT NULL DEFAULT 0,
    order_item_id    bigint,          -- the line it's about (no link: a removed line goes away)
    line_label       text,
    action           text NOT NULL CHECK (action IN ('add', 'remove', 'change', 'order', 'drawing')),
    field            text,
    field_label      text,
    previous         text,
    revised          text,
    spec             boolean NOT NULL DEFAULT false,   -- what's made changes (not only the price)
    cut_state        text,                             -- not_started, started, done, packed
    cut_pieces       int,
    disposition      text CHECK (disposition IN ('recut', 'stock', 'scrap'))
);
CREATE INDEX IF NOT EXISTS change_order_lines_co ON change_order_lines (change_order_id);

CREATE TABLE IF NOT EXISTS order_edits (
    edit_id      bigserial PRIMARY KEY,
    order_id     bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
    rev_no       int,
    field        text NOT NULL,
    field_label  text,
    previous     text,
    revised      text,
    edited_by    text,
    edited_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_edits_order ON order_edits (order_id);

-- Which revision of the order each production run was cut from.
ALTER TABLE production_runs ADD COLUMN IF NOT EXISTS order_rev int;
CREATE OR REPLACE FUNCTION fn_run_order_rev() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.order_rev IS NULL AND NEW.order_item_id IS NOT NULL THEN
        SELECT o.current_rev INTO NEW.order_rev FROM order_items oi JOIN orders o USING (order_id)
         WHERE oi.order_item_id = NEW.order_item_id;
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS production_runs_order_rev ON production_runs;
CREATE TRIGGER production_runs_order_rev BEFORE INSERT ON production_runs
    FOR EACH ROW EXECUTE FUNCTION fn_run_order_rev();

-- Drawings: a fingerprint of the file, and on an order they're added and retired through a
-- change order (pending until it's approved) instead of deleted.
ALTER TABLE order_attachments ADD COLUMN IF NOT EXISTS sha256 text;
ALTER TABLE order_attachments ADD COLUMN IF NOT EXISTS pending boolean NOT NULL DEFAULT false;
ALTER TABLE order_attachments ADD COLUMN IF NOT EXISTS change_order_id bigint REFERENCES change_orders ON DELETE SET NULL;
ALTER TABLE order_attachments ADD COLUMN IF NOT EXISTS retire_change_order_id bigint REFERENCES change_orders ON DELETE SET NULL;
ALTER TABLE order_attachments ADD COLUMN IF NOT EXISTS retired_at timestamptz;
ALTER TABLE order_attachments ADD COLUMN IF NOT EXISTS retired_by text;
UPDATE order_attachments SET sha256 = encode(sha256(data), 'hex') WHERE sha256 IS NULL;
CREATE OR REPLACE FUNCTION fn_attachment_sha256() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.sha256 := encode(sha256(NEW.data), 'hex');
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS order_attachments_sha256 ON order_attachments;
CREATE TRIGGER order_attachments_sha256 BEFORE INSERT OR UPDATE OF data ON order_attachments
    FOR EACH ROW EXECUTE FUNCTION fn_attachment_sha256();
