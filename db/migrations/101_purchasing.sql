-- Purchasing and receiving (Tyler 2026-12-23, Priority 6). Builds on what's there:
-- suppliers, colors (each belongs to one supplier and finish, so different paint systems are
-- never the same color), coils, coil on the way (coil_incoming, which reservations already use),
-- supplies (supply_stock / supply_transactions with average cost) and flat sheets.
-- Nothing existing is changed or removed; QuickBooks gets nothing from purchasing.

-- Quarantine: received but not usable until someone releases it. Everything that lists usable
-- coil (reservations, runs, the board) only takes received / in stock / on machine already.
ALTER TYPE coil_status ADD VALUE IF NOT EXISTS 'quarantine';

-- ---- suppliers -------------------------------------------------------------------------
ALTER TABLE suppliers
    ADD COLUMN order_email     text,
    ADD COLUMN contact_name    text,
    ADD COLUMN contact_phone   text,
    ADD COLUMN contact_email   text,
    ADD COLUMN contact2_name   text,
    ADD COLUMN contact2_phone  text,
    ADD COLUMN contact2_email  text,
    ADD COLUMN reps            text,
    ADD COLUMN billing_address text,
    ADD COLUMN ship_from       text,
    ADD COLUMN account_number  text,
    ADD COLUMN payment_terms   text,
    ADD COLUMN min_order       text,
    ADD COLUMN lead_time_days  int CHECK (lead_time_days >= 0),
    ADD COLUMN freight_terms   text,
    ADD COLUMN updated_by      text,
    ADD COLUMN updated_at      timestamptz;

-- What a supplier calls a material and what it costs from them. Color is the CRM color, which
-- already belongs to one supplier and finish.
CREATE TABLE supplier_items (
    supplier_item_id    serial PRIMARY KEY,
    supplier_id         int NOT NULL REFERENCES suppliers ON DELETE CASCADE,
    kind                text NOT NULL CHECK (kind IN ('coil', 'slit_coil', 'flat_sheet', 'supply', 'packaging', 'component', 'other')),
    product_id          int REFERENCES products,
    color_id            int REFERENCES colors,
    gauge_id            smallint REFERENCES gauges,
    width_in            numeric(7,3),
    length_in           numeric(8,2),
    substrate           text,
    supplier_code       text,
    supplier_color_name text,
    description         text NOT NULL,
    uom                 text NOT NULL DEFAULT 'lf' CHECK (uom IN ('lf', 'lb', 'cwt', 'ea', 'sheet', 'coil', 'box', 'bag', 'roll')),
    unit_cost           numeric(12,4),
    min_qty             numeric(12,3),
    lead_time_days      int,
    active              boolean NOT NULL DEFAULT true,
    notes               text,
    updated_by          text,
    updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supplier_items_supplier ON supplier_items (supplier_id);

-- Every price seen: typed in, on a purchase order, or on a receipt. Never rewritten.
CREATE TABLE supplier_prices (
    price_id          bigserial PRIMARY KEY,
    supplier_item_id  int NOT NULL REFERENCES supplier_items ON DELETE CASCADE,
    unit_cost         numeric(12,4) NOT NULL,
    uom               text NOT NULL,
    source            text NOT NULL CHECK (source IN ('manual', 'po')),
    po_id             int,
    recorded_by       text,
    recorded_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supplier_prices_item ON supplier_prices (supplier_item_id, recorded_at);

CREATE TABLE supplier_documents (
    document_id   serial PRIMARY KEY,
    supplier_id   int NOT NULL REFERENCES suppliers ON DELETE CASCADE,
    kind          text NOT NULL DEFAULT 'other' CHECK (kind IN ('warranty', 'certification', 'price_sheet', 'credit_application', 'other')),
    filename      text NOT NULL,
    content_type  text NOT NULL,
    byte_size     int NOT NULL,
    data          bytea NOT NULL,
    note          text,
    expires_on    date,
    uploaded_by   text,
    uploaded_at   timestamptz NOT NULL DEFAULT now()
);

-- ---- purchase orders ---------------------------------------------------------------------
CREATE SEQUENCE purchase_order_seq START 1001;
CREATE TABLE purchase_orders (
    po_id              serial PRIMARY KEY,
    po_number          text NOT NULL UNIQUE DEFAULT ('PO-' || nextval('purchase_order_seq')),
    supplier_id        int NOT NULL REFERENCES suppliers,
    status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'awaiting_approval', 'approved', 'sent', 'acknowledged',
                         'partial', 'in_transit', 'received', 'closed', 'cancelled')),
    ship_to            text,
    freight_terms      text,
    payment_terms      text,
    supplier_ref       text,          -- their order or acknowledgment number
    expected_ship_on   date,
    expected_on        date,          -- expected arrival
    notes              text,          -- printed on the PO
    internal_notes     text,          -- never printed
    alloc_method       text NOT NULL DEFAULT 'value' CHECK (alloc_method IN ('value', 'weight', 'lf', 'qty')),
    landed_final_at    timestamptz,   -- charges confirmed against the supplier's invoice
    landed_final_by    text,
    created_by         text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    submitted_by       text,
    submitted_at       timestamptz,
    approved_by        text,
    approved_at        timestamptz,
    sent_by            text,
    sent_at            timestamptz,
    sent_via           text,
    acknowledged_at    timestamptz,
    received_at        timestamptz,
    closed_by          text,
    closed_at          timestamptz,
    cancelled_by       text,
    cancelled_at       timestamptz,
    cancel_reason      text,
    -- Ready for a later QuickBooks purchasing hookup; nothing writes these yet. Unique, so one
    -- PO can never become two bills.
    qbo_po_id          text UNIQUE,
    qbo_bill_id        text UNIQUE,
    updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX purchase_orders_supplier ON purchase_orders (supplier_id, status);

CREATE TABLE purchase_order_lines (
    po_line_id         serial PRIMARY KEY,
    po_id              int NOT NULL REFERENCES purchase_orders ON DELETE CASCADE,
    line_no            int NOT NULL,
    kind               text NOT NULL CHECK (kind IN ('coil', 'slit_coil', 'flat_sheet', 'supply', 'packaging', 'component', 'other')),
    supplier_item_id   int REFERENCES supplier_items,
    product_id         int REFERENCES products,
    color_id           int REFERENCES colors,
    gauge_id           smallint REFERENCES gauges,
    width_in           numeric(7,3),
    length_in          numeric(8,2),
    substrate          text,
    description        text NOT NULL,
    supplier_code      text,
    qty                numeric(12,3) NOT NULL CHECK (qty > 0),
    uom                text NOT NULL CHECK (uom IN ('lf', 'lb', 'cwt', 'ea', 'sheet', 'coil', 'box', 'bag', 'roll')),
    est_weight_lb      numeric(12,2),
    est_lf             numeric(12,1),
    unit_cost          numeric(12,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
    received_qty       numeric(12,3) NOT NULL DEFAULT 0,
    backordered_qty    numeric(12,3) NOT NULL DEFAULT 0 CHECK (backordered_qty >= 0),
    short_closed       boolean NOT NULL DEFAULT false,   -- the rest isn't coming
    for_order_id       bigint REFERENCES orders ON DELETE SET NULL,
    incoming_id        int REFERENCES coil_incoming,
    expected_on        date,
    note               text,
    UNIQUE (po_id, line_no)
);
CREATE INDEX purchase_order_lines_po ON purchase_order_lines (po_id);

-- Freight, fuel, slitting, handling, other charges and supplier credits (negative).
CREATE TABLE purchase_order_charges (
    charge_id     serial PRIMARY KEY,
    po_id         int NOT NULL REFERENCES purchase_orders ON DELETE CASCADE,
    kind          text NOT NULL CHECK (kind IN ('freight', 'fuel', 'slitting', 'handling', 'other', 'credit')),
    description   text,
    amount        numeric(12,2) NOT NULL,
    estimated     boolean NOT NULL DEFAULT true,
    created_by    text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CHECK ((kind = 'credit') = (amount <= 0))
);

-- Approvals, sends, receipts, cost changes: who and when, never edited.
CREATE TABLE purchase_order_events (
    event_id      bigserial PRIMARY KEY,
    po_id         int NOT NULL REFERENCES purchase_orders ON DELETE CASCADE,
    action        text NOT NULL,
    detail        text,
    amount        numeric(12,2),
    performed_by  text,
    performed_at  timestamptz NOT NULL DEFAULT now()
);

-- ---- receiving ---------------------------------------------------------------------------
-- token: made when the receiving page opens, so pressing Save twice (or two tablets sending the
-- same page) records one receipt.
CREATE TABLE po_receipts (
    receipt_id     serial PRIMARY KEY,
    po_id          int NOT NULL REFERENCES purchase_orders,
    token          uuid NOT NULL UNIQUE,
    packing_slip   text,
    received_on    date NOT NULL DEFAULT current_date,
    received_by    text NOT NULL,
    notes          text,
    created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE po_receipt_lines (
    receipt_line_id     serial PRIMARY KEY,
    receipt_id          int NOT NULL REFERENCES po_receipts ON DELETE CASCADE,
    po_line_id          int NOT NULL REFERENCES purchase_order_lines,
    qty                 numeric(12,3) NOT NULL CHECK (qty > 0),   -- in the PO line's unit
    lf                  numeric(12,1),
    weight_lb           numeric(12,2),
    coil_id             int REFERENCES coils,
    supply_id           int REFERENCES supply_stock,
    flat_sheet_id       int REFERENCES flat_sheets,
    supplier_coil_id    text,
    heat_number         text,
    paint_lot           text,
    coating             text,
    location            text,
    damaged             boolean NOT NULL DEFAULT false,
    discrepancy         text,
    quarantine          boolean NOT NULL DEFAULT false,
    quarantine_reason   text,
    released_by         text,
    released_at         timestamptz,
    rejected_by         text,
    rejected_at         timestamptz,
    reject_note         text,
    stocked_at          timestamptz,   -- when it went into inventory (once)
    supplier_unit_cost  numeric(12,4),
    landed_unit_cost    numeric(12,4)  -- at receipt; later changes are landed_cost_adjustments
);
CREATE INDEX po_receipt_lines_line ON po_receipt_lines (po_line_id);

CREATE TABLE po_receipt_files (
    file_id          serial PRIMARY KEY,
    receipt_id       int NOT NULL REFERENCES po_receipts ON DELETE CASCADE,
    kind             text NOT NULL DEFAULT 'other' CHECK (kind IN ('damage', 'certification', 'packing_slip', 'other')),
    filename         text NOT NULL,
    content_type     text NOT NULL,
    byte_size        int NOT NULL,
    data             bytea NOT NULL,
    uploaded_by      text,
    uploaded_at      timestamptz NOT NULL DEFAULT now()
);

-- A landed cost that changed after receipt (final freight, a credit). The coil's cost per foot
-- changes from then on; production already logged and orders' cost snapshots are left alone.
CREATE TABLE landed_cost_adjustments (
    adjustment_id     bigserial PRIMARY KEY,
    po_id             int NOT NULL REFERENCES purchase_orders,
    receipt_line_id   int NOT NULL REFERENCES po_receipt_lines,
    before_unit_cost  numeric(12,4) NOT NULL,
    after_unit_cost   numeric(12,4) NOT NULL,
    qty               numeric(12,3) NOT NULL,
    coil_cost_before  numeric(12,4),
    coil_cost_after   numeric(12,4),
    reason            text NOT NULL,
    made_by           text NOT NULL,
    made_at           timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE coils
    ADD COLUMN supplier_cost_per_lf numeric(12,4),   -- what the supplier charged, before freight
    ADD COLUMN supplier_coil_id     text,
    ADD COLUMN paint_lot            text,
    ADD COLUMN coating              text,
    ADD COLUMN po_line_id           int REFERENCES purchase_order_lines,
    ADD COLUMN quarantine_reason    text,
    ADD COLUMN quarantined_by       text,
    ADD COLUMN quarantined_at       timestamptz;
ALTER TABLE coil_incoming ADD COLUMN po_line_id int REFERENCES purchase_order_lines;

-- New coil numbers when receiving doesn't type one.
CREATE SEQUENCE coil_tag_seq START 50001;

-- A coil in quarantine can't be run, from any screen.
CREATE FUNCTION production_run_quarantine() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text; t text;
BEGIN
  SELECT status::text, coil_tag INTO s, t FROM coils WHERE coil_id = NEW.coil_id;
  IF s = 'quarantine' THEN
    RAISE EXCEPTION 'Coil % is in quarantine. Someone with receiving approval has to release it first.', t USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_run_quarantine BEFORE INSERT ON production_runs FOR EACH ROW EXECUTE FUNCTION production_run_quarantine();

-- ---- reorder settings --------------------------------------------------------------------
-- One row per coil spec (color, gauge, width) or per supply. Blank = not set.
CREATE TABLE reorder_settings (
    setting_id            serial PRIMARY KEY,
    kind                  text NOT NULL CHECK (kind IN ('coil', 'supply')),
    color_id              int REFERENCES colors,
    gauge_id              smallint REFERENCES gauges,
    width_in              numeric(7,3),
    supply_id             int REFERENCES supply_stock ON DELETE CASCADE,
    min_qty               numeric(12,1),
    max_qty               numeric(12,1),
    safety_qty            numeric(12,1),
    preferred_supplier_id int REFERENCES suppliers,
    lead_time_days        int,
    order_min             numeric(12,1),
    order_increment       numeric(12,1),
    usage_days            int NOT NULL DEFAULT 90 CHECK (usage_days IN (30, 60, 90, 365)),
    ignore_order_over     numeric(12,1),   -- one order using more than this is a one-off, not demand
    season                numeric(4,2)[],  -- 12 monthly multipliers, Jan..Dec
    active                boolean NOT NULL DEFAULT true,
    notes                 text,
    updated_by            text,
    updated_at            timestamptz NOT NULL DEFAULT now(),
    CHECK ((kind = 'coil') = (color_id IS NOT NULL AND gauge_id IS NOT NULL AND width_in IS NOT NULL)),
    CHECK ((kind = 'supply') = (supply_id IS NOT NULL)),
    CHECK (season IS NULL OR array_length(season, 1) = 12)
);
CREATE UNIQUE INDEX reorder_settings_coil ON reorder_settings (color_id, gauge_id, width_in) WHERE kind = 'coil';
CREATE UNIQUE INDEX reorder_settings_supply ON reorder_settings (supply_id) WHERE kind = 'supply';

INSERT INTO app_settings (key, value) VALUES
  ('po_approval_over', '5000'),           -- POs over this need someone with purchase approval
  ('po_ship_to', 'High Plains Custom Metal, 805 E Fox Farm Rd Unit B, Cheyenne, WY 82007'),
  ('purchasing_usage_days', '90'),
  ('slow_moving_days', '90'),
  ('dead_stock_days', '365'),
  ('qbo_purchasing_sync', '')             -- off: no bills, POs or payments go to QuickBooks
ON CONFLICT (key) DO NOTHING;

-- Managers buy, approve and receive; the shop receives. Admins have everything already.
UPDATE users SET permissions = permissions || ARRAY['purchasing', 'purchase_approve', 'receiving']
 WHERE role = 'manager' AND NOT ('purchasing' = ANY(permissions));
UPDATE users SET permissions = array_append(permissions, 'receiving')
 WHERE role = 'production' AND NOT ('receiving' = ANY(permissions));
