-- Tyler, 2026-12-10: an invoice failed with "duplicate key value violates unique constraint
-- products_qbo_item_id_key". Two price list items found the same QuickBooks product by name
-- (QuickBooks matches names without regard to capitals, and gauge copies or renamed items can
-- land on a name another item already uses). Several CRM items may share one QuickBooks
-- product; each invoice line still says exactly what it is.
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_qbo_item_id_key;
CREATE INDEX IF NOT EXISTS products_qbo_item_id_idx ON products (qbo_item_id);
