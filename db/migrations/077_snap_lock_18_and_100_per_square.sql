-- Tyler, 2026-11-30:
-- 1. Snap Lock: a line choice of clips and screws every 2' (the usual, as before) or every
--    18" (1 clip + 2 panhead screws per spacing either way), like Board & Batten's choices.
-- 2. Tuff Rib and PBR/R panel screws: 100 per square instead of 90.
UPDATE screw_rules r SET option_label = 'every 2''', is_default = true
FROM panel_profiles pp
WHERE pp.profile_id = r.profile_id AND pp.name ILIKE 'snap lock%' AND r.basis = 'spacing'
  AND r.spacing_in = 24 AND r.option_label IS NULL;

INSERT INTO screw_rules (profile_id, framing, product_id, basis, qty, spacing_in, color_match, is_default, sort_order, option_label)
SELECT r.profile_id, r.framing, r.product_id, 'spacing', r.qty, 18, r.color_match, false, r.sort_order + 10, 'every 18"'
FROM screw_rules r JOIN panel_profiles pp USING (profile_id)
WHERE pp.name ILIKE 'snap lock%' AND r.option_label = 'every 2'''
  AND NOT EXISTS (SELECT 1 FROM screw_rules x WHERE x.profile_id = r.profile_id AND x.product_id = r.product_id
                  AND x.option_label = 'every 18"');

UPDATE screw_rules r SET qty = 100
FROM panel_profiles pp
WHERE pp.profile_id = r.profile_id AND r.basis = 'square' AND r.qty = 90
  AND (pp.name ILIKE 'tuff rib%' OR pp.name ILIKE 'pbr%');
