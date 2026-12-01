-- Tyler, 2026-12-01: 24 ga Commercial Box Gutter and Downspouts to $4.66 per flat inch,
-- the same math as 22 ga: Sheffield 24 ga sheet $78.80 / 0.65 / 26" (one piece per 48" sheet)
-- = 35% margin. List price = the rate. Lines already on quotes keep their prices.
UPDATE products SET price_per_flat_in = 4.66
WHERE sku IN ('GUT-BOX-COMM-24', 'DS-BOX-COMM-OPEN-24', 'DS-BOX-COMM-CLOSED-24') AND price_per_flat_in = 4.40;
INSERT INTO product_prices (product_id, unit_price, effective_from, source)
SELECT product_id, 4.66, current_date, 'Sheffield 24 ga flat sheet at 35% margin (2026-12-01, per flat inch)'
FROM products p
WHERE sku IN ('GUT-BOX-COMM-24', 'DS-BOX-COMM-OPEN-24', 'DS-BOX-COMM-CLOSED-24')
  AND NOT EXISTS (SELECT 1 FROM product_prices pp WHERE pp.product_id = p.product_id AND pp.effective_from = current_date AND pp.unit_price = 4.66)
ON CONFLICT (product_id, effective_from) DO UPDATE SET unit_price = EXCLUDED.unit_price, source = EXCLUDED.source;
