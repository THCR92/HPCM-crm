-- Tyler, 2026-12-01: 22 ga fascia and trim a little under the box gutters' $5.50, because
-- narrower pieces get 2 or more out of a 48" sheet. $5.20 = 5.50 x 4.40 / 4.66, the same step
-- down that 24 ga trim ($4.40) has from 24 ga box gutters ($4.66).
UPDATE products SET price_per_flat_in = 5.20, updated_at = now()
WHERE category = 'trim' AND gauge_id = (SELECT gauge_id FROM gauges WHERE gauge = 22);

INSERT INTO product_prices (product_id, unit_price, effective_from, source)
SELECT p.product_id, round(o.unit_price / 5.50 * 5.20, 2), current_date, '22 ga trim at $5.20 per flat inch (Tyler 2026-12-01)'
FROM products p
JOIN LATERAL (SELECT unit_price FROM product_prices pp WHERE pp.product_id = p.product_id
              ORDER BY effective_from DESC LIMIT 1) o ON true
WHERE p.category = 'trim' AND p.gauge_id = (SELECT gauge_id FROM gauges WHERE gauge = 22)
ON CONFLICT (product_id, effective_from) DO UPDATE SET unit_price = EXCLUDED.unit_price, source = EXCLUDED.source;
