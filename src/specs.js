// Manufacturing specifications a line needs before it can be ordered or made (finding 18).
// One list used by the staff status box, the customer portal, change-order approval and work
// order start, so a spec can't be skipped through one door and enforced at another.
//   pitch:   trim bent to the roof pitch (products.needs_pitch)
//   rib:     standing seam finish between the seams (panel_profiles.has_rib)
//   dims:    made-to-fit items need their size and a drawing (products.needs_dims)
//   drawing: items made from a drawing (products.needs_drawing)
// A drawing counts when it is on the line, not a proof photo, not waiting on a change order and
// not retired.

const DRAWING = `EXISTS (SELECT 1 FROM order_attachments a WHERE a.order_item_id = oi.order_item_id
  AND NOT a.is_proof AND NOT COALESCE(a.pending, false) AND a.retired_at IS NULL)`;

// Lines of an order (or of one work order) missing a spec. Returns rows
// { order_item_id, line_no, name, pitch, rib, dims, drawing } with true for each missing part.
async function missing(db, { orderId = null, workOrderId = null }) {
  const { rows } = await db.query(`
    SELECT oi.order_item_id, oi.line_no, p.name,
           (p.needs_pitch > 0 AND oi.pitch IS NULL) AS pitch,
           (COALESCE(pp.has_rib, false) AND oi.rib IS NULL) AS rib,
           (p.needs_dims AND (oi.dims IS NULL OR NOT ${DRAWING})) AS dims,
           (p.needs_drawing AND NOT ${DRAWING}) AS drawing
    FROM order_items oi JOIN products p USING (product_id) LEFT JOIN panel_profiles pp ON pp.profile_id = p.profile_id
    WHERE ${workOrderId ? 'oi.order_item_id IN (SELECT order_item_id FROM work_order_lines WHERE work_order_id = $1)' : 'oi.order_id = $1'}
      AND ((p.needs_pitch > 0 AND oi.pitch IS NULL) OR (COALESCE(pp.has_rib, false) AND oi.rib IS NULL)
        OR (p.needs_dims AND (oi.dims IS NULL OR NOT ${DRAWING})) OR (p.needs_drawing AND NOT ${DRAWING}))
    ORDER BY oi.line_no`, [workOrderId || orderId]);
  return rows;
}

const names = (rows, k) => [...new Set(rows.filter((r) => r[k]).map((r) => r.name))].sort().join(', ');

// One plain sentence for the first kind missing; `fix` says how (e.g. '(edit the quote) before approving').
function message(rows, fix = 'before it can be made') {
  if (!rows.length) return null;
  if (rows.some((r) => r.pitch)) return `Enter the roof pitch on ${names(rows, 'pitch')} ${fix}.`;
  if (rows.some((r) => r.rib)) return `Pick Flat, Bead rib or Striations on ${names(rows, 'rib')} ${fix}.`;
  if (rows.some((r) => r.dims)) return `${names(rows, 'dims')} needs its size (top and side height) and a drawing uploaded to its line ${fix}.`;
  return `Upload a drawing to the ${names(rows, 'drawing')} line ${fix}.`;
}

module.exports = { missing, message };
