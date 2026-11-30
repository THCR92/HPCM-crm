-- Tyler, 2026-11-30: Commercial Box Gutter and Commercial Box Downspout (open or closed
-- face), 24 and 26 ga, in Gutter Supplies. Priced like custom trim: each 10' piece is the
-- flat width x the price per flat inch (26 ga 3.40, 24 ga 4.40 like other 24 ga trim);
-- there's no standard flat width, so every line needs one, and a drawing uploaded to it.
ALTER TABLE products ADD COLUMN IF NOT EXISTS needs_drawing boolean NOT NULL DEFAULT false;

WITH new_items (sku, name, gauge, rate) AS (VALUES
  ('GUT-BOX-COMM-24', 'Commercial Box Gutter 24 GA', 24, 4.40),
  ('GUT-BOX-COMM-26', 'Commercial Box Gutter 26 GA', 26, 3.40),
  ('DS-BOX-COMM-OPEN-24', 'Commercial Box Downspout Open Face 24 GA', 24, 4.40),
  ('DS-BOX-COMM-OPEN-26', 'Commercial Box Downspout Open Face 26 GA', 26, 3.40),
  ('DS-BOX-COMM-CLOSED-24', 'Commercial Box Downspout Closed Face 24 GA', 24, 4.40),
  ('DS-BOX-COMM-CLOSED-26', 'Commercial Box Downspout Closed Face 26 GA', 26, 3.40)
), added AS (
  INSERT INTO products (sku, name, category, gauge_id, pricing_unit, is_cut_to_length, standard_length_in, max_length_in,
                        taxable, price_varies, track_stock, price_per_flat_in, needs_drawing, qbo_item_name)
  SELECT n.sku, n.name, 'downspout', g.gauge_id, 'each', true, 120, 240, true, false, false, n.rate, true, n.name
  FROM new_items n JOIN gauges g ON g.gauge = n.gauge
  WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.sku = n.sku)
  RETURNING product_id, sku
)
INSERT INTO product_prices (product_id, unit_price, effective_from, source)
SELECT a.product_id, n.rate, current_date, 'Tyler 2026-11-30 (per flat inch)'
FROM added a JOIN new_items n USING (sku);
