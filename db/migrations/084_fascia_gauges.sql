-- Tyler, 2026-12-01: Fascia and Locking Fascia were 26 ga only. Add 24 and 22 ga, priced per
-- inch of flat width like the rest of the trim: 26 ga $3.40, 24 ga $4.40 (same as Parapet Cap,
-- Gutter and Custom Trim 24 GA), 22 ga $5.50 (same as the 22 ga box gutters, from Sheffield's
-- 22 ga sheet at 35% margin). The old items become the 26 GA ones, spelled "Fascia"; their
-- QuickBooks item name stays as it was so invoices keep using the same QuickBooks item.
WITH src (old_sku, base) AS (VALUES ('TRM-FACIA', 'Fascia'), ('TRM-LOCKING-FACIA', 'Locking Fascia'))
UPDATE products p
SET name = s.base || ' 26 GA',
    gauge_id = (SELECT gauge_id FROM gauges WHERE gauge = 26),
    price_per_flat_in = COALESCE(p.price_per_flat_in, 3.40),
    qbo_item_name = COALESCE(p.qbo_item_name, p.name),
    updated_at = now()
FROM src s
WHERE p.sku = s.old_sku AND p.gauge_id IS NULL;

WITH src (old_sku, base) AS (VALUES ('TRM-FACIA', 'Fascia'), ('TRM-LOCKING-FACIA', 'Locking Fascia')),
gauge_rates (gauge, rate) AS (VALUES (24, 4.40), (22, 5.50)),
new_items AS (
  SELECT p.*, s.base, g.gauge_id AS new_gauge_id, gr.gauge AS new_gauge, gr.rate,
         p.sku || '-' || gr.gauge AS new_sku,
         s.base || ' ' || gr.gauge || ' GA' AS new_name,
         (SELECT pp.unit_price FROM product_prices pp WHERE pp.product_id = p.product_id
          ORDER BY pp.effective_from DESC LIMIT 1) AS old_price
  FROM products p
  JOIN src s ON s.old_sku = p.sku
  CROSS JOIN gauge_rates gr
  JOIN gauges g ON g.gauge = gr.gauge
), added AS (
  INSERT INTO products (sku, name, category, profile_id, trim_type_id, gauge_id, pricing_unit, is_cut_to_length,
                        standard_length_in, pack_size, price_varies, taxable, income_account, qbo_item_name, active,
                        girth_in, max_length_in, flat_extra_in, track_stock, stock_by_color, is_rental, bundle_size,
                        price_per_flat_in, needs_pitch, no_color, needs_dims, needs_drawing)
  SELECT n.new_sku, n.new_name, n.category, n.profile_id, n.trim_type_id, n.new_gauge_id, n.pricing_unit, n.is_cut_to_length,
         n.standard_length_in, n.pack_size, n.price_varies, n.taxable, n.income_account, n.new_name, n.active,
         n.girth_in, n.max_length_in, n.flat_extra_in, n.track_stock, n.stock_by_color, n.is_rental, n.bundle_size,
         n.rate, n.needs_pitch, n.no_color, n.needs_dims, n.needs_drawing
  FROM new_items n
  WHERE NOT EXISTS (SELECT 1 FROM products x WHERE x.sku = n.new_sku)
  RETURNING product_id, sku
)
-- List price = the 26 ga piece's flat width (its price / its rate) at the new rate, so the
-- standard width stays the same; no list price when the 26 ga item has none.
INSERT INTO product_prices (product_id, unit_price, effective_from, source)
SELECT a.product_id, round(n.old_price / COALESCE(n.price_per_flat_in, 3.40) * n.rate, 2), current_date,
       n.new_gauge || ' ga at $' || n.rate || ' per flat inch (Tyler 2026-12-01)'
FROM added a JOIN new_items n ON n.new_sku = a.sku
WHERE n.old_price IS NOT NULL;
