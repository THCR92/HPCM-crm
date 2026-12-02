-- Tyler, 2026-12-02: Board & Batten (New Tech BB7-750P, one profile, 24 and 26 ga) can have the
-- same Flat / Bead rib / Striations finish as standing seam, and gets its drawing in the panel
-- picker. It is a wall panel only.
ALTER TABLE panel_profiles ADD COLUMN IF NOT EXISTS has_rib boolean NOT NULL DEFAULT false;
UPDATE panel_profiles SET has_rib = true WHERE seam_type IS NOT NULL;
UPDATE panel_profiles
SET has_rib = true, name = 'Board & Batten BB750', picture = '/profiles/bb750.png',
    blurb = 'Wall panel only. 2" wide x 3/4" batten, 10" to 24" coverage.'
WHERE name = 'Board & Batten';
