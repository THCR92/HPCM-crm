-- Tyler, 2026-12-01: 22 ga Commercial Box Gutter and Downspouts (open and closed face).
-- Price per flat inch from Sheffield's 22 ga flat sheet ($92.80 for 48" x 10', standard
-- color, 10/1/2026), figured like 26 ga trim's $3.40: a 35% margin when a piece is just
-- over 24" flat, so only one 10' piece comes out of a 48" sheet:
-- 92.80 / 0.65 / 26" = $5.49, rounded to $5.50. Narrower pieces (2 or more per sheet) do better.
WITH new_items (sku, name, gauge, rate) AS (VALUES
  ('GUT-BOX-COMM-22', 'Commercial Box Gutter 22 GA', 22, 5.50),
  ('DS-BOX-COMM-OPEN-22', 'Commercial Box Downspout Open Face 22 GA', 22, 5.50),
  ('DS-BOX-COMM-CLOSED-22', 'Commercial Box Downspout Closed Face 22 GA', 22, 5.50)
), added AS (
  INSERT INTO products (sku, name, category, gauge_id, pricing_unit, is_cut_to_length, standard_length_in, max_length_in,
                        taxable, price_varies, track_stock, price_per_flat_in, needs_drawing, qbo_item_name)
  SELECT n.sku, n.name, 'downspout', g.gauge_id, 'each', true, 120, 240, true, false, false, n.rate, true, n.name
  FROM new_items n JOIN gauges g ON g.gauge = n.gauge
  WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.sku = n.sku)
  RETURNING product_id, sku
)
INSERT INTO product_prices (product_id, unit_price, effective_from, source)
SELECT a.product_id, n.rate, current_date, 'Sheffield 22 ga flat sheet at 35% margin (2026-12-01, per flat inch)'
FROM added a JOIN new_items n USING (sku);
