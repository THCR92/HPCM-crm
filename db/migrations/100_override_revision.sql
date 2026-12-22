-- A coil OK (material override) is for one line, one coil, one order revision and what didn't
-- match then (integrity review, Tyler 2026-12-22). After a change order, or when the mismatch
-- is different, the shop is asked again. Existing OKs keep the order's current revision.
ALTER TABLE material_overrides ADD COLUMN order_rev int;
UPDATE material_overrides m SET order_rev = o.current_rev
  FROM order_items oi JOIN orders o USING (order_id) WHERE oi.order_item_id = m.order_item_id;
