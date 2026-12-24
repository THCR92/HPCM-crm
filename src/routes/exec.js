// Executive pages (Tyler 2026-12-23, Priority 10). The shop board stays as it is; these are
// separate pages for ownership, managers, sales and business development.
const { query, tx } = require('../db');
const { html, raw, layout, num } = require('../html');
const { need, can, userName, currentUser } = require('../auth');
const E = require('../exec');
const D = require('../denver');

const router = require('../async-router')();
const money = (n) => (n === null || n === undefined || Number.isNaN(Number(n)) ? '—' : `${Number(n) < 0 ? '−' : ''}$${Math.abs(Math.round(Number(n))).toLocaleString('en-US')}`);
const pct = (n) => (n === null || n === undefined ? '—' : `${Number(n).toFixed(1)}%`);
const iso = (d) => (!d ? '' : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const when = (d) => (d ? new Date(d).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' }) : 'never');
const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const costs = () => can('costs');
const FAMILY = { panel: 'Panels', trim: 'Trim', custom_trim: 'Custom trim', flat_sheet: 'Flat sheets', downspout: 'Gutter supplies', boot: 'Pipe boots', jack: 'Roof jacks',
  fastener: 'Screws and clips', accessory: 'Accessories', service: 'Services', delivery: 'Delivery' };
const TYPE = require('../customer-types').TYPE_LABEL;

// ---- shared bits ------------------------------------------------------------------------------
function ctx(req) {
  const q = req.query;
  const p = E.period(q.period || 'mtd', { from: q.from, to: q.to });
  const scope = /^(all|external|related|c:\d+)$/.test(q.scope || '') ? q.scope : 'all';
  return { p, scope, q };
}
const PAGES = [['/exec', 'Overview', 'executive'], ['/exec/sales', 'Sales', 'executive'], ['/exec/bizdev', 'Business development', 'bizdev|executive'], ['/exec/markets', 'Markets', 'executive'],
  ['/exec/related', 'Related companies', 'executive'], ['/exec/manufacturing', 'Manufacturing', 'executive'], ['/exec/inventory', 'Inventory and purchasing', 'executive'],
  ['/exec/money', 'Money', 'executive'], ['/exec/goals', 'Goals', 'executive'], ['/exec/exceptions', 'Exception center', 'executive'], ['/exec/definitions', 'How numbers are worked out', 'bizdev|executive']];
const tabs = (active) => html`<nav class="exec-tabs no-print">${PAGES.filter(([, , p]) => p.split('|').some((x) => can(x))).map(([h, l]) => html`<a href="${h}" class="${h === active ? 'on' : ''}">${l}</a>`)}</nav>`;
async function filterBar(req, { page, periods = true, scopes = true, extra = '' }) {
  const { p, scope, q } = ctx(req);
  const user = currentUser();
  const { rows: saved } = user ? await query('SELECT * FROM saved_filters WHERE user_id = $1 AND page = $2 ORDER BY name', [user.user_id, page]) : { rows: [] };
  const { rows: rel } = scopes ? await query('SELECT customer_id, display_name FROM customers WHERE related_company ORDER BY display_name') : { rows: [] };
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(q).filter(([k]) => !['csv', 'notice', 'error'].includes(k)))).toString();
  return html`<form class="filters no-print" method="get">
    ${periods ? html`<label>Period<select name="period">${E.PERIODS.map(([k, l]) => html`<option value="${k}" ${k === p.key ? 'selected' : ''}>${l}</option>`)}</select></label>
      <label>From<input type="date" name="from" value="${p.key === 'custom' ? p.from : ''}"></label><label>To<input type="date" name="to" value="${p.key === 'custom' ? p.to : ''}"></label>` : ''}
    ${scopes ? html`<label>Business<select name="scope">${E.SCOPES.map(([k, l]) => html`<option value="${k}" ${k === scope ? 'selected' : ''}>${l}</option>`)}
      ${rel.map((c) => html`<option value="c:${c.customer_id}" ${scope === `c:${c.customer_id}` ? 'selected' : ''}>Only ${c.display_name}</option>`)}</select></label>` : ''}
    ${raw(String(extra))}
    <button class="btn">Show</button>
    ${saved.length ? html`<label>Saved<select onchange="if(this.value)location.search=this.value"><option value="">—</option>${saved.map((s) => html`<option value="?${s.query}">${s.name}</option>`)}</select></label>` : ''}
  </form>
  <form method="post" action="/exec/filters" class="inline-form no-print small exec-save"><input type="hidden" name="page" value="${page}"><input type="hidden" name="query" value="${qs}">
    <input name="name" placeholder="Name these filters" size="16" required><button class="btn small">Save filters</button>
    <button type="button" class="btn small" onclick="window.print()">Print</button></form>
  ${periods ? html`<p class="small muted">${p.label}: ${p.from} to ${p.to} (Denver days). Compared with ${p.prev.from} to ${p.prev.to}, and a year earlier ${p.ly.from} to ${p.ly.to}.
    ${p.partial ? html`<strong>Partial period:</strong> compared with the same number of days.` : ''}</p>` : ''}`;
}
const change = (now, before, { invert = false } = {}) => {
  const c = E.pctChange(now, before);
  if (c === null) return html`<span class="muted">—</span>`;
  const good = invert ? c < 0 : c > 0;
  return html`<span class="${c === 0 ? 'muted' : good ? 'good' : 'bad-text'}">${c > 0 ? '▲' : c < 0 ? '▼' : ''} ${Math.abs(c)}%</span>`;
};
const kpi = (label, value, { prev = null, ly = null, fmt = money, note = null, source = null, invert = false } = {}) => html`<div class="kpi">
  <div class="kpi-label">${label}${source ? html` <span class="src src-${source.toLowerCase()}">${source}</span>` : ''}</div>
  <div class="kpi-value">${fmt(value)}</div>
  ${prev !== null || ly !== null ? html`<div class="kpi-cmp small">${prev !== null ? html`vs before ${change(value, prev, { invert })} (${fmt(prev)})` : ''}${ly !== null ? html` · vs last year ${change(value, ly, { invert })} (${fmt(ly)})` : ''}</div>` : ''}
  ${note ? html`<div class="small muted">${note}</div>` : ''}</div>`;
// A simple bar chart with a text summary and the numbers in a table, for screen readers and print.
function bars(title, rows, { fmt = money, key = 'key', val = 'amount' } = {}) {
  if (!rows.length) return html`<p class="muted">${title}: nothing in this period.</p>`;
  const max = Math.max(...rows.map((r) => Math.abs(Number(r[val]) || 0)), 1);
  const h = 22; const w = 640; const lw = 180;
  return html`<figure class="chart"><figcaption>${title}</figcaption>
    <svg viewBox="0 0 ${w} ${rows.length * h + 4}" role="img" aria-label="${title}: ${rows.slice(0, 5).map((r) => `${r[key]} ${fmt(r[val])}`).join(', ')}${rows.length > 5 ? ', and more' : ''}">
      ${rows.map((r, i) => { const bw = Math.max(1, ((Math.abs(Number(r[val]) || 0)) / max) * (w - lw - 90)); return raw(`<text x="${lw - 6}" y="${i * h + 15}" text-anchor="end" font-size="12">${escapeXml(String(r[key]).slice(0, 28))}</text><rect x="${lw}" y="${i * h + 4}" width="${bw}" height="${h - 8}" fill="${Number(r[val]) < 0 ? '#b42318' : '#1d315e'}" rx="2"></rect><text x="${lw + bw + 6}" y="${i * h + 15}" font-size="12">${escapeXml(fmt(r[val]))}</text>`); })}
    </svg><details><summary class="small">Show as a table</summary><table class="small"><tbody>${rows.map((r) => html`<tr><td>${r[key]}</td><td class="num">${fmt(r[val])}</td></tr>`)}</tbody></table></details></figure>`;
}
function trend(title, rows, { fmt = money } = {}) {
  if (!rows.length) return '';
  const max = Math.max(...rows.map((r) => Number(r.amount) || 0), 1);
  const w = 640; const h = 160; const bw = (w - 40) / rows.length;
  return html`<figure class="chart"><figcaption>${title}</figcaption>
    <svg viewBox="0 0 ${w} ${h + 30}" role="img" aria-label="${title}: ${rows.map((r) => `${r.label} ${fmt(r.amount)}`).join(', ')}">
      ${rows.map((r, i) => { const bh = ((Number(r.amount) || 0) / max) * h; return raw(`<rect x="${20 + i * bw + 2}" y="${h - bh}" width="${bw - 4}" height="${bh}" fill="${r.partial ? '#8fa3c7' : '#1d315e'}" rx="2"><title>${escapeXml(r.label)}: ${escapeXml(fmt(r.amount))}${r.partial ? ' (so far)' : ''}</title></rect><text x="${20 + i * bw + bw / 2}" y="${h + 14}" font-size="10" text-anchor="middle">${escapeXml(r.label)}</text>`); })}
    </svg><details><summary class="small">Show as a table</summary><table class="small"><tbody>${rows.map((r) => html`<tr><td>${r.label}${r.partial ? ' (so far)' : ''}</td><td class="num">${fmt(r.amount)}</td></tr>`)}</tbody></table></details></figure>`;
}
function escapeXml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
// Tables: each has an id; ?csv=<id> downloads it (with the same permission as the page).
// Shows up to 150 rows on screen; the download has them all.
function table(id, cols, all, { empty = 'Nothing here.', max = 150 } = {}) {
  const rows = all.slice(0, max);
  return html`<div class="table-wrap"><table class="list" id="t-${id}"><thead><tr>${cols.map((c) => html`<th class="${c.num ? 'num' : ''}">${c.label}</th>`)}</tr></thead>
    <tbody>${rows.length ? rows.map((r) => html`<tr>${cols.map((c) => html`<td class="${c.num ? 'num' : ''}">${c.html ? c.html(r) : c.fmt ? c.fmt(c.get(r)) : c.get(r) ?? ''}</td>`)}</tr>`) : html`<tr><td colspan="${cols.length}" class="muted">${empty}</td></tr>`}</tbody></table>
    ${all.length > max ? html`<p class="small muted">Showing the first ${max} of ${all.length}. The spreadsheet has them all.</p>` : ''}
    <a class="small no-print" href="?${new URLSearchParams({ ...currentQuery(), csv: id }).toString()}">Download spreadsheet</a></div>`;
}
// Each request's own filters (finding 29): kept per request, never in a shared variable, so two
// people loading pages at once can't get each other's download links.
const { AsyncLocalStorage } = require('async_hooks');
const queryStore = new AsyncLocalStorage();
router.use((req, res, next) => queryStore.run(req.query || {}, next));
const currentQuery = () => Object.fromEntries(Object.entries(queryStore.getStore() || {}).filter(([k]) => !['csv', 'notice', 'error'].includes(k)));
function csvOut(res, name, cols, rows) {
  const cell = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  res.type('text/csv').attachment(`${name}.csv`).send([cols.map((c) => cell(c.label)).join(','), ...rows.map((r) => cols.map((c) => cell(c.get(r))).join(','))].join('\n'));
}
// Builds a page from tables; answers ?csv= with the table asked for.
async function page(req, res, { title, active, filters, body, tables = {} }) {
  if (req.query.csv && tables[req.query.csv]) { const t = tables[req.query.csv]; return csvOut(res, req.query.csv, t.cols, t.rows); }
  res.send(layout({ title, active: '/exec', body: html`${tabs(active)}<h1>${title}</h1>
    ${req.query.notice ? html`<p class="notice">${req.query.notice}</p>` : ''}${req.query.error ? html`<p class="alert">${req.query.error}</p>` : ''}
    ${filters || ''}${body}` }));
}
const T = (cols, rows) => ({ cols, rows });
const col = (label, get, opts = {}) => ({ label, get, ...opts });
const mcol = (label, get) => col(label, get, { num: true, fmt: money });
const pcol = (label, get) => col(label, get, { num: true, fmt: pct });
const ncol = (label, get) => col(label, get, { num: true, fmt: (v) => (v === null || v === undefined ? '—' : num(v, 1)) });

// ---- overview ------------------------------------------------------------------------------------
router.get('/exec', need('executive', 'bizdev'), async (req, res) => {
  if (!can('executive')) return res.redirect('/exec/bizdev');
  const { p, scope } = ctx(req);
  const db = { query };
  const [now, prev, ly, snap, st, ex] = await Promise.all([E.sales(db, p.from, p.to, scope), E.sales(db, p.prev.from, p.prev.to, scope), E.sales(db, p.ly.from, p.ly.to, scope),
    E.snapshot(db, scope), E.stock(db), E.exceptions(db)]);
  const pr = costs() ? await Promise.all([E.profit(db, p.from, p.to, scope), E.profit(db, p.prev.from, p.prev.to, scope), E.profit(db, p.ly.from, p.ly.to, scope)]) : null;
  const user = currentUser();
  const { rows: [pref] } = await query('SELECT hidden FROM dashboard_prefs WHERE user_id = $1', [user.user_id]);
  const hidden = new Set(pref ? pref.hidden : []);
  // Confirmed sales by month, last 12 months (this month so far).
  const months = [];
  const t = D.today();
  for (let i = 11; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(Number(t.slice(0, 4)), Number(t.slice(5, 7)) - 1 - i, 1));
    const from = iso(d); const to = iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
    months.push({ from, to: to > t ? t : to, label: d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' }), partial: to > t });
  }
  for (const m of months) m.amount = (await E.sales(db, m.from, m.to, scope)).confirmed;
  const open = ex.filter((x) => !x.action_row || x.action_row.status !== 'resolved');
  const sections = {
    sales: html`<section><h2>Sales</h2><div class="kpis">
      ${kpi('Confirmed sales', now.confirmed, { prev: prev.confirmed, ly: ly.confirmed, note: `${now.confirmed_n} orders made`, source: 'CRM' })}
      ${kpi('Invoiced (orders completed)', now.invoiced, { prev: prev.invoiced, ly: ly.invoiced, note: `${now.invoiced_n} orders, before tax, less credits`, source: 'CRM' })}
      ${kpi('Invoiced in QuickBooks', now.qbo_invoiced, { prev: prev.qbo_invoiced, ly: ly.qbo_invoiced, note: `With tax; deposit invoices included (${money(now.qbo_deposit_invoices)}), less credit memos and refunds`, source: 'QuickBooks' })}
      ${kpi('Payments received', now.qbo_payments, { prev: prev.qbo_payments, ly: ly.qbo_payments, source: 'QuickBooks' })}
      ${kpi('Quotes written', now.quoted, { prev: prev.quoted, ly: ly.quoted, note: `${now.quoted_n} quotes`, source: 'CRM' })}
    </div>${trend('Confirmed sales by month (lighter = this month so far)', months)}</section>`,
    profit: pr ? html`<section><h2>Gross profit</h2><div class="kpis">
      ${kpi('Estimated gross profit (orders made)', pr[0].est_gp, { prev: pr[1].est_gp, ly: pr[2].est_gp, note: `Margin ${pct(pr[0].est_margin)}${pr[0].est_missing ? `; ${pr[0].est_missing} orders with costs missing are left out` : ''}`, source: 'CRM' })}
      ${kpi('Actual gross profit (orders completed)', pr[0].gp, { prev: pr[1].gp, ly: pr[2].gp, note: `Margin ${pct(pr[0].margin)} on ${pr[0].done_n - pr[0].incomplete_n} of ${pr[0].done_n} orders${pr[0].incomplete_n ? `; ${pr[0].incomplete_n} with costs missing left out (${money(pr[0].uncosted_revenue)} sales)` : ''}`, source: 'CRM' })}
      ${kpi('Gross margin (actual, weighted)', pr[0].margin, { prev: pr[1].margin, ly: pr[2].margin, fmt: pct })}
      ${kpi('Jobs losing money', pr[0].negative_n, { fmt: (v) => String(v), note: 'Completed in the period' })}
    </div><p class="small muted">From the job cost numbers. Not a profit and loss statement: overhead not on jobs, and accounting entries made only in QuickBooks, aren't in it.</p></section>` : '',
    now: html`<section><h2>Right now</h2><div class="kpis">
      ${kpi('Open quotes', snap.open_quotes, { note: `${snap.open_quotes_n} not expired`, source: 'CRM' })}
      ${kpi('Ordered, not invoiced yet', snap.unbilled, { note: `${snap.unbilled_n} orders`, source: 'CRM' })}
      ${kpi('Production backlog', snap.backlog, { note: `${snap.backlog_n} orders Ordered or In production`, source: 'CRM' })}
      ${kpi('Inventory value', st.inventory_value, { note: `Coil ${money(st.coil_value)}, supplies ${money(st.supply_value)}${st.coil_no_cost ? `; ${st.coil_no_cost} coils have no cost` : ''}`, source: 'CRM' })}
      ${kpi('Owed to us', snap.ar.owed, { note: `${snap.ar.n} open invoices; over 30 days late ${money(snap.ar.d31_60 + snap.ar.d61_90 + snap.ar.d90)}. Read ${when(snap.ar.fresh)}`, source: 'QuickBooks' })}
      ${kpi('Customer credit exposure', snap.credit.exposure, { note: `Owed plus ordered, not invoiced; ${snap.credit.over_n} over their limit, ${snap.credit.holds} on hold`, source: 'QuickBooks' })}
      ${kpi('Purchase orders open', st.po_open, { note: `${st.po_n} POs still to arrive`, source: 'CRM' })}
      ${kpi('Deliveries next 7 days', st.deliveries_7d, { fmt: (v) => String(v), source: 'CRM' })}
      ${kpi('Problems in the exception center', open.length, { fmt: (v) => String(v), note: `${open.filter((x) => x.severity === 'high').length} high` })}
    </div></section>`,
    exceptions: html`<section><h2>Top problems</h2>${open.length ? html`<ul>${open.slice(0, 8).filter((x) => !x.sensitive || costs()).map((x) => html`<li><span class="sev sev-${x.severity}">${x.severity}</span> <a href="${x.link}">${x.kind}: ${x.title}</a></li>`)}</ul>
      <p><a href="/exec/exceptions">All ${open.length} in the exception center</a></p>` : html`<p class="good">✓ None.</p>`}</section>`,
  };
  const names = { sales: 'Sales', profit: 'Gross profit', now: 'Right now', exceptions: 'Top problems' };
  await page(req, res, { title: 'Executive overview', active: '/exec', filters: await filterBar(req, { page: '/exec' }), body: html`
    ${Object.entries(sections).filter(([k, v]) => v && !hidden.has(k)).map(([, v]) => v)}
    <details class="no-print"><summary class="small">Choose what this page shows</summary><form method="post" action="/exec/prefs" class="inline-form">
      ${Object.entries(names).map(([k, l]) => html`<label class="check"><input type="checkbox" name="show" value="${k}" ${hidden.has(k) ? '' : 'checked'}> ${l}</label>`)}<button class="btn small">Save</button></form></details>` });
});
router.post('/exec/prefs', need('executive'), async (req, res) => {
  const show = new Set([].concat(req.body.show || []));
  const hidden = ['sales', 'profit', 'now', 'exceptions'].filter((k) => !show.has(k));
  await query('INSERT INTO dashboard_prefs (user_id, hidden) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET hidden = EXCLUDED.hidden', [currentUser().user_id, hidden]);
  res.redirect('/exec');
});
router.post('/exec/filters', need('executive', 'bizdev'), async (req, res) => {
  const pg = String(req.body.page || '/exec');
  if (!pg.startsWith('/exec') || !clean(req.body.name)) return res.redirect('/exec');
  await query(`INSERT INTO saved_filters (user_id, page, name, query) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, page, name) DO UPDATE SET query = EXCLUDED.query`,
    [currentUser().user_id, pg, clean(req.body.name), String(req.body.query || '')]);
  res.redirect(`${pg}?${req.body.query || ''}`);
});

// ---- sales -----------------------------------------------------------------------------------
router.get('/exec/sales', need('executive'), async (req, res) => {
  const { p, scope } = ctx(req);
  const db = { query };
  const [cohort, prevCohort, orders, mix, pipe, lost, geo] = await Promise.all([E.quoteCohort(db, p.from, p.to, scope), E.quoteCohort(db, p.prev.from, p.prev.to, scope),
    E.orderRows(db, p.from, p.to, scope), E.familyMix(db, p.from, p.to, scope), E.pipeline(db, scope), E.lostReasons(db, p.from, p.to, scope), E.geo(db, p.from, p.to, scope)]);
  const vals = orders.map((o) => o.amount);
  const c = costs();
  const byPerson = E.groupSum(orders, (o) => o.salesperson);
  const byRep = E.groupSum(orders, (o) => o.sales_rep || '(none)');
  const byType = E.groupSum(orders, (o) => TYPE[o.customer_type] || o.customer_type);
  const newRev = orders.filter((o) => !o.repeat).reduce((t, o) => t + o.amount, 0);
  const repRev = orders.filter((o) => o.repeat).reduce((t, o) => t + o.amount, 0);
  const grpCols = (label) => [col(label, (r) => r.key), col('Orders', (r) => r.n, { num: true }), mcol('Sales', (r) => r.amount), ...(c ? [mcol('Gross profit', (r) => r.gp), pcol('Margin', (r) => r.margin)] : [])];
  const followCols = [col('Quote', (r) => r.order_number, { html: (r) => html`<a href="/orders/${r.order_id}">${r.order_number}</a>` }), col('Customer', (r) => r.display_name), mcol('Value', (r) => r.amount),
    col('Days old', (r) => r.age, { num: true }), col('Written by', (r) => r.created_by), col('Follow-up', (r) => iso(r.follow_up_on) || '', { html: (r) => (r.follow_up_on ? iso(r.follow_up_on) : html`<span class="warn-text">none set</span>`) })];
  const tables = {
    salesperson: T(grpCols('Salesperson (who wrote it)'), byPerson), rep: T(grpCols('Customer\'s sales rep'), byRep), type: T(grpCols('Customer type'), byType),
    family: T([col('Product family', (r) => FAMILY[r.family] || r.family), col('Orders', (r) => r.orders, { num: true }), mcol('Line sales', (r) => r.amount)], mix),
    market: T([col('Job location', (r) => r.key), col('Orders', (r) => r.n, { num: true }), mcol('Sales', (r) => r.revenue)], geo.rows.filter((r) => r.n > 0)),
    lost: T([col('Why', (r) => r.reason), col('Quotes', (r) => r.n, { num: true }), mcol('Value', (r) => r.amount)], lost),
    follow: T(followCols, pipe.rows.filter((r) => r.age >= 7 && !r.follow_up_on)),
    quotes: T([col('Quote', (r) => r.order_number, { html: (r) => html`<a href="/orders/${r.order_id}">${r.order_number}</a>` }), col('Customer', (r) => r.display_name), mcol('Value', (r) => r.amount),
      col('Written', (r) => iso(r.created_at)), col('Outcome', (r) => r.outcome), col('By', (r) => r.created_by)], cohort.rows),
  };
  await page(req, res, { title: 'Sales performance', active: '/exec/sales', filters: await filterBar(req, { page: '/exec/sales' }), tables, body: html`
    <h2>Quotes written in the period, and what became of them</h2>
    <div class="kpis">${kpi('Quotes written', cohort.created, { prev: prevCohort.created, fmt: String })}${kpi('Sent to the customer', cohort.sent, { fmt: String })}
      ${kpi('Accepted', cohort.accepted, { prev: prevCohort.accepted, fmt: String })}${kpi('Declined or cancelled', cohort.declined, { fmt: String })}${kpi('Expired', cohort.expired, { fmt: String })}
      ${kpi('Still open', cohort.pending, { fmt: String })}${kpi('Conversion (by count)', cohort.conversion, { prev: prevCohort.conversion, fmt: pct, note: 'Accepted ÷ decided (accepted, declined, expired)' })}
      ${kpi('Conversion (by value)', cohort.conversion_value, { fmt: pct })}${kpi('Average quote', cohort.avg_quote)}${kpi('Days to close (average)', cohort.days_to_close, { fmt: (v) => (v === null ? '—' : `${v} days`) })}</div>
    <p class="small muted">Quote preparation time isn't shown: the CRM records when a quote is saved, not when work on it started.</p>
    <h2>Orders made in the period</h2>
    <div class="kpis">${kpi('Orders', orders.length, { fmt: String })}${kpi('Average order', vals.length ? vals.reduce((t, x) => t + x, 0) / vals.length : null)}${kpi('Median order', E.median(vals))}
      ${kpi('From new customers', newRev, { note: 'Their first order' })}${kpi('From repeat customers', repRev)}</div>
    <div class="grid2">${bars('Sales by salesperson', byPerson)}${bars('Sales by product family', mix.map((m) => ({ key: FAMILY[m.family] || m.family, amount: m.amount })))}</div>
    ${table('salesperson', tables.salesperson.cols, byPerson)}${table('rep', tables.rep.cols, byRep)}${table('type', tables.type.cols, byType)}${table('family', tables.family.cols, mix)}
    <h2>By job location</h2>${table('market', tables.market.cols, tables.market.rows)}
    <h2>Pipeline: open quotes by age</h2>${bars('Open quote value by age', pipe.buckets, { key: 'label' })}
    <h2>Quotes needing a follow-up (7+ days old, none set)</h2>${table('follow', followCols, tables.follow.rows)}
    <h2>Lost quotes: why</h2>${table('lost', tables.lost.cols, lost)}
    <details><summary>Every quote in the period</summary>${table('quotes', tables.quotes.cols, cohort.rows)}</details>` });
});

// ---- business development -------------------------------------------------------------------------
router.get('/exec/bizdev', need('bizdev', 'executive'), async (req, res) => {
  const { p, scope } = ctx(req);
  const db = { query };
  const { lists, customers, settings } = await E.lists(db, { scope });
  const sum = E.bdSummary(customers, p.from, p.to);
  const c = costs();
  const listKey = lists[req.query.list] ? req.query.list : 'lapsing';
  const L = lists[listKey];
  const custCols = [col('Customer', (r) => r.display_name, { html: (r) => html`<a href="/customers/${r.customer_id}#follow-ups">${r.display_name}</a>` }), col('Type', (r) => TYPE[r.customer_type] || r.customer_type),
    col('Orders', (r) => r.orders, { num: true }), col('Last order', (r) => iso(r.last_on)), col('Days since', (r) => r.days_since, { num: true }), col('Usual gap (days)', (r) => r.avg_gap, { num: true }),
    mcol('Lifetime sales', (r) => r.lifetime), mcol('Last 90 days', (r) => r.last90), ...(c ? [pcol('Margin', (r) => r.margin)] : []), col('Next follow-up', (r) => iso(r.next_follow_up)),
    col('', () => '', { html: (r) => html`<form method="post" action="/exec/follow-ups" class="inline"><input type="hidden" name="customer_id" value="${r.customer_id}"><input type="hidden" name="source" value="${listKey}">
      <input type="hidden" name="title" value="${L.label}"><input type="hidden" name="back" value="/exec/bizdev?list=${listKey}"><input type="date" name="due_on" value="${E.period('today').today}" required>
      <button class="btn small">Follow up</button></form>` })];
  const quoteCols = [col('Quote', (r) => r.order_number, { html: (r) => html`<a href="/orders/${r.order_id}">${r.order_number}</a>` }), col('Customer', (r) => r.display_name), mcol('Value', (r) => r.amount),
    col('Written', (r) => iso(r.quoted_on)), col('By', (r) => r.created_by), col('Follow-up', (r) => iso(r.follow_up_on)),
    col('', () => '', { html: (r) => html`<form method="post" action="/exec/follow-ups" class="inline"><input type="hidden" name="customer_id" value="${r.customer_id}"><input type="hidden" name="order_id" value="${r.order_id}">
      <input type="hidden" name="source" value="high_quotes"><input type="hidden" name="title" value="Follow up on quote ${r.order_number}"><input type="hidden" name="back" value="/exec/bizdev?list=high_quotes">
      <input type="date" name="due_on" value="${E.period('today').today}" required><button class="btn small">Follow up</button></form>` })];
  const buyers = customers.filter((x) => x.orders > 0).sort((a, b) => (b.lifetime || 0) - (a.lifetime || 0));
  const lifeCols = [col('Customer', (r) => r.display_name, { html: (r) => html`<a href="/customers/${r.customer_id}">${r.display_name}</a>` }), col('Type', (r) => TYPE[r.customer_type] || r.customer_type),
    col('Since', (r) => iso(r.first_on)), col('Orders', (r) => r.orders, { num: true }), mcol('Lifetime sales', (r) => r.lifetime), ...(c ? [mcol('Lifetime gross profit', (r) => r.lifetime_gp), pcol('Margin', (r) => r.margin)] : []),
    col('Usual gap (days)', (r) => r.avg_gap, { num: true }), col('Panels / trim', (r) => (r.lines ? `${Math.round(((r.panels || 0) / r.lines) * 100)}% / ${Math.round(((r.trim || 0) / r.lines) * 100)}%` : ''))];
  const bySource = E.groupSum(buyers, (r) => r.lead_source || '(not recorded)', (r) => r.lifetime || 0);
  const byPartner = E.groupSum(buyers.filter((r) => r.referral_partner), (r) => r.referral_partner, (r) => r.lifetime || 0);
  const byManager = E.groupSum(buyers, (r) => r.account_manager || '(none)', (r) => r.lifetime || 0);
  const { rows: tasks } = await query(`SELECT f.*, c.display_name FROM follow_ups f JOIN customers c USING (customer_id) WHERE f.status = 'open' AND ($1::text IS NULL OR f.assigned_to = $1) ORDER BY f.due_on LIMIT 200`, [clean(req.query.mine) ? userName() : null]);
  const srcCols = [col('Where they came from', (r) => r.key), col('Customers', (r) => r.n, { num: true }), mcol('Lifetime sales', (r) => r.amount)];
  const tables = { list: listKey === 'high_quotes' ? T(quoteCols, L.rows) : T(custCols, L.rows), lifetime: T(lifeCols, buyers), source: T(srcCols, bySource), partner: T(srcCols, byPartner), manager: T(srcCols, byManager),
    new: T(lifeCols, sum.new_list) };
  await page(req, res, { title: 'Business development', active: '/exec/bizdev', filters: await filterBar(req, { page: '/exec/bizdev' }), tables, body: html`
    <div class="kpis">${kpi('New customers (first order in the period)', sum.new_customers, { fmt: String })}${kpi('Second-order rate', sum.second_order_rate, { fmt: pct, note: 'Of customers whose first order was 90+ days ago' })}
      ${kpi('Active contractors and builders', sum.active_contractors, { fmt: String, note: 'Ordered in the last 90 days' })}${kpi('Active dealers', sum.active_dealers, { fmt: String })}
      ${kpi('Active supply houses', sum.active_supply, { fmt: String })}${kpi('Dormant (180+ days)', sum.dormant, { fmt: String })}
      ${kpi('Days between orders (average)', sum.avg_gap, { fmt: (v) => (v === null ? '—' : `${v}`) })}${kpi('Top 5 customers\' share', sum.top5_share, { fmt: pct, note: `Top 10: ${pct(sum.top10_share)}` })}</div>
    <p class="small muted">Lists about habits need ${settings.minOrders}+ orders. "Inactive" also needs the gap to be 1.5× the customer's usual gap, and "buying less" compares with the same 90 days last year too, so slow seasons don't fill the lists. Nothing here contacts anyone: a person does, and records it.</p>
    <h2>Customer lists</h2>
    <nav class="exec-tabs small">${Object.entries(lists).map(([k, l]) => (l.needsCosts && !c ? '' : html`<a href="?${new URLSearchParams({ ...currentQueryOf(req), list: k })}" class="${k === listKey ? 'on' : ''}">${l.label} (${l.rows.length})</a>`))}</nav>
    ${L.needsCosts && !c ? html`<p class="muted">Needs permission to see costs.</p>` : table('list', tables.list.cols, L.rows)}
    <h2>Open follow-ups</h2><p class="small"><a href="?mine=1">Only mine</a> · <a href="?">Everyone's</a></p>
    <table class="list"><thead><tr><th>Due</th><th>Customer</th><th>What</th><th>Who</th><th></th></tr></thead><tbody>
      ${tasks.map((f) => html`<tr class="${iso(f.due_on) < E.period('today').today ? 'late' : ''}"><td>${iso(f.due_on)}</td><td><a href="/customers/${f.customer_id}#follow-ups">${f.display_name}</a></td><td>${f.title}</td><td>${f.assigned_to || ''}</td>
        <td><form method="post" action="/exec/follow-ups/${f.task_id}/done" class="inline"><input type="hidden" name="back" value="/exec/bizdev"><select name="kind"><option value="call">Called</option><option value="email">Emailed</option><option value="visit">Visited</option><option value="text">Texted</option><option value="note">Note</option></select>
          <input name="outcome" placeholder="What happened" required><button class="btn small">Done</button></form></td></tr>`)}</tbody></table>
    <h2>New customers in the period</h2>${table('new', lifeCols, sum.new_list)}
    <h2>Where customers come from</h2>
    <p class="small muted">Lead source, referral partner and account manager are set on each customer's edit page.</p>
    <div class="grid2"><div>${table('source', srcCols, bySource)}</div><div>${table('partner', srcCols, byPartner, { empty: 'No referral partners recorded yet.' })}</div></div>
    ${table('manager', [col('Account manager', (r) => r.key), col('Customers', (r) => r.n, { num: true }), mcol('Lifetime sales', (r) => r.amount)], byManager)}
    <h2>All customers by lifetime sales</h2>${table('lifetime', lifeCols, buyers)}` });
});
const currentQueryOf = (req) => Object.fromEntries(Object.entries(req.query).filter(([k]) => !['csv', 'notice', 'error'].includes(k)));
const backTo = (b) => (typeof b === 'string' && b.startsWith('/') && !b.startsWith('//') ? b : '/exec/bizdev');
router.post('/exec/follow-ups', need('bizdev', 'executive'), async (req, res) => {
  const b = req.body;
  try {
    await E.addFollowUp({ query }, { customerId: Number(b.customer_id), orderId: b.order_id ? Number(b.order_id) : null, title: b.title, assignedTo: clean(b.assigned_to) || userName(),
      dueOn: b.due_on, source: clean(b.source), who: userName() });
  } catch (err) { return res.redirect(`${backTo(b.back)}${backTo(b.back).includes('?') ? '&' : '?'}error=${encodeURIComponent(err.message)}`); }
  res.redirect(`${backTo(b.back)}${backTo(b.back).includes('?') ? '&' : '?'}notice=${encodeURIComponent('Follow-up set.')}`);
});
router.post('/exec/follow-ups/:id(\\d+)/done', need('bizdev', 'executive'), async (req, res) => {
  const b = req.body;
  await tx((db) => E.finishFollowUp(db, Number(req.params.id), { outcome: clean(b.outcome), kind: b.kind, who: userName(), next: b.next_on ? { dueOn: b.next_on, title: clean(b.next_title) } : null }));
  res.redirect(backTo(b.back));
});
router.post('/exec/follow-ups/:id(\\d+)/cancel', need('bizdev', 'executive'), async (req, res) => {
  await query("UPDATE follow_ups SET status = 'cancelled', done_by = $2, done_at = now() WHERE task_id = $1 AND status = 'open'", [Number(req.params.id), userName()]);
  res.redirect(backTo(req.body.back));
});
router.post('/customers/:id(\\d+)/activities', need('bizdev', 'executive', 'customers'), async (req, res) => {
  const b = req.body; const id = Number(req.params.id);
  if (clean(b.note)) {
    await query('INSERT INTO customer_activities (customer_id, kind, note, outcome, done_by) VALUES ($1, $2, $3, $4, $5)',
      [id, ['call', 'email', 'visit', 'text', 'note'].includes(b.kind) ? b.kind : 'note', clean(b.note), clean(b.outcome), userName()]);
  }
  if (b.next_on) await E.addFollowUp({ query }, { customerId: id, title: clean(b.next_title) || 'Follow up', assignedTo: clean(b.assigned_to) || userName(), dueOn: b.next_on, who: userName() });
  if (b.lead_source !== undefined) {
    await query('UPDATE customers SET lead_source = $2, referral_partner = $3, account_manager = $4 WHERE customer_id = $1', [id, clean(b.lead_source), clean(b.referral_partner), clean(b.account_manager)]);
  }
  res.redirect(`/customers/${id}#follow-ups`);
});
// On the customer page: contact history, next follow-up, where they came from.
async function customerSection(c) {
  if (!can('bizdev') && !can('executive')) return '';
  const { rows: acts } = await query('SELECT * FROM customer_activities WHERE customer_id = $1 ORDER BY done_at DESC LIMIT 25', [c.customer_id]);
  const { rows: tasks } = await query("SELECT * FROM follow_ups WHERE customer_id = $1 AND status = 'open' ORDER BY due_on", [c.customer_id]);
  const back = `/customers/${c.customer_id}#follow-ups`;
  return html`<section class="card" id="follow-ups"><h2>Follow-ups and contact history</h2>
    <p>${tasks.length ? html`<strong>Next follow-up: ${iso(tasks[0].due_on)}</strong> (${tasks[0].title}${tasks[0].assigned_to ? `, ${tasks[0].assigned_to}` : ''})` : html`<span class="muted">No follow-up set.</span>`}</p>
    ${tasks.map((f) => html`<form method="post" action="/exec/follow-ups/${f.task_id}/done" class="inline-form"><input type="hidden" name="back" value="${back}">${iso(f.due_on)}: ${f.title}
      <select name="kind"><option value="call">Called</option><option value="email">Emailed</option><option value="visit">Visited</option><option value="text">Texted</option><option value="note">Note</option></select>
      <input name="outcome" placeholder="What happened" required><button class="btn small">Done</button></form>`)}
    <form method="post" action="/customers/${c.customer_id}/activities" class="grid2">
      <label>Contact<select name="kind"><option value="call">Call</option><option value="email">Email</option><option value="visit">Visit</option><option value="text">Text</option><option value="note">Note</option></select></label>
      <label>What was said<input name="note"></label><label>Outcome<input name="outcome"></label>
      <label>Next follow-up<input type="date" name="next_on"></label><label>About<input name="next_title" placeholder="Follow up"></label><label>Who<input name="assigned_to" placeholder="${userName()}"></label>
      <label>Lead source<input name="lead_source" value="${c.lead_source || ''}" placeholder="Referral, website, walk-in…"></label>
      <label>Referral partner<input name="referral_partner" value="${c.referral_partner || ''}"></label><label>Account manager<input name="account_manager" value="${c.account_manager || ''}"></label>
      <div class="span2"><button class="btn small">Save</button></div></form>
    ${acts.length ? html`<ul class="small">${acts.map((a) => html`<li>${when(a.done_at)} ${a.done_by}: ${a.kind.replace(/_/g, ' ')}: ${a.note}${a.outcome ? ` → ${a.outcome}` : ''}</li>`)}</ul>` : ''}</section>`;
}

// ---- markets ------------------------------------------------------------------------------------
router.get('/exec/markets', need('executive'), async (req, res) => {
  const { p, scope } = ctx(req);
  const db = { query };
  const g = await E.geo(db, p.from, p.to, scope);
  const c = costs();
  const territory = E.groupSum(g.rows.filter((r) => r.revenue), (r) => r.territory || '(no territory)', (r) => r.revenue);
  const byState = E.groupSum(g.rows.filter((r) => r.revenue), (r) => (r.market ? r.market.state : r.place ? r.place.state : null), (r) => r.revenue);
  const byCounty = E.groupSum(g.rows.filter((r) => r.revenue && r.county), (r) => `${r.county} County, ${r.market.state}`, (r) => r.revenue);
  const zip = E.groupSum(g.orders.filter((o) => o.place && o.place.zip), (o) => o.place.zip);
  const cols = [col('Market', (r) => r.key, { html: (r) => html`${r.market && r.market.priority ? html`<strong>${r.key}</strong>` : r.key}` }), col('Territory', (r) => r.territory || ''),
    mcol('Sales', (r) => r.revenue), ...(c ? [mcol('Gross profit', (r) => r.gp), pcol('Margin', (r) => r.margin)] : []), col('Orders', (r) => r.n, { num: true }), col('Customers', (r) => r.customers, { num: true }),
    col('New customers', (r) => r.new_customers, { num: true }), pcol('Quote conversion', (r) => r.conversion), mcol('Average order', (r) => r.avg_order),
    col('Product mix', (r) => Object.entries(r.families).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${FAMILY[k] || k} ${money(v)}`).join(', ')),
    ...(c ? [mcol('Delivery charged', (r) => r.delivery_charge), mcol('Delivery cost', (r) => r.delivery_cost), mcol('Delivery profit', (r) => r.delivery_profit)] : [])];
  const ordCols = [col('Order', (r) => r.order_number, { html: (r) => html`<a href="/orders/${r.order_id}">${r.order_number}</a>` }), col('Customer', (r) => r.display_name), mcol('Sales', (r) => r.amount),
    col('Job location', (r) => (r.place ? `${r.place.city}, ${r.place.state} ${r.place.zip || ''}` : '(none)')), col('Billing location', (r) => (r.billing ? `${r.billing.city}, ${r.billing.state}` : '(none)')), col('Market', (r) => r.market || '')];
  const ms = await E.markets(db);
  // A small map drawn here (no paid map service): each market a dot sized by sales.
  const pts = g.rows.filter((r) => r.market && r.market.lat);
  const lon0 = -109; const lon1 = -102; const lat0 = 39.8; const lat1 = 42.6; const W = 640; const H = 300;
  const X = (lon) => ((lon - lon0) / (lon1 - lon0)) * W; const Y = (lat) => H - ((lat - lat0) / (lat1 - lat0)) * H;
  const maxRev = Math.max(...pts.map((r) => r.revenue), 1);
  const map = html`<figure class="chart"><figcaption>Sales by market (dot size = sales; state lines approximate)</figcaption>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Map of sales by market: ${pts.map((r) => `${r.key} ${money(r.revenue)}`).join(', ')}">
      <rect width="${W}" height="${H}" fill="#f4f6fa"></rect>
      ${raw(`<line x1="0" y1="${Y(41)}" x2="${X(-104.05)}" y2="${Y(41)}" stroke="#aab" stroke-dasharray="4"></line><line x1="${X(-104.05)}" y1="0" x2="${X(-104.05)}" y2="${Y(41)}" stroke="#aab" stroke-dasharray="4"></line><line x1="${X(-104.05)}" y1="${Y(41)}" x2="${X(-102.05)}" y2="${Y(41)}" stroke="#aab" stroke-dasharray="4"></line><line x1="${X(-102.05)}" y1="${Y(41)}" x2="${X(-102.05)}" y2="${H}" stroke="#aab" stroke-dasharray="4"></line>
        <text x="10" y="20" font-size="12" fill="#667">WYOMING</text><text x="10" y="${H - 10}" font-size="12" fill="#667">COLORADO</text><text x="${X(-103.9)}" y="20" font-size="12" fill="#667">NEBRASKA</text>`)}
      ${pts.map((r) => { const x = X(Number(r.market.lon)); const y = Y(Number(r.market.lat));
        // A close neighbor to the right: put this label on the left so they don't overlap.
        const left = pts.some((o) => o !== r && X(Number(o.market.lon)) > x && X(Number(o.market.lon)) - x < 70 && Math.abs(Y(Number(o.market.lat)) - y) < 16);
        return raw(`<circle cx="${x}" cy="${y}" r="${4 + Math.sqrt(r.revenue / maxRev) * 22}" fill="#1d315e" fill-opacity="0.55"><title>${escapeXml(r.key)}: ${escapeXml(money(r.revenue))}</title></circle><text x="${left ? x - 6 : x + 6}" y="${y - 6}" font-size="11" text-anchor="${left ? 'end' : 'start'}">${escapeXml(r.market.city)}</text>`); })}
    </svg></figure>`;
  const tables = { markets: T(cols, g.rows), orders: T(ordCols, g.orders), zip: T([col('ZIP', (r) => r.key), col('Orders', (r) => r.n, { num: true }), mcol('Sales', (r) => r.amount)], zip) };
  await page(req, res, { title: 'Markets', active: '/exec/markets', filters: await filterBar(req, { page: '/exec/markets' }), tables, body: html`
    <p class="small muted">Place = where the job is (the order's job address); pickups with no job address use the customer's billing address. The billing place is listed beside it below. County and territory come from the market settings.</p>
    ${map}${table('markets', cols, g.rows)}
    <div class="grid2">${bars('Sales by territory', territory)}${bars('Sales by state', byState)}</div>
    ${byCounty.length ? bars('Sales by county (configured markets)', byCounty) : ''}
    <h2>By ZIP code</h2>${table('zip', tables.zip.cols, zip)}
    <details><summary>Every order with its job and billing location</summary>${table('orders', ordCols, g.orders)}</details>
    ${can('goals') ? html`<h2>Markets list</h2>
    <table class="list small"><thead><tr><th>Name</th><th>City</th><th>State</th><th>County</th><th>Territory</th><th>ZIPs</th><th>Priority</th><th></th></tr></thead><tbody>
      ${ms.map((m) => html`<tr><form method="post" action="/exec/markets/${m.market_id}"><td><input name="name" value="${m.name}" size="16"></td><td><input name="city" value="${m.city}" size="12"></td><td><input name="state" value="${m.state}" size="2"></td>
        <td><input name="county" value="${m.county || ''}" size="10"></td><td><input name="territory" value="${m.territory || ''}" size="14"></td><td><input name="zips" value="${m.zips.join(' ')}" size="14"></td>
        <td><input type="checkbox" name="priority" value="1" ${m.priority ? 'checked' : ''}></td><td><label class="check"><input type="checkbox" name="remove" value="1"> remove</label><button class="btn small">Save</button></td></form></tr>`)}
      <tr><form method="post" action="/exec/markets"><td><input name="name" placeholder="e.g. Casper, WY" size="16" required></td><td><input name="city" size="12" required></td><td><input name="state" size="2" required></td>
        <td><input name="county" size="10"></td><td><input name="territory" size="14"></td><td><input name="zips" size="14"></td><td><input type="checkbox" name="priority" value="1"></td><td><button class="btn small">Add</button></td></form></tr>
    </tbody></table>` : ''}` });
});
const marketVals = (b) => [clean(b.name), clean(b.city), (clean(b.state) || '').toUpperCase().slice(0, 2), clean(b.county), clean(b.territory),
  String(b.zips || '').split(/[\s,]+/).filter((z) => /^\d{5}$/.test(z)), b.priority === '1'];
router.post('/exec/markets', need('goals'), async (req, res) => {
  const v = marketVals(req.body);
  if (!v[0] || !v[1] || !v[2]) return res.redirect('/exec/markets?error=Name, city and state are needed.');
  await query('INSERT INTO markets (name, city, state, county, territory, zips, priority) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (name) DO NOTHING', v);
  res.redirect('/exec/markets?notice=Market added.');
});
router.post('/exec/markets/:id(\\d+)', need('goals'), async (req, res) => {
  if (req.body.remove === '1') await query('UPDATE markets SET active = false WHERE market_id = $1', [Number(req.params.id)]);
  else await query('UPDATE markets SET name = $2, city = $3, state = $4, county = $5, territory = $6, zips = $7, priority = $8 WHERE market_id = $1', [Number(req.params.id), ...marketVals(req.body)]);
  res.redirect('/exec/markets?notice=Saved.');
});

// ---- related companies ----------------------------------------------------------------------------
router.get('/exec/related', need('executive'), async (req, res) => {
  const { p } = ctx(req);
  const r = await E.related({ query }, p.from, p.to);
  const c = costs();
  const cols = [col('', (x) => x.label || x.display_name), mcol('Confirmed sales', (x) => x.confirmed), mcol('Invoiced (CRM)', (x) => x.invoiced), mcol('Invoiced (QuickBooks)', (x) => x.qbo_invoiced),
    ...(c ? [mcol('Gross profit', (x) => x.gp), pcol('Margin', (x) => x.margin)] : []), col('Orders made', (x) => x.confirmed_n, { num: true }), ncol('Linear ft made', (x) => x.lf), ...(c ? [mcol('Coil used (cost)', (x) => x.coil_cost)] : [])];
  const tables = { groups: T(cols, r.groups), accounts: T(cols.filter((x) => !['Linear ft made', 'Coil used (cost)'].includes(x.label)), r.accounts) };
  await page(req, res, { title: 'Related companies', active: '/exec/related', filters: await filterBar(req, { page: '/exec/related', scopes: false }), tables, body: html`
    <p class="small muted">Related-company customers are ticked on the customer's edit page ("Related company"). Every total here is the sum of its orders: nothing is split by ownership. "All business" = outside + related.</p>
    ${table('groups', cols, r.groups)}
    <h2>Each related-company account</h2>${r.accounts.length ? table('accounts', tables.accounts.cols, r.accounts) : html`<p class="warn-text">No customer is marked as a related company yet.</p>`}
    <h2>Product mix</h2><div class="grid2">${r.groups.filter((g) => g.scope !== 'all').map((g) => bars(`${g.label}: line sales by family`, g.mix.map((m) => ({ key: FAMILY[m.family] || m.family, amount: m.amount }))))}</div>` });
});

// ---- manufacturing ---------------------------------------------------------------------------------
router.get('/exec/manufacturing', need('executive'), async (req, res) => {
  const { p, scope } = ctx(req);
  const groupBy = ['machine', 'product', 'family', 'operator', 'customer', 'day'].includes(req.query.group) ? req.query.group : 'machine';
  const db = { query };
  const [m, prev] = await Promise.all([E.manufacturing(db, p.from, p.to, { scope, groupBy }), E.manufacturing(db, p.prev.from, p.prev.to, { scope, groupBy })]);
  const pr = costs() ? await E.profit(db, p.from, p.to, scope) : null;
  const cap = await require('../schedule').capacity(db, D.today(), 7).catch(() => []);
  const capCols = [col('Machine', (r) => r.center.name), ncol('Hours open (7 days)', (r) => r.total.available / 60), ncol('Hours booked', (r) => r.total.scheduled / 60),
    pcol('Booked', (r) => (r.total.available ? (r.total.scheduled / r.total.available) * 100 : null)), col('', (r) => (r.overloaded ? 'Over' : ''))];
  const cols = [col(groupBy === 'operator' ? 'Operator' : groupBy[0].toUpperCase() + groupBy.slice(1), (r) => r.key), ncol('Linear ft', (r) => r.lf), ncol('Sq ft', (r) => r.sqft), col('Pieces', (r) => r.pieces, { num: true }),
    ncol('Scrap ft', (r) => r.scrap_lf), pcol('Scrap %', (r) => r.scrap_pct), ...(costs() ? [mcol('Scrap cost', (r) => r.scrap_cost)] : []), col('Runs', (r) => r.runs, { num: true }), col('Orders', (r) => r.orders, { num: true })];
  const tables = { rows: T(cols, m.rows), capacity: T(capCols, cap) };
  const opts = html`<label>By<select name="group">${['machine', 'product', 'family', 'operator', 'customer', 'day'].map((k) => html`<option ${k === groupBy ? 'selected' : ''}>${k}</option>`)}</select></label>`;
  await page(req, res, { title: 'Manufacturing', active: '/exec/manufacturing', filters: await filterBar(req, { page: '/exec/manufacturing', extra: opts }), tables, body: html`
    <div class="kpis">${kpi('Linear feet made', m.total.lf, { prev: prev.total.lf, fmt: (v) => num(v, 0) })}${kpi('Square feet made', m.total.sqft, { prev: prev.total.sqft, fmt: (v) => num(v, 0) })}
      ${kpi('Pieces', m.total.pieces, { prev: prev.total.pieces, fmt: (v) => num(v, 0) })}${kpi('Work orders finished', m.wo.done_n, { prev: prev.wo.done_n, fmt: String })}
      ${kpi('Work orders open', m.wo.open_n, { fmt: String, note: `${Math.round(m.wo.open_minutes / 60)} h estimated${m.wo.open_no_est ? `; ${m.wo.open_no_est} with no estimate` : ''}` })}
      ${kpi('On time (work orders vs need-by)', m.wo.on_time, { fmt: pct })}${kpi('Lead time (ordered to completed)', m.lead_days, { fmt: (v) => (v === null ? '—' : `${v} days`) })}
      ${kpi('Scrap', m.total.scrap_pct, { prev: prev.total.scrap_pct, fmt: pct, invert: true, note: costs() ? `${money(m.total.scrap_cost)} of coil` : null })}
      ${kpi('Machine time (run clock)', m.run_hours, { fmt: (v) => `${v} h` })}${kpi('Downtime', m.down_hours, { fmt: (v) => `${v} h`, invert: true })}
      ${kpi('Estimated vs actual time', m.wo.est_done ? (m.wo.act_done / m.wo.est_done) * 100 : null, { fmt: pct, note: 'Actual ÷ estimate on finished work orders that had both' })}
      ${kpi('Remakes and problems', m.ncr, { fmt: String, note: `${m.remakes} remakes` })}
      ${pr ? kpi('Sales per shop hour', pr.revenue && m.run_hours ? pr.revenue / m.run_hours : null, { note: `Profit per shop hour ${money(pr.gp && m.run_hours ? pr.gp / m.run_hours : null)}` }) : ''}</div>
    <p class="small muted">Setup time is in the estimates; the run clock doesn't split it out. Operator numbers depend on the jobs given and the coil used: read them with the job mix, not as a ranking.</p>
    ${table('rows', cols, m.rows)}
    <h2>Machine capacity, next 7 days</h2>${table('capacity', capCols, cap)}` });
});

// ---- inventory and purchasing -------------------------------------------------------------------------
router.get('/exec/inventory', need('executive'), async (req, res) => {
  const inv = await E.inventory({ query });
  const c = costs();
  const agingCols = [col('Age', (r) => r.bucket), col('Coils', (r) => r.coils, { num: true }), ncol('Linear ft', (r) => r.lf), ...(c ? [mcol('Value', (r) => r.value)] : [])];
  const slowCols = [col('Coil', (r) => r.coil_tag), col('Color', (r) => r.color), col('Gauge', (r) => r.gauge), ncol('Width', (r) => r.width_in), ncol('Feet left', (r) => r.current_lf), ...(c ? [mcol('Value', (r) => r.value)] : []),
    col('Last used', (r) => iso(r.last_used) || 'never'), col('Received', (r) => iso(r.received_on))];
  const belowCols = [col('Material', (r) => r.label || r.name || r.key || ''), ncol('Available', (r) => r.available), ncol('Reorder point', (r) => r.reorder_point), ncol('Days left', (r) => r.days_left), col('Order by', (r) => r.order_by || ''), ncol('Suggested', (r) => r.recommend)];
  const supCols = [col('Supplier', (r) => r.name || r.supplier || ''), ncol('Average lead (days)', (r) => r.avg_lead_days ?? r.avg_lead), pcol('On time', (r) => r.on_time_pct ?? r.on_time), mcol('Purchases', (r) => r.total ?? r.purchases)];
  const trendCols = [col('Month', (r) => r.month), col('Gauge', (r) => r.gauge), col('Cost per ft (PO lines)', (r) => r.per_lf, { num: true }), col('Lines', (r) => r.lines, { num: true })];
  const tables = { aging: T(agingCols, inv.aging), slow: T(slowCols, inv.slow), below: T(belowCols, inv.below_list), suppliers: T(supCols, inv.suppliers), trend: T(trendCols, inv.price_trend) };
  await page(req, res, { title: 'Inventory and purchasing', active: '/exec/inventory', filters: '', tables, body: html`
    <div class="kpis">${c ? kpi('Inventory value', inv.inventory_value, { note: `Coil ${money(inv.coil_value)} (quarantined ${money(inv.quarantine_value)}), supplies ${money(inv.supply_value)}` }) : ''}
      ${kpi('Coil on hand', inv.coil_lf, { fmt: (v) => `${num(v, 0)} ft` })}${kpi('Reserved for orders', inv.reserved_lf, { fmt: (v) => `${num(v, 0)} ft` })}${kpi('Available to promise', inv.available_lf, { fmt: (v) => `${num(v, 0)} ft`, note: inv.quarantine_lf ? `Not counting ${num(inv.quarantine_lf, 0)} ft in quarantine` : '' })}
      ${kpi('Coming in (on POs)', inv.incoming_lf, { fmt: (v) => `${num(v, 0)} ft`, note: `${num(inv.on_incoming_lf, 0)} ft already promised to orders` })}
      ${kpi('Turnover (coil, last 12 months)', inv.turnover, { fmt: (v) => (v === null ? '—' : `${v}×`), note: 'Coil cost used ÷ coil value now' })}
      ${kpi('Days of supply', inv.days_supply, { fmt: (v) => (v === null ? '—' : `${v} days`), note: 'Available feet ÷ feet used per day (last 12 months)' })}
      ${kpi('Below reorder point', inv.below, { fmt: String })}${kpi('Orders short of coil', inv.short_orders, { fmt: (v) => (v === null ? '—' : String(v)) })}
      ${c ? kpi('Purchase orders open', inv.po_open, { note: `${inv.po_n} POs` }) : ''}${kpi('Remnant pieces in stock', inv.remnant_pieces, { fmt: (v) => (v === null ? '—' : num(v, 0)) })}</div>
    <p class="small muted">Coil drill-down: <a href="/coils">Coils</a>, <a href="/purchasing/reorder">Reorder</a>, <a href="/purchasing">Purchasing</a>. Finished stock and flat sheets aren't in the value (no cost kept for them).</p>
    <h2>Coil age</h2>${table('aging', agingCols, inv.aging)}
    <h2>Below reorder point</h2>${table('below', belowCols, inv.below_list, { empty: 'None (or no reorder settings yet).' })}
    <h2>Slow-moving and dead coil (not used in ${inv.slow_days}+ days)</h2>${table('slow', slowCols, inv.slow)}
    <h2>Adjustments, last 90 days</h2><ul>${inv.adjustments.map((a) => html`<li>${a.kind.replace(/_/g, ' ')}: ${a.n} (${num(a.lf, 0)} ft)</li>`)}</ul>
    ${c ? html`<h2>Coil price trend (from purchase orders)</h2>${table('trend', trendCols, inv.price_trend, { empty: 'No coil purchase orders yet.' })}` : ''}
    <h2>Suppliers</h2>${table('suppliers', supCols, inv.suppliers)}` });
});

// ---- money ----------------------------------------------------------------------------------------
router.get('/exec/money', need('executive'), async (req, res) => {
  const { p, scope } = ctx(req);
  const m = await E.money({ query }, p.from, p.to, scope);
  const c = costs();
  const unCols = [col('Order', (r) => r.order_number, { html: (r) => html`<a href="/orders/${r.order_id}">${r.order_number}</a>` }), col('Customer', (r) => r.display_name), col('Status', (r) => r.status),
    mcol('Before tax', (r) => r.amount), col('Ready since', (r) => iso(r.ready_at)), col('QuickBooks', (r) => r.sync || '')];
  const negCols = [col('Order', (r) => r.order_number, { html: (r) => html`<a href="/orders/${r.order_id}#profit">${r.order_number}</a>` }), col('Customer', (r) => r.display_name), mcol('Sales', (r) => r.revenue),
    mcol('Cost', (r) => r.cost), mcol('Estimate', (r) => r.est_cost), mcol('Gross profit', (r) => r.gp), pcol('Margin', (r) => r.margin), col('Stage', (r) => r.stage)];
  const jobCols = [col('Order', (r) => r.order_number || ''), col('Kind', (r) => r.kind), col('State', (r) => r.status), col('Tries', (r) => r.attempts, { num: true }), col('Last error', (r) => r.last_error || '')];
  const tables = { uninvoiced: T(unCols, m.uninvoiced), negative: T(negCols, m.negative), jobs: T(jobCols, m.jobs) };
  const a = m.snap.ar;
  await page(req, res, { title: 'Money', active: '/exec/money', filters: await filterBar(req, { page: '/exec/money' }), tables, body: html`
    <div class="card"><strong>Where these come from.</strong> <span class="src src-crm">CRM</span> = this app's orders and job costs. <span class="src src-quickbooks">QuickBooks</span> = the CRM's copy of QuickBooks invoices, payments and balances.
      ${m.qbo_connected ? html`QuickBooks history last read ${when(m.fresh.ar_synced)}; customer balances ${when(m.fresh.balances)}; last change sent ${when(m.fresh.last_sync)}.` : html`<span class="warn-text">QuickBooks isn't connected here, so QuickBooks numbers are old or empty.</span>`}
      This is operational reporting, not a profit and loss statement: QuickBooks is the books.</div>
    <div class="kpis">${kpi('Confirmed sales', m.sales.confirmed, { source: 'CRM' })}${kpi('Invoiced (orders completed)', m.sales.invoiced, { source: 'CRM' })}${kpi('Invoiced in QuickBooks', m.sales.qbo_invoiced, { source: 'QuickBooks', note: 'With tax; deposit invoices included, less credit memos and refunds' })}
      ${c ? kpi('Gross profit (completed)', m.profit.gp, { source: 'CRM', note: `Margin ${pct(m.profit.margin)}${m.profit.incomplete_n ? `; ${m.profit.incomplete_n} jobs with costs missing left out` : ''}; estimate on orders made ${money(m.profit.est_gp)} (${pct(m.profit.est_margin)})` }) : ''}
      ${kpi('Owed to us', a.owed, { source: 'QuickBooks' })}${kpi('Deposits not paid', m.snap.deposits_due, { source: 'QuickBooks' })}
      ${kpi('Credit exposure', m.snap.credit.exposure, { source: 'QuickBooks', note: `Limits set total ${money(m.snap.credit.limits)}` })}
      ${c ? kpi('Delivery profit (completed orders)', m.delivery.profit, { note: `Charged ${money(m.delivery.charge)}, cost ${money(m.delivery.cost)}` }) : ''}</div>
    <h2>What's owed, by how late <span class="src src-quickbooks">QuickBooks</span></h2>
    ${bars('Open invoice balances by age', [{ key: 'Not due yet', amount: a.current }, { key: '1-30 days late', amount: a.d1_30 }, { key: '31-60 days late', amount: a.d31_60 }, { key: '61-90 days late', amount: a.d61_90 }, { key: 'Over 90 days late', amount: a.d90 }])}
    <p><a href="/credit">Credit review</a> has each customer.</p>
    <h2>Ready or completed, no QuickBooks invoice yet</h2>${table('uninvoiced', unCols, m.uninvoiced)}
    <h2>QuickBooks sending problems</h2>${table('jobs', jobCols, m.jobs, { empty: 'None.' })}
    ${m.checks.length ? html`<ul>${m.checks.map((k) => html`<li><a href="/orders/${k.order_id}">${k.order_number}</a>: ${k.problem}</li>`)}</ul>` : ''}<p><a href="/admin/quickbooks/invoices">Invoice check page</a></p>
    ${c ? html`<h2>Jobs losing money, or 15%+ over the cost estimate</h2>${table('negative', negCols, m.negative)}` : ''}` });
});

// ---- goals ----------------------------------------------------------------------------------------
router.get('/exec/goals', need('executive'), async (req, res) => {
  const gs = await E.goals({ query });
  const year = Number(D.today().slice(0, 4));
  const { rows: w } = await query('SELECT * FROM goal_month_weights WHERE year = $1', [year]);
  const weights = Object.fromEntries(w.map((x) => [x.month, Number(x.weight)]));
  const isMoney = (m) => ['revenue', 'gross_profit', 'market_revenue', 'salesperson_revenue'].includes(m);
  const show = (g, v) => (v === null || v === undefined ? '—' : isMoney(g.metric) ? money(v) : ['margin_pct', 'scrap_pct', 'on_time_delivery_pct'].includes(g.metric) ? pct(v) : num(v, 0));
  const visible = gs.filter((g) => costs() || !['gross_profit', 'margin_pct'].includes(g.metric));
  const cols = [col('Goal', (g) => `${E.METRICS[g.metric]}${g.scope ? `: ${g.scope}` : ''}`), col('Period', (g) => `${g.from} to ${g.to}`), col('Target', (g) => show(g, g.target), { num: true }),
    col('Actual so far', (g) => show(g, g.actual), { num: true }), pcol('Achieved', (g) => g.pct), col('Still needed', (g) => show(g, g.remaining), { num: true }),
    col('Pace needed per day', (g) => (g.pace_per_day === null ? '' : show(g, g.pace_per_day)), { num: true }), col('Expected by now', (g) => `${g.expected_share}%`, { num: true }),
    col('Forecast (not a promise)', (g) => show(g, g.forecast), { num: true }), col('', (g) => (g.done ? 'Finished' : g.on_pace === null ? '' : g.on_pace ? 'On pace' : 'Behind'))];
  const tables = { goals: T(cols, visible) };
  await page(req, res, { title: 'Goals and targets', active: '/exec/goals', filters: '', tables, body: html`
    ${table('goals', cols, visible, { empty: 'No goals set yet.' })}
    <p class="small muted">"Expected by now" uses the month weights below (equal if not set). The forecast grows what's done so far by the share still to come: a forecast, not a promise.</p>
    ${can('goals') ? html`<h2>Add or change a goal</h2><form method="post" action="/exec/goals" class="grid2">
      <label>Goal<select name="metric">${Object.entries(E.METRICS).map(([k, l]) => html`<option value="${k}">${l}</option>`)}</select></label>
      <label>For<select name="period_kind"><option value="year">A year</option><option value="quarter">A quarter</option><option value="month">A month</option></select></label>
      <label>Starting<input type="date" name="period_start" value="${year}-01-01" required></label><label>Target<input type="number" step="any" name="target" required></label>
      <label class="span2">Only for (salesperson's name or market name; blank = the whole business)<input name="scope"></label>
      <div class="span2"><button class="btn primary">Save goal</button></div></form>
      ${visible.length ? html`<form method="post" action="/exec/goals/remove" class="inline-form"><select name="goal_id">${visible.map((g) => html`<option value="${g.goal_id}">${E.METRICS[g.metric]} ${g.scope} ${g.from}</option>`)}</select><button class="btn small">Remove goal</button></form>` : ''}
      <h2>Seasonal weights for ${year}</h2><p class="small muted">How much of the year's work each month should bring. Leave blank for equal.</p>
      <form method="post" action="/exec/goals/weights" class="inline-form"><input type="hidden" name="year" value="${year}">
        ${Array.from({ length: 12 }, (_, i) => html`<label>${new Date(Date.UTC(2000, i, 1)).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}<input name="m${i + 1}" type="number" step="any" min="0" size="4" value="${weights[i + 1] ?? ''}"></label>`)}
        <button class="btn small">Save weights</button></form>` : ''}` });
});
router.post('/exec/goals', need('goals'), async (req, res) => {
  const b = req.body;
  if (!E.METRICS[b.metric] || !['year', 'quarter', 'month'].includes(b.period_kind) || !/^\d{4}-\d{2}-\d{2}$/.test(b.period_start || '') || !(Number(b.target) >= 0)) return res.redirect('/exec/goals?error=Fill in the goal, period, start and target.');
  let start = b.period_start; const [y, m] = start.split('-').map(Number);
  start = b.period_kind === 'year' ? `${y}-01-01` : b.period_kind === 'quarter' ? `${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}-01` : `${y}-${String(m).padStart(2, '0')}-01`;
  await query(`INSERT INTO goals (metric, period_kind, period_start, scope, target, created_by) VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (metric, period_kind, period_start, scope) DO UPDATE SET target = EXCLUDED.target, created_by = EXCLUDED.created_by`, [b.metric, b.period_kind, start, clean(b.scope) || '', Number(b.target), userName()]);
  res.redirect('/exec/goals?notice=Goal saved.');
});
router.post('/exec/goals/remove', need('goals'), async (req, res) => { await query('DELETE FROM goals WHERE goal_id = $1', [Number(req.body.goal_id)]); res.redirect('/exec/goals?notice=Removed.'); });
router.post('/exec/goals/weights', need('goals'), async (req, res) => {
  const y = Number(req.body.year);
  await tx(async (db) => {
    await db.query('DELETE FROM goal_month_weights WHERE year = $1', [y]);
    for (let m = 1; m <= 12; m += 1) { const v = String(req.body[`m${m}`] || '').trim(); if (v !== '' && Number(v) >= 0) await db.query('INSERT INTO goal_month_weights (year, month, weight) VALUES ($1, $2, $3)', [y, m, Number(v)]); }
  });
  res.redirect('/exec/goals?notice=Weights saved.');
});

// ---- exception center ----------------------------------------------------------------------------------
router.get('/exec/exceptions', need('executive'), async (req, res) => {
  const all = (await E.exceptions({ query })).filter((x) => !x.sensitive || costs());
  const showResolved = req.query.resolved === '1';
  const dept = req.query.dept || '';
  const list = all.filter((x) => (showResolved || !x.action_row || x.action_row.status !== 'resolved') && (!dept || x.dept === dept));
  const { rows: users } = await query('SELECT full_name FROM users WHERE active ORDER BY full_name');
  const cols = [col('Severity', (x) => x.severity, { html: (x) => html`<span class="sev sev-${x.severity}">${x.severity}</span>` }), col('Department', (x) => x.dept), col('Problem', (x) => `${x.kind}: ${x.title}`, { html: (x) => html`<a href="${x.link}">${x.kind}</a>: ${x.title}` }),
    col('Do this', (x) => x.action), col('Showing for', (x) => `${x.age_days} days`), col('Who', (x) => (x.action_row && x.action_row.assigned_to) || x.owner || ''),
    col('State', (x) => (x.action_row ? x.action_row.status : 'new')), col('', () => '', { html: (x) => html`<form method="post" action="/exec/exceptions/act" class="inline"><input type="hidden" name="key" value="${x.key}">
      <select name="action"><option value="acknowledged">Seen</option><option value="assigned">Assign</option><option value="resolved">Resolved</option>${x.action_row ? html`<option value="reopen">Reopen</option>` : ''}</select>
      <input name="assigned_to" list="ex-users" placeholder="Who" size="10"><input name="note" placeholder="Note" size="12"><button class="btn small">Save</button></form>` })];
  const tables = { exceptions: T(cols, list) };
  const depts = [...new Set(all.map((x) => x.dept))];
  await page(req, res, { title: 'Exception center', active: '/exec/exceptions', filters: html`<form class="filters no-print"><label>Department<select name="dept"><option value="">All</option>${depts.map((d) => html`<option ${d === dept ? 'selected' : ''}>${d}</option>`)}</select></label>
      <label class="check"><input type="checkbox" name="resolved" value="1" ${showResolved ? 'checked' : ''}> Show resolved</label><button class="btn">Show</button></form>`, tables, body: html`
    <p class="small muted">Worked out fresh from the records each time; each problem shows once. "Resolved" hides it; if it comes back in a new form (a new due date, say) it shows again.</p>
    <div class="kpis">${['high', 'medium', 'low'].map((s) => kpi(s[0].toUpperCase() + s.slice(1), list.filter((x) => x.severity === s).length, { fmt: String }))}</div>
    <datalist id="ex-users">${users.map((u) => html`<option value="${u.full_name}">`)}</datalist>
    ${table('exceptions', cols, list, { empty: 'No problems.', max: 300 })}` });
});
router.post('/exec/exceptions/act', need('executive'), async (req, res) => {
  const b = req.body;
  await E.actOnException({ query }, String(b.key || ''), b.action, { assignedTo: clean(b.assigned_to), note: clean(b.note), who: userName() });
  res.redirect('/exec/exceptions?notice=Saved.');
});

// ---- definitions --------------------------------------------------------------------------------------
const DEFS = [
  ['Denver days', 'Every date is the day in Denver (America/Denver, with daylight saving). An order made at 11:30 pm on Jan 31 in Denver counts in January.'],
  ['Comparisons', '"Before" is the period just before of the same length; for this week, month, quarter and year to date it\'s the same number of days at the start of the previous one (a partial-period comparison, marked). "Last year" is the same dates a year earlier.'],
  ['Confirmed sales', 'Orders made (quote approved) in the period, not cancelled, at their current total before tax: lines, delivery and setup, less discount. One order counts once however many revisions or change orders it had. Deposits are not sales.'],
  ['Invoiced (CRM)', 'Orders completed (picked up or delivered) in the period, before tax, less credits entered on the order.'],
  ['Invoiced (QuickBooks)', 'Everything billed in QuickBooks in the period: invoices dated in it, deposit invoices (numbers ending -D) included, less credit memos and refunds dated in it. With tax, as QuickBooks shows them. A final invoice already has its deposit taken off, so final + deposit invoice = the order, counted once. A deposit invoice dated in an earlier month counts in that month.'],
  ['Payments received', 'Payments applied to invoices, by payment date, from QuickBooks.'],
  ['Selling margin', 'Line sales less material cost only (coil at its cost plus freight, supplies, accessories), ÷ line sales. A quick price check; shown with the estimate on an order.'],
  ['Estimated manufacturing margin', 'Sales before tax less the full estimated job cost (material, labor, machine, overhead, packing, delivery), ÷ sales. From job costing\'s estimate; saved when the order is made. The margin check on orders uses this one.'],
  ['Estimated gross profit', 'For orders made in the period: the estimated manufacturing margin in dollars, from the estimate saved when each was ordered. Orders whose estimate has costs missing are left out and counted as missing, never as $0 cost.'],
  ['Actual gross profit and margin', 'For orders completed in the period: job cost sales less actual cost (the same parts as the estimate, plus rework). Margin = total profit ÷ total sales of the jobs counted (weighted). Jobs with any cost missing are left out of profit and margin (their sales are shown separately), so a missing cost never counts as $0.'],
  ['Open quotes', 'Quotes not expired (two weeks, or the date on the quote), before tax.'],
  ['Ordered, not invoiced', 'Orders Ordered, In production or Ready with no QuickBooks invoice yet.'],
  ['Production backlog', 'Orders Ordered or In production.'],
  ['Inventory value', 'Coil on hand (received, in stock, on the machine, quarantined) × its cost per foot, plus supplies on hand × average cost. Finished stock and flat sheets aren\'t valued.'],
  ['Owed to us', 'Open QuickBooks invoice balances, aged by due date.'],
  ['Credit exposure', 'The same calculation as the credit check on orders: each customer\'s QuickBooks balance (not below 0) plus orders made and not yet invoiced, and orders invoiced since that balance was read, less deposits received or already in the balance.'],
  ['Quote conversion', 'Quotes written in the period (one group), accepted ÷ decided (accepted, declined or cancelled, expired). Still-open quotes are left out until decided. By value uses the same quotes.'],
  ['Days to close', 'Average days from writing a quote to its approval, for quotes written in the period and accepted.'],
  ['New and repeat customers', 'New = the order is the customer\'s first order ever. Second-order rate = of customers whose first order was over 90 days ago, the share who ordered again.'],
  ['Customer lists', 'Built from each customer\'s orders. Lists about habits need the minimum orders setting. Inactive also needs the gap to be 1.5× the customer\'s usual gap; "buying less" needs the last 90 days to be under 60% of both the 90 days before and the same 90 days last year.'],
  ['Markets', 'An order\'s place is its job address (city, state, ZIP), else the billing city for pickups. A market matches by ZIP first, then city and state.'],
  ['Related companies', 'Customers ticked "Related company". All business = outside + related; nothing is split by ownership.'],
  ['Linear and square feet made', 'From production runs (coil feet used includes scrap). Square feet = pieces × length × the line\'s width or the profile\'s coverage.'],
  ['Scrap %', 'Scrap feet ÷ coil feet used.'],
  ['Inventory turnover', 'Coil cost used in the last 12 months ÷ coil value now.'],
  ['Available coil', 'Coil on hand that isn\'t in quarantine, less what is reserved for orders.'],
  ['Days of supply', 'Coil feet available (on hand less reserved) ÷ average feet used per day over the last 12 months.'],
  ['Goals', 'Actual uses the same definitions. Expected by now uses month weights (equal if not set). Forecast = actual ÷ the expected share: a forecast, not a promise.'],
  ['Exceptions', 'Each problem has a key from what it\'s about (the order, the due date, the PO), so it shows once. Resolved hides it until the key changes.'],
  ['Who sees what', 'Executive pages need "executive"; business development needs "bizdev"; costs, profit and margins need "costs"; goals and markets settings need "goals". Downloads follow the same rules.'],
];
router.get('/exec/definitions', need('executive', 'bizdev'), async (req, res) => {
  await page(req, res, { title: 'How the numbers are worked out', active: '/exec/definitions', filters: '', body: html`<dl class="defs">${DEFS.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>` });
});

// ---- weekly summary email (off unless turned on) -----------------------------------------------------
async function weeklyTick() {
  const { rows: [s] } = await query("SELECT value FROM app_settings WHERE key = 'exec_weekly_email'");
  if (!s || s.value !== 'on') return false;
  const now = new Date();
  const local = new Date(now.toLocaleString('en-US', { timeZone: 'America/Denver' }));
  if (local.getDay() !== 1 || local.getHours() < 7) return false;
  const { rows: [sent] } = await query("SELECT 1 FROM email_log WHERE kind = 'exec_weekly' AND sent_at > now() - interval '6 days' LIMIT 1");
  if (sent) return false;
  const db = { query };
  const p = E.period('last_week');
  const sl = await E.sales(db, p.from, p.to); const snap = await E.snapshot(db); const ex = await E.exceptions(db);
  const { rows: admins } = await query("SELECT email FROM users WHERE active AND role = 'admin'");
  const text = `Last week (${p.from} to ${p.to}):\nConfirmed sales ${money(sl.confirmed)} (${sl.confirmed_n} orders)\nInvoiced ${money(sl.invoiced)}\nQuotes written ${money(sl.quoted)}\n\nNow:\nOpen quotes ${money(snap.open_quotes)}\nBacklog ${money(snap.backlog)}\nOwed to us ${money(snap.ar.owed)}\nProblems: ${ex.filter((x) => !x.action_row || x.action_row.status !== 'resolved').length}\n\nhttps://www.hpcmcrm.net/exec`;
  for (const a of admins) await require('../mail').send({ to: a.email, subject: `HPCM week of ${p.from}`, text, kind: 'exec_weekly' }).catch(() => {});
  return true;
}

module.exports = router;
module.exports.customerSection = customerSection;
module.exports.weeklyTick = weeklyTick;
