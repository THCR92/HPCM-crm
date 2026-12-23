// Credit and margin controls (Tyler 2026-12-22).
//
// Credit, per customer:
//   balance      what they owe in QuickBooks (read from QuickBooks, with when it was read)
//   commitments  orders taken and not invoiced yet, less deposits already invoiced or received
//                (those are in the balance, or paid); an invoice made after the balance was read
//                is counted here until the balance is read again, so nothing is missed or
//                counted twice
//   this order   its total, less any deposit invoiced or received
//   available    limit - balance - commitments
// Checks when a quote becomes an order: credit hold, over the limit, a balance too old to trust
// (a limit can't be checked against a guess) and the margin. Before work starts (In production,
// Ready, out the door): credit hold, and the deposit the customer must pay first.
// Each failed check can be let through by an Admin or Manager ('credit' permission) with a
// reason. The approval holds for the order's total at the time: a change needs a new one.
const { query } = require('./db');
const CoilNeed = require('../public/coil-need');

class ControlsError extends Error {
  constructor(problems) {
    super(problems.map((p) => p.message).join(' '));
    this.problems = problems;
  }
}

const COMMITTED = ['confirmed', 'in_production', 'ready', 'completed'];
const KIND_LABEL = {
  credit_hold: 'Credit hold', credit_limit: 'Over the credit limit', credit_stale: 'Balance not up to date',
  margin: 'Below the minimum margin', deposit: 'Deposit not paid',
};
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const money = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function settings(db = { query }) {
  const { rows } = await db.query("SELECT key, value FROM app_settings WHERE key IN ('min_margin_pct', 'freight_pct', 'credit_stale_hours')");
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const num = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
  return {
    minMargin: s.min_margin_pct === '' ? null : num(s.min_margin_pct, 20),
    freightPct: num(s.freight_pct, 0),
    staleHours: num(s.credit_stale_hours, 24),
  };
}

// What an order adds to what the customer owes (deposits invoiced before the balance was read,
// or received, are already counted or paid).
const OPEN_AMOUNT = (balanceAt) => `(t.grand_total
  - COALESCE(o.deposit_amount, 0)
  - CASE WHEN o.qbo_deposit_invoice_id IS NOT NULL AND (${balanceAt} IS NOT NULL AND o.deposit_invoiced_at <= ${balanceAt}
      OR o.deposit_paid_at IS NOT NULL) THEN COALESCE(o.deposit_invoice_amount, 0) ELSE 0 END)`;

// The customer's credit position. lock: hold the customer row (two orders at once wait their turn).
async function credit(db, customerId, { orderId = null, lock = false } = {}) {
  const { rows: [c] } = await db.query(`SELECT customer_id, display_name, credit_limit, credit_hold, credit_hold_reason, credit_hold_by,
      credit_hold_at, deposit_required_pct, qbo_balance, qbo_balance_at, qbo_customer_id
    FROM customers WHERE customer_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [customerId]);
  if (!c) return null;
  const s = await settings(db);
  const { rows: open } = await db.query(`
    SELECT o.order_id, o.order_number, o.status::text AS status, o.qbo_invoice_id IS NOT NULL AS invoiced,
      round(${OPEN_AMOUNT('$3::timestamptz')}, 2) AS amount
    FROM orders o JOIN v_order_totals t USING (order_id)
    WHERE o.customer_id = $1 AND o.order_id <> COALESCE($2::int, 0)
      AND ((o.status = ANY ($4::order_status[]) AND o.qbo_invoice_id IS NULL)
        -- Invoiced since the balance was read (or no balance at all): not in it yet.
        OR (o.qbo_invoice_id IS NOT NULL AND o.status IN ('ready', 'completed', 'invoiced')
          AND o.invoice_paid_at IS NULL AND ($3::timestamptz IS NULL OR o.qbo_invoiced_at > $3::timestamptz)))
    ORDER BY o.order_id`, [customerId, orderId, c.qbo_balance_at, COMMITTED]);
  const commitments = r2(open.reduce((a, o) => a + Number(o.amount), 0));
  let proposed = 0;
  if (orderId) {
    const { rows: [p] } = await db.query(`SELECT round(${OPEN_AMOUNT('$2::timestamptz')}, 2) AS amount, t.grand_total
      FROM orders o JOIN v_order_totals t USING (order_id) WHERE o.order_id = $1`, [orderId, c.qbo_balance_at]);
    proposed = p ? Math.max(0, Number(p.amount)) : 0;
  }
  const balance = c.qbo_balance === null ? null : Number(c.qbo_balance);
  const ageHours = c.qbo_balance_at ? (Date.now() - new Date(c.qbo_balance_at)) / 3600000 : null;
  const stale = balance === null || ageHours > s.staleHours;
  const limit = c.credit_limit === null ? null : Number(c.credit_limit);
  const available = limit === null ? null : r2(limit - (balance || 0) - commitments);
  return {
    customer: c, limit, hold: c.credit_hold, balance, balance_at: c.qbo_balance_at, stale, stale_hours: s.staleHours,
    commitments, open, proposed: r2(proposed), available,
    exposure: r2((balance || 0) + commitments + proposed),
    over: limit !== null && proposed > (available ?? 0) + 0.004,
  };
}

// Deposit the customer must pay before work starts, and what's paid so far.
async function deposit(db, orderId) {
  const { rows: [o] } = await db.query(`SELECT o.deposit_required_pct AS pct, t.grand_total, o.deposit_amount,
      o.qbo_deposit_invoice_id, o.deposit_invoice_amount, o.deposit_balance, o.deposit_paid_at, o.deposit_doc_number
    FROM orders o JOIN v_order_totals t USING (order_id) WHERE o.order_id = $1`, [orderId]);
  if (!o || o.pct === null) return null;
  const required = r2(Number(o.grand_total) * Number(o.pct) / 100);
  const invoicePaid = o.qbo_deposit_invoice_id
    ? (o.deposit_paid_at ? Number(o.deposit_invoice_amount || 0)
      : Math.max(0, Number(o.deposit_invoice_amount || 0) - Number(o.deposit_balance ?? o.deposit_invoice_amount ?? 0)))
    : 0;
  const paid = r2(Number(o.deposit_amount || 0) + invoicePaid);
  return { pct: Number(o.pct), required, paid, short: r2(Math.max(0, required - paid)), invoiced: Boolean(o.qbo_deposit_invoice_id), doc: o.deposit_doc_number };
}

// ---- costs and margin ----------------------------------------------------------------------
// Each line's estimated cost: coil it takes (with the waste allowance) at what that coil cost,
// plus freight; else the item's own cost, the stock's average cost, or the flat sheet's cost.
// Plus the shop's cost per foot of coil on the line's work center.
async function estimate(db, orderId) {
  const s = await settings(db);
  const Reservations = require('./reservations');
  const needs = new Map((await Reservations.lineNeeds(db, orderId)).map((n) => [n.order_item_id, n]));
  const { rows: [o] } = await db.query(`SELECT o.discount_amount, t.lines_subtotal FROM orders o JOIN v_order_totals t USING (order_id) WHERE o.order_id = $1`, [orderId]);
  if (!o) return null;
  const share = Number(o.lines_subtotal) > 0 ? 1 - Number(o.discount_amount || 0) / Number(o.lines_subtotal) : 1;
  const { rows: lines } = await db.query(`
    SELECT oi.order_item_id, oi.line_no, oi.line_total, oi.billable_qty, oi.pieces, oi.color_id, p.product_id, p.name, p.category::text AS category,
      p.est_unit_cost, p.profile_id, g.gauge,
      (SELECT f.cost FROM v_flat_sheet_prices f WHERE f.color_id = oi.color_id AND f.gauge = g.gauge) AS flat_cost,
      (SELECT avg(ss.avg_cost) FROM supply_stock ss WHERE ss.product_id = p.product_id AND ss.avg_cost IS NOT NULL) AS stock_cost,
      COALESCE(
        (SELECT wc.cost_per_lf FROM work_order_lines wl JOIN work_orders w USING (work_order_id) JOIN work_centers wc USING (work_center_id)
          WHERE wl.order_item_id = oi.order_item_id AND w.status <> 'cancelled' LIMIT 1),
        (SELECT wc.cost_per_lf FROM work_center_routes r JOIN work_centers wc USING (work_center_id)
          WHERE r.profile_id = p.profile_id OR (r.profile_id IS NULL AND r.category = p.category::text)
          ORDER BY (r.profile_id IS NOT NULL) DESC LIMIT 1)) AS shop_per_lf
    FROM order_items oi JOIN products p USING (product_id) LEFT JOIN gauges g ON g.gauge_id = p.gauge_id
    WHERE oi.order_id = $1 AND p.category::text NOT IN ('delivery', 'service') ORDER BY oi.line_no`, [orderId]);
  const coilRate = async (n) => {
    // Coil of this color and gauge received in the last year: by width, else per inch of width.
    const { rows: [r] } = await db.query(`
      SELECT sum(initial_lf * cost_per_lf) FILTER (WHERE abs(width_in - $3) <= 0.0625) / NULLIF(sum(initial_lf) FILTER (WHERE abs(width_in - $3) <= 0.0625), 0) AS same,
             sum(initial_lf * cost_per_lf / width_in) / NULLIF(sum(initial_lf), 0) AS per_inch
      FROM coils WHERE color_id = $1 AND gauge_id = $2 AND cost_per_lf IS NOT NULL AND received_on > current_date - 365`,
    [n.color_id, n.gauge_id, n.width_in]);
    if (r && r.same !== null) return Number(r.same);
    if (r && r.per_inch !== null) return Number(r.per_inch) * Number(n.width_in);
    return null;
  };
  const out = [];
  for (const l of lines) {
    const n = needs.get(Number(l.order_item_id));
    const qty = Number(l.billable_qty) || 0;
    let material = null;
    let source = null;
    if (l.category === 'flat_sheet' && l.flat_cost !== null) { material = Number(l.flat_cost) * Number(l.pieces); source = 'Flat sheet cost'; }
    if (material === null && n && n.tracked) {
      const rate = await coilRate(n);
      if (rate !== null) { material = n.need_lf * rate * (1 + s.freightPct / 100); source = `${n.need_lf} LF of coil at ${money(rate)}/LF`; }
    }
    if (material === null && l.est_unit_cost !== null) { material = Number(l.est_unit_cost) * qty; source = 'Item cost'; }
    if (material === null && l.stock_cost !== null) { material = Number(l.stock_cost) * qty; source = 'Average stock cost'; }
    const shop = n && l.category !== 'flat_sheet' && l.shop_per_lf !== null ? n.need_lf * Number(l.shop_per_lf) : 0;
    const revenue = Number(l.line_total) * share;
    out.push({
      order_item_id: Number(l.order_item_id), line_no: l.line_no, name: l.name, category: l.category, revenue: r2(revenue),
      material: material === null ? null : r2(material), shop: r2(shop), cost: material === null ? null : r2(material + shop),
      source, costed: material !== null, shop_missing: Boolean(n && l.category !== 'flat_sheet' && l.shop_per_lf === null),
    });
  }
  const costed = out.filter((l) => l.costed);
  const revenue = r2(costed.reduce((a, l) => a + l.revenue, 0));
  const cost = r2(costed.reduce((a, l) => a + l.cost, 0));
  const pct = (rev, c) => (rev > 0 ? Math.round(((rev - c) / rev) * 1000) / 10 : null);
  const { rows: rules } = await db.query('SELECT category, min_margin_pct FROM category_rules WHERE min_margin_pct IS NOT NULL');
  const floors = new Map(rules.map((r) => [r.category, Number(r.min_margin_pct)]));
  const cats = [...new Set(costed.map((l) => l.category))].map((cat) => {
    const ls = costed.filter((l) => l.category === cat);
    const rev = r2(ls.reduce((a, l) => a + l.revenue, 0));
    const c = r2(ls.reduce((a, l) => a + l.cost, 0));
    return { category: cat, revenue: rev, cost: c, margin_pct: pct(rev, c), floor: floors.has(cat) ? floors.get(cat) : null };
  });
  const problems = [];
  const marginPct = pct(revenue, cost);
  if (marginPct !== null && s.minMargin !== null && marginPct < s.minMargin) problems.push(`The margin is ${marginPct}%, below the ${s.minMargin}% minimum.`);
  for (const c of cats) {
    if (c.floor !== null && c.margin_pct !== null && c.margin_pct < c.floor) problems.push(`${c.category.replace('_', ' ')} lines are at ${c.margin_pct}%, below their ${c.floor}% minimum.`);
  }
  return {
    lines: out, revenue, cost, margin_pct: marginPct, min_margin: s.minMargin, categories: cats, problems,
    uncosted: out.filter((l) => !l.costed), all_revenue: r2(out.reduce((a, l) => a + l.revenue, 0)),
  };
}

// ---- the checks ---------------------------------------------------------------------------
// Exceptions approved for this order at its current total.
async function approvedKinds(db, orderId) {
  const { rows } = await db.query(`SELECT DISTINCT e.kind FROM order_exceptions e JOIN v_order_totals t USING (order_id)
    WHERE e.order_id = $1 AND e.revoked_at IS NULL AND abs(e.order_total - t.grand_total) < 0.01`, [orderId]);
  return new Set(rows.map((r) => r.kind));
}

// What stops the order going ahead, before any exception. stage: 'order' (a quote becoming an
// order), 'produce' (work starting, or going out the door).
async function problems(db, orderId, stage, { lock = false } = {}) {
  const { rows: [o] } = await db.query('SELECT customer_id FROM orders WHERE order_id = $1', [orderId]);
  if (!o) return [];
  const cr = await credit(db, o.customer_id, { orderId, lock });
  const out = [];
  if (cr.hold) out.push({ kind: 'credit_hold', message: `${cr.customer.display_name} is on credit hold${cr.customer.credit_hold_reason ? ` (${cr.customer.credit_hold_reason})` : ''}.` });
  if (stage === 'order' && cr.limit !== null) {
    if (cr.stale) {
      out.push({ kind: 'credit_stale', message: cr.balance === null
        ? 'Their QuickBooks balance hasn\'t been read, so the credit limit can\'t be checked.'
        : `Their QuickBooks balance was last read ${Math.round((Date.now() - new Date(cr.balance_at)) / 3600000)} hours ago, so the credit limit can't be checked.` });
    }
    if (cr.over) {
      out.push({ kind: 'credit_limit', message: `This order (${money(cr.proposed)}) is more than their available credit (${money(cr.available)} of a ${money(cr.limit)} limit).` });
    }
  }
  if (stage === 'order') {
    const est = await estimate(db, orderId);
    if (est && est.problems.length) out.push({ kind: 'margin', message: est.problems.join(' ') });
  }
  if (stage === 'produce') {
    const d = await deposit(db, orderId);
    if (d && d.short > 0.004) out.push({ kind: 'deposit', message: `A ${d.pct}% deposit (${money(d.required)}) is needed before work starts; ${money(d.paid)} is paid.` });
  }
  return out;
}

// Runs the checks inside the caller's transaction (the customer row is locked, so two orders
// at once can't both use the same credit). Throws ControlsError for anything not let through.
// On a quote becoming an order, keeps what was known then on the order.
async function gate(db, orderId, stage) {
  const found = await problems(db, orderId, stage, { lock: true });
  const ok = await approvedKinds(db, orderId);
  const left = found.filter((p) => !ok.has(p.kind));
  if (left.length) throw new ControlsError(left);
  if (stage === 'order') await snapshot(db, orderId);
}

async function snapshot(db, orderId) {
  const est = await estimate(db, orderId);
  await db.query(`UPDATE orders o SET deposit_required_pct = COALESCE(o.deposit_required_pct, c.deposit_required_pct),
      est_cost = $2, est_margin_pct = $3, est_costed_at = now()
    FROM customers c WHERE c.customer_id = o.customer_id AND o.order_id = $1`,
  [orderId, est && est.lines.length ? est.cost : null, est ? est.margin_pct : null]);
  // The full job cost estimate when the customer's order is taken, kept as it was (Priority 8).
  const { rows: [had] } = await db.query("SELECT 1 FROM order_cost_snapshots WHERE order_id = $1 AND reason = 'ordered'", [orderId]);
  if (!had) await require('./job-cost').snapshot(db, orderId, 'ordered', require('./auth').userName());
}

// An Admin or Manager lets one check through, with why, at the order's current total.
async function approveException(db, orderId, kind, reason, by, { atTotal = null } = {}) {
  if (!KIND_LABEL[kind]) throw new Error('Unknown exception');
  const why = String(reason || '').trim();
  if (!why) throw new ControlsError([{ kind, message: 'Give a reason for the exception.' }]);
  const { rows: [o] } = await db.query('SELECT o.customer_id, t.grand_total FROM orders o JOIN v_order_totals t USING (order_id) WHERE o.order_id = $1', [orderId]);
  const cr = await credit(db, o.customer_id, { orderId });
  const est = kind === 'margin' ? await estimate(db, orderId) : null;
  const d = kind === 'deposit' ? await deposit(db, orderId) : null;
  const details = {
    limit: cr.limit, balance: cr.balance, balance_at: cr.balance_at, commitments: cr.commitments, proposed: cr.proposed, available: cr.available,
    ...(est ? { margin_pct: est.margin_pct, cost: est.cost, revenue: est.revenue } : {}),
    ...(d ? { deposit_required: d.required, deposit_paid: d.paid } : {}),
  };
  await db.query(`INSERT INTO order_exceptions (order_id, kind, reason, approved_by, order_total, details)
    VALUES ($1, $2, $3, $4, $5, $6)`, [orderId, kind, why.slice(0, 1000), by, atTotal ?? o.grand_total, atTotal === null ? details : { ...details, change_order_total: atTotal }]);
}

// Before a check: read the balance again from QuickBooks when it's old (best effort).
async function freshen(orderId) {
  try {
    const qbo = require('./qbo');
    if (!(await qbo.connected())) return;
    const { rows: [c] } = await query(`SELECT c.customer_id, c.qbo_balance_at, c.credit_limit FROM orders o JOIN customers c USING (customer_id)
      WHERE o.order_id = $1`, [orderId]);
    if (!c || c.credit_limit === null) return;
    if (c.qbo_balance_at && Date.now() - new Date(c.qbo_balance_at) < 15 * 60000) return;
    await qbo.later(() => qbo.refreshBalances([c.customer_id]));
  } catch (err) {
    console.error('Credit: balance not read:', err.message);
  }
}

module.exports = {
  ControlsError, KIND_LABEL, COMMITTED, settings, credit, deposit, estimate, problems, gate, snapshot, approvedKinds, approveException, freshen,
};
