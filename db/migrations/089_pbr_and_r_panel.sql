-- Tyler, 2026-12-02: PBR Panel and R Panel are their own items now (they were one "PBR/R Panel").
-- R Panel starts as a copy of PBR: same coverage, price, closures and screw rules; change any
-- of them on its own settings. The PBR product keeps its QuickBooks item name.
UPDATE panel_profiles SET name = 'PBR Panel' WHERE name = 'PBR/R Panel';

INSERT INTO panel_profiles (name, fastening, application, pricing_unit, coverage_width_in, min_coverage_in, max_coverage_in,
                            coil_width_in, rib_height_in, min_length_in, max_length_in, active, closure_product_id,
                            vented_closure_product_id, outer_closure_product_id, coil_extra_in, seam_type, picture, blurb, has_rib)
SELECT 'R Panel', fastening, application, pricing_unit, coverage_width_in, min_coverage_in, max_coverage_in,
       coil_width_in, rib_height_in, min_length_in, max_length_in, active, closure_product_id,
       vented_closure_product_id, outer_closure_product_id, coil_extra_in, seam_type, picture, blurb, has_rib
FROM panel_profiles WHERE name = 'PBR Panel'
  AND NOT EXISTS (SELECT 1 FROM panel_profiles WHERE name = 'R Panel');

INSERT INTO screw_rules (profile_id, framing, length_label, product_id, basis, qty, spacing_in, color_match, is_default,
                         sort_order, item_product_id, panel_system, option_label)
SELECT (SELECT profile_id FROM panel_profiles WHERE name = 'R Panel'), framing, length_label, product_id, basis, qty, spacing_in,
       color_match, is_default, sort_order, item_product_id, panel_system, option_label
FROM screw_rules WHERE profile_id = (SELECT profile_id FROM panel_profiles WHERE name = 'PBR Panel')
ON CONFLICT DO NOTHING;

UPDATE products SET name = regexp_replace(name, 'PBR/R Panel', 'PBR Panel'), qbo_item_name = COALESCE(qbo_item_name, name)
WHERE category = 'panel' AND name ~ 'PBR/R Panel';

WITH src AS (
  SELECT p.*, (SELECT unit_price FROM product_prices pp WHERE pp.product_id = p.product_id ORDER BY effective_from DESC LIMIT 1) AS price
  FROM products p WHERE p.category = 'panel' AND p.profile_id = (SELECT profile_id FROM panel_profiles WHERE name = 'PBR Panel')
), added AS (
  INSERT INTO products (sku, name, qbo_item_name, category, profile_id, trim_type_id, gauge_id, pricing_unit, is_cut_to_length,
                        standard_length_in, pack_size, price_varies, taxable, income_account, active, girth_in, max_length_in,
                        flat_extra_in, track_stock, stock_by_color, is_rental, bundle_size, price_per_flat_in, needs_pitch,
                        no_color, needs_dims, needs_drawing)
  SELECT replace(s.sku, 'PBR', 'R'), replace(s.name, 'PBR Panel', 'R Panel'), replace(s.name, 'PBR Panel', 'R Panel'), s.category,
         (SELECT profile_id FROM panel_profiles WHERE name = 'R Panel'), s.trim_type_id, s.gauge_id, s.pricing_unit, s.is_cut_to_length,
         s.standard_length_in, s.pack_size, s.price_varies, s.taxable, s.income_account, s.active, s.girth_in, s.max_length_in,
         s.flat_extra_in, s.track_stock, s.stock_by_color, s.is_rental, s.bundle_size, s.price_per_flat_in, s.needs_pitch,
         s.no_color, s.needs_dims, s.needs_drawing
  FROM src s WHERE NOT EXISTS (SELECT 1 FROM products x WHERE x.sku = replace(s.sku, 'PBR', 'R'))
  RETURNING product_id, sku
)
INSERT INTO product_prices (product_id, unit_price, effective_from, source)
SELECT a.product_id, s.price, current_date, 'Same as PBR Panel (Tyler 2026-12-02)'
FROM added a JOIN src s ON replace(s.sku, 'PBR', 'R') = a.sku
WHERE s.price IS NOT NULL;
