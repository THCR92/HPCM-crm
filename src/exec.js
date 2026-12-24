// Executive dashboard, sales, business development, markets, manufacturing, inventory, money,
// goals and the exception center (Tyler 2026-12-23, Priority 10).
//
// Every number comes from the CRM's own records or the copy of QuickBooks it keeps (ar_docs,
// ar_payments, customer balances); nothing is made up. Days are Denver days.
//
// Counting rules, so nothing is counted twice:
//  - An order is one row whatever its revisions or change orders: its value is its current
//    total before tax (v_order_totals.pre_tax_total). Deposits are payments, never sales.
//  - Confirmed sales = orders approved (made an order) in the period and not cancelled.
//  - Invoiced (CRM) = orders completed in the period, less credits entered on the order.
//  - Invoiced (QuickBooks) = invoices dated in the period, less credit memos and refunds, without
//    deposit invoices (HP-n-D). These include tax, as QuickBooks shows them.
//  - Gross profit comes from the job cost numbers (src/job-cost.js); margins are weighted:
//    total profit divided by total sales.
//  - Sums over lines and orders are done in separate steps, never one join that repeats rows.
const D = require('./denver');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const n0 = (v) => (v === null || v === undefined ? 0 : Number(v));
const TZ = 'America/Denver';
const LOCAL = (col) => `(${col} AT TIME ZONE '${TZ}')::date`;

// ---- periods ------------------------------------------------------------------------------
const PERIODS = [
  ['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['last_week', 'Last week'], ['mtd', 'Month to date'], ['last_month', 'Last month'],
  ['qtd', 'Quarter to date'], ['last_quarter', 'Last quarter'], ['ytd', 'Year to date'], ['last_year', 'Last year'], ['r30', 'Last 30 days'], ['r90', 'Last 90 days'],
  ['r365', 'Last 12 months'], ['custom', 'Custom dates'],
];
const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const day = (s) => new Date(`${s}T00:00:00Z`);
const add = (s, n) => { const d = day(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const ymd = (y, m, dd) => iso(new Date(Date.UTC(y, m, dd)));
const daysBetween = (a, b) => Math.round((day(b) - day(a)) / 86400000) + 1;
// The same dates a year earlier (Feb 29 becomes Feb 28).
const yearBack = (s) => { const [y, m, dd] = s.split('-').map(Number); const last = new Date(Date.UTC(y - 1, m, 0)).getUTCDate(); return ymd(y - 1, m - 1, Math.min(dd, last)); };

function period(key, { today = D.today(), from = null, to = null } = {}) {
  const t = String(today).slice(0, 10);
  const [y, m, dd] = t.split('-').map(Number);
  const mi = m - 1; const q = Math.floor(mi / 3) * 3;
  const monday = add(t, -((day(t).getUTCDay() + 6) % 7));
  let f; let e; let prev; let partial = false;
  switch (key) {
    case 'today': f = t; e = t; break;
    case 'yesterday': f = add(t, -1); e = f; break;
    case 'week': f = monday; e = t; partial = true; prev = [add(monday, -7), add(t, -7)]; break;
    case 'last_week': f = add(monday, -7); e = add(monday, -1); break;
    case 'mtd': f = ymd(y, mi, 1); e = t; partial = true;
      prev = [ymd(y, mi - 1, 1), ymd(y, mi - 1, Math.min(dd, new Date(Date.UTC(y, mi, 0)).getUTCDate()))]; break;
    case 'last_month': f = ymd(y, mi - 1, 1); e = ymd(y, mi, 0); prev = [ymd(y, mi - 2, 1), ymd(y, mi - 1, 0)]; break;
    case 'qtd': f = ymd(y, q, 1); e = t; partial = true; prev = [ymd(y, q - 3, 1), add(ymd(y, q - 3, 1), daysBetween(f, t) - 1)]; break;
    case 'last_quarter': f = ymd(y, q - 3, 1); e = ymd(y, q, 0); prev = [ymd(y, q - 6, 1), ymd(y, q - 3, 0)]; break;
    case 'ytd': f = ymd(y, 0, 1); e = t; partial = true; prev = [ymd(y - 1, 0, 1), yearBack(t)]; break;
    case 'last_year': f = ymd(y - 1, 0, 1); e = ymd(y - 1, 11, 31); prev = [ymd(y - 2, 0, 1), ymd(y - 2, 11, 31)]; break;
    case 'r30': f = add(t, -29); e = t; break;
    case 'r90': f = add(t, -89); e = t; break;
    case 'r365': f = add(t, -364); e = t; break;
    case 'custom': {
      const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
      f = ok(from) ? from : ymd(y, mi, 1); e = ok(to) ? to : t;
      if (f > e) [f, e] = [e, f];
      partial = e >= t && f <= t;
      break;
    }
    default: return period('mtd', { today });
  }
  const len = daysBetween(f, e);
  if (!prev) prev = [add(f, -len), add(f, -1)];
  const label = (PERIODS.find(([k]) => k === key) || [])[1] || key;
  return { key, label, from: f, to: e, days: len, partial, today: t, prev: { from: prev[0], to: prev[1] }, ly: { from: yearBack(f), to: yearBack(e) } };
}

// ---- which customers -------------------------------------------------------------------------
// all | external | related | c:<customer id>
function scopeSql(scope, params, alias = 'c') {
  if (scope === 'external') return `NOT ${alias}.related_company`;
  if (scope === 'related') return `${alias}.related_company`;
  const m = /^c:(\d+)$/.exec(scope || '');
  if (m) { params.push(Number(m[1])); return `${alias}.customer_id = $${params.length}`; }
  return 'true';
}
const SCOPES = [['all', 'All business'], ['external', 'Outside customers'], ['related', 'Related companies']];

// ---- sales numbers for a date range -----------------------------------------------------------
async function sales(db, from, to, scope = 'all') {
  const p = [from, to];
  const s = scopeSql(scope, p);
  const { rows: [r] } = await db.query(`
    WITH o AS (
      SELECT o.order_id, o.status::text AS status, o.customer_id, t.pre_tax_total AS amount, ${LOCAL('o.created_at')} AS quoted_on, ${LOCAL('o.approved_at')} AS approved_on,
        ${LOCAL('o.completed_at')} AS completed_on,
        COALESCE((SELECT sum(amount) FROM order_costs x WHERE x.order_id = o.order_id AND x.kind = 'customer_credit'), 0) AS credits
      FROM orders o JOIN v_order_totals t USING (order_id) JOIN customers c ON c.customer_id = o.customer_id WHERE ${s})
    SELECT
      count(*) FILTER (WHERE approved_on BETWEEN $1 AND $2 AND status <> 'cancelled') AS confirmed_n,
      COALESCE(sum(amount) FILTER (WHERE approved_on BETWEEN $1 AND $2 AND status <> 'cancelled'), 0) AS confirmed,
      count(*) FILTER (WHERE quoted_on BETWEEN $1 AND $2) AS quoted_n,
      COALESCE(sum(amount) FILTER (WHERE quoted_on BETWEEN $1 AND $2), 0) AS quoted,
      count(*) FILTER (WHERE completed_on BETWEEN $1 AND $2 AND status IN ('completed', 'invoiced')) AS invoiced_n,
      COALESCE(sum(amount - credits) FILTER (WHERE completed_on BETWEEN $1 AND $2 AND status IN ('completed', 'invoiced')), 0) AS invoiced
    FROM o`, p);
  // QuickBooks: everything billed in the period = invoices dated in it, deposit invoices (HP-n-D)
  // included, less credit memos and refunds (finding 3). The final invoice already has the deposit
  // taken off ("Less deposit"), so the deposit invoice is the rest of the sale, not a double count.
  const q = [from, to]; const sq = scopeSql(scope, q);
  const { rows: [b] } = await db.query(`
    SELECT COALESCE(sum(d.total) FILTER (WHERE d.kind = 'invoice'), 0) AS invoices, COALESCE(sum(d.total) FILTER (WHERE d.kind IN ('credit_memo', 'refund')), 0) AS credits,
      COALESCE(sum(d.total) FILTER (WHERE d.kind = 'invoice' AND COALESCE(d.doc_number, '') ~ '-D$'), 0) AS deposits,
      count(*) FILTER (WHERE d.kind = 'invoice' AND COALESCE(d.doc_number, '') !~ '-D$')::int AS n
    FROM ar_docs d JOIN customers c ON c.customer_id = d.customer_id
    WHERE d.txn_date BETWEEN $1 AND $2 AND NOT d.voided AND ${sq}`, q);
  const { rows: [pay] } = await db.query(`SELECT COALESCE(sum(pm.amount), 0) AS paid FROM ar_payments pm JOIN ar_docs d ON d.qbo_id = pm.qbo_invoice AND d.kind = 'invoice'
    JOIN customers c ON c.customer_id = d.customer_id WHERE pm.paid_on BETWEEN $1 AND $2 AND ${sq}`, q);
  return {
    confirmed: r2(r.confirmed), confirmed_n: Number(r.confirmed_n), quoted: r2(r.quoted), quoted_n: Number(r.quoted_n), invoiced: r2(r.invoiced), invoiced_n: Number(r.invoiced_n),
    qbo_invoiced: r2(Number(b.invoices) - Number(b.credits)), qbo_invoices_n: b.n, qbo_credits: r2(b.credits), qbo_deposit_invoices: r2(b.deposits), qbo_payments: r2(pay.paid),
  };
}

// Gross profit from the job cost numbers. Estimated: orders made in the period (their saved
// estimate). Actual: orders completed in the period. Margins weighted.
async function profit(db, from, to, scope = 'all') {
  const p = [from, to]; const s = scopeSql(scope, p);
  const { rows: [r] } = await db.query(`
    SELECT
      COALESCE(sum((pc.data->>'est_revenue')::numeric) FILTER (WHERE ${LOCAL('o.approved_at')} BETWEEN $1 AND $2), 0) AS est_revenue,
      COALESCE(sum((pc.data->>'est_costed_revenue')::numeric) FILTER (WHERE ${LOCAL('o.approved_at')} BETWEEN $1 AND $2), 0) AS est_costed_revenue,
      COALESCE(sum((pc.data->>'costed_revenue')::numeric) FILTER (WHERE done), 0) AS costed_revenue,
      COALESCE(sum((pc.data->>'est_gp')::numeric) FILTER (WHERE ${LOCAL('o.approved_at')} BETWEEN $1 AND $2), 0) AS est_gp,
      count(*) FILTER (WHERE ${LOCAL('o.approved_at')} BETWEEN $1 AND $2 AND (pc.data->>'est_gp') IS NULL) AS est_missing,
      COALESCE(sum((pc.data->>'revenue')::numeric) FILTER (WHERE done), 0) AS revenue,
      COALESCE(sum((pc.data->>'gp')::numeric) FILTER (WHERE done), 0) AS gp,
      count(*) FILTER (WHERE done) AS done_n,
      count(*) FILTER (WHERE done AND NOT COALESCE((pc.data->>'complete')::boolean, false)) AS incomplete_n,
      count(*) FILTER (WHERE done AND COALESCE((pc.data->>'gp')::numeric, (pc.data->>'gp_known')::numeric) < 0) AS negative_n
    FROM orders o JOIN customers c ON c.customer_id = o.customer_id JOIN profit_cache pc USING (order_id)
    CROSS JOIN LATERAL (SELECT ${LOCAL('o.completed_at')} BETWEEN $1 AND $2 AND o.status IN ('completed', 'invoiced') AS done) x
    WHERE o.status <> 'cancelled' AND ${s}`, p);
  const out = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)]));
  // Margins over jobs whose costs are complete only; the rest are counted separately.
  out.est_margin = out.est_costed_revenue > 0 ? r1((out.est_gp / out.est_costed_revenue) * 100) : null;
  out.margin = out.costed_revenue > 0 ? r1((out.gp / out.costed_revenue) * 100) : null;
  out.uncosted_revenue = r2(out.revenue - out.costed_revenue);
  return out;
}

// Right now: open quotes, work not invoiced, backlog, inventory, money owed, credit, purchasing.
async function snapshot(db, scope = 'all') {
  const p = []; const s = scopeSql(scope, p);
  const { rows: [o] } = await db.query(`
    SELECT
      count(*) FILTER (WHERE o.status = 'quote' AND COALESCE(o.quote_expires_on, ${LOCAL('o.created_at')} + 30) >= ${LOCAL('now()')}) AS open_quotes_n,
      COALESCE(sum(t.pre_tax_total) FILTER (WHERE o.status = 'quote' AND COALESCE(o.quote_expires_on, ${LOCAL('o.created_at')} + 30) >= ${LOCAL('now()')}), 0) AS open_quotes,
      count(*) FILTER (WHERE o.status IN ('confirmed', 'in_production', 'ready') AND o.qbo_invoice_id IS NULL) AS unbilled_n,
      COALESCE(sum(t.pre_tax_total) FILTER (WHERE o.status IN ('confirmed', 'in_production', 'ready') AND o.qbo_invoice_id IS NULL), 0) AS unbilled,
      count(*) FILTER (WHERE o.status IN ('confirmed', 'in_production')) AS backlog_n,
      COALESCE(sum(t.pre_tax_total) FILTER (WHERE o.status IN ('confirmed', 'in_production')), 0) AS backlog,
      count(*) FILTER (WHERE o.status = 'ready') AS ready_n,
      COALESCE(sum(GREATEST(COALESCE(o.deposit_balance, 0), 0)) FILTER (WHERE o.status NOT IN ('cancelled', 'quote')), 0) AS deposits_due
    FROM orders o JOIN v_order_totals t USING (order_id) JOIN customers c ON c.customer_id = o.customer_id WHERE ${s}`, p);
  const q = []; const sq = scopeSql(scope, q);
  const { rows: [ar] } = await db.query(`
    SELECT COALESCE(sum(d.balance), 0) AS owed, count(*)::int AS n,
      COALESCE(sum(d.balance) FILTER (WHERE d.due_date >= ${LOCAL('now()')} OR d.due_date IS NULL), 0) AS current,
      COALESCE(sum(d.balance) FILTER (WHERE ${LOCAL('now()')} - d.due_date BETWEEN 1 AND 30), 0) AS d1_30,
      COALESCE(sum(d.balance) FILTER (WHERE ${LOCAL('now()')} - d.due_date BETWEEN 31 AND 60), 0) AS d31_60,
      COALESCE(sum(d.balance) FILTER (WHERE ${LOCAL('now()')} - d.due_date BETWEEN 61 AND 90), 0) AS d61_90,
      COALESCE(sum(d.balance) FILTER (WHERE ${LOCAL('now()')} - d.due_date > 90), 0) AS d90,
      max(d.updated_at) AS fresh
    FROM ar_docs d JOIN customers c ON c.customer_id = d.customer_id WHERE d.kind = 'invoice' AND NOT d.voided AND d.balance > 0 AND ${sq}`, q);
  // Credit exposure: the same calculation as the credit check on orders (src/controls.js, finding 5).
  const e = []; const se = scopeSql(scope, e);
  const { EXPOSURE_SQL } = require('./controls');
  const { rows: [cr] } = await db.query(`
    SELECT COALESCE(sum(x.exposure), 0) AS exposure, COALESCE(sum(x.credit_limit), 0) AS limits, count(*) FILTER (WHERE x.credit_hold)::int AS holds,
      count(*) FILTER (WHERE x.credit_limit IS NOT NULL AND x.exposure > x.credit_limit + 0.004)::int AS over_n, max(x.qbo_balance_at) AS fresh
    FROM (SELECT c.credit_limit, c.credit_hold, c.qbo_balance_at, ${EXPOSURE_SQL} AS exposure FROM customers c WHERE ${se}) x
    WHERE x.exposure > 0 OR x.credit_hold OR x.credit_limit IS NOT NULL`, e);
  return {
    ...Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Number(v)])),
    ar: { owed: r2(ar.owed), n: ar.n, current: r2(ar.current), d1_30: r2(ar.d1_30), d31_60: r2(ar.d31_60), d61_90: r2(ar.d61_90), d90: r2(ar.d90), fresh: ar.fresh },
    credit: { exposure: r2(cr.exposure), limits: r2(cr.limits), holds: cr.holds, over_n: cr.over_n, fresh: cr.fresh },
  };
}
// Business-wide (not per customer).
async function stock(db) {
  const { rows: [c] } = await db.query(`SELECT COALESCE(sum(current_lf * COALESCE(cost_per_lf, 0)), 0) AS coil_value, COALESCE(sum(current_lf), 0) AS coil_lf,
      count(*) FILTER (WHERE cost_per_lf IS NULL AND current_lf > 0)::int AS no_cost,
      COALESCE(sum(current_lf * COALESCE(cost_per_lf, 0)) FILTER (WHERE status = 'quarantine'), 0) AS quarantine_value,
      COALESCE(sum(current_lf) FILTER (WHERE status <> 'quarantine'), 0) AS usable_lf
    FROM coils WHERE status IN ('received', 'in_stock', 'on_machine', 'quarantine') AND current_lf > 0`);
  const { rows: [res] } = await db.query(`SELECT COALESCE(sum(r.lf - r.consumed_lf) FILTER (WHERE r.coil_id IS NOT NULL), 0) AS reserved_lf,
      COALESCE(sum(r.lf - r.consumed_lf) FILTER (WHERE r.incoming_id IS NOT NULL), 0) AS on_incoming_lf
    FROM coil_reservations r WHERE r.status = 'active'`);
  const { rows: [inc] } = await db.query("SELECT COALESCE(sum(lf), 0) AS lf, count(*)::int AS n FROM coil_incoming WHERE status = 'open'");
  const { rows: [s] } = await db.query('SELECT COALESCE(sum(GREATEST(qty_on_hand, 0) * COALESCE(avg_cost, 0)), 0) AS value, count(*) FILTER (WHERE avg_cost IS NULL AND qty_on_hand > 0)::int AS no_cost FROM supply_stock');
  const { rows: [po] } = await db.query(`SELECT COALESCE(sum(GREATEST(l.qty - COALESCE(l.received_qty, 0), 0) * COALESCE(l.unit_cost, 0)) FILTER (WHERE NOT l.short_closed), 0) AS open_value,
      count(DISTINCT p.po_id)::int AS n
    FROM purchase_orders p JOIN purchase_order_lines l USING (po_id) WHERE p.status IN ('approved', 'sent', 'acknowledged', 'partial', 'in_transit')`);
  const { rows: [sh] } = await db.query(`SELECT count(*)::int AS n FROM shipments WHERE status IN ('planned', 'scheduled', 'loaded', 'out') AND kind <> 'pickup'
    AND appt_on BETWEEN ${LOCAL('now()')} AND ${LOCAL('now()')} + 7`);
  return {
    coil_value: r2(c.coil_value), coil_lf: r1(c.coil_lf), coil_no_cost: c.no_cost, quarantine_value: r2(c.quarantine_value), reserved_lf: r1(res.reserved_lf),
    // Quarantined coil can't be used until released (finding 12), so it isn't available.
    available_lf: r1(Number(c.usable_lf) - Number(res.reserved_lf)), quarantine_lf: r1(Number(c.coil_lf) - Number(c.usable_lf)), incoming_lf: r1(inc.lf), incoming_n: inc.n, on_incoming_lf: r1(res.on_incoming_lf),
    supply_value: r2(s.value), supply_no_cost: s.no_cost, inventory_value: r2(Number(c.coil_value) + Number(s.value)),
    po_open: r2(po.open_value), po_n: po.n, deliveries_7d: sh.n,
  };
}
const pctChange = (now, before) => (before === null || before === undefined || Number(before) === 0 ? null : r1(((Number(now) - Number(before)) / Math.abs(Number(before))) * 100));

// ---- sales performance ------------------------------------------------------------------------
// Quotes written in the period (the cohort) and what became of each, so the rate is the same
// set of quotes on both sides.
async function quoteCohort(db, from, to, scope = 'all') {
  const p = [from, to]; const s = scopeSql(scope, p);
  const { rows } = await db.query(`
    SELECT o.order_id, o.order_number, o.status::text AS status, t.pre_tax_total AS amount, o.created_by, o.customer_decision, o.lost_reason,
      o.created_at, o.approved_at, c.display_name, c.customer_id,
      COALESCE(o.quote_expires_on, ${LOCAL('o.created_at')} + 30) AS valid_until,
      EXISTS (SELECT 1 FROM email_log e WHERE e.order_id = o.order_id AND e.ok AND e.kind ILIKE '%quote%') OR o.from_portal OR o.hpcm_confirmed_at IS NOT NULL AS sent,
      CASE WHEN o.approved_at IS NOT NULL THEN 'accepted'
           WHEN o.status = 'cancelled' OR o.customer_decision = 'declined' THEN 'declined'
           WHEN COALESCE(o.quote_expires_on, ${LOCAL('o.created_at')} + 30) < ${LOCAL('now()')} THEN 'expired'
           ELSE 'pending' END AS outcome
    FROM orders o JOIN v_order_totals t USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE ${LOCAL('o.created_at')} BETWEEN $1 AND $2 AND ${s}`, p);
  const by = (k) => rows.filter((r) => r.outcome === k);
  const decided = rows.filter((r) => r.outcome !== 'pending');
  const won = by('accepted');
  const days = won.map((r) => (new Date(r.approved_at) - new Date(r.created_at)) / 86400000).filter((x) => x >= 0);
  return {
    rows, created: rows.length, sent: rows.filter((r) => r.sent).length, accepted: won.length, declined: by('declined').length, expired: by('expired').length,
    pending: by('pending').length, value: r2(rows.reduce((t, r) => t + Number(r.amount), 0)),
    conversion: decided.length ? r1((won.length / decided.length) * 100) : null,
    conversion_value: decided.length ? r1((won.reduce((t, r) => t + Number(r.amount), 0) / Math.max(1, decided.reduce((t, r) => t + Number(r.amount), 0))) * 100) : null,
    avg_quote: rows.length ? r2(rows.reduce((t, r) => t + Number(r.amount), 0) / rows.length) : null,
    days_to_close: days.length ? r1(days.reduce((t, x) => t + x, 0) / days.length) : null,
  };
}
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Orders made in the period with what they were (value, salesperson, type, place, new/repeat).
async function orderRows(db, from, to, scope = 'all') {
  const p = [from, to]; const s = scopeSql(scope, p);
  const { rows } = await db.query(`
    SELECT o.order_id, o.order_number, t.pre_tax_total AS amount, COALESCE(o.created_by, '(none)') AS salesperson, o.sales_rep, c.customer_id, c.display_name,
      c.customer_type::text AS customer_type, c.related_company, c.lead_source, c.referral_partner, c.account_manager, o.job_address_text, o.fulfillment::text AS fulfillment,
      (SELECT min(x.approved_at) FROM orders x WHERE x.customer_id = o.customer_id AND x.approved_at IS NOT NULL AND x.status <> 'cancelled') AS first_order_at,
      o.approved_at, (pc.data->>'gp')::numeric AS gp, (pc.data->>'costed_revenue')::numeric AS gp_revenue, (pc.data->>'est_gp')::numeric AS est_gp,
      COALESCE((pc.data->>'complete')::boolean, false) AS cost_complete, o.status::text AS status, o.delivery_charge
    FROM orders o JOIN v_order_totals t USING (order_id) JOIN customers c ON c.customer_id = o.customer_id LEFT JOIN profit_cache pc ON pc.order_id = o.order_id
    WHERE ${LOCAL('o.approved_at')} BETWEEN $1 AND $2 AND o.status <> 'cancelled' AND ${s}`, p);
  for (const r of rows) { r.amount = Number(r.amount); r.repeat = new Date(r.first_order_at) < new Date(r.approved_at) - 60000; }
  return rows;
}
// Sales by product family from the order lines (lines only, before discounts and delivery).
async function familyMix(db, from, to, scope = 'all') {
  const p = [from, to]; const s = scopeSql(scope, p);
  const { rows } = await db.query(`
    SELECT p.category::text AS family, sum(oi.line_total) AS amount, count(DISTINCT o.order_id)::int AS orders
    FROM orders o JOIN order_items oi USING (order_id) JOIN products p USING (product_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE ${LOCAL('o.approved_at')} BETWEEN $1 AND $2 AND o.status <> 'cancelled' AND ${s}
    GROUP BY 1 ORDER BY 2 DESC`, p);
  return rows.map((r) => ({ ...r, amount: r2(r.amount) }));
}
function groupSum(rows, keyFn, valFn = (r) => r.amount) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r) || '(none)';
    const g = m.get(k) || { key: k, n: 0, amount: 0, gp: 0, gp_revenue: 0, gp_n: 0 };
    g.n += 1; g.amount += valFn(r);
    if (r.gp !== null && r.gp !== undefined) { g.gp += Number(r.gp); g.gp_revenue += Number(r.gp_revenue); g.gp_n += 1; }
    m.set(k, g);
  }
  return [...m.values()].map((g) => ({ ...g, amount: r2(g.amount), gp: r2(g.gp), margin: g.gp_revenue > 0 ? r1((g.gp / g.gp_revenue) * 100) : null })).sort((a, b) => b.amount - a.amount);
}
async function pipeline(db, scope = 'all') {
  const p = []; const s = scopeSql(scope, p);
  const { rows } = await db.query(`
    SELECT o.order_id, o.order_number, c.display_name, c.customer_id, t.pre_tax_total AS amount, o.created_by, ${LOCAL('now()')} - ${LOCAL('o.created_at')} AS age,
      COALESCE(o.quote_expires_on, ${LOCAL('o.created_at')} + 30) AS valid_until,
      (SELECT max(f.due_on) FROM follow_ups f WHERE f.order_id = o.order_id AND f.status = 'open') AS follow_up_on,
      (SELECT max(a.done_at) FROM customer_activities a WHERE a.order_id = o.order_id) AS last_contact
    FROM orders o JOIN v_order_totals t USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE o.status = 'quote' AND COALESCE(o.quote_expires_on, ${LOCAL('o.created_at')} + 30) >= ${LOCAL('now()')} AND ${s}
    ORDER BY t.pre_tax_total DESC`, p);
  const buckets = [['0-7 days', 0, 7], ['8-14 days', 8, 14], ['15-30 days', 15, 30], ['Over 30 days', 31, 100000]]
    .map(([label, a, b]) => { const xs = rows.filter((r) => r.age >= a && r.age <= b); return { label, n: xs.length, amount: r2(xs.reduce((t, r) => t + Number(r.amount), 0)) }; });
  return { rows, buckets };
}
async function lostReasons(db, from, to, scope = 'all') {
  const p = [from, to]; const s = scopeSql(scope, p);
  const { rows } = await db.query(`SELECT COALESCE(NULLIF(o.lost_reason, ''), NULLIF(o.customer_decline_reason, ''), '(no reason given)') AS reason, count(*)::int AS n, sum(t.pre_tax_total) AS amount
    FROM orders o JOIN v_order_totals t USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE ${LOCAL('o.created_at')} BETWEEN $1 AND $2 AND o.approved_at IS NULL AND (o.status = 'cancelled' OR o.customer_decision = 'declined') AND ${s}
    GROUP BY 1 ORDER BY 2 DESC`, p);
  return rows;
}

// ---- customers: history and business development lists -----------------------------------------
async function bdSettings(db) {
  const { rows } = await db.query("SELECT key, value FROM app_settings WHERE key LIKE 'bd\\_%'");
  const s = Object.fromEntries(rows.map((r) => [r.key, Number(r.value)]));
  return { minOrders: s.bd_min_orders || 2, highQuote: s.bd_high_value_quote || 5000, followUpDays: s.bd_follow_up_days || 7 };
}
// One row per customer with their buying history (orders made, not cancelled).
async function customerStats(db, { scope = 'all', today = D.today() } = {}) {
  const p = [today]; const s = scopeSql(scope, p);
  const { rows } = await db.query(`
    WITH ord AS (
      SELECT o.customer_id, o.order_id, ${LOCAL('o.approved_at')} AS on_day, t.pre_tax_total AS amount, (pc.data->>'gp')::numeric AS gp, (pc.data->>'costed_revenue')::numeric AS gp_rev
      FROM orders o JOIN v_order_totals t USING (order_id) LEFT JOIN profit_cache pc ON pc.order_id = o.order_id
      WHERE o.approved_at IS NOT NULL AND o.status <> 'cancelled'),
    mix AS (
      SELECT o.customer_id, sum(oi.line_total) FILTER (WHERE p.category = 'panel') AS panels, sum(oi.line_total) FILTER (WHERE p.category IN ('trim', 'custom_trim')) AS trim,
        sum(oi.line_total) AS lines
      FROM orders o JOIN order_items oi USING (order_id) JOIN products p USING (product_id) WHERE o.approved_at IS NOT NULL AND o.status <> 'cancelled' GROUP BY 1),
    agg AS (
      SELECT customer_id, count(*)::int AS orders, min(on_day) AS first_on, max(on_day) AS last_on, sum(amount) AS lifetime, sum(gp) AS lifetime_gp, sum(gp_rev) AS gp_rev,
        sum(amount) FILTER (WHERE on_day > $1::date - 90) AS last90, sum(amount) FILTER (WHERE on_day BETWEEN $1::date - 180 AND $1::date - 91) AS prev90,
        sum(amount) FILTER (WHERE on_day BETWEEN ($1::date - interval '1 year')::date - 89 AND ($1::date - interval '1 year')::date) AS ly90,
        count(*) FILTER (WHERE on_day > $1::date - 90)::int AS orders90, count(*) FILTER (WHERE on_day > $1::date - 30)::int AS orders30,
        sum(gp) FILTER (WHERE on_day > $1::date - 180) AS gp180, sum(gp_rev) FILTER (WHERE on_day > $1::date - 180) AS rev180,
        sum(gp) FILTER (WHERE on_day <= $1::date - 180) AS gp_before, sum(gp_rev) FILTER (WHERE on_day <= $1::date - 180) AS rev_before
      FROM ord GROUP BY 1)
    SELECT c.customer_id, c.display_name, c.customer_type::text AS customer_type, c.related_company, c.lead_source, c.referral_partner, c.account_manager, c.phone, c.email,
      a.*, m.panels, m.trim, m.lines,
      (SELECT count(*)::int FROM orders q WHERE q.customer_id = c.customer_id) AS quotes_all,
      (SELECT min(f.due_on) FROM follow_ups f WHERE f.customer_id = c.customer_id AND f.status = 'open') AS next_follow_up,
      (SELECT max(x.done_at) FROM customer_activities x WHERE x.customer_id = c.customer_id) AS last_contact
    FROM customers c LEFT JOIN agg a USING (customer_id) LEFT JOIN mix m USING (customer_id)
    WHERE c.active AND ${s}`, p);
  for (const r of rows) {
    for (const k of ['lifetime', 'lifetime_gp', 'gp_rev', 'last90', 'prev90', 'ly90', 'panels', 'trim', 'lines', 'gp180', 'rev180', 'gp_before', 'rev_before']) r[k] = r[k] === null ? null : Number(r[k]);
    r.orders = r.orders || 0;
    r.days_since = r.last_on ? daysBetween(iso(r.last_on), today) - 1 : null;
    r.avg_gap = r.orders > 1 ? r1((daysBetween(iso(r.first_on), iso(r.last_on)) - 1) / (r.orders - 1)) : null;
    r.margin = r.gp_rev > 0 ? r1((r.lifetime_gp / r.gp_rev) * 100) : null;
    r.margin_recent = r.rev180 > 0 ? r1((r.gp180 / r.rev180) * 100) : null;
    r.margin_before = r.rev_before > 0 ? r1((r.gp_before / r.rev_before) * 100) : null;
  }
  return rows;
}
// The lists. Each needs enough history (bd_min_orders) where it's about a habit, and allows for
// seasons: "declining" compares the last 90 days with the same 90 days a year ago as well as the
// 90 days before, and "inactive" also needs the gap to be well past the customer's usual one.
const LISTS = {
  lapsing: { label: 'Bought in the last 90 days but not the last 30', test: (c) => c.orders90 > 0 && c.orders30 === 0 && c.orders >= 1 },
  inactive_60: { label: 'Inactive 60+ days', test: (c, s) => c.orders >= s.minOrders && c.days_since >= 60 && (c.avg_gap === null || c.days_since > c.avg_gap * 1.5) },
  inactive_90: { label: 'Inactive 90+ days', test: (c, s) => c.orders >= s.minOrders && c.days_since >= 90 && (c.avg_gap === null || c.days_since > c.avg_gap * 1.5) },
  inactive_180: { label: 'Inactive 180+ days', test: (c, s) => c.orders >= s.minOrders && c.days_since >= 180 },
  declining: { label: 'Buying less (last 90 days vs before and vs last year)', test: (c, s) => c.orders >= s.minOrders && (c.prev90 || 0) > 0 && (c.last90 || 0) < c.prev90 * 0.6 && (c.ly90 === null || (c.last90 || 0) < c.ly90 * 0.6) },
  panels_no_trim: { label: 'Buy panels but rarely trim', test: (c, s) => c.orders >= s.minOrders && (c.panels || 0) > 0 && (c.trim || 0) < (c.lines || 0) * 0.05 },
  trim_no_panels: { label: 'Buy trim but not panels', test: (c, s) => c.orders >= s.minOrders && (c.trim || 0) > 0 && !(c.panels > 0) },
  first_no_reorder: { label: 'First-time customers who haven\'t reordered (30+ days)', test: (c) => c.orders === 1 && c.days_since >= 30 },
  quoted_never_ordered: { label: 'Quoted but never ordered', test: (c) => c.orders === 0 && c.quotes_all > 0 },
  margin_falling: { label: 'Big customers with falling margins', needsCosts: true, test: (c, s, big) => c.lifetime >= big && c.margin_recent !== null && c.margin_before !== null && c.margin_recent < c.margin_before - 5 },
};
async function lists(db, { scope = 'all', today = D.today() } = {}) {
  const s = await bdSettings(db);
  const cs = await customerStats(db, { scope, today });
  const lifetimes = cs.map((c) => c.lifetime || 0).filter((x) => x > 0).sort((a, b) => b - a);
  const big = lifetimes.length ? lifetimes[Math.floor(lifetimes.length * 0.2)] || lifetimes[0] : Infinity;   // top 20% by lifetime sales
  const out = {};
  for (const [k, l] of Object.entries(LISTS)) out[k] = { ...l, rows: cs.filter((c) => l.test(c, s, big)).sort((a, b) => (b.lifetime || 0) - (a.lifetime || 0)) };
  const { rows: hv } = await db.query(`SELECT o.order_id, o.order_number, c.customer_id, c.display_name, t.pre_tax_total AS amount, ${LOCAL('o.created_at')} AS quoted_on, o.created_by,
      (SELECT max(f.due_on) FROM follow_ups f WHERE f.order_id = o.order_id AND f.status = 'open') AS follow_up_on
    FROM orders o JOIN v_order_totals t USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE o.status = 'quote' AND t.pre_tax_total >= $1 AND COALESCE(o.quote_expires_on, ${LOCAL('o.created_at')} + 30) >= ${LOCAL('now()')}
      AND ${LOCAL('now()')} - ${LOCAL('o.created_at')} >= $2 ORDER BY t.pre_tax_total DESC`, [s.highQuote, s.followUpDays]);
  out.high_quotes = { label: `Open quotes of $${s.highQuote.toLocaleString()} or more, ${s.followUpDays}+ days old`, quotes: true, rows: hv };
  return { lists: out, customers: cs, settings: s };
}
// Overview numbers for the business development page.
function bdSummary(cs, from, to) {
  const inRange = (d) => d && iso(new Date(d)) >= from && iso(new Date(d)) <= to;
  const newC = cs.filter((c) => inRange(c.first_on));
  const buyers = cs.filter((c) => c.orders > 0);
  const total = buyers.reduce((t, c) => t + (c.lifetime || 0), 0);
  const top = [...buyers].sort((a, b) => b.lifetime - a.lifetime);
  const share = (n) => (total > 0 ? r1((top.slice(0, n).reduce((t, c) => t + c.lifetime, 0) / total) * 100) : null);
  const gaps = buyers.filter((c) => c.avg_gap !== null).map((c) => c.avg_gap);
  const withFirstLongAgo = buyers.filter((c) => c.days_since !== null && daysBetween(iso(new Date(c.first_on)), to) > 90);
  const active = (types) => buyers.filter((c) => c.orders90 > 0 && types.includes(c.customer_type)).length;
  return {
    new_customers: newC.length, new_list: newC,
    second_order_rate: withFirstLongAgo.length ? r1((withFirstLongAgo.filter((c) => c.orders >= 2).length / withFirstLongAgo.length) * 100) : null,
    active_contractors: active(['contractor', 'vip_contractor']), active_dealers: active(['dealer']), active_supply: active(['supply_house']), active_commercial: active(['commercial']),
    dormant: buyers.filter((c) => c.days_since >= 180).length, avg_gap: gaps.length ? r1(gaps.reduce((t, x) => t + x, 0) / gaps.length) : null,
    top5_share: share(5), top10_share: share(10), buyers: buyers.length,
  };
}

// ---- places --------------------------------------------------------------------------------------
// City, state and ZIP from an address written as "street, City, ST 12345".
function placeOf(text) {
  if (!text) return null;
  const m = /,\s*([^,]+?)\s*,?\s+([A-Z]{2})\b\.?\s*(\d{5})?/i.exec(String(text));
  if (!m) return null;
  return { city: m[1].trim().replace(/\s+/g, ' '), state: m[2].toUpperCase(), zip: m[3] || null };
}
async function markets(db) {
  const { rows } = await db.query('SELECT * FROM markets WHERE active ORDER BY priority DESC, sort_order, name');
  return rows;
}
function marketFor(place, ms) {
  if (!place) return null;
  return ms.find((m) => (place.zip && m.zips.includes(place.zip)))
    || ms.find((m) => m.city.toLowerCase() === place.city.toLowerCase() && m.state === place.state) || null;
}
// Sales by where the job is (the order's job address, else the customer's billing city when the
// order is a pickup); the billing place is shown separately.
async function geo(db, from, to, scope = 'all') {
  const orders = await orderRows(db, from, to, scope);
  const ms = await markets(db);
  const { rows: bill } = await db.query("SELECT DISTINCT ON (customer_id) customer_id, city, state, postal_code FROM customer_addresses WHERE address_type = 'billing' ORDER BY customer_id, is_default DESC, address_id");
  const billing = new Map(bill.map((b) => [b.customer_id, b.city ? { city: b.city, state: (b.state || '').toUpperCase(), zip: b.postal_code } : null]));
  const shipCost = new Map();
  if (orders.length) {
    const Dispatch = require('./dispatch');
    for (const o of orders.filter((x) => x.fulfillment !== 'pickup')) shipCost.set(o.order_id, (await Dispatch.orderDeliveryCost(db, o.order_id)).total);
  }
  const quotes = await quoteCohort(db, from, to, scope);
  const { rows: qa } = quotes.rows.length ? await db.query('SELECT order_id, job_address_text FROM orders WHERE order_id = ANY($1)', [quotes.rows.map((r) => r.order_id)]) : { rows: [] };
  const qPlace = new Map(qa.map((r) => [r.order_id, placeOf(r.job_address_text)]));
  const rowsBy = new Map();
  const key = (pl, mk) => (mk ? mk.name : pl ? `${pl.city}, ${pl.state}` : '(no job address)');
  const get = (k, mk, pl) => rowsBy.get(k) || { key: k, market: mk, place: pl, territory: mk ? mk.territory : null, county: mk ? mk.county : null, revenue: 0, n: 0, gp: 0, gp_rev: 0,
    customers: new Set(), new_customers: new Set(), delivery_charge: 0, delivery_cost: 0, quotes: 0, won: 0, families: {} };
  for (const o of orders) {
    const pl = placeOf(o.job_address_text) || (o.fulfillment === 'pickup' ? billing.get(o.customer_id) || null : null);
    const mk = marketFor(pl, ms);
    const k = key(pl, mk); const g = get(k, mk, pl);
    g.revenue += o.amount; g.n += 1; g.customers.add(o.customer_id);
    if (!o.repeat) g.new_customers.add(o.customer_id);
    if (o.gp !== null) { g.gp += Number(o.gp); g.gp_rev += Number(o.gp_revenue); }
    g.delivery_charge += Number(o.delivery_charge || 0); g.delivery_cost += shipCost.get(o.order_id) || 0;
    o.place = pl; o.billing = billing.get(o.customer_id) || null; o.market = mk ? mk.name : null;
    rowsBy.set(k, g);
  }
  for (const q of quotes.rows.filter((x) => x.outcome !== 'pending')) {
    const pl = qPlace.get(q.order_id); const mk = marketFor(pl, ms); const k = key(pl, mk); const g = get(k, mk, pl);
    g.quotes += 1; if (q.outcome === 'accepted') g.won += 1; rowsBy.set(k, g);
  }
  // Product mix per place, from lines.
  if (orders.length) {
    const { rows: mix } = await db.query(`SELECT oi.order_id, p.category::text AS family, sum(oi.line_total) AS amount FROM order_items oi JOIN products p USING (product_id)
      WHERE oi.order_id = ANY($1) GROUP BY 1, 2`, [orders.map((o) => o.order_id)]);
    const where = new Map(orders.map((o) => [o.order_id, key(o.place, ms.find((m) => m.name === o.market))]));
    for (const m of mix) { const g = rowsBy.get(where.get(m.order_id)); if (g) g.families[m.family] = r2((g.families[m.family] || 0) + Number(m.amount)); }
  }
  for (const m of ms) if (![...rowsBy.values()].some((g) => g.market && g.market.market_id === m.market_id)) rowsBy.set(m.name, get(m.name, m, { city: m.city, state: m.state }));
  const out = [...rowsBy.values()].map((g) => ({
    ...g, revenue: r2(g.revenue), gp: r2(g.gp), margin: g.gp_rev > 0 ? r1((g.gp / g.gp_rev) * 100) : null, customers: g.customers.size, new_customers: g.new_customers.size,
    avg_order: g.n ? r2(g.revenue / g.n) : null, conversion: g.quotes ? r1((g.won / g.quotes) * 100) : null, delivery_cost: r2(g.delivery_cost), delivery_charge: r2(g.delivery_charge),
    delivery_profit: r2(g.delivery_charge - g.delivery_cost),
  })).sort((a, b) => (b.market && b.market.priority) - (a.market && a.market.priority) || b.revenue - a.revenue);
  return { rows: out, orders };
}

// ---- related companies --------------------------------------------------------------------------
async function related(db, from, to) {
  const out = [];
  for (const [scope, label] of SCOPES) {
    const s = await sales(db, from, to, scope);
    const pr = await profit(db, from, to, scope);
    const p = [from, to]; const sc = scopeSql(scope, p);
    const { rows: [mf] } = await db.query(`SELECT COALESCE(sum(r.lf_used), 0) AS lf, COALESCE(sum(r.lf_used * COALESCE(r.unit_cost, 0)), 0) AS coil_cost, COALESCE(sum(r.pieces), 0) AS pieces
      FROM production_runs r JOIN order_items oi USING (order_item_id) JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
      WHERE ${LOCAL('r.run_at')} BETWEEN $1 AND $2 AND ${sc}`, p);
    const mix = await familyMix(db, from, to, scope);
    out.push({ scope, label, ...s, ...pr, lf: r1(mf.lf), coil_cost: r2(mf.coil_cost), pieces: Number(mf.pieces), mix });
  }
  const { rows: accounts } = await db.query('SELECT customer_id, display_name FROM customers WHERE related_company ORDER BY display_name');
  const each = [];
  for (const a of accounts) {
    const s = await sales(db, from, to, `c:${a.customer_id}`);
    const pr = await profit(db, from, to, `c:${a.customer_id}`);
    each.push({ ...a, ...s, ...pr });
  }
  return { groups: out, accounts: each };
}

// ---- manufacturing --------------------------------------------------------------------------
async function manufacturing(db, from, to, { scope = 'all', groupBy = 'machine' } = {}) {
  const p = [from, to]; const s = scopeSql(scope, p);
  const GROUP = { machine: "COALESCE(wc.name, r.machine, '(no machine)')", product: 'p.name', operator: "COALESCE(NULLIF(r.operator, ''), '(not entered)')", customer: 'c.display_name',
    day: `to_char(${LOCAL('r.run_at')}, 'YYYY-MM-DD')`, family: 'p.category::text' };
  const g = GROUP[groupBy] || GROUP.machine;
  const { rows } = await db.query(`
    SELECT ${g} AS key, sum(r.lf_used) AS lf, sum(r.scrap_lf) AS scrap_lf, sum(r.pieces) AS pieces,
      sum(r.pieces * COALESCE(r.length_in, oi.length_in, 0) / 12.0 * COALESCE(oi.width_in, pp.coverage_width_in, 0) / 12.0) AS sqft,
      sum(r.scrap_lf * COALESCE(r.unit_cost, 0)) AS scrap_cost, count(*)::int AS runs, count(DISTINCT oi.order_id)::int AS orders
    FROM production_runs r LEFT JOIN order_items oi USING (order_item_id) LEFT JOIN products p ON p.product_id = oi.product_id LEFT JOIN panel_profiles pp ON pp.profile_id = p.profile_id
    LEFT JOIN orders o ON o.order_id = oi.order_id LEFT JOIN customers c ON c.customer_id = o.customer_id LEFT JOIN work_orders w ON w.work_order_id = r.work_order_id
    LEFT JOIN work_centers wc ON wc.work_center_id = w.work_center_id
    WHERE ${LOCAL('r.run_at')} BETWEEN $1 AND $2 AND (c.customer_id IS NULL OR ${s}) GROUP BY 1 ORDER BY 2 DESC NULLS LAST`, p);
  const tot = rows.reduce((t, r) => ({ lf: t.lf + n0(r.lf), scrap_lf: t.scrap_lf + n0(r.scrap_lf), pieces: t.pieces + n0(r.pieces), sqft: t.sqft + n0(r.sqft), scrap_cost: t.scrap_cost + n0(r.scrap_cost) }),
    { lf: 0, scrap_lf: 0, pieces: 0, sqft: 0, scrap_cost: 0 });
  const q = [from, to]; const sq = scopeSql(scope, q);
  const { rows: [w] } = await db.query(`
    SELECT count(*) FILTER (WHERE w.status = 'done' AND ${LOCAL('w.actual_finish')} BETWEEN $1 AND $2)::int AS done_n,
      count(*) FILTER (WHERE w.status IN ('planned', 'in_progress', 'on_hold', 'qc'))::int AS open_n,
      COALESCE(sum(COALESCE(w.manual_minutes, w.est_minutes)) FILTER (WHERE w.status IN ('planned', 'in_progress', 'on_hold', 'qc')), 0) AS open_minutes,
      count(*) FILTER (WHERE w.status IN ('planned', 'in_progress', 'on_hold', 'qc') AND w.est_minutes IS NULL AND w.manual_minutes IS NULL)::int AS open_no_est,
      COALESCE(sum(COALESCE(w.manual_minutes, w.est_minutes)) FILTER (WHERE w.status = 'done' AND ${LOCAL('w.actual_finish')} BETWEEN $1 AND $2 AND w.actual_minutes IS NOT NULL AND COALESCE(w.manual_minutes, w.est_minutes) IS NOT NULL), 0) AS est_done,
      COALESCE(sum(w.actual_minutes) FILTER (WHERE w.status = 'done' AND ${LOCAL('w.actual_finish')} BETWEEN $1 AND $2 AND COALESCE(w.manual_minutes, w.est_minutes) IS NOT NULL), 0) AS act_done,
      count(*) FILTER (WHERE w.status = 'done' AND ${LOCAL('w.actual_finish')} BETWEEN $1 AND $2 AND o.need_by IS NOT NULL)::int AS due_n,
      count(*) FILTER (WHERE w.status = 'done' AND ${LOCAL('w.actual_finish')} BETWEEN $1 AND $2 AND ${LOCAL('w.actual_finish')} <= o.need_by)::int AS ontime_n
    FROM work_orders w JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id WHERE o.status <> 'cancelled' AND ${sq}`, q);
  const { rows: [t] } = await db.query(`
    SELECT COALESCE(sum(EXTRACT(epoch FROM (COALESCE(t.ended_at, now()) - t.started_at)) / 60) FILTER (WHERE t.kind = 'down'), 0) AS down_min,
      COALESCE(sum(EXTRACT(epoch FROM (COALESCE(t.ended_at, now()) - t.started_at)) / 60) FILTER (WHERE t.kind = 'run'), 0) AS run_min
    FROM work_order_time t WHERE ${LOCAL('t.started_at')} BETWEEN $1 AND $2`, [from, to]);
  const { rows: [dt] } = await db.query(`SELECT COALESCE(sum(EXTRACT(epoch FROM (LEAST(COALESCE(ends_at, now()), ($2::date + 1)::timestamp AT TIME ZONE '${TZ}') - GREATEST(starts_at, $1::date::timestamp AT TIME ZONE '${TZ}'))) / 60), 0) AS min
    FROM work_center_downtime WHERE starts_at < ($2::date + 1)::timestamp AT TIME ZONE '${TZ}' AND COALESCE(ends_at, now()) > $1::date::timestamp AT TIME ZONE '${TZ}'`, [from, to]);
  const { rows: [nc] } = await db.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE remake)::int AS remakes FROM nonconformances x JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE ${LOCAL('x.opened_at')} BETWEEN $1 AND $2 AND x.status <> 'rejected' AND ${sq}`, q);
  const { rows: [lead] } = await db.query(`SELECT avg(${LOCAL('o.completed_at')} - ${LOCAL('o.approved_at')})::numeric AS days FROM orders o JOIN customers c ON c.customer_id = o.customer_id
    WHERE ${LOCAL('o.completed_at')} BETWEEN $1 AND $2 AND o.approved_at IS NOT NULL AND ${sq}`, q);
  const { rows: [qcr] } = await db.query(`SELECT count(*)::int AS n FROM production_runs r WHERE ${LOCAL('r.run_at')} BETWEEN $1 AND $2 AND r.scrap_class IS NOT NULL AND r.scrap_reason = 'qc_reject'`, [from, to]).catch(() => ({ rows: [{ n: null }] }));
  return {
    rows: rows.map((r) => ({ ...r, lf: r1(r.lf), scrap_lf: r1(r.scrap_lf), sqft: r1(r.sqft), pieces: n0(r.pieces), scrap_cost: r2(r.scrap_cost), scrap_pct: n0(r.lf) > 0 ? r1((n0(r.scrap_lf) / n0(r.lf)) * 100) : null })),
    total: { ...tot, lf: r1(tot.lf), sqft: r1(tot.sqft), scrap_lf: r1(tot.scrap_lf), scrap_cost: r2(tot.scrap_cost), scrap_pct: tot.lf > 0 ? r1((tot.scrap_lf / tot.lf) * 100) : null },
    wo: { ...w, open_minutes: n0(w.open_minutes), est_done: n0(w.est_done), act_done: n0(w.act_done), on_time: w.due_n ? r1((w.ontime_n / w.due_n) * 100) : null },
    run_hours: r1(n0(t.run_min) / 60), down_hours: r1((n0(t.down_min) + n0(dt.min)) / 60), ncr: nc.n, remakes: nc.remakes, lead_days: lead.days === null ? null : r1(lead.days),
    qc_rejects: qcr.n,
  };
}

// ---- inventory and purchasing -----------------------------------------------------------------
async function inventory(db, { today = D.today() } = {}) {
  const st = await stock(db);
  // Coil consumed over the last 365 days, at its own cost: the cost of goods for turnover.
  const { rows: [used] } = await db.query(`SELECT COALESCE(sum(r.lf_used * COALESCE(r.unit_cost, c.cost_per_lf, 0)), 0) AS cost, COALESCE(sum(r.lf_used), 0) AS lf
    FROM production_runs r JOIN coils c USING (coil_id) WHERE r.run_at > now() - interval '365 days'`);
  const turnover = st.coil_value > 0 ? r1(Number(used.cost) / st.coil_value) : null;
  const daysSupply = Number(used.lf) > 0 ? Math.round(st.available_lf / (Number(used.lf) / 365)) : null;
  const { rows: aging } = await db.query(`SELECT CASE WHEN received_on IS NULL THEN 'Unknown' WHEN current_date - received_on <= 90 THEN '0-90 days' WHEN current_date - received_on <= 180 THEN '91-180 days'
      WHEN current_date - received_on <= 365 THEN '181-365 days' ELSE 'Over a year' END AS bucket, count(*)::int AS coils, sum(current_lf) AS lf, sum(current_lf * COALESCE(cost_per_lf, 0)) AS value
    FROM coils WHERE status IN ('received', 'in_stock', 'on_machine') AND current_lf > 0 GROUP BY 1 ORDER BY min(COALESCE(current_date - received_on, 99999))`);
  const { rows: adj } = await db.query(`SELECT t.txn_type::text AS kind, count(*)::int AS n, sum(t.lf_delta) AS lf FROM coil_transactions t
    WHERE t.txn_type IN ('reweigh_adjust', 'scrap', 'return_to_vendor') AND t.occurred_at > now() - interval '90 days' GROUP BY 1`);
  const { rows: [rem] } = await db.query('SELECT COALESCE(sum(f.qty_on_hand), 0) AS n FROM v_finished_goods f WHERE f.qty_on_hand > 0 AND f.is_remnant').catch(() => ({ rows: [{ n: null }] }));
  const { rows: trend } = await db.query(`SELECT to_char(date_trunc('month', p.approved_at AT TIME ZONE '${TZ}'), 'YYYY-MM') AS month, g.gauge, round(avg(l.unit_cost / NULLIF(l.est_lf / NULLIF(l.qty, 0), 0))::numeric, 3) AS per_lf,
      count(*)::int AS lines
    FROM purchase_order_lines l JOIN purchase_orders p USING (po_id) LEFT JOIN gauges g ON g.gauge_id = l.gauge_id
    WHERE l.kind IN ('coil', 'slit_coil') AND p.approved_at > now() - interval '18 months' AND l.est_lf > 0 GROUP BY 1, 2 ORDER BY 1, 2`).catch(() => ({ rows: [] }));
  const Plan = require('./purchasing-plan');
  const coilPlans = await Plan.coilPlans(db, { today: new Date(`${today}T12:00:00Z`) }).catch(() => []);
  const supplyPlans = await Plan.supplyPlans(db, { today: new Date(`${today}T12:00:00Z`) }).catch(() => []);
  const below = [...coilPlans, ...supplyPlans].filter((x) => x.below);
  const short = coilPlans.filter((x) => Number(x.short) > 0);
  const { rows: shortOrders } = await db.query("SELECT count(DISTINCT order_id)::int AS n FROM orders WHERE material_status = 'short' AND status IN ('confirmed', 'in_production')").catch(() => ({ rows: [{ n: null }] }));
  // The slow-moving setting on the purchasing page (finding 11), not a fixed 90 days.
  const slowDays = (await require('./purchasing').settings(db)).slowDays;
  const { rows: slow } = await db.query(`SELECT c.coil_tag, col.name AS color, g.gauge, c.width_in, c.current_lf, c.current_lf * COALESCE(c.cost_per_lf, 0) AS value,
      (SELECT max(r.run_at) FROM production_runs r WHERE r.coil_id = c.coil_id) AS last_used, c.received_on
    FROM coils c LEFT JOIN colors col USING (color_id) LEFT JOIN gauges g USING (gauge_id)
    WHERE c.status IN ('received', 'in_stock') AND c.current_lf > 0
      AND COALESCE((SELECT max(r.run_at) FROM production_runs r WHERE r.coil_id = c.coil_id), c.received_on::timestamptz, c.created_at) < now() - make_interval(days => $1)
    ORDER BY value DESC NULLS LAST LIMIT 50`, [slowDays]);
  const suppliers = await Plan.supplierPerformance(db).catch(() => []);
  return { ...st, used_cost_365: r2(used.cost), used_lf_365: r1(used.lf), turnover, days_supply: daysSupply, aging, adjustments: adj, remnant_pieces: rem.n, price_trend: trend,
    below: below.length, below_list: below.slice(0, 30), short: short.length, short_orders: shortOrders[0].n, slow, slow_days: slowDays, suppliers };
}

// ---- money (CRM and QuickBooks) -----------------------------------------------------------------
async function money(db, from, to, scope = 'all') {
  const s = await sales(db, from, to, scope);
  const pr = await profit(db, from, to, scope);
  const snap = await snapshot(db, scope);
  const p = []; const sc = scopeSql(scope, p);
  const { rows: uninvoiced } = await db.query(`SELECT o.order_id, o.order_number, c.display_name, o.status::text AS status, t.pre_tax_total AS amount, o.ready_at, o.qbo_sync_status::text AS sync
    FROM orders o JOIN v_order_totals t USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE o.status IN ('ready', 'completed') AND o.qbo_invoice_id IS NULL AND ${sc} ORDER BY o.ready_at NULLS LAST LIMIT 100`, p);
  const { rows: jobs } = await db.query(`SELECT j.job_id, j.order_id, o.order_number, j.kind, j.status, j.attempts, j.last_error, j.created_at FROM qbo_jobs j LEFT JOIN orders o USING (order_id)
    WHERE j.status IN ('failed', 'pending') ORDER BY j.created_at DESC LIMIT 50`).catch(() => ({ rows: [] }));
  const { rows: checks } = await db.query(`SELECT k.order_id, o.order_number, k.problem, k.checked_at FROM qbo_invoice_checks k JOIN orders o USING (order_id) WHERE k.problem IS NOT NULL ORDER BY k.checked_at DESC LIMIT 50`).catch(() => ({ rows: [] }));
  const q = []; const sq = scopeSql(scope, q);
  const { rows: neg } = await db.query(`SELECT o.order_id, o.order_number, c.display_name, (pc.data->>'revenue')::numeric AS revenue, (pc.data->>'gp')::numeric AS gp, (pc.data->>'margin')::numeric AS margin,
      (pc.data->>'total')::numeric AS cost, (pc.data->>'est_total')::numeric AS est_cost, pc.stage
    FROM profit_cache pc JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE o.status <> 'cancelled' AND ${sq} AND (COALESCE((pc.data->>'gp')::numeric, (pc.data->>'gp_known')::numeric) < 0 OR ((pc.data->>'est_total')::numeric > 0 AND (pc.data->>'total')::numeric > (pc.data->>'est_total')::numeric * 1.15))
    ORDER BY COALESCE((pc.data->>'gp')::numeric, (pc.data->>'gp_known')::numeric) LIMIT 50`, q);
  const { rows: [sync] } = await db.query('SELECT max(created_at) AS at FROM qbo_sync_log WHERE succeeded').catch(() => ({ rows: [{ at: null }] }));
  const { rows: [conn] } = await db.query('SELECT count(*)::int AS n, max(ar_checked_at) AS ar_checked FROM qbo_connection').catch(() => ({ rows: [{ n: 0, ar_checked: null }] }));
  const ard = { value: conn.ar_checked };
  const Dispatch = require('./dispatch');
  const dp = [from, to]; const ds = scopeSql(scope, dp);
  const { rows: deliv } = await db.query(`SELECT o.order_id, o.delivery_charge FROM orders o JOIN customers c ON c.customer_id = o.customer_id
    WHERE ${LOCAL('o.completed_at')} BETWEEN $1 AND $2 AND o.status IN ('completed', 'invoiced') AND o.fulfillment <> 'pickup' AND ${ds}`, dp);
  let dCost = 0; let dCharge = 0;
  for (const d of deliv) { dCharge += Number(d.delivery_charge || 0); dCost += (await Dispatch.orderDeliveryCost(db, d.order_id)).total; }
  return {
    sales: s, profit: pr, snap, uninvoiced, jobs, checks, negative: neg, qbo_connected: conn.n > 0,
    fresh: { ar: snap.ar.fresh, balances: snap.credit.fresh, last_sync: sync.at, ar_synced: ard ? ard.value : null },
    delivery: { charge: r2(dCharge), cost: r2(dCost), profit: r2(dCharge - dCost), n: deliv.length },
  };
}

// ---- goals --------------------------------------------------------------------------------------
const METRICS = {
  revenue: 'Confirmed sales ($)', gross_profit: 'Gross profit ($)', margin_pct: 'Gross margin (%)', new_customers: 'New customers', lf_produced: 'Linear feet made',
  scrap_pct: 'Scrap (% of coil used, lower is better)', on_time_delivery_pct: 'On-time delivery (%)', market_revenue: 'Market sales ($)', salesperson_revenue: 'Salesperson sales ($)',
};
const LOWER_BETTER = new Set(['scrap_pct']);
const RATE = new Set(['margin_pct', 'scrap_pct', 'on_time_delivery_pct']);
function goalPeriod(g) {
  const s = iso(new Date(g.period_start));
  const [y, m] = s.split('-').map(Number);
  if (g.period_kind === 'year') return { from: `${y}-01-01`, to: `${y}-12-31` };
  if (g.period_kind === 'quarter') { const q = Math.floor((m - 1) / 3) * 3; return { from: ymd(y, q, 1), to: ymd(y, q + 3, 0) }; }
  return { from: ymd(y, m - 1, 1), to: ymd(y, m, 0) };
}
// The share of the period's goal expected by a day, using the month weights (equal if not set).
async function expectedShare(db, from, to, upto) {
  const { rows } = await db.query('SELECT year, month, weight FROM goal_month_weights');
  const w = new Map(rows.map((r) => [`${r.year}-${r.month}`, Number(r.weight)]));
  let total = 0; let done = 0;
  for (let d = from; d <= to; d = add(d, 1)) {
    const [y, m] = d.split('-').map(Number);
    const daysIn = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const dayW = (w.has(`${y}-${m}`) ? w.get(`${y}-${m}`) : 1) / daysIn;
    total += dayW; if (d <= upto) done += dayW;
  }
  return total > 0 ? done / total : 0;
}
async function goalActual(db, g, from, to) {
  if (g.metric === 'revenue') return (await sales(db, from, to)).confirmed;
  if (g.metric === 'gross_profit') return (await profit(db, from, to)).gp;
  if (g.metric === 'margin_pct') return (await profit(db, from, to)).margin;
  if (g.metric === 'new_customers') {
    const { rows: [r] } = await db.query(`SELECT count(*)::int AS n FROM (SELECT customer_id, min(${LOCAL('approved_at')}) AS f FROM orders WHERE approved_at IS NOT NULL AND status <> 'cancelled' GROUP BY 1) x WHERE f BETWEEN $1 AND $2`, [from, to]);
    return r.n;
  }
  if (g.metric === 'lf_produced' || g.metric === 'scrap_pct') { const m = await manufacturing(db, from, to); return g.metric === 'lf_produced' ? m.total.lf : m.total.scrap_pct; }
  if (g.metric === 'on_time_delivery_pct') {
    const { rows: [r] } = await db.query(`SELECT count(*) FILTER (WHERE s.appt_on IS NOT NULL)::int AS n, count(*) FILTER (WHERE s.appt_on IS NOT NULL AND ${LOCAL('s.done_at')} <= s.appt_on)::int AS ok
      FROM shipments s WHERE s.status = 'delivered' AND ${LOCAL('s.done_at')} BETWEEN $1 AND $2`, [from, to]);
    return r.n ? r1((r.ok / r.n) * 100) : null;
  }
  if (g.metric === 'market_revenue') { const gg = await geo(db, from, to); const row = gg.rows.find((x) => x.key === g.scope); return row ? row.revenue : 0; }
  if (g.metric === 'salesperson_revenue') { const os = await orderRows(db, from, to); return r2(os.filter((o) => o.salesperson === g.scope).reduce((t, o) => t + o.amount, 0)); }
  return null;
}
async function goals(db, { today = D.today() } = {}) {
  const { rows } = await db.query('SELECT * FROM goals ORDER BY period_start DESC, metric, scope');
  const out = [];
  for (const g of rows) {
    const { from, to } = goalPeriod(g);
    const upto = today < to ? today : to;
    const started = today >= from;
    const actual = started ? await goalActual(db, g, from, upto) : null;
    const target = Number(g.target);
    const share = started ? await expectedShare(db, from, to, upto) : 0;
    const rate = RATE.has(g.metric);
    // Forecast: for amounts, the actual so far grown by the seasonal share still to come.
    const forecast = actual === null ? null : rate ? actual : share > 0 ? r2(actual / share) : null;
    const pct = actual === null || !target ? null : LOWER_BETTER.has(g.metric) ? r1((target / Math.max(actual, 0.0001)) * 100) : r1((actual / target) * 100);
    const remaining = actual === null || rate ? null : r2(Math.max(target - actual, 0));
    const daysLeft = Math.max(daysBetween(upto, to) - 1, 0);
    out.push({ ...g, from, to, actual, target, pct, remaining, forecast, expected_share: r1(share * 100), on_pace: actual === null ? null : rate ? (LOWER_BETTER.has(g.metric) ? actual <= target : actual >= target) : actual >= target * share,
      pace_per_day: remaining !== null && daysLeft > 0 ? r2(remaining / daysLeft) : null, days_left: daysLeft, done: today > to });
  }
  return out;
}

// ---- exception center --------------------------------------------------------------------------
// Each problem gets a key from what it's about, so the same problem is listed once however
// often it's looked at. What people did (acknowledged, assigned, resolved) is kept by key.
async function exceptions(db, { today = D.today(), record = false } = {}) {
  const list = [];
  const add2 = (x) => list.push(x);
  const bd = await bdSettings(db);
  const q = async (sql, params = []) => (await db.query(sql, params).catch((err) => { console.error('exceptions', err.message); return { rows: [] }; })).rows;
  // Scrap alert limit from Cost setup (finding 11); none set = no scrap exceptions.
  const scrapPct = (await require('./job-cost').settings(db)).alerts.scrapPct;
  for (const r of await q(`SELECT o.order_id, o.order_number, c.display_name, t.pre_tax_total AS amount, o.created_by, ${LOCAL('now()')} - ${LOCAL('o.created_at')} AS age
      FROM orders o JOIN v_order_totals t USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
      WHERE o.status = 'quote' AND COALESCE(o.quote_expires_on, ${LOCAL('o.created_at')} + 30) >= ${LOCAL('now()')} AND ${LOCAL('now()')} - ${LOCAL('o.created_at')} >= $1
        AND NOT EXISTS (SELECT 1 FROM follow_ups f WHERE f.order_id = o.order_id AND f.status = 'open') AND NOT EXISTS (SELECT 1 FROM customer_activities a WHERE a.order_id = o.order_id AND a.done_at > now() - interval '7 days')`, [bd.followUpDays])) {
    add2({ key: `quote_follow:${r.order_id}`, kind: 'Quote waiting on a follow-up', dept: 'Sales', severity: Number(r.amount) >= bd.highQuote ? 'high' : 'low', owner: r.created_by,
      title: `${r.order_number} ${r.display_name}: $${Math.round(r.amount).toLocaleString()} quote, ${r.age} days old`, action: 'Call the customer, or set a follow-up', link: `/orders/${r.order_id}` });
  }
  for (const r of await q(`SELECT o.order_id, o.order_number, c.display_name, o.need_by, COALESCE(o.promised_on, o.need_by) AS due, o.est_complete_on
      FROM orders o JOIN customers c USING (customer_id) WHERE o.status IN ('confirmed', 'in_production') AND COALESCE(o.promised_on, o.need_by) IS NOT NULL
        AND (COALESCE(o.promised_on, o.need_by) < ${LOCAL('now()')} OR (o.est_complete_on IS NOT NULL AND o.est_complete_on > COALESCE(o.promised_on, o.need_by)))`)) {
    const late = iso(new Date(r.due)) < today;
    add2({ key: `due_risk:${r.order_id}:${iso(new Date(r.due))}`, kind: late ? 'Order past its due date' : 'Order likely to miss its due date', dept: 'Production', severity: late ? 'high' : 'medium',
      title: `${r.order_number} ${r.display_name}: due ${iso(new Date(r.due))}${r.est_complete_on ? `, estimated ${iso(new Date(r.est_complete_on))}` : ''}`, action: 'Reschedule, or tell the customer', link: `/orders/${r.order_id}` });
  }
  for (const r of await q(`SELECT o.order_id, o.order_number, c.display_name FROM orders o JOIN customers c USING (customer_id) WHERE o.material_status = 'short' AND o.status IN ('confirmed', 'in_production')`)) {
    add2({ key: `short:${r.order_id}`, kind: 'Not enough material', dept: 'Purchasing', severity: 'high', title: `${r.order_number} ${r.display_name}`, action: 'Order coil or change the reservation', link: `/orders/${r.order_id}` });
  }
  for (const r of await q(`SELECT p.po_id, p.po_number, s.name, p.expected_on FROM purchase_orders p JOIN suppliers s USING (supplier_id)
      WHERE p.status IN ('approved', 'sent', 'acknowledged', 'partial', 'in_transit') AND p.expected_on < ${LOCAL('now()')}`)) {
    add2({ key: `po_late:${r.po_id}:${iso(new Date(r.expected_on))}`, kind: 'Purchase order late', dept: 'Purchasing', severity: 'medium', title: `${r.po_number} ${r.name}: expected ${iso(new Date(r.expected_on))}`, action: 'Call the supplier; update the date', link: `/purchasing/orders/${r.po_id}` });
  }
  for (const r of await q(`SELECT o.order_id, o.order_number, c.display_name, o.deposit_balance FROM orders o JOIN customers c USING (customer_id)
      WHERE o.status IN ('confirmed', 'in_production') AND (o.deposit_required_pct IS NOT NULL OR o.qbo_deposit_invoice_id IS NOT NULL) AND o.deposit_paid_at IS NULL`)) {
    add2({ key: `deposit:${r.order_id}`, kind: 'Deposit not paid', dept: 'Office', severity: 'medium', title: `${r.order_number} ${r.display_name}${r.deposit_balance ? `: $${Math.round(r.deposit_balance).toLocaleString()} due` : ''}`, action: 'Ask for the deposit', link: `/orders/${r.order_id}` });
  }
  for (const r of await q(`SELECT c.customer_id, c.display_name, c.credit_hold_reason, count(o.order_id)::int AS n FROM customers c JOIN orders o USING (customer_id)
      WHERE c.credit_hold AND o.status IN ('confirmed', 'in_production', 'ready') GROUP BY 1, 2, 3`)) {
    add2({ key: `hold:${r.customer_id}`, kind: 'Customer on credit hold with open orders', dept: 'Office', severity: 'high', title: `${r.display_name}: ${r.n} open order${r.n === 1 ? '' : 's'} (${r.credit_hold_reason || 'no reason'})`, action: 'Collect, or approve an exception', link: `/customers/${r.customer_id}` });
  }
  try {
    const cap = await require('./schedule').capacity(db, today, 7);
    for (const c of cap.filter((x) => x.overloaded)) add2({ key: `bottleneck:${c.center.work_center_id}:${today}`, kind: 'Machine booked past its hours (next 7 days)', dept: 'Production', severity: 'medium',
      title: `${c.center.name}: ${Math.round(c.total.scheduled / 60)} h booked, ${Math.round(c.total.available / 60)} h open`, action: 'Move work or add hours', link: '/schedule' });
  } catch (err) { console.error('exceptions capacity', err.message); }
  for (const r of await q(`SELECT w.work_order_id, w.seq, w.status, w.hold_reason, o.order_number, o.order_id FROM work_orders w JOIN orders o USING (order_id) WHERE w.status IN ('qc', 'on_hold') AND o.status <> 'cancelled'`)) {
    add2({ key: `wo_${r.status}:${r.work_order_id}`, kind: r.status === 'qc' ? 'Waiting for QC' : 'Work order on hold', dept: 'Production', severity: r.status === 'qc' ? 'low' : 'medium',
      title: `${r.order_number} W${r.seq}${r.hold_reason ? `: ${r.hold_reason}` : ''}`, action: r.status === 'qc' ? 'Do the QC check' : 'Clear the hold', link: `/work-orders/${r.work_order_id}` });
  }
  // QuickBooks numbers getting old (connected, but history not read for 2 days).
  for (const r of await q("SELECT ar_checked_at FROM qbo_connection WHERE ar_checked_at IS NULL OR ar_checked_at < now() - interval '2 days'")) {
    add2({ key: `qbo_stale:${r.ar_checked_at ? new Date(r.ar_checked_at).toISOString().slice(0, 10) : 'never'}`, kind: 'QuickBooks numbers are old', dept: 'Office', severity: 'medium',
      title: `Payments and balances last read ${r.ar_checked_at ? new Date(r.ar_checked_at).toISOString().slice(0, 10) : 'never'}`, action: 'Check the QuickBooks connection on the Admin page', link: '/admin/quickbooks' });
  }
  for (const r of await q("SELECT j.job_id, j.order_id, o.order_number, j.kind, j.last_error FROM qbo_jobs j LEFT JOIN orders o USING (order_id) WHERE j.status = 'failed'")) {
    add2({ key: `qbo:${r.job_id}`, kind: 'QuickBooks didn\'t take it', dept: 'Office', severity: 'high', title: `${r.order_number || ''} ${r.kind}: ${String(r.last_error || '').slice(0, 120)}`, action: 'Fix it on the Invoice check page', link: '/admin/quickbooks/invoices' });
  }
  for (const r of await q(`SELECT o.order_id, o.order_number, c.display_name, o.ready_at, ${LOCAL('now()')} - ${LOCAL('o.ready_at')} AS days FROM orders o JOIN customers c USING (customer_id)
      WHERE o.status = 'ready' AND o.fulfillment = 'pickup' AND o.ready_at < now() - interval '3 days'`)) {
    add2({ key: `pickup:${r.order_id}`, kind: 'Ready, not picked up', dept: 'Office', severity: r.days > 14 ? 'medium' : 'low', title: `${r.order_number} ${r.display_name}: ready ${r.days} days`, action: 'Call to set a pickup', link: '/pickups' });
  }
  for (const r of await q(`SELECT o.order_id, o.order_number, c.display_name, COALESCE((pc.data->>'gp')::numeric, (pc.data->>'gp_known')::numeric) AS gp,
      COALESCE((pc.data->>'margin')::numeric, round((pc.data->>'gp_known')::numeric / NULLIF((pc.data->>'revenue')::numeric, 0) * 100, 1)) AS margin FROM profit_cache pc JOIN orders o USING (order_id)
      JOIN customers c ON c.customer_id = o.customer_id WHERE o.status <> 'cancelled' AND COALESCE((pc.data->>'gp')::numeric, (pc.data->>'gp_known')::numeric) < 0 AND o.updated_at > now() - interval '120 days'`)) {
    add2({ key: `loss:${r.order_id}`, kind: 'Job losing money', dept: 'Management', severity: 'high', title: `${r.order_number} ${r.display_name}: ${r.margin}% margin`, action: 'Check the job cost', link: `/orders/${r.order_id}#profit`, sensitive: true });
  }
  for (const r of await q(`SELECT o.order_id, o.order_number, c.display_name, sum(r.scrap_lf) AS scrap, sum(r.lf_used) AS lf FROM production_runs r JOIN order_items oi USING (order_item_id) JOIN orders o USING (order_id)
      JOIN customers c ON c.customer_id = o.customer_id WHERE r.run_at > now() - interval '30 days' GROUP BY 1, 2, 3 HAVING $1::numeric IS NOT NULL AND sum(r.lf_used) > 0 AND sum(r.scrap_lf) / sum(r.lf_used) * 100 > $1`, [scrapPct])) {
    add2({ key: `waste:${r.order_id}`, kind: `High scrap on a job (over ${scrapPct}%)`, dept: 'Production', severity: 'medium', title: `${r.order_number} ${r.display_name}: ${r1((r.scrap / r.lf) * 100)}% scrap`, action: 'Find the cause; report a remake if needed', link: `/orders/${r.order_id}` });
  }
  for (const r of await q(`SELECT d.downtime_id, w.name, d.starts_at, d.reason FROM work_center_downtime d JOIN work_centers w USING (work_center_id) WHERE d.kind = 'maintenance' AND d.starts_at BETWEEN now() AND now() + interval '14 days'`)) {
    add2({ key: `maint:${r.downtime_id}`, kind: 'Machine maintenance coming up', dept: 'Production', severity: 'low', title: `${r.name}: ${new Date(r.starts_at).toLocaleDateString('en-US', { timeZone: TZ })} ${r.reason || ''}`, action: 'Plan work around it', link: '/schedule/downtime' });
  }
  for (const r of await q(`SELECT f.task_id, f.title, f.assigned_to, f.due_on, c.display_name, c.customer_id FROM follow_ups f JOIN customers c USING (customer_id) WHERE f.status = 'open' AND f.due_on < ${LOCAL('now()')}`)) {
    add2({ key: `follow_up:${r.task_id}`, kind: 'Follow-up overdue', dept: 'Sales', severity: 'low', owner: r.assigned_to, title: `${r.display_name}: ${r.title} (due ${iso(new Date(r.due_on))})`, action: 'Do it, or move the date', link: `/customers/${r.customer_id}#follow-ups` });
  }
  // What people did, and how long each has been showing.
  if (list.length) {
    // Recorded by the background tick, not by opening the page (finding 27).
    if (record) await db.query(`INSERT INTO exception_seen (key) SELECT unnest($1::text[]) ON CONFLICT (key) DO UPDATE SET last_seen = now()`, [list.map((x) => x.key)]);
    const { rows: seen } = await db.query('SELECT key, first_seen FROM exception_seen WHERE key = ANY($1)', [list.map((x) => x.key)]);
    const { rows: acts } = await db.query('SELECT * FROM exception_actions WHERE key = ANY($1)', [list.map((x) => x.key)]);
    const sm = new Map(seen.map((s) => [s.key, s.first_seen])); const am = new Map(acts.map((a) => [a.key, a]));
    for (const x of list) { x.first_seen = sm.get(x.key); x.age_days = x.first_seen ? Math.floor((Date.now() - new Date(x.first_seen)) / 86400000) : 0; x.action_row = am.get(x.key) || null; }
  }
  const rank = { high: 0, medium: 1, low: 2 };
  return list.sort((a, b) => rank[a.severity] - rank[b.severity] || b.age_days - a.age_days);
}
async function actOnException(db, key, action, { assignedTo = null, note = null, who }) {
  if (!['acknowledged', 'assigned', 'resolved', 'reopen'].includes(action)) throw new Error('Unknown action');
  if (action === 'reopen') await db.query('DELETE FROM exception_actions WHERE key = $1', [key]);
  else {
    await db.query(`INSERT INTO exception_actions (key, status, assigned_to, note, by_user) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (key) DO UPDATE SET status = EXCLUDED.status, assigned_to = COALESCE(EXCLUDED.assigned_to, exception_actions.assigned_to),
        note = COALESCE(EXCLUDED.note, exception_actions.note), by_user = EXCLUDED.by_user, at = now()`, [key, action, assignedTo, note, who]);
  }
  await db.query('INSERT INTO exception_log (key, action, note, by_user) VALUES ($1, $2, $3, $4)', [key, action, [assignedTo && `to ${assignedTo}`, note].filter(Boolean).join(': ') || null, who]);
}

// ---- follow-ups -------------------------------------------------------------------------------
async function addFollowUp(db, { customerId, orderId = null, title, assignedTo = null, dueOn, source = null, who }) {
  if (!customerId || !String(title || '').trim() || !/^\d{4}-\d{2}-\d{2}$/.test(dueOn || '')) throw new Error('A follow-up needs a customer, what to do and a day.');
  const { rows: [f] } = await db.query(`INSERT INTO follow_ups (customer_id, order_id, title, assigned_to, due_on, source, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING task_id`,
    [customerId, orderId, String(title).trim(), assignedTo, dueOn, source, who]);
  return f.task_id;
}
async function finishFollowUp(db, taskId, { outcome, kind = 'call', who, next = null }) {
  const { rows: [f] } = await db.query("UPDATE follow_ups SET status = 'done', outcome = $2, done_by = $3, done_at = now() WHERE task_id = $1 AND status = 'open' RETURNING *", [taskId, outcome || null, who]);
  if (!f) return null;
  await db.query('INSERT INTO customer_activities (customer_id, order_id, task_id, kind, note, outcome, done_by) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [f.customer_id, f.order_id, taskId, ['call', 'email', 'visit', 'text', 'note', 'quote_follow_up'].includes(kind) ? kind : 'note', f.title, outcome || null, who]);
  if (next && next.dueOn) await addFollowUp(db, { customerId: f.customer_id, orderId: f.order_id, title: next.title || f.title, assignedTo: f.assigned_to, dueOn: next.dueOn, source: f.source, who });
  return f;
}

module.exports = {
  PERIODS, SCOPES, METRICS, LISTS, period, scopeSql, sales, profit, snapshot, stock, pctChange, quoteCohort, orderRows, familyMix, groupSum, median, pipeline, lostReasons,
  bdSettings, customerStats, lists, bdSummary, placeOf, markets, marketFor, geo, related, manufacturing, inventory, money, goals, goalPeriod, expectedShare, exceptions,
  recordExceptions: () => exceptions({ query: require('./db').query }, { record: true }).then((l) => l.length),
  actOnException, addFollowUp, finishFollowUp, yearBack, daysBetween,
};
