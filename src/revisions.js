// Order revisions (Tyler 2026-12-22). When a quote becomes an order, the CRM keeps a frozen
// copy of everything on it: lines and specs, drawings (with a fingerprint of each file),
// prices and totals, delivery, and who authorized it. That's Rev 1. Each approved change
// order makes the next revision. Revisions can't be edited or deleted (database trigger).
const { query, tx } = require('./db');

// Order fields kept in a revision, with how they read in a change list.
const ORDER_FIELDS = {
  customer_id: 'Customer', job_name: 'Job name', po_number: 'Project / PO #', sales_rep: 'Sales rep',
  job_address_text: 'Job address', contact_phone: 'Phone', contact_email: 'Email', fulfillment: 'Pickup / delivery',
  need_by: 'Need by', auto_screws: 'Figure screws', framing: 'Framing', screw_length: 'Screw length',
  trim_screws_for: 'Trim screws for', closures: 'Closures', closure_qty: 'Closure counts',
  delivery_charge: 'Delivery charge', setup_charge: 'Machine setup', discount_amount: 'Discount', discount_pct: 'Discount %',
  deposit_amount: 'Deposit received', tax_rate: 'Sales tax %', tax_exempt: 'Tax exempt',
  customer_memo: 'Note to customer', internal_notes: 'Shop notes', customer_login_id: "Who it's for",
  completed_by: 'Completed by', inspected_by: 'Inspected by',
};
// Small edits that don't need a change order (decisions 2026-12-22). A later Need by date is
// one too; an earlier one isn't.
const LIGHT = new Set(['job_name', 'po_number', 'sales_rep', 'contact_phone', 'contact_email', 'customer_memo', 'internal_notes',
  'customer_login_id', 'completed_by', 'inspected_by']);
// deposit_amount is no longer edited on the form (finding 13): it's recorded on the order page.
// Money fields: shown only to people who see prices.
const MONEY = new Set(['delivery_charge', 'setup_charge', 'discount_amount', 'discount_pct', 'deposit_amount', 'tax_rate']);

const LINE_FIELDS = {
  product: 'Item', color: 'Color', pieces: 'Qty', length: 'Length', width: 'Width', pitch: 'Pitch', dims: 'Size',
  rib: 'Rib', description: 'Description', unit_price: 'Price',
};

// Everything about an order right now, as one object. `db` may be a transaction.
async function snapshot(db, orderId) {
  const { rows: [o] } = await db.query(`
    SELECT o.*, c.display_name AS customer_name, t.lines_subtotal, t.pre_tax_total, t.tax_amount, t.grand_total,
           t.tax_exempt AS tax_exempt_effective
    FROM orders o JOIN customers c USING (customer_id) JOIN v_order_totals t USING (order_id) WHERE o.order_id = $1`, [orderId]);
  if (!o) return null;
  const { rows: sections } = await db.query(`SELECT section_id, area, label, sort_order, is_auto FROM order_sections
    WHERE order_id = $1 ORDER BY sort_order, section_id`, [orderId]);
  const { rows: lines } = await db.query(`
    SELECT oi.order_item_id, oi.section_id, oi.line_no, oi.product_id, p.name AS product, p.sku, g.gauge,
           oi.color_id, col.name || CASE WHEN col.finish <> 'smooth' THEN ' (' || col.finish_label || ')' ELSE '' END
             || COALESCE(', ' || col.supplier_name, '') AS color,
           oi.pieces, oi.length_in, fn_format_length(oi.length_in) AS length, oi.width_in, oi.pitch, oi.dims, oi.rib,
           oi.description, oi.screw_option, oi.is_added, oi.unit_price, oi.pricing_unit::text AS pricing_unit,
           oi.billable_qty, oi.line_total, COALESCE(s.is_auto, false) AS is_auto
    FROM order_items oi JOIN products p USING (product_id) LEFT JOIN gauges g ON g.gauge_id = p.gauge_id
    LEFT JOIN v_colors col ON col.color_id = oi.color_id LEFT JOIN order_sections s ON s.section_id = oi.section_id
    WHERE oi.order_id = $1 ORDER BY oi.line_no`, [orderId]);
  const { rows: attachments } = await db.query(`
    SELECT attachment_id, order_item_id, filename, content_type, byte_size, sha256, note, uploaded_by, from_customer
    FROM order_attachments WHERE order_id = $1 AND NOT is_proof AND NOT pending AND retired_at IS NULL
    ORDER BY attachment_id`, [orderId]);
  const order = Object.fromEntries(Object.keys(ORDER_FIELDS).map((k) => [k, o[k] ?? null]));
  Object.assign(order, {
    order_number: o.order_number, customer_name: o.customer_name, status: o.status, ordered_on: o.ordered_on,
    need_by: o.need_by ? String(o.need_by).slice(0, 10) : null,
    // Tax exempt as it applies (the order's own setting, else the customer's), so an edit form
    // that fills in the customer's setting isn't a change.
    tax_exempt: Boolean(o.tax_exempt_effective),
  });
  const sectionName = (id) => {
    const s = sections.find((x) => x.section_id === id);
    if (!s) return '';
    return s.is_auto ? (s.label || 'Screws') : `${{ roof: 'Roof', wall: 'Wall', trim: 'Trim', other: 'Other' }[s.area] || s.area}${s.label ? `: ${s.label}` : ''}`;
  };
  for (const l of lines) l.section = sectionName(l.section_id);
  return {
    taken_at: new Date().toISOString(),
    order,
    totals: { lines_subtotal: o.lines_subtotal, pre_tax_total: o.pre_tax_total, tax_amount: o.tax_amount, grand_total: o.grand_total },
    sections,
    lines,
    attachments,
    // The customer's original authorization stays with every revision.
    authorization: {
      customer_decision: o.customer_decision, customer_decided_by: o.customer_decided_by, customer_decided_at: o.customer_decided_at,
      customer_decision_note: o.customer_decision_note, placed_in_portal: o.placed_in_portal, approved_by: o.approved_by,
      ordered_on: o.ordered_on, hpcm_confirmed_by: o.hpcm_confirmed_by,
    },
  };
}

// ---- comparing two snapshots ---------------------------------------------------------------
const str = (v) => (v === null || v === undefined || v === '' ? '' : String(v));
const money = (v) => (v === null || v === undefined || v === '' ? '' : `$${Number(v).toFixed(2)}`);
const RIBS = { flat: 'Flat', bead: 'Bead rib', striation: 'Striations' };
function lineValue(l, f) {
  if (!l) return '';
  if (f === 'unit_price') return money(l.unit_price);
  if (f === 'width') return l.width_in ? `${Number(l.width_in)}"` : '';
  if (f === 'rib') return RIBS[l.rib] || str(l.rib);
  if (f === 'pieces') return str(l.pieces !== null && l.pieces !== undefined ? Number(l.pieces) : '');
  return str(l[f]);
}
const lineLabel = (l) => `Line ${l.line_no}: ${Number(l.pieces)}${l.length ? ` × ${l.length}` : ''} ${l.product}${l.color ? `, ${l.color}` : ''}`;
const sameKey = (l) => [l.is_auto, l.product_id, l.color_id, Number(l.pieces), l.length_in, l.width_in, Number(l.unit_price),
  l.description || '', l.pitch || '', l.dims || '', l.rib || ''].join('|');

function orderValue(o, k) {
  const v = o[k];
  // No charge and a $0 charge are the same.
  if (MONEY.has(k) && k !== 'discount_pct' && k !== 'tax_rate') return money(v ?? 0);
  if (k === 'tax_rate') return str(v === null || v === undefined ? '' : Number(v));
  if (k === 'closure_qty') return v ? JSON.stringify(v) : '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return str(v);
}

// What changed from `a` to `b`: a list of { action, field, field_label, previous, revised,
// order_item_id, line_label, spec, money, light } plus a summary.
function diff(a, b) {
  const changes = [];
  // Order fields.
  for (const [k, label] of Object.entries(ORDER_FIELDS)) {
    const pv = orderValue(a.order, k);
    const rv = orderValue(b.order, k);
    if (pv === rv) continue;
    let light = LIGHT.has(k);
    if (k === 'need_by') light = Boolean(a.order.need_by && b.order.need_by && b.order.need_by >= a.order.need_by);
    changes.push({
      action: 'order', field: k, field_label: label,
      previous: k === 'customer_id' ? a.order.customer_name : pv, revised: k === 'customer_id' ? b.order.customer_name : rv,
      light, money: MONEY.has(k), spec: false, need_by_earlier: k === 'need_by' && !light,
    });
  }
  // Lines: the same line id, else an identical line (figured screws get new ids each save).
  const before = [...a.lines];
  const after = [...b.lines];
  const pairs = [];
  for (const l of [...after]) {
    const i = before.findIndex((x) => x.order_item_id === l.order_item_id);
    if (i >= 0) { pairs.push([before[i], l]); before.splice(i, 1); after.splice(after.indexOf(l), 1); }
  }
  for (const l of [...after]) {
    const i = before.findIndex((x) => sameKey(x) === sameKey(l));
    if (i >= 0) { before.splice(i, 1); after.splice(after.indexOf(l), 1); }
  }
  // Figured lines (screws, closures) of the same item and color whose count changed.
  for (const l of [...after]) {
    if (!l.is_auto) continue;
    const i = before.findIndex((x) => x.is_auto && x.product_id === l.product_id && x.color_id === l.color_id);
    if (i >= 0) { pairs.push([before[i], l]); before.splice(i, 1); after.splice(after.indexOf(l), 1); }
  }
  for (const [p, n] of pairs) {
    for (const [f, label] of Object.entries(LINE_FIELDS)) {
      const pv = lineValue(p, f);
      const rv = lineValue(n, f);
      if (pv === rv) continue;
      changes.push({
        action: 'change', field: f, field_label: label, previous: pv, revised: rv, order_item_id: p.order_item_id,
        line_label: lineLabel(p), spec: f !== 'unit_price', money: f === 'unit_price', light: false, auto: Boolean(p.is_auto && n.is_auto),
      });
    }
  }
  for (const p of before) {
    changes.push({ action: 'remove', field: null, field_label: 'Line removed', previous: lineLabel(p), revised: '',
      order_item_id: p.order_item_id, line_label: lineLabel(p), spec: true, money: false, light: false, auto: Boolean(p.is_auto) });
  }
  for (const n of after) {
    changes.push({ action: 'add', field: null, field_label: 'Line added', previous: '', revised: lineLabel(n).replace(/^Line \d+: /, ''),
      order_item_id: null, line_label: `New: ${lineLabel(n).replace(/^Line \d+: /, '')}`, spec: true, money: false, light: false, auto: Boolean(n.is_auto) });
  }
  // Drawings (by file fingerprint).
  const has = (list, x) => list.some((y) => y.attachment_id === x.attachment_id || (y.sha256 && y.sha256 === x.sha256 && y.order_item_id === x.order_item_id));
  for (const x of a.attachments || []) {
    if (!has(b.attachments || [], x)) {
      changes.push({ action: 'drawing', field: 'retire', field_label: 'Drawing removed', previous: x.filename, revised: '',
        order_item_id: x.order_item_id, spec: true, money: false, light: false });
    }
  }
  for (const x of b.attachments || []) {
    if (!has(a.attachments || [], x)) {
      changes.push({ action: 'drawing', field: 'add', field_label: 'Drawing added', previous: '', revised: x.filename,
        order_item_id: x.order_item_id, spec: true, money: false, light: false });
    }
  }
  const totalBefore = Number(a.totals.grand_total);
  const totalAfter = Number(b.totals.grand_total);
  const material = changes.filter((c) => !c.light);
  return {
    changes,
    material: material.length > 0,
    spec: changes.some((c) => c.spec),
    needByEarlier: changes.some((c) => c.need_by_earlier),
    totalBefore,
    totalAfter,
    totalUp: totalAfter > totalBefore + 0.004,
  };
}

// ---- making revisions ---------------------------------------------------------------------
// Adds the next revision of an order from how it is now. `db` should be a transaction.
async function createRevision(db, orderId, { kind, by, method = null, note = null, authorizedBy = null, authorizedAt = null, changeOrderId = null }) {
  const snap = await snapshot(db, orderId);
  const { rows: [r] } = await db.query(`
    INSERT INTO order_revisions (order_id, rev_no, kind, snapshot, grand_total, authorized_by, authorization_method,
      authorization_note, authorized_at, change_order_id, created_by)
    SELECT $1, COALESCE(max(rev_no), 0) + 1, $2, $3, $4, $5, $6, $7, $8, $9, $10 FROM order_revisions WHERE order_id = $1
    RETURNING rev_no`,
  [orderId, kind, snap, snap.totals.grand_total, authorizedBy, method, note, authorizedAt, changeOrderId, by]);
  await db.query('UPDATE orders SET current_rev = $2 WHERE order_id = $1', [orderId, r.rev_no]);
  return r.rev_no;
}

// Rev 1 when a quote becomes an order: who authorized it, and how.
async function approvalRevision(db, orderId, by) {
  const { rows: [o] } = await db.query(`SELECT current_rev, placed_in_portal, approved_by, customer_decision, customer_decided_by,
      customer_decided_at, customer_decision_note FROM orders WHERE order_id = $1`, [orderId]);
  if (!o || o.current_rev) return o ? o.current_rev : null;
  const portal = o.placed_in_portal;
  return createRevision(db, orderId, {
    kind: 'approval', by,
    method: portal ? 'Placed in the customer portal' : 'Ordered by the office',
    authorizedBy: portal ? o.approved_by : (o.customer_decision === 'approved' ? o.customer_decided_by : o.approved_by),
    authorizedAt: portal ? new Date() : (o.customer_decision === 'approved' ? o.customer_decided_at : new Date()),
    note: o.customer_decision_note || null,
  });
}

// Orders that were ordered before revisions existed get one from how they are now, marked as
// such (it isn't the copy from the day they were approved).
const NEEDS_REV = "status NOT IN ('quote') AND current_rev IS NULL AND (status <> 'cancelled' OR ordered_on IS NOT NULL)";
async function ensureRevision(orderId) {
  const { rows: [o] } = await query(`SELECT order_id FROM orders WHERE order_id = $1 AND ${NEEDS_REV}`, [orderId]);
  if (!o) return null;
  return tx(async (db) => {
    const { rows: [cur] } = await db.query('SELECT current_rev, approved_by, ordered_on FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
    if (cur.current_rev) return cur.current_rev;
    return createRevision(db, orderId, {
      kind: 'backfill', by: 'CRM', method: 'Recorded when revisions started (2026-12-22)', authorizedBy: cur.approved_by,
      note: 'How the order was on the day revisions started, not the copy from the day it was approved.',
    });
  });
}
async function backfillAll() {
  const { rows } = await query(`SELECT order_id FROM orders WHERE ${NEEDS_REV} ORDER BY order_id`);
  let n = 0;
  for (const { order_id: id } of rows) {
    try {
      if (await ensureRevision(id)) n += 1;
    } catch (err) {
      console.error(`Revision for order ${id} failed:`, err.message);
    }
  }
  if (n) console.log(`Recorded Rev 1 for ${n} orders.`);
  return n;
}

async function list(orderId) {
  const { rows } = await query(`SELECT revision_id, rev_no, kind, grand_total, authorized_by, authorization_method, authorization_note,
      authorized_at, change_order_id, created_by, created_at FROM order_revisions WHERE order_id = $1 ORDER BY rev_no`, [orderId]);
  return rows;
}
async function get(orderId, revNo) {
  const { rows: [r] } = await query('SELECT * FROM order_revisions WHERE order_id = $1 AND rev_no = $2', [orderId, revNo]);
  return r || null;
}

module.exports = {
  ORDER_FIELDS, LIGHT, MONEY, snapshot, diff, createRevision, approvalRevision, ensureRevision, backfillAll, list, get, lineLabel,
};
