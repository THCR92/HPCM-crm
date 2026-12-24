// Purchasing and receiving (Tyler 2026-12-23, Priority 6).
//
// A purchase order goes Draft -> (Awaiting approval) -> Approved -> Sent -> Supplier acknowledged
// -> In transit -> Partially received -> Received -> Closed, or Cancelled. Nothing is ever sent to
// a supplier by itself: a person presses Send (email, after confirming) or records that they sent it.
//
// Coil on a PO becomes "coil on the way" (coil_incoming) when the PO is approved, so the existing
// reservations can promise it to customer orders, clearly as depending on it arriving. Receiving
// turns it into real coils (or quarantine), and the orders re-reserve from what actually came.
//
// Landed cost: the supplier's price plus freight, fuel, slitting, handling and other charges, less
// credits, shared over the lines by value, weight, footage or quantity. The supplier's price is
// kept separately. A cost that changes after receipt is recorded as an adjustment: coil costs
// change from then on; production already logged and orders' cost snapshots are left as they were.
const Reservations = require('./reservations');

class PurchasingError extends Error {}

const STATUS_LABEL = {
  draft: 'Draft', awaiting_approval: 'Awaiting approval', approved: 'Approved', sent: 'Sent', acknowledged: 'Supplier acknowledged',
  partial: 'Partially received', in_transit: 'In transit', received: 'Received', closed: 'Closed', cancelled: 'Cancelled',
};
const KIND_LABEL = {
  coil: 'Master coil', slit_coil: 'Slit coil', flat_sheet: 'Flat sheets', supply: 'Supplies and fasteners', packaging: 'Packaging',
  component: 'Finished components', other: 'Other',
};
const UOM_LABEL = { lf: 'LF', lb: 'lb', cwt: 'cwt', ea: 'each', sheet: 'sheets', coil: 'coils', box: 'boxes', bag: 'bags', roll: 'rolls' };
const CHARGE_LABEL = { freight: 'Freight', fuel: 'Fuel surcharge', slitting: 'Slitting', handling: 'Handling', other: 'Other charge', credit: 'Supplier credit' };
const ALLOC_LABEL = { value: 'by material value', weight: 'by weight', lf: 'by footage', qty: 'by quantity' };
const COIL_KINDS = ['coil', 'slit_coil'];
const STOCK_KINDS = ['supply', 'packaging', 'component'];
const OPEN = ['approved', 'sent', 'acknowledged', 'in_transit', 'partial'];   // can be received
const EDITABLE = ['draft', 'awaiting_approval'];
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const r4 = (n) => Math.round(Number(n) * 10000) / 10000;
const nOrNull = (v) => (v === undefined || v === null || String(v).trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const text = (v, n = 300) => (String(v ?? '').trim().slice(0, n) || null);

async function settings(db) {
  const { rows } = await db.query(`SELECT key, value FROM app_settings WHERE key IN ('po_approval_over', 'po_ship_to',
    'purchasing_usage_days', 'slow_moving_days', 'dead_stock_days', 'qbo_purchasing_sync')`);
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    approvalOver: s.po_approval_over === '' ? null : Number(s.po_approval_over ?? 5000),
    shipTo: s.po_ship_to || '',
    usageDays: [30, 60, 90, 365].includes(Number(s.purchasing_usage_days)) ? Number(s.purchasing_usage_days) : 90,
    slowDays: Number(s.slow_moving_days) || 90,
    deadDays: Number(s.dead_stock_days) || 365,
    qboSync: s.qbo_purchasing_sync === 'on',
  };
}

async function event(db, poId, action, detail, who, amount = null) {
  await db.query('INSERT INTO purchase_order_events (po_id, action, detail, amount, performed_by) VALUES ($1, $2, $3, $4, $5)',
    [poId, action, detail || null, amount, who || null]);
}

async function load(db, poId, lock = false) {
  const { rows: [po] } = await db.query(`SELECT po.*, s.name AS supplier_name FROM purchase_orders po JOIN suppliers s USING (supplier_id)
    WHERE po.po_id = $1 ${lock ? 'FOR UPDATE OF po' : ''}`, [poId]);
  if (!po) throw new PurchasingError('Purchase order not found.');
  return po;
}

async function lines(db, poId) {
  const { rows } = await db.query(`SELECT l.*, col.label AS color_label, g.gauge, p.name AS product_name, o.order_number AS for_order_number
    FROM purchase_order_lines l LEFT JOIN v_colors col ON col.color_id = l.color_id LEFT JOIN gauges g ON g.gauge_id = l.gauge_id
    LEFT JOIN products p ON p.product_id = l.product_id LEFT JOIN orders o ON o.order_id = l.for_order_id
    WHERE l.po_id = $1 ORDER BY l.line_no`, [poId]);
  return rows;
}

async function charges(db, poId) {
  const { rows } = await db.query('SELECT * FROM purchase_order_charges WHERE po_id = $1 ORDER BY charge_id', [poId]);
  return rows;
}

// Footage a line stands for: its estimate, or its quantity when it's bought by the foot.
const lineLf = (l) => (nOrNull(l.est_lf) ?? (l.uom === 'lf' ? Number(l.qty) : null));
const lineWeight = (l) => (nOrNull(l.est_weight_lb) ?? (l.uom === 'lb' ? Number(l.qty) : l.uom === 'cwt' ? Number(l.qty) * 100 : null));

// Shares the charges over the lines. Returns each line's material cost, share of charges and
// landed cost, per unit, per foot, per pound and per square foot where they're known.
function allocate(ls, cs, method = 'value') {
  const chargeTotal = r2(cs.reduce((a, c) => a + Number(c.amount), 0));
  const basisOf = {
    value: (l) => Number(l.qty) * Number(l.unit_cost), weight: lineWeight, lf: lineLf, qty: (l) => Number(l.qty),
  };
  let used = method;
  let basis = ls.map(basisOf[method] || basisOf.value);
  if (basis.some((b) => b === null || !(b >= 0)) || basis.reduce((a, b) => a + b, 0) <= 0) {
    used = 'value';
    basis = ls.map(basisOf.value);
    if (basis.reduce((a, b) => a + b, 0) <= 0) { used = 'qty'; basis = ls.map(basisOf.qty); }
  }
  const sum = basis.reduce((a, b) => a + b, 0);
  let given = 0;
  const out = ls.map((l, i) => {
    const material = r2(Number(l.qty) * Number(l.unit_cost));
    // The last line takes the rounding so the shares add up to the charges exactly.
    const share = i === ls.length - 1 ? r2(chargeTotal - given) : r2(sum > 0 ? (chargeTotal * basis[i]) / sum : 0);
    given = r2(given + share);
    const landed = r2(material + share);
    const lf = lineLf(l);
    const lb = lineWeight(l);
    const width = nOrNull(l.width_in);
    return {
      po_line_id: l.po_line_id, material, share, landed,
      unit: r4(landed / Number(l.qty)), exact: landed / Number(l.qty), supplier_unit: r4(Number(l.unit_cost)),
      per_lf: lf ? r4(landed / lf) : null, per_lb: lb ? r4(landed / lb) : null,
      per_sqft: lf && width ? r4(landed / (lf * (width / 12))) : null,
      supplier_per_lf: lf ? r4(material / lf) : null,
    };
  });
  const material = r2(out.reduce((a, x) => a + x.material, 0));
  return { lines: out, byId: new Map(out.map((x) => [x.po_line_id, x])), material, charges: chargeTotal, total: r2(material + chargeTotal),
    method: used, asked: method, fellBack: used !== method };
}

async function costing(db, po) {
  return allocate(await lines(db, po.po_id), await charges(db, po.po_id), po.alloc_method);
}

// ---- making and editing ------------------------------------------------------------------
async function create(db, { supplierId, who, expectedOn = null, lines: add = [] }) {
  const { rows: [s] } = await db.query('SELECT supplier_id, freight_terms, payment_terms, active FROM suppliers WHERE supplier_id = $1', [supplierId]);
  if (!s) throw new PurchasingError('Pick a supplier.');
  const st = await settings(db);
  const { rows: [po] } = await db.query(`INSERT INTO purchase_orders (supplier_id, ship_to, freight_terms, payment_terms, expected_on, created_by)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING po_id, po_number`, [supplierId, st.shipTo, s.freight_terms, s.payment_terms, expectedOn, who]);
  await event(db, po.po_id, 'created', null, who);
  for (const l of add) await addLine(db, po.po_id, l, who);
  return po;
}

function cleanLine(b) {
  const kind = KIND_LABEL[b.kind] ? b.kind : 'other';
  const qty = nOrNull(b.qty);
  if (!(qty > 0)) throw new PurchasingError('Enter how many.');
  const uom = UOM_LABEL[b.uom] ? b.uom : (COIL_KINDS.includes(kind) ? 'lf' : 'ea');
  const unit = nOrNull(b.unit_cost) ?? 0;
  if (unit < 0) throw new PurchasingError('The unit cost can\'t be negative.');
  const l = {
    kind, qty, uom, unit_cost: unit,
    supplier_item_id: nOrNull(b.supplier_item_id), product_id: nOrNull(b.product_id), color_id: nOrNull(b.color_id), gauge_id: nOrNull(b.gauge_id),
    width_in: nOrNull(b.width_in), length_in: nOrNull(b.length_in), substrate: text(b.substrate, 60),
    description: text(b.description, 300), supplier_code: text(b.supplier_code, 100),
    est_weight_lb: nOrNull(b.est_weight_lb), est_lf: nOrNull(b.est_lf), for_order_id: nOrNull(b.for_order_id),
    expected_on: /^\d{4}-\d{2}-\d{2}$/.test(String(b.expected_on || '')) ? b.expected_on : null, note: text(b.note, 300),
  };
  if (COIL_KINDS.includes(kind)) {
    if (!l.color_id || !l.gauge_id || !(l.width_in > 0)) throw new PurchasingError('Coil needs its color, gauge and width.');
    if (!lineLf(l)) throw new PurchasingError('Coil needs its footage (estimated LF), so orders can count on it.');
  }
  if (kind === 'flat_sheet' && (!l.color_id || !l.gauge_id || !(l.width_in > 0) || !(l.length_in > 0))) {
    throw new PurchasingError('Flat sheets need their color, gauge, width and length.');
  }
  if (STOCK_KINDS.includes(kind) && l.uom === 'lb') throw new PurchasingError('Supplies are counted, not weighed: use each, box, bag or roll.');
  return l;
}

// A stocked supply is received into stock in the unit it's counted in (each, bag, roll), so the
// PO line has to use that unit: 3 boxes can't be added to a count kept in bags.
async function stockUnit(db, l) {
  if (!STOCK_KINDS.includes(l.kind) || !l.product_id) return;
  const { rows: [p] } = await db.query('SELECT name, pricing_unit, track_stock FROM products WHERE product_id = $1', [l.product_id]);
  if (!p || !p.track_stock) return;
  const want = { each: 'ea', bag: 'bag', roll: 'roll' }[p.pricing_unit];
  if (want && l.uom !== want) throw new PurchasingError(`${p.name} is counted in stock by the ${p.pricing_unit === 'each' ? 'piece (each)' : p.pricing_unit}, so order it in ${UOM_LABEL[want]}.`);
}

async function describe(db, l) {
  if (l.description) return l.description;
  const { rows: [d] } = await db.query(`SELECT (SELECT label FROM v_colors WHERE color_id = $1) AS color, (SELECT gauge FROM gauges WHERE gauge_id = $2) AS gauge,
    (SELECT name FROM products WHERE product_id = $3) AS product`, [l.color_id, l.gauge_id, l.product_id]);
  const size = l.width_in ? `${Number(l.width_in)}"${l.length_in ? ` x ${Number(l.length_in)}"` : ''}` : '';
  const out = [d.product, d.gauge ? `${d.gauge} ga` : null, size || null, d.color, l.substrate].filter(Boolean).join(' · ');
  if (!out) throw new PurchasingError('Describe the item.');
  return `${KIND_LABEL[l.kind]}: ${out}`;
}

async function editable(db, poId) {
  const po = await load(db, poId, true);
  if (!EDITABLE.includes(po.status)) throw new PurchasingError(`It's ${STATUS_LABEL[po.status].toLowerCase()}: lines can only change on a draft. Cancel it and write a new one, or add the rest to another PO.`);
  // A change to a PO waiting for approval sends it back to draft: the approver sees the new one.
  if (po.status === 'awaiting_approval') await db.query("UPDATE purchase_orders SET status = 'draft' WHERE po_id = $1", [poId]);
  return po;
}

async function addLine(db, poId, b, who) {
  await editable(db, poId);
  const l = cleanLine(b);
  // From a supplier item: its code, description and price fill in what wasn't typed.
  if (l.supplier_item_id) {
    const { rows: [si] } = await db.query('SELECT * FROM supplier_items WHERE supplier_item_id = $1', [l.supplier_item_id]);
    if (si) {
      for (const k of ['product_id', 'color_id', 'gauge_id', 'width_in', 'length_in', 'substrate', 'supplier_code']) if (l[k] === null) l[k] = si[k];
      if (!l.description) l.description = si.description;
      if (!(l.unit_cost > 0) && si.unit_cost !== null) l.unit_cost = Number(si.unit_cost);
    }
  }
  await stockUnit(db, l);
  l.description = await describe(db, l);
  const { rows: [r] } = await db.query(`INSERT INTO purchase_order_lines (po_id, line_no, kind, supplier_item_id, product_id, color_id, gauge_id, width_in,
      length_in, substrate, description, supplier_code, qty, uom, est_weight_lb, est_lf, unit_cost, for_order_id, expected_on, note)
    VALUES ($1, COALESCE((SELECT max(line_no) FROM purchase_order_lines WHERE po_id = $1), 0) + 1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
      $12, $13, $14, $15, $16, $17, $18, $19) RETURNING po_line_id, line_no`,
  [poId, l.kind, l.supplier_item_id, l.product_id, l.color_id, l.gauge_id, l.width_in, l.length_in, l.substrate, l.description, l.supplier_code,
    l.qty, l.uom, l.est_weight_lb, l.est_lf, l.unit_cost, l.for_order_id, l.expected_on, l.note]);
  await event(db, poId, 'line_added', `Line ${r.line_no}: ${l.qty} ${UOM_LABEL[l.uom]} ${l.description}`, who);
  return r;
}

async function updateLine(db, poId, lineId, b, who) {
  await editable(db, poId);
  const l = cleanLine(b);
  await stockUnit(db, l);
  l.description = await describe(db, l);
  const { rowCount } = await db.query(`UPDATE purchase_order_lines SET kind = $3, product_id = $4, color_id = $5, gauge_id = $6, width_in = $7,
      length_in = $8, substrate = $9, description = $10, supplier_code = $11, qty = $12, uom = $13, est_weight_lb = $14, est_lf = $15,
      unit_cost = $16, for_order_id = $17, expected_on = $18, note = $19
    WHERE po_line_id = $1 AND po_id = $2`,
  [lineId, poId, l.kind, l.product_id, l.color_id, l.gauge_id, l.width_in, l.length_in, l.substrate, l.description, l.supplier_code,
    l.qty, l.uom, l.est_weight_lb, l.est_lf, l.unit_cost, l.for_order_id, l.expected_on, l.note]);
  if (!rowCount) throw new PurchasingError('That line isn\'t on this PO.');
  await event(db, poId, 'line_changed', l.description, who);
}

async function removeLine(db, poId, lineId, who) {
  await editable(db, poId);
  const { rows: [l] } = await db.query('DELETE FROM purchase_order_lines WHERE po_line_id = $1 AND po_id = $2 RETURNING line_no, description', [lineId, poId]);
  if (!l) throw new PurchasingError('That line isn\'t on this PO.');
  await event(db, poId, 'line_removed', `Line ${l.line_no}: ${l.description}`, who);
}

async function saveHeader(db, poId, b, who) {
  const po = await load(db, poId, true);
  if (['closed', 'cancelled'].includes(po.status)) throw new PurchasingError('This PO is closed.');
  const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
  const method = ALLOC_LABEL[b.alloc_method] ? b.alloc_method : po.alloc_method;
  await db.query(`UPDATE purchase_orders SET ship_to = $2, freight_terms = $3, payment_terms = $4, supplier_ref = $5, expected_ship_on = $6,
      expected_on = $7, notes = $8, internal_notes = $9, alloc_method = $10, updated_at = now() WHERE po_id = $1`,
  [poId, text(b.ship_to, 500), text(b.freight_terms, 200), text(b.payment_terms, 200), text(b.supplier_ref, 100), date(b.expected_ship_on),
    date(b.expected_on), text(b.notes, 2000), text(b.internal_notes, 2000), method]);
  if (String(po.expected_on || '') !== String(date(b.expected_on) || '') && po.expected_on !== null) {
    const was = po.expected_on instanceof Date ? po.expected_on.toISOString().slice(0, 10) : po.expected_on;
    if (was !== date(b.expected_on)) await event(db, poId, 'date_changed', `Expected arrival ${was} → ${date(b.expected_on) || 'none'}`, who);
  }
  await moveIncomingDates(db, poId);
}

// Coil on the way follows the PO's (or the line's) expected date.
async function moveIncomingDates(db, poId) {
  await db.query(`UPDATE coil_incoming i SET expected_on = COALESCE(l.expected_on, po.expected_on)
    FROM purchase_order_lines l JOIN purchase_orders po USING (po_id)
    WHERE l.po_id = $1 AND i.incoming_id = l.incoming_id AND i.status = 'open'`, [poId]);
}

async function addCharge(db, poId, b, who) {
  const po = await load(db, poId, true);
  if (['cancelled'].includes(po.status)) throw new PurchasingError('This PO is cancelled.');
  const kind = CHARGE_LABEL[b.kind] ? b.kind : 'other';
  let amount = nOrNull(b.amount);
  if (amount === null || amount === 0) throw new PurchasingError('Enter the amount.');
  amount = kind === 'credit' ? -Math.abs(amount) : Math.abs(amount);
  await db.query(`INSERT INTO purchase_order_charges (po_id, kind, description, amount, estimated, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
    [poId, kind, text(b.description, 200), r2(amount), b.estimated !== '0', who]);
  await event(db, poId, 'charge_added', `${CHARGE_LABEL[kind]}${b.description ? `: ${text(b.description, 200)}` : ''}`, who, r2(amount));
}

async function removeCharge(db, poId, chargeId, who) {
  const { rows: [c] } = await db.query('DELETE FROM purchase_order_charges WHERE charge_id = $1 AND po_id = $2 RETURNING kind, amount', [chargeId, poId]);
  if (!c) throw new PurchasingError('That charge isn\'t on this PO.');
  await event(db, poId, 'charge_removed', CHARGE_LABEL[c.kind], who, Number(c.amount));
}

// ---- status ------------------------------------------------------------------------------
// Submit: under the approval amount it's approved by whoever submits it; over it, it waits for
// someone with purchase approval.
async function submit(db, poId, who, { canApprove = false } = {}) {
  const po = await load(db, poId, true);
  if (po.status !== 'draft') throw new PurchasingError('Only a draft can be submitted.');
  const ls = await lines(db, poId);
  if (!ls.length) throw new PurchasingError('Add a line first.');
  if (!po.expected_on && ls.some((l) => !l.expected_on)) throw new PurchasingError('Enter the expected arrival date first.');
  const cost = await costing(db, po);
  const st = await settings(db);
  await db.query("UPDATE purchase_orders SET submitted_by = $2, submitted_at = now(), updated_at = now() WHERE po_id = $1", [poId, who]);
  if (st.approvalOver !== null && cost.total > st.approvalOver && !canApprove) {
    await db.query("UPDATE purchase_orders SET status = 'awaiting_approval' WHERE po_id = $1", [poId]);
    await event(db, poId, 'submitted', `Over the approval amount ($${st.approvalOver.toLocaleString('en-US')}): waiting for approval`, who, cost.total);
    return 'awaiting_approval';
  }
  await event(db, poId, 'submitted', null, who, cost.total);
  await approve(db, poId, who, { auto: st.approvalOver === null || cost.total <= st.approvalOver });
  return 'approved';
}

async function approve(db, poId, who, { auto = false } = {}) {
  const po = await load(db, poId, true);
  if (!['draft', 'awaiting_approval'].includes(po.status)) throw new PurchasingError('It isn\'t waiting for approval.');
  const cost = await costing(db, po);
  await db.query("UPDATE purchase_orders SET status = 'approved', approved_by = $2, approved_at = now(), updated_at = now() WHERE po_id = $1", [poId, who]);
  await event(db, poId, 'approved', auto ? 'Under the approval amount' : null, who, cost.total);
  // Prices go into the supplier's price history.
  for (const l of await lines(db, poId)) {
    if (l.supplier_item_id) {
      await db.query(`INSERT INTO supplier_prices (supplier_item_id, unit_cost, uom, source, po_id, recorded_by) VALUES ($1, $2, $3, 'po', $4, $5)`,
        [l.supplier_item_id, l.unit_cost, l.uom, poId, who]);
      await db.query('UPDATE supplier_items SET unit_cost = $2, updated_at = now(), updated_by = $3 WHERE supplier_item_id = $1 AND uom = $4',
        [l.supplier_item_id, l.unit_cost, who, l.uom]);
    }
  }
  await makeIncoming(db, po, who);
}

async function reject(db, poId, who, reason) {
  const po = await load(db, poId, true);
  if (po.status !== 'awaiting_approval') throw new PurchasingError('It isn\'t waiting for approval.');
  if (!text(reason)) throw new PurchasingError('Say why it isn\'t approved.');
  await db.query("UPDATE purchase_orders SET status = 'draft', updated_at = now() WHERE po_id = $1", [poId]);
  await event(db, poId, 'not_approved', text(reason, 500), who);
}

// Approved coil is coil on the way: orders can count on it, as depending on it arriving.
async function makeIncoming(db, po, who) {
  for (const l of await lines(db, po.po_id)) {
    if (!COIL_KINDS.includes(l.kind) || l.incoming_id) continue;
    const i = await Reservations.addIncoming(db, {
      color_id: l.color_id, gauge_id: l.gauge_id, width_in: l.width_in, substrate: l.substrate, lf: lineLf(l),
      expected_on: l.expected_on || po.expected_on, supplier_po: po.po_number, note: `${po.po_number} line ${l.line_no}`,
    }, who);
    await db.query('UPDATE coil_incoming SET po_line_id = $2 WHERE incoming_id = $1', [i.incoming_id, l.po_line_id]);
    await db.query('UPDATE purchase_order_lines SET incoming_id = $2 WHERE po_line_id = $1', [l.po_line_id, i.incoming_id]);
  }
}

const NEXT = {
  sent: ['approved'], acknowledged: ['sent'], in_transit: ['approved', 'sent', 'acknowledged', 'partial'],
};
async function mark(db, poId, to, who, { via = null, ref = null } = {}) {
  const po = await load(db, poId, true);
  if (!NEXT[to] || !NEXT[to].includes(po.status)) throw new PurchasingError(`It can't be marked ${STATUS_LABEL[to].toLowerCase()} now.`);
  if (to === 'sent') {
    await db.query("UPDATE purchase_orders SET status = 'sent', sent_by = $2, sent_at = now(), sent_via = $3, updated_at = now() WHERE po_id = $1", [poId, who, via]);
  } else if (to === 'acknowledged') {
    await db.query(`UPDATE purchase_orders SET status = 'acknowledged', acknowledged_at = now(), supplier_ref = COALESCE($2, supplier_ref), updated_at = now()
      WHERE po_id = $1`, [poId, text(ref, 100)]);
  } else {
    await db.query("UPDATE purchase_orders SET status = 'in_transit', updated_at = now() WHERE po_id = $1", [poId]);
  }
  await event(db, poId, to, to === 'sent' ? `By ${via || 'hand'}` : to === 'acknowledged' && ref ? `Their ref ${text(ref, 100)}` : null, who);
}

async function close(db, poId, who) {
  const po = await load(db, poId, true);
  if (po.status !== 'received') throw new PurchasingError('Close it once everything is received (or the rest is marked not coming).');
  await db.query("UPDATE purchase_orders SET status = 'closed', closed_by = $2, closed_at = now(), updated_at = now() WHERE po_id = $1", [poId, who]);
  await event(db, poId, 'closed', null, who);
}

// Cancel: coil on the way from it goes, and the orders counting on it look elsewhere (or show short).
async function cancel(db, poId, who, reason) {
  const po = await load(db, poId, true);
  if (['received', 'closed', 'cancelled'].includes(po.status)) throw new PurchasingError('It can\'t be cancelled now.');
  if (!text(reason)) throw new PurchasingError('Say why it\'s cancelled.');
  const { rows: [got] } = await db.query('SELECT count(*)::int AS n FROM po_receipts WHERE po_id = $1', [poId]);
  if (got.n) throw new PurchasingError('Some of it was received. Mark the rest "not coming" on each line instead, then close it.');
  for (const l of await lines(db, poId)) await dropIncoming(db, l, who, `${po.po_number} cancelled`);
  await db.query(`UPDATE purchase_orders SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3, updated_at = now()
    WHERE po_id = $1`, [poId, who, text(reason, 500)]);
  await event(db, poId, 'cancelled', text(reason, 500), who);
}

async function dropIncoming(db, l, who, why) {
  if (!l.incoming_id) return;
  const { rows: [i] } = await db.query("SELECT status FROM coil_incoming WHERE incoming_id = $1", [l.incoming_id]);
  if (i && i.status === 'open') await Reservations.cancelIncoming(db, l.incoming_id, who, why, { fromPo: true });
}

// The supplier is short: some is on backorder (with a new date), or the rest isn't coming.
async function backorder(db, poId, lineId, b, who) {
  const po = await load(db, poId, true);
  if (!OPEN.includes(po.status)) throw new PurchasingError('Only an open PO has backorders.');
  const { rows: [l] } = await db.query('SELECT * FROM purchase_order_lines WHERE po_line_id = $1 AND po_id = $2 FOR UPDATE', [lineId, poId]);
  if (!l) throw new PurchasingError('That line isn\'t on this PO.');
  const left = Number(l.qty) - Number(l.received_qty);
  if (b.not_coming === '1') {
    if (!text(b.reason)) throw new PurchasingError('Say why the rest isn\'t coming.');
    await db.query('UPDATE purchase_order_lines SET short_closed = true, backordered_qty = 0 WHERE po_line_id = $1', [lineId]);
    await dropIncoming(db, l, who, `${po.po_number} line ${l.line_no}: the rest isn't coming`);
    await event(db, poId, 'short_closed', `Line ${l.line_no}: ${r2(left)} ${UOM_LABEL[l.uom]} not coming. ${text(b.reason, 300)}`, who);
    await refreshStatus(db, poId, who);
    return;
  }
  const qty = nOrNull(b.qty);
  if (!(qty >= 0) || qty > left + 1e-6) throw new PurchasingError(`Backorder up to ${r2(left)} ${UOM_LABEL[l.uom]}.`);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.expected_on || '')) ? b.expected_on : null;
  await db.query('UPDATE purchase_order_lines SET backordered_qty = $2, expected_on = COALESCE($3, expected_on) WHERE po_line_id = $1', [lineId, qty, date]);
  await moveIncomingDates(db, poId);
  await event(db, poId, 'backorder', `Line ${l.line_no}: ${r2(qty)} ${UOM_LABEL[l.uom]} on backorder${date ? `, now expected ${date}` : ''}`, who);
}

// Partially received / received, from what's come in.
async function refreshStatus(db, poId, who) {
  const po = await load(db, poId, true);
  const ls = await lines(db, poId);
  const { rows: [r] } = await db.query('SELECT count(*)::int AS n FROM po_receipts WHERE po_id = $1', [poId]);
  const done = ls.every((l) => l.short_closed || Number(l.received_qty) >= Number(l.qty) * 0.98);
  if (done && po.status !== 'received' && OPEN.includes(po.status)) {
    await db.query("UPDATE purchase_orders SET status = 'received', received_at = now(), updated_at = now() WHERE po_id = $1", [poId]);
    await event(db, poId, 'received', 'Everything is in', who);
  } else if (!done && r.n && po.status !== 'partial' && (OPEN.includes(po.status) || po.status === 'received')) {
    await db.query("UPDATE purchase_orders SET status = 'partial', received_at = NULL, updated_at = now() WHERE po_id = $1", [poId]);
  }
}

// ---- receiving ---------------------------------------------------------------------------
// rows: [{ po_line_id, qty, lf, weight_lb, coil_tag, supplier_coil_id, heat_number, paint_lot, coating,
// location, damaged, discrepancy, quarantine, quarantine_reason }]. Returns the receipt id; the
// same token twice (a double press, two tablets) returns the first receipt and changes nothing.
async function receive(db, poId, { token, packingSlip, receivedOn, notes, rows, overOk = false }, who) {
  if (!/^[0-9a-f-]{36}$/i.test(String(token || ''))) throw new PurchasingError('Open the receiving page again (it was missing its receipt number).');
  const { rows: [dup] } = await db.query('SELECT receipt_id FROM po_receipts WHERE token = $1', [token]);
  if (dup) return { receiptId: dup.receipt_id, duplicate: true };
  const po = await load(db, poId, true);
  if (!OPEN.includes(po.status)) throw new PurchasingError(`It's ${STATUS_LABEL[po.status].toLowerCase()}, so it can't be received.`);
  const use = rows.filter((r) => nOrNull(r.qty) > 0 || nOrNull(r.lf) > 0 || nOrNull(r.weight_lb) > 0);
  if (!use.length) throw new PurchasingError('Enter what came in.');
  const { rows: [rc] } = await db.query(`INSERT INTO po_receipts (po_id, token, packing_slip, received_on, received_by, notes)
    VALUES ($1, $2, $3, COALESCE($4::date, current_date), $5, $6) ON CONFLICT (token) DO NOTHING RETURNING receipt_id`,
  [poId, token, text(packingSlip, 100), /^\d{4}-\d{2}-\d{2}$/.test(String(receivedOn || '')) ? receivedOn : null, who, text(notes, 1000)]);
  if (!rc) {
    const { rows: [again] } = await db.query('SELECT receipt_id FROM po_receipts WHERE token = $1', [token]);
    return { receiptId: again.receipt_id, duplicate: true };
  }
  const cost = await costing(db, po);
  const touched = new Set();
  for (const r of use) {
    const { rows: [l] } = await db.query(`SELECT l.*, p.track_stock, p.stock_by_color FROM purchase_order_lines l LEFT JOIN products p USING (product_id)
      WHERE l.po_line_id = $1 AND l.po_id = $2 FOR UPDATE OF l`, [r.po_line_id, poId]);
    if (!l) throw new PurchasingError('A line on the receipt isn\'t on this PO.');
    if (l.short_closed) throw new PurchasingError(`Line ${l.line_no} was marked not coming.`);
    const lf = nOrNull(r.lf);
    const weight = nOrNull(r.weight_lb);
    const coil = COIL_KINDS.includes(l.kind);
    if (coil && !(lf > 0)) throw new PurchasingError(`Line ${l.line_no}: enter the coil's footage.`);
    // Quantity in the PO line's unit: footage, weight or one coil.
    const qty = coil ? (l.uom === 'lf' ? lf : l.uom === 'lb' ? weight : l.uom === 'cwt' ? (weight ? weight / 100 : null) : (nOrNull(r.qty) ?? 1)) : nOrNull(r.qty);
    if (!(qty > 0)) throw new PurchasingError(`Line ${l.line_no}: enter the ${l.uom === 'lb' || l.uom === 'cwt' ? 'weight' : 'quantity'} received.`);
    const after = Number(l.received_qty) + qty;
    if (after > Number(l.qty) * 1.1 + 1e-6 && !overOk) {
      throw new PurchasingError(`Line ${l.line_no}: that's more than was ordered (${r2(l.qty)} ${UOM_LABEL[l.uom]}, ${r2(l.received_qty)} already in). Tick "More than ordered is OK" if it's right.`);
    }
    const c = cost.byId.get(l.po_line_id);
    const quarantine = r.quarantine === true || r.quarantine === '1' || r.damaged === '1' || r.damaged === true;
    const qReason = quarantine ? (text(r.quarantine_reason, 300) || (r.damaged === '1' || r.damaged === true ? 'Damaged' : 'Not checked yet')) : null;
    const { rows: [line] } = await db.query(`INSERT INTO po_receipt_lines (receipt_id, po_line_id, qty, lf, weight_lb, supplier_coil_id, heat_number, paint_lot,
        coating, location, damaged, discrepancy, quarantine, quarantine_reason, supplier_unit_cost, landed_unit_cost)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING receipt_line_id`,
    [rc.receipt_id, l.po_line_id, r4(qty), lf, weight, text(r.supplier_coil_id, 100), text(r.heat_number, 100), text(r.paint_lot, 100),
      text(r.coating, 100), text(r.location, 100), r.damaged === '1' || r.damaged === true, text(r.discrepancy, 500), quarantine, qReason,
      c.supplier_unit, c.unit]);
    await db.query('UPDATE purchase_order_lines SET received_qty = received_qty + $2, backordered_qty = GREATEST(0, backordered_qty - $2) WHERE po_line_id = $1',
      [l.po_line_id, r4(qty)]);
    l.received_qty = after;
    if (coil) {
      await receiveCoil(db, po, l, { ...r, lf, weight, qty, receiptLineId: line.receipt_line_id, quarantine, qReason, landedUnit: c.exact, supplierUnit: Number(l.unit_cost), receivedOn }, who);
      touched.add(l.color_id);
    } else if (!quarantine) {
      await stock(db, line.receipt_line_id, who);
    }
  }
  await event(db, poId, 'receipt', `Receipt ${rc.receipt_id}${packingSlip ? `, packing slip ${text(packingSlip, 100)}` : ''}: ${use.length} line${use.length === 1 ? '' : 's'}`, who);
  await refreshStatus(db, poId, who);
  return { receiptId: rc.receipt_id, duplicate: false };
}

// One coil off the truck. What was promised on the coil on the way lets go, the coil (or the rest
// still coming) takes it, and orders reserve again from what's really here.
async function receiveCoil(db, po, l, r, who) {
  const perLf = (unit) => r4((unit * r.qty) / r.lf);
  let tag = text(r.coil_tag, 60);
  if (!tag) tag = `HP-C${(await db.query("SELECT nextval('coil_tag_seq') AS n")).rows[0].n}`;
  const { rows: [loc] } = r.location ? await db.query('SELECT location_id FROM stock_locations WHERE lower(code) = lower($1)', [text(r.location, 100)]) : { rows: [] };
  let coilId;
  try {
    ({ rows: [{ coil_id: coilId }] } = await db.query(`INSERT INTO coils (coil_tag, color_id, gauge_id, width_in, substrate, initial_lf, current_lf, cost_per_lf,
        supplier_cost_per_lf, initial_weight_lb, received_on, supplier_id, supplier_po, heat_number, supplier_coil_id, paint_lot, coating, po_line_id,
        location_id, notes, status, quarantine_reason, quarantined_by, quarantined_at)
      VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, COALESCE($10::date, current_date), $11, $12, $13, $14, $15, $16, $17, $18, $19,
        $20::coil_status, $21, CASE WHEN $21::text IS NOT NULL THEN $22 END, CASE WHEN $21::text IS NOT NULL THEN now() END) RETURNING coil_id`,
    [tag, l.color_id, l.gauge_id, l.width_in, l.substrate, r.lf, perLf(r.landedUnit), perLf(r.supplierUnit), r.weight, /^\d{4}-\d{2}-\d{2}$/.test(String(r.receivedOn || '')) ? r.receivedOn : null,
      po.supplier_id, po.po_number, text(r.heat_number, 100), text(r.supplier_coil_id, 100), text(r.paint_lot, 100), text(r.coating, 100), l.po_line_id,
      loc ? loc.location_id : null, r.location && !loc ? `Location: ${text(r.location, 100)}` : null, r.quarantine ? 'quarantine' : 'in_stock',
      r.quarantine ? r.qReason : null, who]));
  } catch (err) {
    if (err.code === '23505') throw new PurchasingError(`Coil tag ${tag} is already in the system.`);
    throw err;
  }
  await db.query('UPDATE po_receipt_lines SET coil_id = $2, stocked_at = CASE WHEN quarantine THEN NULL ELSE now() END WHERE receipt_line_id = $1', [r.receiptLineId, coilId]);
  // The coil on the way: smaller by what came, or done.
  const orders = new Set();
  if (l.incoming_id) {
    const { rows: [i] } = await db.query("SELECT * FROM coil_incoming WHERE incoming_id = $1 AND status = 'open' FOR UPDATE", [l.incoming_id]);
    if (i) {
      const { rows: res } = await db.query("SELECT * FROM coil_reservations WHERE incoming_id = $1 AND status = 'active' FOR UPDATE", [i.incoming_id]);
      for (const x of res) {
        await Reservations.release(db, x, null, who, `Coil ${tag} received on ${po.po_number}`);
        orders.add(x.order_id);
      }
      const left = Math.round((Number(i.lf) - r.lf) * 10) / 10;
      const lineDone = Number(l.received_qty) >= Number(l.qty) * 0.98;
      if (lineDone || left <= 0) {
        await db.query("UPDATE coil_incoming SET status = 'received', coil_id = $2, closed_by = $3, closed_at = now() WHERE incoming_id = $1", [i.incoming_id, coilId, who]);
      } else {
        await db.query('UPDATE coil_incoming SET lf = $2 WHERE incoming_id = $1', [i.incoming_id, left]);
      }
    }
  }
  for (const oid of [...orders].sort((a, b) => a - b)) await Reservations.sync(db, oid, who, `${po.po_number} received`);
  await Reservations.fillShortages(db, l.color_id, who, `Coil ${tag} received`);
  return coilId;
}

// Supplies and flat sheets into stock, once (receipt or quarantine release).
async function stock(db, receiptLineId, who) {
  const { rows: [x] } = await db.query(`SELECT rl.*, l.kind, l.product_id, l.color_id, l.gauge_id, l.width_in, l.length_in, l.uom, l.line_no,
      p.track_stock, p.stock_by_color, po.po_number
    FROM po_receipt_lines rl JOIN purchase_order_lines l USING (po_line_id) JOIN purchase_orders po USING (po_id) LEFT JOIN products p ON p.product_id = l.product_id
    WHERE rl.receipt_line_id = $1 FOR UPDATE OF rl`, [receiptLineId]);
  if (!x || x.stocked_at || x.rejected_at) return;
  if (x.kind === 'flat_sheet') {
    const { rows: [s] } = await db.query(`INSERT INTO flat_sheets (color_id, gauge_id, width_in, length_in, location) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (color_id, gauge_id, width_in, length_in) DO UPDATE SET location = COALESCE(EXCLUDED.location, flat_sheets.location) RETURNING flat_sheet_id`,
    [x.color_id, x.gauge_id, x.width_in, x.length_in, x.location]);
    const n = Math.round(Number(x.qty));
    await db.query('UPDATE flat_sheets SET qty_on_hand = qty_on_hand + $2, updated_at = now() WHERE flat_sheet_id = $1', [s.flat_sheet_id, n]);
    await db.query(`INSERT INTO flat_sheet_transactions (flat_sheet_id, reason, qty_delta, note, performed_by) VALUES ($1, 'receive', $2, $3, $4)`,
      [s.flat_sheet_id, n, `${x.po_number} line ${x.line_no}`, who]);
    await db.query('UPDATE po_receipt_lines SET flat_sheet_id = $2, stocked_at = now() WHERE receipt_line_id = $1', [receiptLineId, s.flat_sheet_id]);
  } else if (STOCK_KINDS.includes(x.kind) && x.product_id && x.track_stock) {
    const { supplyRow } = require('./supplies');
    const supplyId = await supplyRow(db, x.product_id, x.stock_by_color ? x.color_id : null);
    await db.query(`INSERT INTO supply_transactions (supply_id, txn_type, qty_delta, performed_by, note, unit_cost) VALUES ($1, 'receive', $2, $3, $4, $5)`,
      [supplyId, x.qty, who, `${x.po_number} line ${x.line_no}`, x.landed_unit_cost]);
    await db.query('UPDATE po_receipt_lines SET supply_id = $2, stocked_at = now() WHERE receipt_line_id = $1', [receiptLineId, supplyId]);
  } else {
    await db.query('UPDATE po_receipt_lines SET stocked_at = now() WHERE receipt_line_id = $1', [receiptLineId]);
  }
}

// Quarantine: released into stock, or rejected (going back; it's owed again).
async function releaseQuarantine(db, receiptLineId, who) {
  const { rows: [x] } = await db.query(`SELECT rl.*, l.color_id, l.po_id FROM po_receipt_lines rl JOIN purchase_order_lines l USING (po_line_id)
    WHERE rl.receipt_line_id = $1 FOR UPDATE OF rl`, [receiptLineId]);
  if (!x || !x.quarantine || x.released_at || x.rejected_at) throw new PurchasingError('That isn\'t in quarantine.');
  await db.query('UPDATE po_receipt_lines SET released_by = $2, released_at = now() WHERE receipt_line_id = $1', [receiptLineId, who]);
  if (x.coil_id) {
    await db.query("UPDATE coils SET status = 'in_stock', updated_at = now() WHERE coil_id = $1 AND status = 'quarantine'", [x.coil_id]);
    await db.query('UPDATE po_receipt_lines SET stocked_at = now() WHERE receipt_line_id = $1', [receiptLineId]);
    await Reservations.fillShortages(db, x.color_id, who, 'Released from quarantine');
  } else {
    await stock(db, receiptLineId, who);
  }
  await event(db, x.po_id, 'released', `Receipt line ${receiptLineId} released from quarantine`, who);
}

async function rejectQuarantine(db, receiptLineId, who, note) {
  if (!text(note)) throw new PurchasingError('Say what\'s wrong with it.');
  const { rows: [x] } = await db.query(`SELECT rl.*, l.po_id FROM po_receipt_lines rl JOIN purchase_order_lines l USING (po_line_id)
    WHERE rl.receipt_line_id = $1 FOR UPDATE OF rl`, [receiptLineId]);
  if (!x || !x.quarantine || x.released_at || x.rejected_at) throw new PurchasingError('That isn\'t in quarantine.');
  await db.query('UPDATE po_receipt_lines SET rejected_by = $2, rejected_at = now(), reject_note = $3 WHERE receipt_line_id = $1', [receiptLineId, who, text(note, 500)]);
  const orders = new Set();
  if (x.coil_id) {
    // Finding 16: the rejected coil's footage leaves stock (a return-to-supplier entry, so the
    // history shows it), and orders reserved on it let go and look again.
    const { rows: [c] } = await db.query('SELECT current_lf FROM coils WHERE coil_id = $1 FOR UPDATE', [x.coil_id]);
    if (c && Number(c.current_lf) > 0) {
      await db.query(`INSERT INTO coil_transactions (coil_id, txn_type, lf_delta, performed_by, note)
        VALUES ($1, 'return_to_vendor', $2, $3, $4)`, [x.coil_id, -Number(c.current_lf), who, `Rejected from quarantine: ${text(note, 400)}`]);
    }
    await db.query("UPDATE coils SET status = 'returned', updated_at = now() WHERE coil_id = $1 AND status = 'quarantine'", [x.coil_id]);
    const { rows: res } = await db.query("SELECT * FROM coil_reservations WHERE coil_id = $1 AND status = 'active' FOR UPDATE", [x.coil_id]);
    for (const r of res) { await Reservations.release(db, r, null, who, 'Coil rejected from quarantine'); orders.add(r.order_id); }
  }
  await db.query('UPDATE purchase_order_lines SET received_qty = GREATEST(0, received_qty - $2) WHERE po_line_id = $1', [x.po_line_id, x.qty]);
  // Still owed by the supplier: the footage goes back on the way, so orders and the reorder plan see it.
  const { rows: [l] } = await db.query(`SELECT l.*, po.po_number, po.expected_on AS po_expected, po.status::text AS po_status FROM purchase_order_lines l
    JOIN purchase_orders po USING (po_id) WHERE l.po_line_id = $1`, [x.po_line_id]);
  if (x.coil_id && l && COIL_KINDS.includes(l.kind) && !l.short_closed && !['cancelled', 'closed'].includes(l.po_status) && Number(x.lf) > 0) {
    const i = await Reservations.addIncoming(db, {
      color_id: l.color_id, gauge_id: l.gauge_id, width_in: l.width_in, substrate: l.substrate, lf: Number(x.lf),
      expected_on: l.expected_on || l.po_expected, supplier_po: l.po_number, note: `${l.po_number} line ${l.line_no} (replacing a rejected coil)`,
    }, who);
    await db.query('UPDATE coil_incoming SET po_line_id = $2 WHERE incoming_id = $1', [i.incoming_id, l.po_line_id]);
    await db.query('UPDATE purchase_order_lines SET incoming_id = $2 WHERE po_line_id = $1', [l.po_line_id, i.incoming_id]);
  }
  for (const oid of [...orders].sort((a, b) => a - b)) await Reservations.sync(db, oid, who, 'Coil rejected from quarantine');
  await event(db, x.po_id, 'rejected', `Receipt line ${receiptLineId} rejected: ${text(note, 500)}`, who);
  await load(db, x.po_id, true);
  await refreshStatus(db, x.po_id, who);
}

// ---- landed cost after receipt -----------------------------------------------------------
// Each receipt line's landed cost now, from the PO's lines and charges. Where it differs from what
// it was booked at, an adjustment is recorded and the coil's cost per foot changes from now on.
async function recost(db, poId, who, { reason, final = false } = {}) {
  const po = await load(db, poId, true);
  const cost = await costing(db, po);
  const { rows: got } = await db.query(`SELECT rl.*, COALESCE((SELECT a.after_unit_cost FROM landed_cost_adjustments a
      WHERE a.receipt_line_id = rl.receipt_line_id ORDER BY a.adjustment_id DESC LIMIT 1), rl.landed_unit_cost) AS current_unit
    FROM po_receipt_lines rl JOIN po_receipts r USING (receipt_id) WHERE r.po_id = $1 AND rl.rejected_at IS NULL ORDER BY rl.receipt_line_id FOR UPDATE OF rl`, [poId]);
  let n = 0;
  for (const x of got) {
    const now = cost.byId.get(x.po_line_id);
    if (!now || Math.abs(Number(x.current_unit) - now.unit) < 0.00005) continue;
    let before = null;
    let after = null;
    if (x.coil_id && Number(x.lf) > 0) {
      const { rows: [c] } = await db.query('SELECT cost_per_lf FROM coils WHERE coil_id = $1 FOR UPDATE', [x.coil_id]);
      before = c.cost_per_lf === null ? null : Number(c.cost_per_lf);
      after = r4((now.exact * Number(x.qty)) / Number(x.lf));
      await db.query('UPDATE coils SET cost_per_lf = $2, updated_at = now() WHERE coil_id = $1', [x.coil_id, after]);
    }
    await db.query(`INSERT INTO landed_cost_adjustments (po_id, receipt_line_id, before_unit_cost, after_unit_cost, qty, coil_cost_before, coil_cost_after, reason, made_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [poId, x.receipt_line_id, x.current_unit, now.unit, x.qty, before, after, text(reason, 300) || (final ? 'Final charges' : 'Charges changed'), who]);
    n += 1;
  }
  if (final) {
    await db.query("UPDATE purchase_order_charges SET estimated = false WHERE po_id = $1", [poId]);
    await db.query('UPDATE purchase_orders SET landed_final_at = now(), landed_final_by = $2, updated_at = now() WHERE po_id = $1', [poId, who]);
  }
  await event(db, poId, final ? 'landed_final' : 'recosted', `${n} receipt line${n === 1 ? '' : 's'} changed${reason ? `: ${text(reason, 300)}` : ''}`, who, cost.charges);
  return n;
}

// Customer orders counting on this PO's coil (reserved on its coil on the way), and any line's own.
async function dependentOrders(db, poId) {
  const { rows } = await db.query(`
    SELECT DISTINCT o.order_id, o.order_number, o.need_by, c.display_name AS customer, l.line_no, 'reserved' AS how
    FROM purchase_order_lines l JOIN coil_reservations r ON r.incoming_id = l.incoming_id AND r.status = 'active'
      JOIN orders o ON o.order_id = r.order_id JOIN customers c USING (customer_id)
    WHERE l.po_id = $1
    UNION
    SELECT o.order_id, o.order_number, o.need_by, c.display_name, l.line_no, 'for'
    FROM purchase_order_lines l JOIN orders o ON o.order_id = l.for_order_id JOIN customers c USING (customer_id)
    WHERE l.po_id = $1 AND o.status NOT IN ('cancelled', 'completed', 'invoiced')
    ORDER BY need_by NULLS LAST, order_number`, [poId]);
  return rows;
}

module.exports = {
  PurchasingError, STATUS_LABEL, KIND_LABEL, UOM_LABEL, CHARGE_LABEL, ALLOC_LABEL, COIL_KINDS, STOCK_KINDS, OPEN, EDITABLE,
  settings, event, load, lines, charges, allocate, costing, create, addLine, updateLine, removeLine, saveHeader, addCharge, removeCharge,
  submit, approve, reject, mark, close, cancel, backorder, refreshStatus, receive, releaseQuarantine, rejectQuarantine, recost, dependentOrders,
  lineLf, lineWeight,
};
