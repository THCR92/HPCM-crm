-- Tyler, 2026-11-30: on an approved order, record when its material was ordered, where
-- from and who ordered it. Shown on the order page and to the customer in the portal.
CREATE TABLE IF NOT EXISTS order_material_orders (
    material_order_id  bigserial PRIMARY KEY,
    order_id           bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
    ordered_on         date NOT NULL DEFAULT (now() AT TIME ZONE 'America/Denver')::date,
    supplier           text NOT NULL,
    ordered_by         text NOT NULL,
    note               text,
    created_by         text,
    created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_material_orders_order ON order_material_orders (order_id, ordered_on);
