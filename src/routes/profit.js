// Job costing pages (Tyler 2026-12-23, Priority 8): the Profit box on each order, cost setup
// (labor and machine rates), remakes, profit reports with export, and profit alerts.
// Costs and profit need permission 'costs'; wages and rates need 'cost_setup' (Admin).
const express = require('express');
const { query, tx } = require('../db');
const { html, raw, layout } = require('../html');
const { need, can, userName } = require('../auth');
const JC = require('../job-cost');

const router = require('../async-router')();
const money = (n) => (n === null || n === undefined ? '—' : `${Number(n) < 0 ? '−' : ''}$${Math.abs(Number(n)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const pct = (n) => (n === null || n === undefined ? '—' : `${Number(n).toFixed(1)}%`);
const when = (d) => (d ? new Date(d).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' }) : '');
const day = (d) => (d ? new Date(d).toLocaleDateString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium' }) : '');
const optNum = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : Number(v));
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
const STAGE = { estimated: 'Estimated (nothing made yet)', provisional: 'Provisional (still coming in)', finalized: 'Final' };
const COST_KINDS = { delivery: 'Delivery / truck', outside: 'Outside processing', packaging: 'Packing materials', other: 'Other cost',
  supplier_credit: 'Credit from a supplier', customer_credit: 'Credit given to the customer' };
const LABOR_KINDS = { packaging: 'Packing', delivery: 'Delivery', setup: 'Setup', rework: 'Rework', other: 'Other' };
const ROWS = [['revenue', 'Sales (before tax)'], ['material', 'Material'], ['labor', 'Labor'], ['machine', 'Machine'], ['packaging', 'Packing'],
  ['delivery', 'Delivery'], ['outside', 'Outside services and other'], ['rework', 'Remakes and rework'], ['overhead', 'Overhead (allocated)']];
const back = (res, to, msg, err = false) => res.redirect(`${to}${to.includes('?') ? '&' : '?'}${err ? 'error' : 'notice'}=${encodeURIComponent(msg)}`);
const CLASS = { unrecoverable: 'Unrecoverable', recyclable: 'Recyclable', remnant: 'Remnant', supplier_claim: 'Supplier claim', customer_billable: 'Customer pays' };

// ---- the order's Profit box -------------------------------------------------------------------
async function remakePick(orderId) {
  const { rows } = await query("SELECT ncr_id, ncr_no, description FROM nonconformances WHERE order_id = $1 AND status IN ('open', 'approved') ORDER BY ncr_no", [orderId]);
  if (!rows.length) return '';
  return html`<label class="span2">This run is a remake for<select name="ncr_id"><option value="">No, the normal job</option>
    ${rows.map((r) => html`<option value="${r.ncr_id}">Remake ${r.ncr_no}: ${r.description.slice(0, 60)}</option>`)}</select></label>`;
}

function costTable(p) {
  const e = p.estimate; const a = p.actual; const v = p.variance;
  const get = (x, k) => (k === 'revenue' ? x.revenue.net : x.costs[k]);
  const row = (label, ev, av, vv, cls = '') => html`<tr class="${cls}"><td>${label}</td><td class="num">${money(ev)}</td><td class="num">${money(av)}</td>
    <td class="num ${vv > 0.005 ? 'bad' : vv < -0.005 ? 'good' : ''}">${vv === null ? '' : money(vv)}</td></tr>`;
  return html`<table class="cost-table"><thead><tr><th></th><th class="num">Estimated</th><th class="num">Actual</th><th class="num">Difference</th></tr></thead><tbody>
    ${ROWS.map(([k, label]) => (k === 'revenue'
    ? html`<tr><td>${label}</td><td class="num">${money(e.revenue.net)}</td><td class="num">${money(a.revenue.net)}</td><td class="num">${money(v.revenue)}</td></tr>`
    : row(label, get(e, k), get(a, k), v[k])))}
    ${row('Total cost', e.total, a.total, v.total, 'strong')}
    <tr class="strong"><td>Gross profit</td><td class="num">${money(e.gross_profit)}</td><td class="num">${money(a.gross_profit)}</td><td class="num">${money(v.gross_profit)}</td></tr>
    <tr><td>Gross margin</td><td class="num">${pct(e.margin_pct)}</td><td class="num">${pct(a.margin_pct)}</td><td></td></tr>
    <tr><td>Contribution margin <span class="muted small">(before overhead)</span></td><td class="num">${money(e.contribution)} · ${pct(e.contribution_pct)}</td>
      <td class="num">${money(a.contribution)} · ${pct(a.contribution_pct)}</td><td></td></tr>
  </tbody></table>`;
}

async function orderSection(o) {
  if (!can('costs') || o.status === 'quote' && !o.order_id) return '';
  const db = { query };
  let p;
  // Worked out for the page; the saved copy for reports is kept up to date in the background (finding 27).
  try { p = await JC.profit(db, o.order_id); } catch (err) { return html`<section class="card no-print" id="profit"><h2>Job cost and profit</h2><p class="alert">Couldn't work it out: ${err.message}</p></section>`; }
  const a = p.actual;
  const { rows: costs } = await query('SELECT * FROM order_costs WHERE order_id = $1 ORDER BY cost_id', [o.order_id]);
  const { rows: labor } = await query('SELECT * FROM order_labor WHERE order_id = $1 ORDER BY worked_on, labor_id', [o.order_id]);
  const { rows: ncrs } = await query(`SELECT n.*, s.label AS cause FROM nonconformances n JOIN scrap_reasons s ON s.code = n.cause_code WHERE n.order_id = $1 ORDER BY ncr_no`, [o.order_id]);
  const { rows: reasons } = await query('SELECT code, label FROM scrap_reasons WHERE active ORDER BY sort_order');
  const { rows: lines } = await query('SELECT order_item_id, line_no FROM order_items WHERE order_id = $1 ORDER BY line_no', [o.order_id]);
  const { rows: [fin] } = await query('SELECT cost_finalized_at, cost_finalized_by, cost_final_note FROM orders WHERE order_id = $1', [o.order_id]);
  const other = p.live.method === 'inventory' ? 'replacement' : 'inventory';
  const otherEst = await JC.estimate(db, o.order_id, { method: other });
  const wages = can('cost_setup');
  const isQuote = o.status === 'quote';
  return html`
  <section class="card no-print" id="profit">
    <h2>Job cost and profit <span class="badge">${isQuote ? 'Quote estimate' : STAGE[a.stage]}</span></h2>
    ${p.alerts.length ? html`<div class="alert"><ul>${p.alerts.map((x) => html`<li>${x.text}</li>`)}</ul></div>` : ''}
    ${!a.complete || !p.estimate.complete ? html`<div class="alert warn"><strong>Cost not complete.</strong> Missing costs are left out, not counted as $0, so the profit shown is too high:
      <ul>${[...new Set([...p.estimate.missing, ...a.missing])].map((m) => html`<li>${m}</li>`)}</ul>
      ${wages ? html`<a href="/cost-setup">Set rates and costs</a>` : 'An Admin can set the missing rates under Cost setup.'}</div>` : ''}
    ${isQuote ? html`<p class="small muted">Estimated with ${p.live.method === 'inventory' ? 'what the coil on hand cost' : 'the latest supplier prices'}. It's kept as it was when the customer orders.</p>`
    : html`<p class="small muted">Estimate: ${p.estimate_at ? html`saved ${when(p.estimate_at)}${p.estimate_rev ? ` (Rev ${p.estimate_rev})` : ''}, kept as it was` : 'worked out now (none was saved when ordered)'};
      costed with ${p.estimate.method === 'inventory' ? 'what the coil on hand cost (inventory cost)' : 'the latest supplier prices (replacement cost)'}.
      Today it would be ${money(p.live.total)}; with ${other === 'inventory' ? 'inventory cost' : 'replacement cost'}, ${money(otherEst.total)}.</p>`}
    ${costTable(p)}
    ${a.notes && a.notes.length ? html`<p class="small muted">${a.notes.join('. ')}.</p>` : ''}
    <details><summary>Details: lines, scrap, time</summary>
      <table class="small"><thead><tr><th>Line</th><th class="num">Sales</th><th class="num">Material</th><th class="num">Labor</th><th class="num">Machine</th><th class="num">Overhead</th><th class="num">Hours</th><th class="num">Scrap</th></tr></thead>
      <tbody>${a.lines.map((l) => html`<tr><td>${l.line_no}. ${l.name}${l.estimated ? html` <span class="muted">(est.)</span>` : ''}</td><td class="num">${money(l.revenue)}</td><td class="num">${money(l.material)}</td>
        <td class="num">${money(l.labor)}</td><td class="num">${money(l.machine)}</td><td class="num">${money(l.overhead)}</td><td class="num">${l.hours}</td><td class="num">${money(l.scrap_cost)}</td></tr>`)}</tbody></table>
      ${a.scrap ? html`<p class="small">Scrap: ${a.scrap.lf} LF, ${a.scrap.sqft} sq ft, ${money(a.scrap.cost)} of coil (already in material, not added twice).
        ${a.scrap.width_waste_sqft ? html` Trim width waste: ${a.scrap.width_waste_sqft} sq ft (${money(a.scrap.width_waste_cost)}).` : ''}
        ${a.scrap.recovery ? html` Scrap sold for ${money(a.scrap.recovery)} (not taken off the cost).` : ''}
        ${a.scrap.supplier_claim ? html` Supplier claim: ${money(a.scrap.supplier_claim)}.` : ''}${a.scrap.billable ? html` Customer to pay: ${money(a.scrap.billable)}.` : ''}</p>` : ''}
      ${a.people && a.people.length ? html`<p class="small">Time on the clock: ${a.people.map((x, i) => html`${i ? '; ' : ''}${x.person} ${x.hours} h on ${x.work_order}${wages ? ` (${money(x.cost)}, ${x.rate_source})` : ''}`)}.</p>` : ''}
      <p class="small muted">Sales: lines ${money(a.revenue.lines)} less discount ${money(a.revenue.discount)}, plus delivery ${money(a.revenue.delivery)} and setup ${money(a.revenue.setup)},
        less credits ${money(a.revenue.credits)}. Sales tax (${money(a.revenue.tax)}) and deposits (${money(a.revenue.deposits)}) aren't sales. <a href="/reports/profit/how">How costs are worked out</a></p>
    </details>
    ${isQuote ? '' : html`
    <details><summary>Costs and time entered by hand (${costs.length + labor.length})</summary>
      ${costs.length ? html`<table class="small"><tbody>${costs.map((c) => html`<tr><td>${COST_KINDS[c.kind]}${c.ncr_id ? ' (remake)' : ''}</td><td class="num">${money(c.amount)}</td><td>${c.note || ''}</td>
        <td class="muted">${c.created_by} ${day(c.created_at)}</td><td>${fin.cost_finalized_at ? '' : html`<form method="post" action="/orders/${o.order_id}/costs/${c.cost_id}/delete" class="inline"><button class="btn small">Remove</button></form>`}</td></tr>`)}</tbody></table>` : ''}
      ${labor.length ? html`<table class="small"><tbody>${labor.map((l) => html`<tr><td>${LABOR_KINDS[l.kind]}${l.ncr_id ? ' (remake)' : ''}</td><td>${l.person || ''}</td><td class="num">${Number(l.minutes)} min</td><td>${day(l.worked_on)}</td><td>${l.note || ''}</td>
        <td>${fin.cost_finalized_at ? '' : html`<form method="post" action="/orders/${o.order_id}/labor/${l.labor_id}/delete" class="inline"><button class="btn small">Remove</button></form>`}</td></tr>`)}</tbody></table>` : ''}
      ${fin.cost_finalized_at ? '' : html`<div class="grid2">
      <form method="post" action="/orders/${o.order_id}/costs" class="stack"><strong>Add a cost or credit</strong>
        <label>What<select name="kind">${Object.entries(COST_KINDS).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></label>
        <label>Amount ($, before tax)<input name="amount" type="number" step="0.01" min="0" required></label>
        <label>Note<input name="note"></label>
        ${ncrs.length ? html`<label>For a remake<select name="ncr_id"><option value="">No</option>${ncrs.map((n) => html`<option value="${n.ncr_id}">Remake ${n.ncr_no}</option>`)}</select></label>` : ''}
        <button class="btn">Add</button></form>
      <form method="post" action="/orders/${o.order_id}/labor" class="stack"><strong>Add time not on the clock</strong>
        <label>What<select name="kind">${Object.entries(LABOR_KINDS).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></label>
        <label>Who<input name="person" list="wo-staff" required></label>
        <label>Minutes<input name="minutes" type="number" step="1" min="1" required></label>
        <label>Day<input name="worked_on" type="date"></label>
        ${ncrs.length ? html`<label>For a remake<select name="ncr_id"><option value="">No</option>${ncrs.map((n) => html`<option value="${n.ncr_id}">Remake ${n.ncr_no}</option>`)}</select></label>` : ''}
        <button class="btn">Add</button></form></div>`}
    </details>`}
    <details ${ncrs.some((n) => ['open', 'approved'].includes(n.status)) ? 'open' : ''}><summary>Remakes and problems (${ncrs.length})</summary>
      ${ncrs.length ? html`<ul>${ncrs.map((n) => html`<li><a href="/remakes/${n.ncr_id}">Remake ${n.ncr_no}</a>: ${n.cause}, ${n.description} <span class="badge">${n.status}</span></li>`)}</ul>` : ''}
      <form method="post" action="/orders/${o.order_id}/remakes" class="grid2"><strong class="span2">Report a problem or remake</strong>
        <label>Cause<select name="cause_code" required><option value="">Pick…</option>${reasons.map((r) => html`<option value="${r.code}">${r.label}</option>`)}</select></label>
        <label>Line<select name="order_item_id"><option value="">Whole order</option>${lines.map((l) => html`<option value="${l.order_item_id}">Line ${l.line_no}</option>`)}</select></label>
        <label class="span2">What went wrong<input name="description" required></label>
        <label>Department where it happened<input name="department" placeholder="Production, Office, Shipping…"></label>
        <label>Pieces to remake<input name="pieces" type="number" step="1" min="0"></label>
        <label class="check"><input type="checkbox" name="billable" value="1"> Customer pays for it</label>
        <div class="span2"><button class="btn">Report it</button> <span class="small muted">A manager reviews it. Nobody is named as responsible until then.</span></div>
      </form>
    </details>
    ${['completed', 'invoiced', 'cancelled'].includes(o.status) ? (fin.cost_finalized_at
    ? html`<p class="small">Made final ${when(fin.cost_finalized_at)} by ${fin.cost_finalized_by}${fin.cost_final_note ? `: ${fin.cost_final_note}` : ''}.
        <form method="post" action="/orders/${o.order_id}/cost-reopen" class="inline"><button class="btn small">Reopen</button></form></p>`
    : html`<form method="post" action="/orders/${o.order_id}/cost-final" class="inline-form"><input name="note" placeholder="${a.complete && !a.provisional ? 'Note (optional)' : 'Why it\'s final with costs missing or estimated'}">
        <button class="btn">Make the job cost final</button></form>`) : ''}
  </section>`;
}

const orderBack = (id) => `/orders/${id}#profit`;
async function orderOpen(id) {
  const { rows: [o] } = await query('SELECT order_id, cost_finalized_at FROM orders WHERE order_id = $1', [id]);
  return o;
}
router.post('/orders/:id(\\d+)/costs', need('costs'), async (req, res) => {
  const id = Number(req.params.id); const b = req.body;
  const o = await orderOpen(id);
  if (!o) return res.status(404).send('Not found');
  if (o.cost_finalized_at) return back(res, orderBack(id), 'The job cost is final. Reopen it first.', true);
  if (!COST_KINDS[b.kind] || !(Number(b.amount) >= 0)) return back(res, orderBack(id), 'Pick what it is and enter the amount.', true);
  await query('INSERT INTO order_costs (order_id, kind, amount, note, ncr_id, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, b.kind, Number(b.amount), String(b.note || '').trim() || null, optNum(b.ncr_id), userName()]);
  back(res, orderBack(id), 'Added.');
});
router.post('/orders/:id(\\d+)/costs/:cid(\\d+)/delete', need('costs'), async (req, res) => {
  const id = Number(req.params.id);
  const o = await orderOpen(id);
  if (!o || o.cost_finalized_at) return back(res, orderBack(id), 'The job cost is final. Reopen it first.', true);
  await query('DELETE FROM order_costs WHERE cost_id = $1 AND order_id = $2', [Number(req.params.cid), id]);
  back(res, orderBack(id), 'Removed.');
});
router.post('/orders/:id(\\d+)/labor', need('costs', 'production'), async (req, res) => {
  const id = Number(req.params.id); const b = req.body;
  const o = await orderOpen(id);
  if (!o) return res.status(404).send('Not found');
  if (o.cost_finalized_at) return back(res, orderBack(id), 'The job cost is final. Reopen it first.', true);
  if (!LABOR_KINDS[b.kind] || !(Number(b.minutes) > 0) || !String(b.person || '').trim()) return back(res, orderBack(id), 'Enter who and how many minutes.', true);
  await query('INSERT INTO order_labor (order_id, kind, person, minutes, worked_on, ncr_id, note, created_by) VALUES ($1, $2, $3, $4, COALESCE($5::date, current_date), $6, $7, $8)',
    [id, b.kind, String(b.person).trim(), Number(b.minutes), b.worked_on || null, optNum(b.ncr_id), String(b.note || '').trim() || null, userName()]);
  back(res, orderBack(id), 'Time added.');
});
router.post('/orders/:id(\\d+)/labor/:lid(\\d+)/delete', need('costs'), async (req, res) => {
  const id = Number(req.params.id);
  const o = await orderOpen(id);
  if (!o || o.cost_finalized_at) return back(res, orderBack(id), 'The job cost is final. Reopen it first.', true);
  await query('DELETE FROM order_labor WHERE labor_id = $1 AND order_id = $2', [Number(req.params.lid), id]);
  back(res, orderBack(id), 'Removed.');
});
router.post('/orders/:id(\\d+)/cost-final', need('costs'), async (req, res) => {
  const id = Number(req.params.id);
  try {
    await tx((db) => JC.finalize(db, id, userName(), req.body.note));
  } catch (err) {
    if (err instanceof JC.CostError) return back(res, orderBack(id), err.message, true);
    throw err;
  }
  back(res, orderBack(id), 'The job cost is final.');
});
router.post('/orders/:id(\\d+)/cost-reopen', need('cost_setup'), async (req, res) => {
  const id = Number(req.params.id);
  await tx((db) => JC.reopen(db, id, userName()));
  back(res, orderBack(id), 'Reopened. The final copy is kept in the history.');
});

// ---- remakes ----------------------------------------------------------------------------------
router.post('/orders/:id(\\d+)/remakes', need('production', 'status', 'costs'), async (req, res) => {
  const id = Number(req.params.id); const b = req.body;
  let x;
  try {
    x = await tx((db) => JC.openNcr(db, { orderId: id, orderItemId: optNum(b.order_item_id), workOrderId: optNum(b.work_order_id), cause: b.cause_code,
      department: String(b.department || '').trim() || null, description: b.description, pieces: optNum(b.pieces), billable: b.billable === '1', who: userName() }));
  } catch (err) {
    if (err instanceof JC.CostError) return back(res, orderBack(id), err.message, true);
    throw err;
  }
  back(res, `/remakes/${x.ncr_id}`, `Remake ${x.ncr_no} reported. A manager reviews it.`);
});

router.get('/remakes', need('costs', 'production'), async (req, res) => {
  const D = require('../denver');
  const from = req.query.from || D.today(new Date(Date.now() - 365 * 86400000));
  const to = req.query.to || D.today();
  const { rows } = await query(`SELECT n.*, s.label AS cause, o.order_number, c.display_name FROM nonconformances n JOIN scrap_reasons s ON s.code = n.cause_code
    JOIN orders o USING (order_id) JOIN customers c USING (customer_id) WHERE n.opened_at::date BETWEEN $1 AND $2 ORDER BY n.opened_at DESC`, [from, to]);
  const costs = new Map();
  if (can('costs')) for (const n of rows) costs.set(n.ncr_id, await JC.ncrCost({ query }, n.ncr_id));
  const byCause = new Map();
  for (const n of rows.filter((x) => x.status !== 'rejected')) {
    const k = n.cause;
    const c = byCause.get(k) || { n: 0, cost: 0, depts: new Set() };
    c.n += 1; c.cost += costs.get(n.ncr_id) ? costs.get(n.ncr_id).total : 0; if (n.department) c.depts.add(n.department);
    byCause.set(k, c);
  }
  res.send(layout({ title: 'Remakes', active: '/reports', body: html`
    <h1>Remakes and problems</h1>
    <form class="filters"><label>From<input type="date" name="from" value="${from}"></label><label>To<input type="date" name="to" value="${to}"></label><button class="btn">Show</button></form>
    <h2>Causes that come back</h2>
    <table><thead><tr><th>Cause</th><th class="num">Times</th>${can('costs') ? html`<th class="num">Cost</th>` : ''}<th>Departments</th></tr></thead>
    <tbody>${[...byCause].sort((a, b) => b[1].cost - a[1].cost || b[1].n - a[1].n).map(([k, c]) => html`<tr><td>${k}</td><td class="num">${c.n}</td>${can('costs') ? html`<td class="num">${money(c.cost)}</td>` : ''}<td>${[...c.depts].join(', ')}</td></tr>`)}</tbody></table>
    <h2>All</h2>
    <table><thead><tr><th>Order</th><th>Cause</th><th>What</th><th>Status</th>${can('costs') ? html`<th class="num">Cost</th>` : ''}<th>Reported</th></tr></thead>
    <tbody>${rows.map((n) => html`<tr><td><a href="/orders/${n.order_id}">${n.order_number}</a> ${n.display_name}</td><td>${n.cause}</td><td><a href="/remakes/${n.ncr_id}">Remake ${n.ncr_no}</a>: ${n.description}</td>
      <td>${n.status}</td>${can('costs') ? html`<td class="num">${money(costs.get(n.ncr_id).total)}</td>` : ''}<td>${day(n.opened_at)} ${n.opened_by}</td></tr>`)}</tbody></table>` }));
});

router.get('/remakes/:id(\\d+)', need('costs', 'production'), async (req, res) => {
  const { rows: [n] } = await query(`SELECT n.*, s.label AS cause, o.order_number, oi.line_no FROM nonconformances n JOIN scrap_reasons s ON s.code = n.cause_code
    JOIN orders o USING (order_id) LEFT JOIN order_items oi ON oi.order_item_id = n.order_item_id WHERE n.ncr_id = $1`, [Number(req.params.id)]);
  if (!n) return res.status(404).send('Not found');
  const { rows: events } = await query('SELECT * FROM ncr_events WHERE ncr_id = $1 ORDER BY event_id', [n.ncr_id]);
  const { rows: photos } = await query('SELECT photo_id, filename FROM ncr_photos WHERE ncr_id = $1 ORDER BY photo_id', [n.ncr_id]);
  const c = can('costs') ? await JC.ncrCost({ query }, n.ncr_id) : null;
  const manager = can('costs');
  res.send(layout({ title: `Remake ${n.ncr_no}`, active: '/reports', body: html`
    <p><a href="/orders/${n.order_id}#profit">← ${n.order_number}</a></p>
    <h1>Remake ${n.ncr_no} <span class="badge">${n.status}</span></h1>
    ${req.query.notice ? html`<p class="notice">${req.query.notice}</p>` : ''}${req.query.error ? html`<p class="alert">${req.query.error}</p>` : ''}
    <dl class="facts"><dt>Cause</dt><dd>${n.cause}</dd><dt>What went wrong</dt><dd>${n.description}</dd>
      <dt>Line</dt><dd>${n.line_no ? `Line ${n.line_no}` : 'Whole order'}</dd><dt>Pieces</dt><dd>${n.pieces === null ? '' : Number(n.pieces)}</dd>
      <dt>Department</dt><dd>${n.department || ''}</dd><dt>Customer pays</dt><dd>${n.billable ? 'Yes' : 'No'}</dd>
      <dt>Responsible</dt><dd>${n.responsibility || html`<span class="muted">Not decided (a manager sets this after review)</span>`}</dd>
      ${n.resolution ? html`<dt>Resolution</dt><dd>${n.resolution}</dd>` : ''}
      ${c ? html`<dt>Cost so far</dt><dd>${money(c.total)}: coil ${money(c.material)}, labor ${money(c.labor)} (${c.minutes} min), other ${money(c.other)}${c.missing ? ' (some rates missing)' : ''}</dd>` : ''}</dl>
    <p class="small muted">Log the remake's coil with "This run is a remake for" on the run form, and its time and costs under Job cost on the order, so they count here and not against the normal job.</p>
    <h2>Photos</h2>
    <p>${photos.map((ph) => html`<a href="/remakes/photo/${ph.photo_id}" target="_blank"><img src="/remakes/photo/${ph.photo_id}" alt="" style="max-height:120px;margin:4px"></a>`)}</p>
    <label class="btn">Add photos<input type="file" accept="image/*" multiple hidden id="ncr-photo"></label>
    <script>document.getElementById('ncr-photo').addEventListener('change', async function () {
      for (const f of this.files) await fetch('/remakes/${raw(String(n.ncr_id))}/photos', { method: 'POST', headers: { 'Content-Type': f.type, 'X-Filename': encodeURIComponent(f.name) }, body: f });
      location.reload(); });</script>
    ${manager && n.status === 'open' ? html`<h2>Review</h2>
      <form method="post" action="/remakes/${n.ncr_id}/step" class="stack"><input type="hidden" name="step" value="approve">
        <label>Who or what was responsible (after review)<input name="responsibility" placeholder="e.g. Cut list error in the office, supplier paint defect"></label>
        <button class="btn primary">Approve the remake</button></form>` : ''}
    ${manager && n.status === 'approved' ? html`<form method="post" action="/remakes/${n.ncr_id}/step" class="stack"><input type="hidden" name="step" value="resolve">
        <label>How it was resolved<input name="resolution" required></label><button class="btn primary">Resolved</button></form>` : ''}
    ${manager && ['open', 'approved'].includes(n.status) ? html`<form method="post" action="/remakes/${n.ncr_id}/step" class="inline-form"><input type="hidden" name="step" value="reject">
        <input name="note" placeholder="Why it isn't a remake" required><button class="btn">Not a remake</button></form>` : ''}
    <h2>History</h2><ul class="small">${events.map((e) => html`<li>${when(e.occurred_at)} ${e.performed_by}: ${e.action}${e.detail ? `: ${e.detail}` : ''}</li>`)}</ul>` }));
});

router.post('/remakes/:id(\\d+)/step', need('costs'), async (req, res) => {
  const id = Number(req.params.id);
  try {
    await tx((db) => JC.ncrStep(db, id, req.body.step, { who: userName(), responsibility: req.body.responsibility, resolution: req.body.resolution, note: req.body.note }));
  } catch (err) {
    if (err instanceof JC.CostError) return back(res, `/remakes/${id}`, err.message, true);
    throw err;
  }
  back(res, `/remakes/${id}`, 'Saved.');
});
router.post('/remakes/:id(\\d+)/photos', need('costs', 'production'), express.raw({ type: () => true, limit: 15 * 1024 * 1024 }), async (req, res) => {
  const type = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('image/') || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'That isn\'t a photo.' });
  let filename = 'photo.jpg';
  try { filename = decodeURIComponent(req.get('x-filename') || '') || filename; } catch { /* keep */ }
  await query('INSERT INTO ncr_photos (ncr_id, filename, content_type, data, uploaded_by) VALUES ($1, $2, $3, $4, $5)', [Number(req.params.id), filename.slice(0, 200), type, req.body, userName()]);
  res.json({ ok: true });
});
router.get('/remakes/photo/:id(\\d+)', need('costs', 'production'), async (req, res) => {
  const { rows: [p] } = await query('SELECT content_type, data FROM ncr_photos WHERE photo_id = $1', [Number(req.params.id)]);
  if (!p) return res.status(404).send('Not found');
  res.type(p.content_type).send(p.data);
});

// ---- cost setup (Admin) -------------------------------------------------------------------------
const SETTINGS = [
  ['cost_method', 'How estimates cost coil', 'inventory = what the coil on hand cost us (landed); replacement = the latest supplier price'],
  ['job_overhead_parts', 'Overhead parts counted', 'any of: maintenance, consumables, energy, overhead (comma between)'],
  ['packing_cost_per_order', 'Packing materials per order ($)', 'blank = not set (shown as missing)'],
  ['delivery_cost_per_mile', 'Truck cost per mile ($)', 'counted both ways; blank = not set'],
  ['alert_scrap_pct', 'Alert: scrap over (% of material)', ''], ['alert_labor_over_pct', 'Alert: labor over the estimate (%)', ''],
  ['alert_material_over_pct', 'Alert: material over the estimate (%)', ''], ['alert_delivery_pct', 'Alert: delivery cost over (% of the sale)', ''],
  ['alert_variance_pct', 'Alert: actual cost off the estimate (%)', ''], ['alert_remake_cost', 'Alert: remakes over ($)', ''],
];
router.get('/cost-setup', need('cost_setup'), async (req, res) => {
  const { rows: labor } = await query('SELECT r.*, c.name AS center FROM labor_rates r LEFT JOIN work_centers c USING (work_center_id) ORDER BY effective_from DESC, rate_id DESC');
  const { rows: machine } = await query('SELECT r.*, c.name AS center FROM machine_rates r JOIN work_centers c USING (work_center_id) ORDER BY c.sort_order, effective_from DESC');
  const { rows: centers } = await query('SELECT work_center_id, name, department, cost_per_lf FROM work_centers WHERE active ORDER BY sort_order');
  const { rows: set } = await query('SELECT key, value FROM app_settings WHERE key = ANY($1)', [SETTINGS.map((s) => s[0])]);
  const val = Object.fromEntries(set.map((s) => [s.key, s.value]));
  const { rows: people } = await query('SELECT full_name, role FROM users WHERE active AND full_name IS NOT NULL ORDER BY full_name');
  const noRate = centers.filter((c) => !machine.some((m) => m.work_center_id === c.work_center_id) && c.cost_per_lf === null);
  res.send(layout({ title: 'Cost setup', active: '/admin', body: html`
    <h1>Cost setup</h1>
    <p class="muted">Only Admins see this page: it holds wages. Rates are kept by the day they start, so old jobs keep the rate they had. <a href="/reports/profit/how">How costs are worked out</a></p>
    ${req.query.notice ? html`<p class="notice">${req.query.notice}</p>` : ''}${req.query.error ? html`<p class="alert">${req.query.error}</p>` : ''}
    ${!labor.length ? html`<p class="alert warn">No labor rates yet: every job shows labor as missing. Start with a shop rate (fully loaded: wage plus taxes, insurance and benefits per hour).</p>` : ''}
    <h2>Labor rates (per hour, fully loaded)</h2>
    <p class="small muted">The most specific one counts: the person, then their role, then the department, then the work center, then the shop rate.</p>
    <table><thead><tr><th>For</th><th class="num">Per hour</th><th>From</th><th>Note</th><th></th></tr></thead><tbody>
      ${labor.map((r) => html`<tr><td>${r.person ? `${r.person}` : r.role ? `Role: ${r.role}` : r.department ? `Department: ${r.department}` : r.center ? `Work center: ${r.center}` : 'Shop rate'}</td>
        <td class="num">${money(r.per_hour)}</td><td>${day(r.effective_from)}</td><td>${r.note || ''}</td>
        <td><form method="post" action="/cost-setup/labor/${r.rate_id}/delete" class="inline"><button class="btn small">Remove</button></form></td></tr>`)}</tbody></table>
    <form method="post" action="/cost-setup/labor" class="grid2">
      <label>For<select name="for"><option value="default">Shop rate (everyone else)</option>
        ${people.map((p) => html`<option value="person:${p.full_name}">${p.full_name}</option>`)}
        ${['admin', 'manager', 'sales', 'production'].map((r) => html`<option value="role:${r}">Role: ${r}</option>`)}
        ${[...new Set(centers.map((c) => c.department).filter(Boolean))].map((d) => html`<option value="department:${d}">Department: ${d}</option>`)}
        ${centers.map((c) => html`<option value="center:${c.work_center_id}">Work center: ${c.name}</option>`)}</select></label>
      <label>Per hour ($)<input name="per_hour" type="number" step="0.01" min="0" required></label>
      <label>Starting<input name="effective_from" type="date"></label><label>Note<input name="note"></label>
      <div class="span2"><button class="btn primary">Add rate</button></div></form>
    <h2>Machine rates</h2>
    ${noRate.length ? html`<p class="alert warn">No machine cost for: ${noRate.map((c) => c.name).join(', ')}.</p>` : ''}
    <p class="small muted">Operating cost is direct cost. Maintenance, consumables, energy and other overhead count only if switched on below, and show apart as overhead. A machine with rates here doesn't also use its old cost per foot.</p>
    <table class="small"><thead><tr><th>Machine</th><th>From</th><th class="num">Operating /h</th><th class="num">Setup</th><th class="num">Maintenance /h</th><th class="num">Consumables /h</th><th class="num">Energy /h</th><th class="num">Other overhead /h</th><th></th></tr></thead><tbody>
      ${machine.map((m) => html`<tr><td>${m.center}</td><td>${day(m.effective_from)}</td><td class="num">${money(m.operating_per_hour)}</td><td class="num">${money(m.setup_cost)}</td>
        <td class="num">${money(m.maintenance_per_hour)}</td><td class="num">${money(m.consumables_per_hour)}</td><td class="num">${money(m.energy_per_hour)}</td><td class="num">${money(m.overhead_per_hour)}</td>
        <td><form method="post" action="/cost-setup/machine/${m.rate_id}/delete" class="inline"><button class="btn small">Remove</button></form></td></tr>`)}</tbody></table>
    <form method="post" action="/cost-setup/machine" class="grid2">
      <label>Machine<select name="work_center_id">${centers.map((c) => html`<option value="${c.work_center_id}">${c.name}</option>`)}</select></label>
      <label>Starting<input name="effective_from" type="date"></label>
      ${[['operating_per_hour', 'Operating per hour'], ['setup_cost', 'Setup cost per job'], ['maintenance_per_hour', 'Maintenance per hour'], ['consumables_per_hour', 'Consumables per hour'],
    ['energy_per_hour', 'Energy per hour'], ['overhead_per_hour', 'Other overhead per hour']].map(([k, l]) => html`<label>${l} ($)<input name="${k}" type="number" step="0.01" min="0"></label>`)}
      <div class="span2"><button class="btn primary">Add machine rate</button></div></form>
    <h2>Settings</h2>
    <form method="post" action="/cost-setup/settings" class="grid2">
      ${SETTINGS.map(([k, l, hint]) => html`<label>${l}<input name="${k}" value="${val[k] ?? ''}">${hint ? html`<span class="small muted">${hint}</span>` : ''}</label>`)}
      <div class="span2"><button class="btn primary">Save</button> <span class="small muted">The margin target is the minimum margin under Credit and margin.</span></div></form>` }));
});
router.post('/cost-setup/labor', need('cost_setup'), async (req, res) => {
  const b = req.body; const [k, ...rest] = String(b.for || 'default').split(':'); const v = rest.join(':');
  if (!(Number(b.per_hour) >= 0) || b.per_hour === '') return back(res, '/cost-setup', 'Enter the rate.', true);
  await query(`INSERT INTO labor_rates (person, role, department, work_center_id, per_hour, effective_from, note, created_by)
    VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, current_date), $7, $8)`,
  [k === 'person' ? v : null, k === 'role' ? v : null, k === 'department' ? v : null, k === 'center' ? Number(v) : null, Number(b.per_hour), b.effective_from || null, String(b.note || '').trim() || null, userName()]);
  back(res, '/cost-setup', 'Rate added.');
});
router.post('/cost-setup/labor/:id(\\d+)/delete', need('cost_setup'), async (req, res) => {
  await query('DELETE FROM labor_rates WHERE rate_id = $1', [Number(req.params.id)]);
  back(res, '/cost-setup', 'Removed.');
});
router.post('/cost-setup/machine', need('cost_setup'), async (req, res) => {
  const b = req.body;
  await query(`INSERT INTO machine_rates (work_center_id, effective_from, operating_per_hour, setup_cost, maintenance_per_hour, consumables_per_hour, energy_per_hour, overhead_per_hour, created_by)
    VALUES ($1, COALESCE($2::date, current_date), $3, $4, $5, $6, $7, $8, $9)`,
  [Number(b.work_center_id), b.effective_from || null, optNum(b.operating_per_hour), optNum(b.setup_cost), optNum(b.maintenance_per_hour), optNum(b.consumables_per_hour),
    optNum(b.energy_per_hour), optNum(b.overhead_per_hour), userName()]);
  back(res, '/cost-setup', 'Machine rate added.');
});
router.post('/cost-setup/machine/:id(\\d+)/delete', need('cost_setup'), async (req, res) => {
  await query('DELETE FROM machine_rates WHERE rate_id = $1', [Number(req.params.id)]);
  back(res, '/cost-setup', 'Removed.');
});
router.post('/cost-setup/settings', need('cost_setup'), async (req, res) => {
  const b = req.body;
  if (b.cost_method && !['inventory', 'replacement'].includes(b.cost_method)) return back(res, '/cost-setup', 'How estimates cost coil: inventory or replacement.', true);
  for (const [k] of SETTINGS) {
    if (b[k] === undefined) continue;
    const v = String(b[k]).trim();
    if (k !== 'cost_method' && k !== 'job_overhead_parts' && v !== '' && !(Number(v) >= 0)) return back(res, '/cost-setup', `${k}: enter a number or leave it blank.`, true);
    await query('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, v]);
  }
  back(res, '/cost-setup', 'Saved.');
});

// ---- reports --------------------------------------------------------------------------------
const GROUPS = {
  order: ['Order', "o.order_number || ' ' || c.display_name"], customer: ['Customer', 'c.display_name'], customer_type: ['Customer type', "replace(c.customer_type::text, '_', ' ')"],
  dealer: ['Dealer', "CASE WHEN c.customer_type::text = 'dealer' THEN c.display_name ELSE '(not a dealer)' END"], salesperson: ['Salesperson (who wrote it)', "COALESCE(o.created_by, '(none)')"],
  product: ['Product', 'p.name'], family: ['Product family', "replace(l.category, '_', ' ')"], profile: ['Profile', "COALESCE(pp.name, '(no profile)')"],
  gauge: ['Gauge', "COALESCE(g.gauge::text || ' ga', '(none)')"], color: ['Color', "COALESCE(col.name, '(no color)')"], supplier: ['Supplier', "COALESCE(s.name, '(none)')"],
  machine: ['Machine', "COALESCE(wc.machine_group, wc.name, '(no machine)')"], work_center: ['Work center', "COALESCE(wc.name, '(none)')"],
  market: ['Market (city)', "COALESCE(addr.city, '(no address)')"], fulfillment: ['Pickup or delivery', "replace(o.fulfillment::text, '_', ' ')"],
  department: ['Department', "COALESCE(l.department, '(none)')"], related: ['Related company or not', "CASE WHEN c.related_company THEN 'Related company' ELSE 'Outside customer' END"],
};
const FROM = `profit_cache_lines l JOIN profit_cache pc USING (order_id) JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
  LEFT JOIN products p ON p.product_id = l.product_id LEFT JOIN panel_profiles pp ON pp.profile_id = l.profile_id LEFT JOIN gauges g ON g.gauge_id = l.gauge_id
  LEFT JOIN colors col ON col.color_id = l.color_id LEFT JOIN suppliers s ON s.supplier_id = l.supplier_id LEFT JOIN work_centers wc ON wc.work_center_id = l.work_center_id
  LEFT JOIN LATERAL (SELECT city FROM customer_addresses a WHERE a.address_id = o.job_address_id OR (o.job_address_id IS NULL AND a.customer_id = o.customer_id)
    ORDER BY (a.address_id = o.job_address_id) DESC, a.is_default DESC LIMIT 1) addr ON true`;
const FILTERS = { customer_type: 'c.customer_type::text', fulfillment: 'o.fulfillment::text', family: 'l.category', supplier: 'l.supplier_id::text', related: "CASE WHEN c.related_company THEN 'yes' ELSE 'no' END", stage: 'pc.stage' };

// Brings the report numbers up to date for orders that changed since they were last worked out.
async function refreshStale(limit = 200) {
  const { rows } = await query(`SELECT o.order_id FROM orders o LEFT JOIN profit_cache pc USING (order_id)
    WHERE o.status <> 'quote' AND (pc.order_id IS NULL OR (pc.data->>'v') IS DISTINCT FROM $2
      OR (o.cost_finalized_at IS NULL AND (pc.computed_at < o.updated_at OR pc.computed_at < now() - interval '1 day')))
    ORDER BY (pc.order_id IS NULL OR (pc.data->>'v') IS DISTINCT FROM $2) DESC, o.order_id DESC LIMIT $1`, [limit, String(JC.CACHE_VERSION)]);
  for (const r of rows) {
    try { await tx((db) => JC.refresh(db, r.order_id)); } catch (err) { console.error('profit refresh', r.order_id, err.message); }
  }
  return rows.length;
}

async function reportRows(q, from, to) {
  const g = GROUPS[q.group] || GROUPS.customer;
  const params = [from, to];
  const where = [q.open === '1' ? "(COALESCE(o.completed_at, o.created_at)::date BETWEEN $1 AND $2 AND o.status::text <> 'cancelled')" : "(o.completed_at::date BETWEEN $1 AND $2 AND o.status::text IN ('completed', 'invoiced'))"];
  for (const [k, col] of Object.entries(FILTERS)) if (q[k]) { params.push(q[k]); where.push(`${col} = $${params.length}`); }
  if (q.key) { params.push(q.key); where.push(`(${g[1]}) = $${params.length}`); }
  const { rows } = await query(`SELECT ${g[1]} AS key, count(DISTINCT l.order_id)::int AS orders, sum(l.revenue) AS revenue, sum(l.material) AS material, sum(l.cost) AS cost,
      sum(l.est_cost) AS est_cost, sum(l.cost) FILTER (WHERE l.est_cost IS NOT NULL) AS cost_with_est, sum(l.scrap_cost) AS scrap, sum(l.remake_cost) AS remake,
      sum(l.hours) AS hours, bool_or(l.missing) AS missing, min(l.order_id) AS any_order,
      COALESCE(sum(l.revenue) FILTER (WHERE NOT l.missing), 0) AS costed_revenue, COALESCE(sum(l.cost) FILTER (WHERE NOT l.missing), 0) AS costed_cost,
      count(DISTINCT l.order_id) FILTER (WHERE l.missing)::int AS missing_orders
    FROM ${FROM} WHERE ${where.join(' AND ')} GROUP BY 1 ORDER BY sum(l.revenue) - sum(l.cost) DESC NULLS LAST`, params);
  // Profit and margin only from jobs whose costs are complete (finding 2): a job with a missing
  // cost would otherwise count that cost as $0. Sales and cost columns still show everything.
  return rows.map((r) => {
    const hasCosted = Number(r.costed_revenue) > 0;
    const gp = hasCosted ? Number(r.costed_revenue) - Number(r.costed_cost) : null;
    return { ...r, gp, margin: hasCosted ? (gp / Number(r.costed_revenue)) * 100 : null, uncosted: Number(r.revenue) - Number(r.costed_revenue), variance: r.est_cost === null ? null : Number(r.cost_with_est) - Number(r.est_cost),
      rev_hr: Number(r.hours) > 0 ? Number(r.revenue) / Number(r.hours) : null, gp_hr: Number(r.hours) > 0 && gp !== null && !r.missing ? gp / Number(r.hours) : null };
  });
}
const total = (rows) => {
  const t = { key: 'All', orders: null, revenue: 0, material: 0, cost: 0, scrap: 0, remake: 0, hours: 0, variance: 0, missing: false, costed_revenue: 0, costed_cost: 0, uncosted: 0 };
  for (const r of rows) {
    for (const k of ['revenue', 'material', 'cost', 'scrap', 'remake', 'hours', 'costed_revenue', 'costed_cost', 'uncosted']) t[k] += Number(r[k]) || 0;
    t.variance += Number(r.variance) || 0; t.missing = t.missing || r.missing;
  }
  // Weighted (total profit / total sales), over jobs with complete costs only.
  t.gp = t.costed_revenue > 0 ? t.costed_revenue - t.costed_cost : null; t.margin = t.costed_revenue > 0 ? (t.gp / t.costed_revenue) * 100 : null;
  t.rev_hr = t.hours > 0 ? t.revenue / t.hours : null; t.gp_hr = t.hours > 0 && !t.missing && t.gp !== null ? t.gp / t.hours : null;
  return t;
};
const COLS = [['orders', 'Orders'], ['revenue', 'Sales'], ['material', 'Material'], ['cost', 'Total cost'], ['gp', 'Gross profit (complete costs)'], ['margin', 'Margin (complete costs)'],
  ['uncosted', 'Sales with costs missing'], ['variance', 'Over estimate'],
  ['scrap', 'Scrap'], ['remake', 'Remakes'], ['hours', 'Shop hours'], ['rev_hr', 'Sales / shop hour'], ['gp_hr', 'Profit / shop hour']];
const cell = (k, v) => (v === null || v === undefined ? '—' : k === 'margin' ? pct(v) : k === 'orders' ? v : k === 'hours' ? Number(v).toFixed(1) : money(v));

router.get('/reports/profit', need('costs'), async (req, res) => {
  const q = req.query;
  if (q.refresh === '1') await refreshStale(2000); else if (!q.csv) await refreshStale(25);
  const today = require('../denver').today();   // Denver day (finding 8)
  const from = q.from || `${today.slice(0, 4)}-01-01`; const to = q.to || today;
  const group = GROUPS[q.group] ? q.group : 'customer';
  const rows = await reportRows({ ...q, group }, from, to);
  const tot = total(rows);
  const cmp = q.cfrom && q.cto ? total(await reportRows({ ...q, group }, q.cfrom, q.cto)) : null;
  if (q.csv === '1') {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const out = [[GROUPS[group][0], ...COLS.map((c) => c[1]), 'Costs missing'].map(esc).join(','),
      ...[...rows, tot].map((r) => [r.key, ...COLS.map(([k]) => (r[k] === null || r[k] === undefined ? '' : k === 'orders' ? r[k] : Number(r[k]).toFixed(2))), r.missing ? 'yes' : ''].map(esc).join(','))];
    res.type('text/csv').attachment(`profit-by-${group}-${from}-to-${to}.csv`);
    return res.send(out.join('\n'));
  }
  const drill = (r) => (group === 'order' ? `/orders/${r.any_order}#profit` : `/reports/profit?${qs({ ...q, group: 'order', key: r.key, drill_from: group, refresh: '', csv: '' })}`);
  const { rows: sups } = await query('SELECT supplier_id, name FROM suppliers ORDER BY name');
  res.send(layout({ title: 'Job profit', active: '/reports', body: html`
    <h1>Job profit</h1>
    <p class="muted small">Gross profit = sales before tax less all job costs, overhead included. Margins over a group are total profit ÷ total sales, so big jobs count more.
      <a href="/reports/profit/how">How costs are worked out</a> · <a href="/reports/profit-alerts">Profit alerts</a> · <a href="/remakes">Remakes</a></p>
    <form class="filters">
      <label>Group by<select name="group">${Object.entries(GROUPS).map(([k, [l]]) => html`<option value="${k}" ${k === group ? 'selected' : ''}>${l}</option>`)}</select></label>
      <label>Completed from<input type="date" name="from" value="${from}"></label><label>to<input type="date" name="to" value="${to}"></label>
      <label>Compare from<input type="date" name="cfrom" value="${q.cfrom || ''}"></label><label>to<input type="date" name="cto" value="${q.cto || ''}"></label>
      <label>Customer type<select name="customer_type"><option value="">All</option>${['contractor', 'vip_contractor', 'homeowner', 'supply_house', 'commercial', 'dealer', 'other'].map((t) => html`<option value="${t}" ${q.customer_type === t ? 'selected' : ''}>${t.replace('_', ' ')}</option>`)}</select></label>
      <label>Pickup or delivery<select name="fulfillment"><option value="">All</option>${['pickup', 'delivery', 'run_on_site'].map((t) => html`<option value="${t}" ${q.fulfillment === t ? 'selected' : ''}>${t.replace(/_/g, ' ')}</option>`)}</select></label>
      <label>Supplier<select name="supplier"><option value="">All</option>${sups.map((s) => html`<option value="${s.supplier_id}" ${q.supplier === String(s.supplier_id) ? 'selected' : ''}>${s.name}</option>`)}</select></label>
      <label>Related company<select name="related"><option value="">All</option><option value="yes" ${q.related === 'yes' ? 'selected' : ''}>Related only</option><option value="no" ${q.related === 'no' ? 'selected' : ''}>Outside only</option></select></label>
      <label>Cost stage<select name="stage"><option value="">All</option>${Object.entries(STAGE).map(([k, v]) => html`<option value="${k}" ${q.stage === k ? 'selected' : ''}>${v}</option>`)}</select></label>
      <label class="check"><input type="checkbox" name="open" value="1" ${q.open === '1' ? 'checked' : ''}> Include orders not completed yet</label>
      ${q.key ? html`<input type="hidden" name="key" value="${q.key}">` : ''}
      <button class="btn primary">Show</button> <a class="btn" href="?${qs({ ...q, csv: '1' })}">Download spreadsheet</a> <a class="btn" href="?${qs({ ...q, refresh: '1' })}">Recalculate all</a>
    </form>
    ${q.key ? html`<p>Showing only <strong>${q.key}</strong>. <a href="/reports/profit?${qs({ ...q, key: '', group: q.drill_from || 'customer', drill_from: '' })}">Show all</a></p>` : ''}
    ${tot.missing ? html`<p class="alert warn">Some jobs have costs missing (marked ⚠). Their sales are counted, but they are left out of gross profit and margin
      (${money(tot.uncosted)} of sales), so missing costs never count as $0. Set rates under <a href="/cost-setup">Cost setup</a>.</p>` : ''}
    <table class="report"><thead><tr><th>${GROUPS[group][0]}</th>${COLS.map(([, l]) => html`<th class="num">${l}</th>`)}</tr></thead><tbody>
      ${rows.map((r) => html`<tr><td><a href="${drill(r)}">${r.key}</a>${r.missing ? ' ⚠' : ''}</td>${COLS.map(([k]) => html`<td class="num">${cell(k, r[k])}</td>`)}</tr>`)}
      <tr class="strong"><td>Total</td>${COLS.map(([k]) => html`<td class="num">${k === 'orders' ? '' : cell(k, tot[k])}</td>`)}</tr>
      ${cmp ? html`<tr class="muted"><td>Compare ${q.cfrom} to ${q.cto}</td>${COLS.map(([k]) => html`<td class="num">${k === 'orders' ? '' : cell(k, cmp[k])}</td>`)}</tr>` : ''}
    </tbody></table>
    ${!rows.length ? html`<p class="muted">No completed jobs in these dates.</p>` : ''}` }));
});

router.get('/reports/profit-alerts', need('costs'), async (req, res) => {
  await refreshStale(25);
  const days = Number(req.query.days) || 90;
  const { rows } = await query(`SELECT pc.*, o.order_number, o.status::text AS status, c.display_name FROM profit_cache pc JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE jsonb_array_length(COALESCE(pc.data->'alerts', '[]'::jsonb)) > 0 AND o.status::text <> 'cancelled' AND COALESCE(o.completed_at, o.updated_at) > now() - ($1 || ' days')::interval
    ORDER BY (pc.data->>'margin')::numeric NULLS FIRST`, [days]);
  const kinds = req.query.kind ? [req.query.kind] : null;
  const shown = rows.filter((r) => !kinds || r.data.alerts.some((a) => kinds.includes(a.kind)));
  const LABELS = { negative: 'Negative margin', below_target: 'Below target margin', missing: 'Costs missing', scrap: 'Too much scrap', labor: 'Labor over', material: 'Material over',
    delivery: 'High delivery cost', remake: 'Remakes', variance: 'Far off the estimate' };
  res.send(layout({ title: 'Profit alerts', active: '/reports', body: html`
    <h1>Profit alerts</h1>
    <p class="muted small">Orders active or completed in the last ${days} days. Limits are set under <a href="/cost-setup">Cost setup</a> (Admin).</p>
    <p>${Object.entries(LABELS).map(([k, l]) => html`<a class="btn small ${req.query.kind === k ? 'primary' : ''}" href="?kind=${k}&days=${days}">${l} (${rows.filter((r) => r.data.alerts.some((a) => a.kind === k)).length})</a> `)}
      <a class="btn small" href="?days=${days}">All</a></p>
    <table><thead><tr><th>Order</th><th>Status</th><th class="num">Sales</th><th class="num">Margin</th><th>Why</th></tr></thead><tbody>
      ${shown.map((r) => html`<tr><td><a href="/orders/${r.order_id}#profit">${r.order_number}</a> ${r.display_name}</td><td>${r.status}</td><td class="num">${money(r.data.revenue)}</td>
        <td class="num">${pct(r.data.margin)}</td><td>${r.data.alerts.map((a) => a.text).join(' ')}</td></tr>`)}</tbody></table>
    ${!shown.length ? html`<p class="muted">Nothing to look at.</p>` : ''}` }));
});

router.get('/reports/profit/how', need('costs'), (req, res) => {
  res.send(layout({ title: 'How job costs are worked out', active: '/reports', body: html`
    <h1>How job costs are worked out</h1>
    <p>QuickBooks stays the books. This is the shop's own view of what each job cost to make. Nothing here is sent to QuickBooks.</p>
    <h2>Sales</h2><p>What the customer is charged before sales tax: the lines less any discount, plus delivery and the machine setup fee, less credits given to the customer
      (a credit entered on the order, or a QuickBooks credit memo numbered for the order, less its tax). Deposits are payments, so they don't change sales. A cancelled order has no sales.</p>
    <h2>Estimated cost</h2><ul>
      <li><strong>Coil:</strong> the feet the line takes, with its waste allowance, times the coil cost. <em>Inventory cost</em> uses what coil on hand cost us, landed (freight in). <em>Replacement cost</em> uses the latest supplier price, else the last PO price. The method is shown on each order.</li>
      <li><strong>Other items:</strong> flat sheet cost, else the item's own cost, else the average cost of stock (or the supplier price).</li>
      <li><strong>Labor:</strong> each work center's time estimate × people it needs × the labor rate. <strong>Machine:</strong> time × operating cost per hour, plus setup cost. <strong>Overhead:</strong> time × the overhead parts switched on.</li>
      <li><strong>Packing</strong> per order and <strong>delivery</strong> (miles both ways × cost per mile).</li>
      <li>When the customer orders, the estimate is saved as it was and never changed, even if coil prices change later. An approved change order saves a new one for the new revision.</li></ul>
    <h2>Actual cost</h2><ul>
      <li><strong>Coil:</strong> each logged run's feet × what that coil cost per foot when it was run, so several coils, split runs and substitutes each count at their own cost. The feet used already include the scrap, so scrap is shown but not added again. A run undone takes its cost back out.</li>
      <li><strong>Trim width waste:</strong> what the pieces don't cover across the coil, shown in sq ft and dollars (it's inside the feet used, not extra).</li>
      <li><strong>Finished stock:</strong> pieces sold from stock count what making them cost. Leftover pieces put back from a job go in at no cost: the job they came from already paid for them, so nothing is counted twice.</li>
      <li><strong>Supplies:</strong> what was taken from stock for the order at its cost then, less returns. Supplier credits come off material.</li>
      <li><strong>Labor:</strong> each person's time on the work order: the operator on the clock, and helpers for the time they were on it, while running or down (not paused). A person on two jobs at the same time has that time split between them. Time entered by hand (packing, delivery, setup) adds to it. Rates are the most specific in effect that day.</li>
      <li><strong>Machine:</strong> running time × operating cost, plus setup cost once per work order. <strong>Overhead:</strong> running time × the overhead parts switched on, shown apart.</li>
      <li><strong>Remakes:</strong> runs, time and costs marked for a remake go under Remakes and rework, not the normal job.</li>
      <li>Where something isn't recorded yet (no coil logged, no time on the clock), the estimate stands in and the job is <em>Provisional</em>. With no estimate either, the cost is listed as missing and the profit is flagged, never counted as $0.</li>
      <li>Once a completed job is made <em>Final</em>, a copy is kept and later price or rate changes don't touch it.</li></ul>
    <h2>Profit</h2><p>Gross profit = sales − total cost (overhead included). Contribution margin = sales − direct cost (before overhead). Group margins are total profit ÷ total sales.
      Sales or profit per shop hour use the hours on the clock (or estimated).</p>` }));
});

module.exports = router;
module.exports.orderSection = orderSection;
module.exports.remakePick = remakePick;
module.exports.refreshStale = refreshStale;
