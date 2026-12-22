-- Work centers by machine (Tyler 2026-12-22):
--   Tuff Rib, PBR and R Panel all run on the one in-house rollformer.
--   All standing seam profiles and Board & Batten run on the SSQ2 MultiPro, kept in a
--   trailer and mostly rollformed on site.
--   The gutter center is "Gutters & downspouts" (was Rainwater).
UPDATE work_centers SET name = 'SSQ2 MultiPro (standing seam, Board & Batten)', machine = 'SSQ2 MultiPro',
       notes = 'In a trailer; mostly rollformed on site' WHERE code = 'SS';
UPDATE work_centers SET code = 'PANEL', name = 'In-house rollformer (Tuff Rib, PBR, R panel)', machine = 'In-house rollformer', sort_order = 20
 WHERE code = 'PBR';
UPDATE work_centers SET code = 'GUT', name = 'Gutters & downspouts' WHERE code = 'RAIN';

-- Lines and work orders of the old Tuff Rib and Board & Batten centers move to their machine.
UPDATE work_center_routes SET work_center_id = (SELECT work_center_id FROM work_centers WHERE code = 'PANEL')
 WHERE work_center_id = (SELECT work_center_id FROM work_centers WHERE code = 'TR');
UPDATE work_center_routes SET work_center_id = (SELECT work_center_id FROM work_centers WHERE code = 'SS')
 WHERE work_center_id = (SELECT work_center_id FROM work_centers WHERE code = 'BB');
UPDATE work_orders SET work_center_id = (SELECT work_center_id FROM work_centers WHERE code = 'PANEL')
 WHERE work_center_id = (SELECT work_center_id FROM work_centers WHERE code = 'TR');
UPDATE work_orders SET work_center_id = (SELECT work_center_id FROM work_centers WHERE code = 'SS')
 WHERE work_center_id = (SELECT work_center_id FROM work_centers WHERE code = 'BB');
DELETE FROM work_centers WHERE code IN ('TR', 'BB');

-- An order that now has two open work orders on one machine: the lines go on the first,
-- and the other is cancelled (its runs keep pointing at it as history).
DO $$
DECLARE
    d record;
BEGIN
    FOR d IN
        SELECT w.work_order_id, keep.work_order_id AS keep_id
          FROM work_orders w
          JOIN LATERAL (SELECT k.work_order_id FROM work_orders k
                         WHERE k.order_id = w.order_id AND k.work_center_id = w.work_center_id
                           AND k.status IN ('planned', 'in_progress', 'on_hold', 'qc')
                         ORDER BY k.seq LIMIT 1) keep ON true
         WHERE w.status IN ('planned', 'in_progress', 'on_hold', 'qc') AND w.work_order_id <> keep.work_order_id
    LOOP
        UPDATE work_order_lines SET work_order_id = d.keep_id WHERE work_order_id = d.work_order_id;
        UPDATE work_orders SET status = 'cancelled' WHERE work_order_id = d.work_order_id;
        INSERT INTO work_order_events (work_order_id, action, detail, performed_by)
        VALUES (d.work_order_id, 'cancelled', 'Merged: these lines run on the same machine', 'CRM'),
               (d.keep_id, 'line_moved', 'Lines from a merged work order (same machine)', 'CRM');
    END LOOP;
END $$;
