-- Tyler, 2026-12-02: the discount can be a percent or a dollar amount. A percent discount
-- (orders.discount_pct) is taken off the materials (all the lines, not delivery or setup);
-- discount_amount is kept equal to it whenever the percent or the lines change, so totals,
-- tax, invoices and reports keep reading discount_amount.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_pct numeric(6,3)
  CHECK (discount_pct IS NULL OR (discount_pct >= 0 AND discount_pct <= 100));

CREATE OR REPLACE FUNCTION fn_order_discount_pct() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.discount_pct IS NOT NULL THEN
    NEW.discount_amount := round(COALESCE((SELECT sum(line_total) FROM order_items WHERE order_id = NEW.order_id), 0)
                                 * NEW.discount_pct / 100, 2);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS orders_discount_pct ON orders;
CREATE TRIGGER orders_discount_pct BEFORE INSERT OR UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION fn_order_discount_pct();

CREATE OR REPLACE FUNCTION fn_order_items_discount_pct() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE orders SET discount_pct = discount_pct
  WHERE order_id = COALESCE(NEW.order_id, OLD.order_id) AND discount_pct IS NOT NULL;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS order_items_zz_discount_pct ON order_items;
CREATE TRIGGER order_items_zz_discount_pct AFTER INSERT OR UPDATE OR DELETE ON order_items
  FOR EACH ROW EXECUTE FUNCTION fn_order_items_discount_pct();
