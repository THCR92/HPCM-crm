-- Tyler, 2026-12-01:
-- 1. Mechanical seam (SS200, SS210): 2 panhead screws per M2 clip, so 1 clip + 2 screws every
--    18" (usual) or every 2'.
-- 2. Nail Flange FF100: 1 panhead every 6" of panel (usual), or 1 every 1' as the line choice.
INSERT INTO screw_rules (profile_id, framing, product_id, basis, qty, spacing_in, color_match, is_default, sort_order, option_label)
SELECT c.profile_id, c.framing, s.product_id, 'spacing', 2, c.spacing_in, s.color_match, c.is_default, c.sort_order + 1, c.option_label
FROM screw_rules c
JOIN panel_profiles pp ON pp.profile_id = c.profile_id AND pp.seam_type = 'mechanical'
JOIN products cp ON cp.product_id = c.product_id AND cp.sku = 'ACC-CLIP-MF2-24'
-- The panhead rule snap lock uses, for its product and color matching.
JOIN LATERAL (SELECT r.product_id, r.color_match FROM screw_rules r JOIN panel_profiles sp USING (profile_id)
              JOIN products p ON p.product_id = r.product_id
              WHERE sp.name = 'Snap Lock 1.5" SS450' AND p.sku = 'SCR-PANHEAD-1' LIMIT 1) s ON true
WHERE NOT EXISTS (SELECT 1 FROM screw_rules x WHERE x.profile_id = c.profile_id AND x.product_id = s.product_id);

UPDATE screw_rules r SET spacing_in = 6, option_label = 'every 6"', is_default = true
FROM panel_profiles pp
WHERE pp.profile_id = r.profile_id AND pp.name = 'Nail Flange 1" FF100' AND r.option_label IS NULL AND r.basis = 'spacing';
INSERT INTO screw_rules (profile_id, framing, product_id, basis, qty, spacing_in, color_match, is_default, sort_order, option_label)
SELECT r.profile_id, r.framing, r.product_id, 'spacing', r.qty, 12, r.color_match, false, r.sort_order + 10, 'every 1'''
FROM screw_rules r JOIN panel_profiles pp USING (profile_id)
WHERE pp.name = 'Nail Flange 1" FF100' AND r.option_label = 'every 6"'
  AND NOT EXISTS (SELECT 1 FROM screw_rules x WHERE x.profile_id = r.profile_id AND x.option_label = 'every 1''');
