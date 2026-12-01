-- Tyler, 2026-12-01: standing seam by New Tech profile (SSQ2 MultiPro roll former).
-- Snap lock: Nail Flange 1" FF100, Snap Lock 1.5" SS450 (today's Snap Lock), Snap Lock 1.5"
-- SS550. Mechanical seam: SS200 and SS210, 24 and 26 ga. Each profile has its own coil use
-- (coverage + material usage from New Tech's drawings), coverage 12" to 24" (SSQ), clips:
--   SS450: 1 NT450 clip + 2 panhead screws every 18" (usual) or every 2'
--   SS550: 1 NT550 clip + 2 panhead screws every 18" (usual) or every 2'
--   SS200, SS210: 1 M2 clip every 18" (usual) or every 2'
-- Priced per sq ft of COIL like Board & Batten, one price per gauge: today's Snap Lock price
-- at 16" coverage (SS450 coil 20-3/8"), so a 16" SS450 panel keeps $3.65 / $4.50.
-- Each line also picks a rib finish: flat, bead rib (RR1) or striations (RR6), no extra cost.
ALTER TABLE panel_profiles ADD COLUMN IF NOT EXISTS seam_type text CHECK (seam_type IN ('snap_lock', 'mechanical'));
ALTER TABLE panel_profiles ADD COLUMN IF NOT EXISTS picture text;
ALTER TABLE panel_profiles ADD COLUMN IF NOT EXISTS blurb text;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS rib text CHECK (rib IN ('flat', 'bead', 'striation'));

UPDATE panel_profiles SET name = 'Snap Lock 1.5" SS450', seam_type = 'snap_lock', picture = '/profiles/ss450.png',
  coil_extra_in = 4.375, min_coverage_in = 12, max_coverage_in = 24,
  blurb = 'Snap-together 1-1/2" seam. NT450 clip + 2 screws.'
WHERE name = 'Snap Lock 1.5"';
UPDATE panel_profiles SET name = 'Nail Flange 1" FF100', seam_type = 'snap_lock', picture = '/profiles/ff100.png',
  coil_extra_in = 4.0625, min_coverage_in = 12, max_coverage_in = 24,
  blurb = 'Snap-together 1" seam, screwed through the built-in nail strip. No clips.'
WHERE name = 'Standing Seam 1" Nail Flange';

INSERT INTO panel_profiles (name, fastening, application, pricing_unit, coverage_width_in, min_coverage_in, max_coverage_in,
                            rib_height_in, min_length_in, max_length_in, active, coil_extra_in, seam_type, picture, blurb)
SELECT n.name, pp.fastening, pp.application, pp.pricing_unit, 16, 12, 24, n.rib, pp.min_length_in, pp.max_length_in, true,
       n.extra, n.seam, n.pic, n.blurb
FROM (VALUES
  ('Snap Lock 1.5" SS550', 1.5, 5.125, 'snap_lock', '/profiles/ss550.png', 'Snap-together 1-1/2" seam, heavier NT550 clip + 2 screws.'),
  ('Mechanical Seam 2" SS200', 2.0, 5.8125, 'mechanical', '/profiles/ss200.png', '2" seam closed with a seamer on site. M2 clips.'),
  ('Mechanical Seam 2" SS210', 2.0, 6.125, 'mechanical', '/profiles/ss210.png', '2" seam closed with a seamer on site, wider lock. M2 clips.')
) AS n (name, rib, extra, seam, pic, blurb)
CROSS JOIN panel_profiles pp
WHERE pp.name = 'Snap Lock 1.5" SS450' AND NOT EXISTS (SELECT 1 FROM panel_profiles x WHERE x.name = n.name);

-- Product names follow the profile.
UPDATE products p SET name = replace(p.name, 'Snap Lock 1.5"', 'Snap Lock 1.5" SS450'), updated_at = now()
FROM panel_profiles pp WHERE pp.profile_id = p.profile_id AND pp.name = 'Snap Lock 1.5" SS450' AND p.name NOT LIKE '%SS450%';
UPDATE products p SET name = replace(p.name, 'Standing Seam 1" Nail Flange', 'Nail Flange 1" FF100'), updated_at = now()
FROM panel_profiles pp WHERE pp.profile_id = p.profile_id AND pp.name = 'Nail Flange 1" FF100' AND p.name LIKE 'Standing Seam 1" Nail Flange%';

-- New items, copied from the SS450 item of the same gauge.
INSERT INTO products (sku, name, category, profile_id, gauge_id, pricing_unit, is_cut_to_length, standard_length_in,
                      price_varies, taxable, active, max_length_in, track_stock, stock_by_color, no_color)
SELECT n.sku || g.gauge, n.name || ' ' || g.gauge || ' GA', s.category, pp.profile_id, s.gauge_id, s.pricing_unit,
       s.is_cut_to_length, s.standard_length_in, s.price_varies, s.taxable, true, s.max_length_in, s.track_stock, s.stock_by_color, s.no_color
FROM (VALUES ('PNL-SL550-', 'Snap Lock 1.5" SS550', 'Snap Lock 1.5" SS550'),
             ('PNL-MS200-', 'Mechanical Seam 2" SS200', 'Mechanical Seam 2" SS200'),
             ('PNL-MS210-', 'Mechanical Seam 2" SS210', 'Mechanical Seam 2" SS210')) AS n (sku, name, profile)
JOIN panel_profiles pp ON pp.name = n.profile
CROSS JOIN products s JOIN gauges g ON g.gauge_id = s.gauge_id
JOIN panel_profiles sp ON sp.profile_id = s.profile_id AND sp.name = 'Snap Lock 1.5" SS450'
WHERE s.active AND g.gauge IN (24, 26)
  AND NOT EXISTS (SELECT 1 FROM products x WHERE x.sku = n.sku || g.gauge);

-- Per sq ft of coil: today's SS450 price x 16 / 20.375, by gauge, for all five profiles.
INSERT INTO product_prices (product_id, unit_price, effective_from, source)
SELECT p.product_id, round(base.unit_price * 16 / 20.375, 4), current_date, 'Per sq ft of coil (Tyler 2026-12-01)'
FROM products p JOIN panel_profiles pp USING (profile_id)
JOIN LATERAL (SELECT cp.unit_price FROM products s JOIN panel_profiles sp USING (profile_id) JOIN v_current_prices cp USING (product_id)
              WHERE sp.name = 'Snap Lock 1.5" SS450' AND s.gauge_id = p.gauge_id AND s.active AND cp.unit_price IS NOT NULL
              ORDER BY s.product_id LIMIT 1) base ON true
WHERE pp.seam_type IS NOT NULL AND p.pricing_unit = 'sqft'
ON CONFLICT (product_id, effective_from) DO UPDATE SET unit_price = EXCLUDED.unit_price, source = EXCLUDED.source;

-- Clips. The 2" Mechanical Fixed Clip is the M2 clip.
UPDATE products SET name = '2" Mechanical Fixed Clip (M2) 24 ga (box of 300)', updated_at = now()
WHERE sku = 'ACC-CLIP-MF2-24' AND name NOT LIKE '%(M2)%';
UPDATE products SET name = '1.5" SnapLock 450 Clip (NT450) 24 ga, 2-hole (box of 800)', updated_at = now()
WHERE sku = 'ACC-CLIP-SL450-2H' AND name NOT LIKE '%(NT450)%';
UPDATE products SET name = '1.5" SnapLock 550 Clip (NT550) 20 ga (box of 500)', updated_at = now()
WHERE sku = 'ACC-CLIP-SL550-20' AND name NOT LIKE '%(NT550)%';

-- SS450: its clip becomes the NT450, and every 18" is the usual spacing now.
UPDATE screw_rules r SET product_id = (SELECT product_id FROM products WHERE sku = 'ACC-CLIP-SL450-2H')
FROM panel_profiles pp, products c
WHERE pp.profile_id = r.profile_id AND pp.name = 'Snap Lock 1.5" SS450' AND c.product_id = r.product_id AND c.sku = 'ACC-CLIP-15'
  AND EXISTS (SELECT 1 FROM products WHERE sku = 'ACC-CLIP-SL450-2H');
UPDATE screw_rules r SET is_default = (r.option_label = 'every 18"')
FROM panel_profiles pp WHERE pp.profile_id = r.profile_id AND pp.name = 'Snap Lock 1.5" SS450' AND r.option_label IS NOT NULL;

-- SS550: same as SS450 with the NT550 clip.
INSERT INTO screw_rules (profile_id, framing, product_id, basis, qty, spacing_in, color_match, is_default, sort_order, option_label, panel_system)
SELECT n.profile_id,
       r.framing, CASE WHEN c.sku = 'ACC-CLIP-SL450-2H' THEN (SELECT product_id FROM products WHERE sku = 'ACC-CLIP-SL550-20') ELSE r.product_id END,
       r.basis, r.qty, r.spacing_in, r.color_match, r.is_default, r.sort_order, r.option_label, r.panel_system
FROM screw_rules r JOIN panel_profiles pp ON pp.profile_id = r.profile_id AND pp.name = 'Snap Lock 1.5" SS450'
JOIN products c ON c.product_id = r.product_id
JOIN panel_profiles n ON n.name = 'Snap Lock 1.5" SS550'
WHERE NOT EXISTS (SELECT 1 FROM screw_rules x WHERE x.profile_id = n.profile_id);

-- SS200 and SS210: 1 M2 clip every 18" (usual) or every 2'.
INSERT INTO screw_rules (profile_id, framing, product_id, basis, qty, spacing_in, color_match, is_default, sort_order, option_label)
SELECT pp.profile_id, 'any', c.product_id, 'spacing', 1, o.spacing, false, o.usual, o.sort, o.label
FROM panel_profiles pp
CROSS JOIN (VALUES (18, true, 1, 'every 18"'), (24, false, 11, 'every 2''')) AS o (spacing, usual, sort, label)
JOIN products c ON c.sku = 'ACC-CLIP-MF2-24'
WHERE pp.seam_type = 'mechanical' AND NOT EXISTS (SELECT 1 FROM screw_rules x WHERE x.profile_id = pp.profile_id);
