-- Tyler, 2026-12-01: Fascia and Locking Fascia in 20 ga. None of our suppliers list 20 ga, so
-- the cost is assumed from the steps we know (Sheffield 4' x 10' sheet: 24 ga $78.80, 22 ga
-- $92.80, +$14.00 per gauge step) -> 20 ga about $106.80. Figured like the 22 ga rate:
-- 106.80 / 0.65 / 26" = $6.32 per flat inch for box gutter math, x 4.40/4.66 for trim = $5.97,
-- rounded to $6.00 (the trim steps run 26 $3.40, 24 $4.40, 22 $5.20, 20 $6.00).
INSERT INTO gauges (gauge_id, gauge, nominal_thickness_in, weight_lb_per_sqft, notes)
SELECT (SELECT COALESCE(max(gauge_id), 0) + 1 FROM gauges), 20, 0.0359, 1.6560, 'Not stocked by our suppliers (2026-12-01)'
WHERE NOT EXISTS (SELECT 1 FROM gauges WHERE gauge = 20);

-- Painted to order: offer the colors stocked in 22 ga.
INSERT INTO color_gauges (color_id, gauge_id)
SELECT cg.color_id, (SELECT gauge_id FROM gauges WHERE gauge = 20)
FROM color_gauges cg JOIN gauges g USING (gauge_id)
WHERE g.gauge = 22
ON CONFLICT DO NOTHING;

WITH src (old_sku, base) AS (VALUES ('TRM-FACIA', 'Fascia'), ('TRM-LOCKING-FACIA', 'Locking Fascia')),
new_items AS (
  SELECT p.*, g.gauge_id AS new_gauge_id, 6.00::numeric AS rate,
         p.sku || '-20' AS new_sku, s.base || ' 20 GA' AS new_name,
         (SELECT pp.unit_price FROM product_prices pp WHERE pp.product_id = p.product_id
          ORDER BY pp.effective_from DESC LIMIT 1) AS old_price
  FROM products p
  JOIN src s ON s.old_sku = p.sku
  JOIN gauges g ON g.gauge = 20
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
INSERT INTO product_prices (product_id, unit_price, effective_from, source)
SELECT a.product_id, round(n.old_price / COALESCE(n.price_per_flat_in, 3.40) * n.rate, 2), current_date,
       '20 ga at $6.00 per flat inch, cost assumed (Tyler 2026-12-01)'
FROM added a JOIN new_items n ON n.new_sku = a.sku
WHERE n.old_price IS NOT NULL;
