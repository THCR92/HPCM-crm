-- Work orders (Tyler 2026-12-22): a layer between an approved sales order and its
-- production runs. Each order gets one work order per work center (standing seam,
-- Tuff Rib, PBR, Board & Batten, trim, flat sheets, rainwater, warehouse picking),
-- made from the order's current revision. Production runs, coil footage and scrap stay
-- exactly as they are; a run just also records which work order it was for.

-- Where work is done: a machine (or bench) and its tooling.
CREATE TABLE work_centers (
    work_center_id  serial PRIMARY KEY,
    code            text NOT NULL UNIQUE,
    name            text NOT NULL,
    kind            text NOT NULL DEFAULT 'machine' CHECK (kind IN ('machine', 'bench', 'warehouse')),
    machine         text,
    tooling         text,
    uses_coil       boolean NOT NULL DEFAULT true,
    active          boolean NOT NULL DEFAULT true,
    sort_order      int NOT NULL DEFAULT 0,
    notes           text
);

-- Which lines go where: a panel profile first, else the kind of item. A center with no
-- routes (rainwater for now) only gets lines someone moves to it.
CREATE TABLE work_center_routes (
    route_id        serial PRIMARY KEY,
    work_center_id  int NOT NULL REFERENCES work_centers ON DELETE CASCADE,
    category        text,
    profile_id      int REFERENCES panel_profiles,
    CHECK (category IS NOT NULL OR profile_id IS NOT NULL)
);
CREATE UNIQUE INDEX work_center_routes_profile_key ON work_center_routes (profile_id) WHERE profile_id IS NOT NULL;
CREATE UNIQUE INDEX work_center_routes_category_key ON work_center_routes (category) WHERE profile_id IS NULL;

INSERT INTO work_centers (code, name, kind, machine, uses_coil, sort_order) VALUES
    ('SS',   'Standing seam',            'machine',   'SSQ2 MultiPro', true, 10),
    ('TR',   'Tuff Rib',                 'machine',   NULL, true, 20),
    ('PBR',  'PBR / R panel',            'machine',   NULL, true, 30),
    ('BB',   'Board & Batten',           'machine',   NULL, true, 40),
    ('TRIM', 'Trim and custom trim',     'machine',   'Brake', true, 50),
    ('FLAT', 'Flat sheets',              'machine',   'Shear', true, 60),
    ('RAIN', 'Rainwater (gutters and downspouts)', 'machine', NULL, true, 70),
    ('PICK', 'Warehouse picking',        'warehouse', NULL, false, 90);

INSERT INTO work_center_routes (work_center_id, profile_id)
SELECT wc.work_center_id, pp.profile_id FROM panel_profiles pp
JOIN work_centers wc ON wc.code = CASE
    WHEN pp.seam_type IS NOT NULL THEN 'SS'
    WHEN pp.name ILIKE 'tuff rib%' THEN 'TR'
    WHEN pp.name ILIKE 'pbr%' OR pp.name ILIKE 'r panel%' THEN 'PBR'
    WHEN pp.name ILIKE 'board%' THEN 'BB' END;
INSERT INTO work_center_routes (work_center_id, category)
SELECT wc.work_center_id, x.category FROM (VALUES
    ('TRIM', 'trim'), ('TRIM', 'custom_trim'), ('FLAT', 'flat_sheet'), ('RAIN', 'downspout'),
    ('SS', 'panel'),
    ('PICK', 'boot'), ('PICK', 'jack'), ('PICK', 'fastener'), ('PICK', 'accessory')) x(code, category)
JOIN work_centers wc USING (code);

-- Why pieces or footage were thrown away.
CREATE TABLE scrap_reasons (
    code        text PRIMARY KEY,
    label       text NOT NULL,
    sort_order  int NOT NULL DEFAULT 0,
    active      boolean NOT NULL DEFAULT true
);
INSERT INTO scrap_reasons (code, label, sort_order) VALUES
    ('setup', 'Machine setup / threading', 10),
    ('wrong_length', 'Cut to the wrong length', 20),
    ('bad_bend', 'Bad bend or profile', 30),
    ('paint', 'Paint or finish damage', 40),
    ('coil_defect', 'Coil defect', 50),
    ('handling', 'Damaged handling', 60),
    ('end_of_coil', 'End of coil', 70),
    ('other', 'Other', 99);

CREATE TABLE work_orders (
    work_order_id    serial PRIMARY KEY,
    order_id         int NOT NULL REFERENCES orders ON DELETE CASCADE,
    seq              int NOT NULL,                 -- HP-10087-W1, -W2...
    work_center_id   int NOT NULL REFERENCES work_centers,
    order_rev        int,                          -- the order revision it was made from
    status           text NOT NULL DEFAULT 'planned'
                     CHECK (status IN ('planned', 'in_progress', 'on_hold', 'qc', 'done', 'cancelled')),
    machine          text,
    tooling          text,
    operator         text,
    planned_start    date,
    planned_finish   date,
    actual_start     timestamptz,
    actual_finish    timestamptz,
    hold_reason      text,
    hold_by          text,
    hold_at          timestamptz,
    held_from        text,                         -- the status to go back to
    qc_by            text,
    qc_at            timestamptz,
    qc_note          text,
    notes            text,
    created_by       text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (order_id, seq)
);
CREATE INDEX work_orders_center_idx ON work_orders (work_center_id, status);

CREATE TABLE work_order_lines (
    work_order_line_id  serial PRIMARY KEY,
    work_order_id       int NOT NULL REFERENCES work_orders ON DELETE CASCADE,
    order_item_id       bigint NOT NULL REFERENCES order_items ON DELETE CASCADE,
    qty_ordered         numeric(10,2) NOT NULL,       -- pieces (or quantity) on the order's revision
    UNIQUE (order_item_id)                          -- a line is on one work order
);

-- Pieces made but not good enough to ship.
CREATE TABLE work_order_rejects (
    reject_id           serial PRIMARY KEY,
    work_order_line_id  int NOT NULL REFERENCES work_order_lines ON DELETE CASCADE,
    qty                 numeric(10,2) NOT NULL CHECK (qty > 0),
    reason_code         text NOT NULL REFERENCES scrap_reasons,
    note                text,
    recorded_by         text,
    recorded_at         timestamptz NOT NULL DEFAULT now()
);

-- Picking for warehouse work orders (lines not cut from coil).
ALTER TABLE work_order_lines ADD COLUMN picked_qty numeric(10,2) NOT NULL DEFAULT 0;

-- A coil that doesn't match the line, OK'd by an Admin or Manager with a reason.
CREATE TABLE material_overrides (
    override_id        serial PRIMARY KEY,
    order_item_id      bigint NOT NULL REFERENCES order_items ON DELETE CASCADE,
    coil_id            int NOT NULL REFERENCES coils,
    work_order_id      int REFERENCES work_orders ON DELETE SET NULL,
    mismatch           text NOT NULL,              -- what doesn't match
    reason             text NOT NULL,
    approved_by        text NOT NULL,
    approved_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (order_item_id, coil_id)
);

-- What happened to a work order, with who and when.
CREATE TABLE work_order_events (
    event_id        bigserial PRIMARY KEY,
    work_order_id   int REFERENCES work_orders ON DELETE CASCADE,
    action          text NOT NULL,
    detail          text,
    performed_by    text,
    occurred_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX work_order_events_wo_idx ON work_order_events (work_order_id, occurred_at);

-- Runs keep their footage and scrap as before; they now also say which work order,
-- why footage was scrapped, and the override that let a mismatched coil be used.
ALTER TABLE production_runs
    ADD COLUMN work_order_id int REFERENCES work_orders ON DELETE SET NULL,
    ADD COLUMN scrap_reason text REFERENCES scrap_reasons,
    ADD COLUMN override_id int REFERENCES material_overrides;

-- Managers can pass or fail work orders at quality control (Admins can do everything).
UPDATE users SET permissions = array_append(permissions, 'quality')
 WHERE role = 'manager' AND NOT ('quality' = ANY(permissions));
