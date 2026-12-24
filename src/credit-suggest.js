// Suggested credit limits (Tyler 2026-12-22), from the QuickBooks history the CRM keeps
// (ar_docs, ar_payments) and the CRM's own orders.
//
// For each customer:
//   busy month   the average of their three biggest months in the last year (roofing is seasonal)
//   pays in      days from invoice to the last payment, by dollars, over two years
//   usually owes busy month x (days to pay + 15) / 30: what they'd owe while paying on their usual cycle
// then less for paying late, money more than 60 days overdue, credit memos and refunds, cancelled
// orders and buying only now and then. Under 3 months of history: the starter limit. No credit
// application on file: no more than the cap for that. Never above the most the CRM will suggest.
// Rounded down to $500. A suggestion only: a person sets the limit.
const { query } = require('./db');

const DAY = 86400000;
const money = (n) => `$${Math.round(Number(n)).toLocaleString('en-US')}`;

async function settings(db = { query }) {
  const { rows } = await db.query(`SELECT key, value FROM app_settings
    WHERE key IN ('credit_starter_limit', 'credit_max_limit', 'credit_no_application_cap', 'lien_notice_over')`);
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const n = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
  return {
    starter: n(s.credit_starter_limit, 2500), max: n(s.credit_max_limit, 50000),
    noApplicationCap: s.credit_no_application_cap === '' ? null : n(s.credit_no_application_cap, 10000),
    lienOver: s.lien_notice_over === '' ? null : n(s.lien_notice_over, 10000),
  };
}

const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / DAY);

// One customer's numbers and suggestion. docs: their ar_docs rows; pays: ar_payments for their invoices.
function work(c, docs, pays, cancelled, s, today = new Date()) {
  const yearAgo = new Date(today - 365 * DAY);
  const inv = docs.filter((d) => d.kind === 'invoice' && !d.voided && Number(d.total) > 0);
  const year = inv.filter((d) => new Date(d.txn_date) >= yearAgo);
  const byMonth = new Map();
  for (const d of year) byMonth.set(ymd(d.txn_date).slice(0, 7), (byMonth.get(ymd(d.txn_date).slice(0, 7)) || 0) + Number(d.total));
  const months = [...byMonth.values()].sort((a, b) => b - a);
  const sales = months.reduce((a, b) => a + b, 0);
  const busy = months.length ? months.slice(0, 3).reduce((a, b) => a + b, 0) / Math.min(3, months.length) : 0;
  const allMonths = new Set(inv.map((d) => ymd(d.txn_date).slice(0, 7)));
  const first = inv.length ? inv.reduce((a, d) => (new Date(d.txn_date) < a ? new Date(d.txn_date) : a), new Date(inv[0].txn_date)) : null;
  const historyMonths = first ? Math.floor((today - first) / (30.4 * DAY)) : 0;

  const paid = inv.filter((d) => d.paid_on);
  const w = paid.reduce((a, d) => a + Number(d.total), 0);
  const avgDays = w ? paid.reduce((a, d) => a + Number(d.total) * Math.max(0, daysBetween(d.txn_date, d.paid_on)), 0) / w : null;
  const sortedDays = paid.map((d) => Math.max(0, daysBetween(d.txn_date, d.paid_on))).sort((a, b) => a - b);
  const worstDays = sortedDays.length ? sortedDays[Math.min(sortedDays.length - 1, Math.floor(sortedDays.length * 0.9))] : null;
  // Late: paid (or still open) more than 5 days after it was due, by dollars.
  const due = inv.filter((d) => d.due_date && (d.paid_on || new Date(d.due_date) < new Date(today - 5 * DAY)));
  const dueW = due.reduce((a, d) => a + Number(d.total), 0);
  const isLate = (d) => (d.paid_on ? daysBetween(d.due_date, d.paid_on) > 5 : Number(d.balance) > 0);
  const lateShare = dueW ? due.filter(isLate).reduce((a, d) => a + Number(d.total), 0) / dueW : 0;
  const lateDays = due.filter((d) => d.paid_on && isLate(d)).map((d) => daysBetween(d.due_date, d.paid_on));
  const avgLate = lateDays.length ? lateDays.reduce((a, b) => a + b, 0) / lateDays.length : 0;
  const owedNow = inv.reduce((a, d) => a + Math.max(0, Number(d.balance) || 0), 0);
  const overdue60 = inv.filter((d) => d.due_date && Number(d.balance) > 0 && new Date(d.due_date) < new Date(today - 60 * DAY))
    .reduce((a, d) => a + Number(d.balance), 0);
  // The most they owed at once: invoices add, payments take off, in date order.
  const events = [...inv.map((d) => [ymd(d.txn_date), Number(d.total)]), ...pays.map((p) => [ymd(p.paid_on), -Number(p.amount)])]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : b[1] - a[1]));
  let run = 0;
  let peakOwed = 0;
  for (const [, amt] of events) { run += amt; peakOwed = Math.max(peakOwed, run); }
  const credits = docs.filter((d) => d.kind !== 'invoice' && new Date(d.txn_date) >= yearAgo).reduce((a, d) => a + Number(d.total), 0);
  // Slowing down: the last 90 days' payments took 10+ days longer than the year before.
  const recent = paid.filter((d) => new Date(d.paid_on) >= new Date(today - 90 * DAY));
  const before = paid.filter((d) => new Date(d.paid_on) < new Date(today - 90 * DAY) && new Date(d.paid_on) >= new Date(today - 455 * DAY));
  const avgOf = (ds) => (ds.length ? ds.reduce((a, d) => a + daysBetween(d.txn_date, d.paid_on), 0) / ds.length : null);
  const recentDays = avgOf(recent);
  const beforeDays = avgOf(before);
  const last6 = year.filter((d) => new Date(d.txn_date) >= new Date(today - 182 * DAY)).reduce((a, d) => a + Number(d.total), 0);

  const stats = {
    sales_12m: Math.round(sales), busy_month: Math.round(busy), months_bought_12m: byMonth.size, months_bought: allMonths.size,
    history_months: historyMonths, avg_days: avgDays === null ? null : Math.round(avgDays), worst_days: worstDays,
    late_pct: Math.round(lateShare * 100), avg_days_late: Math.round(avgLate), owed_now: Math.round(owedNow),
    overdue_60: Math.round(overdue60), peak_owed: Math.round(peakOwed), credits_12m: Math.round(credits),
    recent_days: recentDays === null ? null : Math.round(recentDays), before_days: beforeDays === null ? null : Math.round(beforeDays),
    trend: sales > 0 ? Math.round(((last6 / sales) * 2 - 1) * 100) : null, cancelled_12m: cancelled,
  };
  const reasons = [];
  const flags = [];
  let value;
  if (historyMonths < 3 || allMonths.size < 3 || !paid.length) {
    value = s.starter;
    reasons.push(`Less than 3 months of buying and paying history, so the starter limit (${money(s.starter)}).`);
  } else {
    const cycle = Math.max(1, ((avgDays ?? 30) + 15) / 30);
    value = busy * cycle;
    reasons.push(`Busy months run about ${money(busy)}, and they pay in about ${stats.avg_days} days, so they'd usually owe about ${money(value)}.`);
    const late = lateShare <= 0.1 ? 1 : lateShare <= 0.3 ? 0.8 : lateShare <= 0.5 ? 0.6 : 0.4;
    if (late < 1) { value *= late; reasons.push(`${stats.late_pct}% of their invoices (by dollars) were paid late, about ${stats.avg_days_late} days past due: ${Math.round((1 - late) * 100)}% less.`); }
    if (overdue60 > 0) { value *= 0.5; reasons.push(`${money(overdue60)} is more than 60 days overdue now: half.`); flags.push('More than 60 days overdue'); }
    if (sales > 0 && credits / sales > 0.1) { value *= 0.8; reasons.push(`Credit memos and refunds were ${Math.round((credits / sales) * 100)}% of what they bought: 20% less.`); }
    if (cancelled >= 2) { value *= 0.9; reasons.push(`${cancelled} orders cancelled after they were placed this year: 10% less.`); }
    if (byMonth.size < 4) { value *= 0.8; reasons.push(`They bought in only ${byMonth.size} of the last 12 months: 20% less.`); }
  }
  if (c.personal_guarantee) reasons.push('Personal guarantee on file.');
  if (!c.credit_application_on && s.noApplicationCap !== null && value > s.noApplicationCap) {
    value = s.noApplicationCap;
    reasons.push(`No credit application on file, so no more than ${money(s.noApplicationCap)}.`);
  }
  if (value > s.max) { value = s.max; reasons.push(`Capped at the most the CRM suggests (${money(s.max)}).`); }
  value = Math.max(0, Math.floor(value / 500) * 500);
  if (value === 0) reasons.push('Deposit or payment up front only.');
  if (recentDays !== null && beforeDays !== null && recentDays > beforeDays + 10 && recentDays > 30) {
    flags.push(`Paying slower: ${Math.round(recentDays)} days lately, was ${Math.round(beforeDays)}`);
  }
  if (c.credit_limit !== null && owedNow > Number(c.credit_limit)) flags.push('Owes more than their limit');
  return { suggested: value, reasons, flags, stats };
}

// Suggestions for every customer with history (or a limit), or one customer.
async function suggestions({ customerId = null } = {}) {
  const s = await settings();
  const { rows: custs } = await query(`SELECT c.customer_id, c.display_name, c.credit_limit, c.credit_hold, c.personal_guarantee,
      c.credit_application_on, c.payment_terms
    FROM customers c WHERE c.active AND ($1::int IS NULL OR c.customer_id = $1)
      AND ($1::int IS NOT NULL OR c.credit_limit IS NOT NULL OR EXISTS (SELECT 1 FROM ar_docs d WHERE d.customer_id = c.customer_id))
    ORDER BY lower(c.display_name)`, [customerId]);
  if (!custs.length) return [];
  const ids = custs.map((c) => c.customer_id);
  const { rows: docs } = await query(`SELECT * FROM ar_docs WHERE customer_id = ANY($1) AND txn_date >= current_date - 731`, [ids]);
  const { rows: pays } = await query(`SELECT d.customer_id, p.paid_on, p.amount FROM ar_payments p
    JOIN ar_docs d ON d.kind = 'invoice' AND d.qbo_id = p.qbo_invoice WHERE d.customer_id = ANY($1)`, [ids]);
  const { rows: cancels } = await query(`SELECT customer_id, count(*)::int AS n FROM orders WHERE customer_id = ANY($1)
    AND status = 'cancelled' AND approved_at IS NOT NULL AND updated_at > now() - interval '1 year' GROUP BY customer_id`, [ids]);
  // Only orders cancelled after they were made (approved_at set) count; a cancelled quote never
  // was an order (finding 7: ordered_on is filled in on every quote).
  const group = (rows) => rows.reduce((m, r) => m.set(r.customer_id, [...(m.get(r.customer_id) || []), r]), new Map());
  const docsBy = group(docs);
  const paysBy = group(pays);
  const cancelBy = new Map(cancels.map((r) => [r.customer_id, r.n]));
  return custs.map((c) => ({ customer: c, ...work(c, docsBy.get(c.customer_id) || [], paysBy.get(c.customer_id) || [], cancelBy.get(c.customer_id) || 0, s) }));
}

module.exports = { settings, suggestions, work };
