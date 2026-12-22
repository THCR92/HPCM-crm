-- Tyler, 2026-12-22: coil widths for the Coil needed table. Tuff Rib and R Panel run on
-- 41-5/8" coil, PBR on 43". The downspout machines take a strip of coil: 2"x3" 10-1/2",
-- 3"x4" 13-3/4" (products.coil_width_in: the coil a piece takes, for coil footage only;
-- it doesn't change prices or the width box).
UPDATE panel_profiles SET coil_width_in = 41.625 WHERE name IN ('Tuff Rib', 'R Panel');
UPDATE panel_profiles SET coil_width_in = 43 WHERE name = 'PBR Panel';
ALTER TABLE products ADD COLUMN IF NOT EXISTS coil_width_in numeric(7,3);
UPDATE products SET coil_width_in = 10.5 WHERE sku = 'DS-2X3';
UPDATE products SET coil_width_in = 13.75 WHERE sku = 'DS-3X4';
