// Purchasing and receiving screens (Tyler 2026-12-23, Priority 6).
//
// /purchasing                 dashboard: what to order, what's late, what's coming, quarantine, value
// /purchasing/orders          purchase orders; /purchasing/orders/:id one PO with its actions
// /purchasing/orders/:id/receive   receiving (tablet friendly)
// /purchasing/quarantine      material waiting for release
// /purchasing/suppliers       supplier profiles, their items and prices, documents, performance
// /purchasing/reorder         reorder settings and suggestions -> draft POs
// /purchasing/settings        approval amount, ship-to, usage window
//
// Nothing here sends a PO by itself: "Email to supplier" shows the email and needs a tick and a
// press. Nothing goes to QuickBooks: purchasing is ready for it, but no mapping is switched on.
const crypto = require('crypto');
const express = require('express');
const { query, tx } = require('../db');
const { html, raw, layout, money, num, date } = require('../html');
const { can, need, userName } = require('../auth');
const P = require('../purchasing');
const Plan = require('../purchasing-plan');
const { ReservationError } = require('../reservations');

const router = require('../async-router')();
const FILE_MAX = 20 * 1024 * 1024;
const FILE_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/webp'];

const canBuy = () => can('purchasing');
const canApprove = () => can('purchase_approve');
const canReceive = () => can('receiving') || can('purchasing');
const canAdmin = () => can('purchasing_admin');
const canSee = () => canBuy() || canReceive() || canApprove();
const seeCost = () => can('costs') || canBuy() || canApprove();
const anyOf = (...fns) => (req, res, next) => (fns.some((f) => f()) ? next() : res.status(403).send(layout({
  title: 'Not allowed', active: '/purchasing', body: html`<h1>Not allowed</h1><p>Your account can't do that. Ask an Admin to add it on the Users page.</p>`,
})));
const seeAny = anyOf(canSee);

const back = (res, url, error, notice) => {
  const q = new URLSearchParams();
  if (error) q.set('error', error);
  if (notice) q.set('notice', notice);
  res.redirect(`${url}${q.toString() ? `${url.includes('?') ? '&' : '?'}${q}` : ''}`);
};
const friendly = (err) => {
  if (err instanceof P.PurchasingError || err instanceof ReservationError) return err.message;
  if (err.code === 'P0001') return err.message;
  if (err.code === '23505') return 'That is already in the system (a number or name has to be unique).';
  if (err.code === '22003' || err.code === '22P02') return 'One of the numbers isn\'t right.';
  return null;
};
// Do one change in a transaction; a problem the person can fix goes back to the page as a message.
async function act(res, url, fn, notice) {
  try {
    const r = await tx((db) => fn(db));
    back(res, typeof r === 'string' && r.startsWith('/') ? r : url, null, typeof notice === 'function' ? notice(r) : notice);
  } catch (err) {
    const msg = friendly(err);
    if (!msg) throw err;
    back(res, url, msg);
  }
}
const flash = (req) => html`${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}${req.query.notice ? html`<div class="notice">${req.query.notice}</div>` : ''}`;
const statusTag = (s) => html`<span class="badge po-${s}">${P.STATUS_LABEL[s]}</span>`;
const qtyText = (q, uom) => `${num(q, 3)} ${P.UOM_LABEL[uom] || uom}`;
const iso = (d) => (d ? (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10)) : '');
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
const nav = (active) => html`<p class="tabs no-print">
  ${[['/purchasing', 'Dashboard'], ['/purchasing/orders', 'Purchase orders'], ['/purchasing/quarantine', 'Quarantine'],
    ['/purchasing/suppliers', 'Suppliers'], ['/purchasing/reorder', 'Reorder'], ['/purchasing/settings', 'Settings']]
    .map(([h, t]) => html`<a href="${h}" class="${active === h ? 'active' : ''}">${t}</a> `)}</p>`;
const page = (req, res, title, tab, body) => res.send(layout({
  title, active: '/purchasing',
  body: html`${nav(tab)}${flash(req)}${body}`,
  scripts: ['/purchasing.js'],
}));

async function lists() {
  const [{ rows: suppliers }, { rows: colors }, { rows: gauges }, { rows: products }, { rows: orders }] = await Promise.all([
    query('SELECT supplier_id, name, active FROM suppliers ORDER BY active DESC, name'),
    query(`SELECT color_id, label, supplier_id, supplier_name FROM v_colors WHERE active ORDER BY supplier_name NULLS FIRST, label`),
    query('SELECT gauge_id, gauge FROM gauges ORDER BY gauge'),
    query(`SELECT product_id, name, category, track_stock FROM products WHERE active AND category NOT IN ('panel') ORDER BY name`),
    query(`SELECT o.order_id, o.order_number, c.display_name FROM orders o JOIN customers c USING (customer_id)
      WHERE o.status IN ('confirmed', 'in_production') ORDER BY o.order_number DESC LIMIT 300`),
  ]);
  return { suppliers, colors, gauges, products, orders };
}
const opts = (rows, val, label, sel, blank = '') => html`${blank ? html`<option value="">${blank}</option>` : ''}${rows.map((r) => html`
  <option value="${r[val]}" ${String(r[val]) === String(sel ?? '') ? 'selected' : ''}>${typeof label === 'function' ? label(r) : r[label]}</option>`)}`;
const optList = (obj, sel) => Object.entries(obj).map(([k, v]) => html`<option value="${k}" ${k === sel ? 'selected' : ''}>${v}</option>`);

// ---- dashboard ---------------------------------------------------------------------------
router.get('/purchasing', seeAny, async (req, res) => {
  const f = {
    supplier: Number(req.query.supplier) || null, color: String(req.query.color || '').trim().toLowerCase(),
    gauge: Number(req.query.gauge) || null, width: Number(req.query.width) || null, kind: P.KIND_LABEL[req.query.kind] ? req.query.kind : '',
    from: /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : '', to: /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : '',
  };
  const st = await P.settings({ query });
  const { suppliers, gauges } = await lists();
  const [coils, supplies] = await Promise.all([Plan.coilPlans({ query }), Plan.supplyPlans({ query })]);
  const keep = (x) => (!f.color || String(x.label).toLowerCase().includes(f.color))
    && (!f.gauge || Number(x.gauge_id) === f.gauge) && (!f.width || Math.abs(Number(x.width_in) - f.width) < 0.07)
    && (!f.supplier || x.supplier_id === f.supplier)
    && (!f.kind || (['coil', 'slit_coil'].includes(f.kind) ? x.kind === 'coil' : x.kind === 'supply'));
  const plans = [...coils, ...supplies].filter(keep);
  const below = plans.filter((x) => x.below).sort((a, b) => String(a.order_by).localeCompare(String(b.order_by)));
  const short = coils.filter(keep).filter((x) => x.short > 0);
  const { rows: pos } = await query(`
    SELECT po.*, s.name AS supplier_name,
      (SELECT sum(l.qty * l.unit_cost) FROM purchase_order_lines l WHERE l.po_id = po.po_id) + COALESCE((SELECT sum(amount) FROM purchase_order_charges c WHERE c.po_id = po.po_id), 0) AS total,
      (SELECT sum((l.qty - l.received_qty) * l.unit_cost) FROM purchase_order_lines l WHERE l.po_id = po.po_id AND NOT l.short_closed AND l.qty > l.received_qty) AS open_value,
      (SELECT string_agg(DISTINCT l.kind, ',') FROM purchase_order_lines l WHERE l.po_id = po.po_id) AS kinds,
      (SELECT count(*) FROM purchase_order_lines l WHERE l.po_id = po.po_id AND l.color_id IN (SELECT color_id FROM v_colors WHERE lower(label) LIKE $3))::int AS color_hits,
      (SELECT count(*) FROM purchase_order_lines l WHERE l.po_id = po.po_id AND ($4::int IS NULL OR l.gauge_id = $4)
        AND ($5::numeric IS NULL OR abs(l.width_in - $5) < 0.07))::int AS spec_hits
    FROM purchase_orders po JOIN suppliers s USING (supplier_id)
    WHERE po.status NOT IN ('closed', 'cancelled') AND ($1::int IS NULL OR po.supplier_id = $1)
      AND ($2::date IS NULL OR po.expected_on >= $2) AND ($6::date IS NULL OR po.expected_on <= $6)
    ORDER BY po.expected_on NULLS LAST, po.po_number`, [f.supplier, f.from || null, `%${f.color}%`, f.gauge, f.width, f.to || null]);
  const open = pos.filter((p) => (!f.color || p.color_hits) && ((!f.gauge && !f.width) || p.spec_hits) && (!f.kind || String(p.kinds || '').split(',').includes(f.kind)));
  const t = today();
  const late = open.filter((p) => P.OPEN.includes(p.status) && p.expected_on && iso(p.expected_on) < t);
  const soon = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const upcoming = open.filter((p) => P.OPEN.includes(p.status) && p.expected_on && iso(p.expected_on) >= t && iso(p.expected_on) <= soon);
  const partial = open.filter((p) => p.status === 'partial');
  const waiting = open.filter((p) => p.status === 'awaiting_approval');
  const drafts = open.filter((p) => p.status === 'draft');
  const committed = open.filter((p) => P.OPEN.includes(p.status)).reduce((a, p) => a + Number(p.open_value || 0), 0);
  const lateOrders = new Map();
  for (const p of late) lateOrders.set(p.po_id, await P.dependentOrders({ query }, p.po_id));
  const { rows: [q] } = await query(`SELECT count(*)::int AS n FROM po_receipt_lines WHERE quarantine AND released_at IS NULL AND rejected_at IS NULL`);
  const { rows: changes } = await query(`
    SELECT DISTINCT ON (p.supplier_item_id) p.supplier_item_id, si.description, s.name AS supplier_name, p.unit_cost, p.uom, p.recorded_at,
      (SELECT p2.unit_cost FROM supplier_prices p2 WHERE p2.supplier_item_id = p.supplier_item_id AND p2.price_id < p.price_id ORDER BY p2.price_id DESC LIMIT 1) AS was
    FROM supplier_prices p JOIN supplier_items si USING (supplier_item_id) JOIN suppliers s ON s.supplier_id = si.supplier_id
    WHERE p.recorded_at > now() - interval '90 days' AND ($1::int IS NULL OR si.supplier_id = $1)
    ORDER BY p.supplier_item_id, p.price_id DESC`, [f.supplier]);
  const priceChanges = changes.filter((c) => c.was !== null && Number(c.was) !== Number(c.unit_cost));
  const day = (d) => (d ? Math.floor((Date.now() - new Date(d).getTime()) / 86400000) : null);
  const slow = coils.filter(keep).filter((x) => x.on_hand > 0 && (day(x.last_used) ?? day(x.oldest) ?? 0) >= st.slowDays);
  const dead = slow.filter((x) => (day(x.last_used) ?? day(x.oldest) ?? 0) >= st.deadDays);
  const value = { coil: coils.reduce((a, x) => a + Number(x.value || 0), 0), supply: supplies.reduce((a, x) => a + Number(x.value || 0), 0) };
  const filterForm = html`
  <form method="get" class="card form-row no-print">
    <label>Supplier<select name="supplier">${opts(suppliers, 'supplier_id', 'name', f.supplier, 'Any')}</select></label>
    <label>Material<select name="kind"><option value="">Any</option>${optList(P.KIND_LABEL, f.kind)}</select></label>
    <label>Color<input name="color" value="${req.query.color || ''}" placeholder="any"></label>
    <label>Gauge<select name="gauge">${opts(gauges, 'gauge_id', (g) => `${g.gauge} ga`, f.gauge, 'Any')}</select></label>
    <label>Width (in)<input name="width" value="${req.query.width || ''}" inputmode="decimal" size="5"></label>
    <label>Arriving from<input type="date" name="from" value="${f.from}"></label>
    <label>to<input type="date" name="to" value="${f.to}"></label>
    <button class="btn">Filter</button> <a href="/purchasing">Clear</a>
  </form>`;
  const tile = (n, label, href, warn) => html`<a class="card stat ${warn && n ? 'warn' : ''}" href="${href}"><b>${n}</b><span>${label}</span></a>`;
  const poRow = (p, extra = '') => html`<tr>
    <td><a href="/purchasing/orders/${p.po_id}">${p.po_number}</a></td><td>${p.supplier_name}</td><td>${statusTag(p.status)}</td>
    <td>${date(p.expected_on)}</td>${seeCost() ? html`<td class="num">${money(p.total)}</td>` : ''}<td>${extra}</td></tr>`;
  page(req, res, 'Purchasing', '/purchasing', html`
  <h1>Purchasing</h1>
  ${filterForm}
  <div class="stats">
    ${tile(below.length, 'below reorder point', '#below', true)}
    ${tile(short.length, 'coils short for orders', '#short', true)}
    ${tile(late.length, 'late deliveries', '#late', true)}
    ${tile(upcoming.length, 'arriving in 14 days', '#upcoming')}
    ${tile(partial.length, 'partly received', '#partial')}
    ${tile(q.n, 'waiting in quarantine', '/purchasing/quarantine', true)}
    ${tile(waiting.length, 'waiting for approval', '#waiting', true)}
    ${seeCost() ? html`<div class="card stat"><b>${money(committed)}</b><span>still to come on open POs</span></div>` : ''}
  </div>

  <h2 id="below">Below reorder point</h2>
  ${below.length ? html`
  <form method="post" action="/purchasing/reorder/draft">
  <table class="list"><tr><th></th><th>Material</th><th class="num">Available</th><th class="num">Coming</th><th class="num">Short</th>
    <th class="num">Use a day</th><th>Runs out</th><th>Order by</th><th class="num">Suggest</th>${seeCost() ? html`<th class="num">About</th>` : ''}</tr>
  ${below.map((x) => html`<tr>
    <td>${canBuy() && x.recommend > 0 && x.supplier_id ? html`<input type="checkbox" name="pick" value="${x.key}">` : ''}</td>
    <td>${x.label}${x.supplier_id ? '' : html` <span class="muted small">(no supplier set)</span>`}</td>
    <td class="num">${num(x.available, 0)}</td><td class="num">${num(x.free_incoming, 0)}</td><td class="num">${x.short ? num(x.short, 0) : ''}</td>
    <td class="num">${num(x.daily, 1)}</td><td>${x.runs_out ? date(x.runs_out) : ''}</td><td>${x.order_by ? date(x.order_by) : ''}</td>
    <td class="num">${num(x.recommend, 0)} ${x.uom === 'lf' ? 'LF' : ''}</td>${seeCost() ? html`<td class="num">${money(x.est_cost)}</td>` : ''}</tr>`)}
  </table>
  ${canBuy() ? html`<p><button class="btn">Make draft POs for the ticked ones</button> <span class="muted small">One draft per supplier. Nothing is sent: you check and submit each one.</span></p>` : ''}
  </form>` : html`<p class="muted">Nothing is below its reorder point.</p>`}

  <h2 id="short">Coil short for orders</h2>
  ${short.length ? html`<table class="list"><tr><th>Coil</th><th class="num">Short LF</th><th class="num">On hand</th><th class="num">Coming</th><th>Next arrival</th></tr>
    ${short.map((x) => html`<tr><td><a href="/coils/reservations">${x.label}</a></td><td class="num">${num(x.short, 0)}</td><td class="num">${num(x.on_hand, 0)}</td>
      <td class="num">${num(x.incoming, 0)}</td><td>${x.next_arrival ? date(x.next_arrival) : html`<span class="warn-text">none on order</span>`}</td></tr>`)}</table>`
    : html`<p class="muted">Every confirmed order's coil is covered.</p>`}

  <h2 id="late">Late deliveries</h2>
  ${late.length ? html`<table class="list">${late.map((p) => poRow(p, html`${(lateOrders.get(p.po_id) || []).length ? html`Orders waiting: ${lateOrders.get(p.po_id).map((o) => html`<a href="/orders/${o.order_id}">${o.order_number}</a> `)}` : ''}`))}</table>`
    : html`<p class="muted">Nothing is late.</p>`}

  <h2 id="upcoming">Arriving in the next 14 days</h2>
  ${upcoming.length ? html`<table class="list">${upcoming.map((p) => poRow(p, canReceive() ? html`<a href="/purchasing/orders/${p.po_id}/receive">Receive</a>` : ''))}</table>` : html`<p class="muted">Nothing due.</p>`}

  <h2 id="partial">Partly received</h2>
  ${partial.length ? html`<table class="list">${partial.map((p) => poRow(p, canReceive() ? html`<a href="/purchasing/orders/${p.po_id}/receive">Receive the rest</a>` : ''))}</table>` : html`<p class="muted">None.</p>`}

  <h2 id="waiting">Waiting for approval, and drafts</h2>
  ${waiting.length || drafts.length ? html`<table class="list">${[...waiting, ...drafts].map((p) => poRow(p))}</table>` : html`<p class="muted">None.</p>`}

  ${seeCost() ? html`
  <h2>Inventory value</h2>
  <p>Coil on hand ${money(value.coil)} · supplies on hand ${money(value.supply)} · total ${money(value.coil + value.supply)}
    <span class="muted small">(at landed cost where known; coils with no cost aren't counted)</span></p>
  <h2>Supplier price changes (last 90 days)</h2>
  ${priceChanges.length ? html`<table class="list"><tr><th>Item</th><th>Supplier</th><th class="num">Was</th><th class="num">Now</th><th class="num">Change</th><th>When</th></tr>
    ${priceChanges.map((c) => html`<tr><td>${c.description}</td><td>${c.supplier_name}</td><td class="num">${money(c.was)}</td><td class="num">${money(c.unit_cost)}</td>
      <td class="num">${num(((c.unit_cost - c.was) / c.was) * 100, 1)}%</td><td>${date(c.recorded_at)}</td></tr>`)}</table>` : html`<p class="muted">No changes.</p>`}` : ''}

  <h2>Slow-moving coil (not used in ${st.slowDays}+ days)</h2>
  ${slow.length ? html`<table class="list"><tr><th>Coil</th><th class="num">On hand LF</th><th>Last used</th>${seeCost() ? html`<th class="num">Value</th>` : ''}<th></th></tr>
    ${slow.map((x) => html`<tr><td>${x.label}</td><td class="num">${num(x.on_hand, 0)}</td><td>${x.last_used ? date(x.last_used) : 'never'}</td>
      ${seeCost() ? html`<td class="num">${money(x.value)}</td>` : ''}<td>${dead.includes(x) ? html`<b class="warn-text">Dead stock (${st.deadDays}+ days)</b>` : ''}</td></tr>`)}</table>`
    : html`<p class="muted">None.</p>`}
  `);
});

// ---- purchase orders ---------------------------------------------------------------------
router.get('/purchasing/orders', seeAny, async (req, res) => {
  const status = P.STATUS_LABEL[req.query.status] ? req.query.status : null;
  const { suppliers } = await lists();
  const { rows } = await query(`
    SELECT po.*, s.name AS supplier_name,
      (SELECT sum(l.qty * l.unit_cost) FROM purchase_order_lines l WHERE l.po_id = po.po_id) + COALESCE((SELECT sum(amount) FROM purchase_order_charges c WHERE c.po_id = po.po_id), 0) AS total
    FROM purchase_orders po JOIN suppliers s USING (supplier_id)
    WHERE ($1::text IS NULL AND po.status NOT IN ('closed', 'cancelled')) OR po.status::text = $1 OR $1 = 'all'
    ORDER BY po.po_id DESC LIMIT 500`, [req.query.status === 'all' ? 'all' : status]);
  page(req, res, 'Purchase orders', '/purchasing/orders', html`
  <h1>Purchase orders</h1>
  ${canBuy() ? html`<form method="post" action="/purchasing/orders" class="card form-row">
    <label>Supplier<select name="supplier_id" required>${opts(suppliers.filter((s) => s.active), 'supplier_id', 'name', null, 'Pick a supplier…')}</select></label>
    <label>Expected arrival<input type="date" name="expected_on"></label>
    <button class="btn primary">New purchase order</button></form>` : ''}
  <p class="tabs small">Show: <a href="/purchasing/orders">Open</a> ${Object.entries(P.STATUS_LABEL).map(([k, v]) => html`· <a href="?status=${k}">${v}</a> `)} · <a href="?status=all">All</a></p>
  <table class="list"><tr><th>PO</th><th>Supplier</th><th>Status</th><th>Expected</th>${seeCost() ? html`<th class="num">Total</th>` : ''}<th>Written by</th></tr>
  ${rows.map((p) => html`<tr><td><a href="/purchasing/orders/${p.po_id}">${p.po_number}</a></td><td>${p.supplier_name}</td><td>${statusTag(p.status)}</td>
    <td>${date(p.expected_on)}</td>${seeCost() ? html`<td class="num">${money(p.total)}</td>` : ''}<td>${p.created_by}</td></tr>`)}
  </table>${rows.length ? '' : html`<p class="muted">No purchase orders here yet.</p>`}`);
});

router.post('/purchasing/orders', need('purchasing'), async (req, res) => {
  await act(res, '/purchasing/orders', async (db) => {
    const po = await P.create(db, { supplierId: Number(req.body.supplier_id), who: userName(),
      expectedOn: /^\d{4}-\d{2}-\d{2}$/.test(req.body.expected_on || '') ? req.body.expected_on : null });
    return `/purchasing/orders/${po.po_id}`;
  });
});

async function poData(id) {
  const po = await P.load({ query }, id);
  if (!po) return null;
  const [{ rows: [supplier] }, lines, charges, { rows: events }, { rows: receipts }, deps, { rows: adjustments }] = await Promise.all([
    query('SELECT * FROM suppliers WHERE supplier_id = $1', [po.supplier_id]),
    P.lines({ query }, id), P.charges({ query }, id),
    query('SELECT * FROM purchase_order_events WHERE po_id = $1 ORDER BY event_id DESC', [id]),
    query(`SELECT r.*, (SELECT json_agg(json_build_object('id', rl.receipt_line_id, 'line', l.line_no, 'qty', rl.qty, 'uom', l.uom, 'lf', rl.lf,
        'coil_id', rl.coil_id, 'coil_tag', c.coil_tag, 'quarantine', rl.quarantine, 'released', rl.released_at, 'rejected', rl.rejected_at,
        'damaged', rl.damaged, 'discrepancy', rl.discrepancy, 'heat', rl.heat_number, 'lot', rl.paint_lot, 'landed', rl.landed_unit_cost) ORDER BY l.line_no)
        FROM po_receipt_lines rl JOIN purchase_order_lines l USING (po_line_id) LEFT JOIN coils c ON c.coil_id = rl.coil_id WHERE rl.receipt_id = r.receipt_id) AS lines,
        (SELECT json_agg(json_build_object('id', f.file_id, 'name', f.filename, 'kind', f.kind)) FROM po_receipt_files f WHERE f.receipt_id = r.receipt_id) AS files
      FROM po_receipts r WHERE r.po_id = $1 ORDER BY r.receipt_id`, [id]),
    P.dependentOrders({ query }, id),
    query(`SELECT a.*, l.line_no FROM landed_cost_adjustments a JOIN po_receipt_lines rl USING (receipt_line_id) JOIN purchase_order_lines l USING (po_line_id)
      WHERE a.po_id = $1 ORDER BY a.adjustment_id DESC`, [id]),
  ]);
  const cost = P.allocate(lines, charges, po.alloc_method);
  return { po, supplier, lines, charges, events, receipts, deps, adjustments, cost };
}

function lineForm(d, l, L) {
  const kind = l ? l.kind : 'coil';
  return html`
  <form method="post" action="/purchasing/orders/${d.po.po_id}/lines${l ? `/${l.po_line_id}` : ''}" class="po-line-form form-row">
    <label>Kind<select name="kind" data-kind>${optList(P.KIND_LABEL, kind)}</select></label>
    <label>From their list<select name="supplier_item_id"><option value="">—</option>${L.items.map((i) => html`
      <option value="${i.supplier_item_id}" ${l && l.supplier_item_id === i.supplier_item_id ? 'selected' : ''}>${i.supplier_code ? `${i.supplier_code} · ` : ''}${i.description}</option>`)}</select></label>
    <label data-for="coil sheet">Color<select name="color_id">${opts(L.colors.filter((c) => !c.supplier_id || c.supplier_id === d.po.supplier_id), 'color_id', 'label', l && l.color_id, '—')}</select></label>
    <label data-for="coil sheet">Gauge<select name="gauge_id">${opts(L.gauges, 'gauge_id', (g) => `${g.gauge} ga`, l && l.gauge_id, '—')}</select></label>
    <label data-for="coil sheet">Width (in)<input name="width_in" value="${l ? num(l.width_in, 3) : ''}" inputmode="decimal" size="6"></label>
    <label data-for="sheet">Length (in)<input name="length_in" value="${l && l.length_in ? num(l.length_in, 3) : ''}" inputmode="decimal" size="6"></label>
    <label data-for="coil">Substrate<input name="substrate" value="${l ? l.substrate || '' : ''}" placeholder="Galvalume" size="10"></label>
    <label data-for="stock">Item<select name="product_id">${opts(L.products, 'product_id', 'name', l && l.product_id, '—')}</select></label>
    <label>Description<input name="description" value="${l ? l.description : ''}" placeholder="filled in if blank" size="24"></label>
    <label>Their code<input name="supplier_code" value="${l ? l.supplier_code || '' : ''}" size="10"></label>
    <label>Qty<input name="qty" value="${l ? num(l.qty, 3) : ''}" inputmode="decimal" size="7" required></label>
    <label>Unit<select name="uom">${optList(P.UOM_LABEL, l ? l.uom : 'lf')}</select></label>
    <label>Unit cost<input name="unit_cost" value="${l ? num(l.unit_cost, 4) : ''}" inputmode="decimal" size="8"></label>
    <label data-for="coil">About LF<input name="est_lf" value="${l && l.est_lf ? num(l.est_lf, 0) : ''}" inputmode="decimal" size="7"></label>
    <label>About lb<input name="est_weight_lb" value="${l && l.est_weight_lb ? num(l.est_weight_lb, 0) : ''}" inputmode="decimal" size="7"></label>
    <label>Needed by<input type="date" name="expected_on" value="${l ? iso(l.expected_on) : ''}"></label>
    <label>For order<select name="for_order_id">${opts(L.orders, 'order_id', (o) => `${o.order_number} ${o.display_name}`, l && l.for_order_id, '—')}</select></label>
    <label>Note<input name="note" value="${l ? l.note || '' : ''}" size="16"></label>
    <button class="btn">${l ? 'Save line' : 'Add line'}</button>
  </form>`;
}

router.get('/purchasing/orders/:id(\\d+)', seeAny, async (req, res) => {
  const d = await poData(Number(req.params.id));
  if (!d) return res.status(404).send(layout({ title: 'Not found', body: html`<h1>No such purchase order</h1>` }));
  const { po, supplier, lines, charges, cost } = d;
  const st = await P.settings({ query });
  const editing = P.EDITABLE.includes(po.status) && canBuy();
  const L = editing ? { ...(await lists()), items: (await query('SELECT * FROM supplier_items WHERE supplier_id = $1 AND active ORDER BY description', [po.supplier_id])).rows } : null;
  const showCost = seeCost();
  const over = st.approvalOver !== null && cost.total > st.approvalOver;
  const open = P.OPEN.includes(po.status);
  const quarantined = d.receipts.flatMap((r) => r.lines || []).filter((x) => x.quarantine && !x.released && !x.rejected);
  const actions = [];
  if (po.status === 'draft' && canBuy()) {
    actions.push(html`<form method="post" action="/purchasing/orders/${po.po_id}/submit" class="inline">
      <button class="btn primary" data-once>${over && !canApprove() ? 'Submit for approval' : 'Approve it'}</button></form>`);
  }
  if (po.status === 'awaiting_approval' && canApprove()) {
    actions.push(html`<form method="post" action="/purchasing/orders/${po.po_id}/approve" class="inline"><button class="btn primary" data-once>Approve</button></form>
      <form method="post" action="/purchasing/orders/${po.po_id}/reject" class="inline"><input name="reason" placeholder="Why not?" required size="16"><button class="btn">Send back</button></form>`);
  }
  if (po.status === 'approved' && canBuy()) {
    actions.push(html`<a class="btn primary" href="/purchasing/orders/${po.po_id}/email">Email to supplier…</a>
      <form method="post" action="/purchasing/orders/${po.po_id}/mark" class="inline"><input type="hidden" name="to" value="sent">
        <select name="via"><option value="phone">by phone</option><option value="portal">on their website</option><option value="hand">by hand</option><option value="other email">from my own email</option></select>
        <button class="btn">I sent it myself</button></form>`);
  }
  if (po.status === 'sent' && canBuy()) {
    actions.push(html`<form method="post" action="/purchasing/orders/${po.po_id}/mark" class="inline"><input type="hidden" name="to" value="acknowledged">
      <input name="ref" placeholder="Their order #" size="12"><button class="btn">Supplier confirmed it</button></form>`);
  }
  if (['approved', 'sent', 'acknowledged', 'partial'].includes(po.status) && canBuy()) {
    actions.push(html`<form method="post" action="/purchasing/orders/${po.po_id}/mark" class="inline"><input type="hidden" name="to" value="in_transit"><button class="btn">It shipped</button></form>`);
  }
  if (open && canReceive()) actions.push(html`<a class="btn primary" href="/purchasing/orders/${po.po_id}/receive">Receive</a>`);
  if (po.status === 'received' && canBuy()) actions.push(html`<form method="post" action="/purchasing/orders/${po.po_id}/close" class="inline"><button class="btn">Close it</button></form>`);
  if (!['received', 'closed', 'cancelled'].includes(po.status) && canBuy() && !d.receipts.length) {
    actions.push(html`<details class="inline"><summary class="btn danger">Cancel…</summary>
      <form method="post" action="/purchasing/orders/${po.po_id}/cancel"><input name="reason" placeholder="Why?" required> <button class="btn danger">Cancel this PO</button></form></details>`);
  }
  const lineRow = (l) => {
    const c = cost.byId.get(l.po_line_id);
    const left = Number(l.qty) - Number(l.received_qty);
    return html`<tr>
      <td>${l.line_no}</td><td>${l.supplier_code || ''}</td>
      <td>${l.description}${l.for_order_id ? html` <span class="small">for <a href="/orders/${l.for_order_id}">order</a></span>` : ''}
        ${l.note ? html`<div class="muted small">${l.note}</div>` : ''}${l.expected_on ? html`<div class="muted small">needed by ${date(l.expected_on)}</div>` : ''}</td>
      <td class="num">${qtyText(l.qty, l.uom)}</td>
      <td class="num">${Number(l.received_qty) ? qtyText(l.received_qty, l.uom) : ''}${l.short_closed ? html`<div class="small warn-text">rest not coming</div>` : ''}
        ${Number(l.backordered_qty) ? html`<div class="small">${qtyText(l.backordered_qty, l.uom)} backordered</div>` : ''}</td>
      ${showCost ? html`<td class="num">${money(l.unit_cost)}</td><td class="num">${money(c.material)}</td>
        <td class="num">${c.per_lf ? html`${money(c.per_lf)}/LF` : ''}${c.per_lb ? html`<div class="small">${money(c.per_lb)}/lb</div>` : ''}
          ${c.per_sqft ? html`<div class="small">${money(c.per_sqft)}/sq ft</div>` : ''}${!c.per_lf && !c.per_lb ? html`${money(c.unit)}/${P.UOM_LABEL[l.uom]}` : ''}</td>` : ''}
      <td class="no-print">
        ${editing ? html`<details><summary>Edit</summary>${lineForm(d, l, L)}
          <form method="post" action="/purchasing/orders/${po.po_id}/lines/${l.po_line_id}/remove"><button class="btn danger small">Remove line</button></form></details>` : ''}
        ${open && canBuy() && left > 0 && !l.short_closed ? html`<details><summary>Supplier short…</summary>
          <form method="post" action="/purchasing/orders/${po.po_id}/backorder/${l.po_line_id}" class="form-row">
            <label>Backordered<input name="qty" value="${num(left, 3)}" size="7"></label><label>New date<input type="date" name="expected_on"></label>
            <button class="btn">Save backorder</button></form>
          <form method="post" action="/purchasing/orders/${po.po_id}/backorder/${l.po_line_id}" class="form-row"><input type="hidden" name="not_coming" value="1">
            <label>Rest isn't coming because<input name="reason" required></label><button class="btn danger">Rest not coming</button></form></details>` : ''}
      </td></tr>`;
  };
  page(req, res, po.po_number, '/purchasing/orders', html`
  <h1>${po.po_number} ${statusTag(po.status)}</h1>
  <p><b><a href="/purchasing/suppliers/${supplier.supplier_id}">${supplier.name}</a></b>
    ${supplier.order_email || supplier.email ? html` · ${supplier.order_email || supplier.email}` : ''}${supplier.phone ? html` · ${supplier.phone}` : ''}
    · <a href="/purchasing/orders/${po.po_id}/print" target="_blank">Print</a> · <a href="/purchasing/orders/${po.po_id}/pdf">PDF</a></p>
  ${po.status === 'awaiting_approval' ? html`<div class="notice">Over the approval amount (${money(st.approvalOver)}). Someone with purchase approval has to approve it before it can be sent.</div>` : ''}
  ${quarantined.length ? html`<div class="alert">${quarantined.length} received item${quarantined.length === 1 ? ' is' : 's are'} in quarantine. <a href="/purchasing/quarantine">Release or reject</a></div>` : ''}
  <div class="actions no-print">${actions}</div>

  <h2>Lines</h2>
  <table class="list"><tr><th>#</th><th>Their code</th><th>Item</th><th class="num">Ordered</th><th class="num">Received</th>
    ${showCost ? html`<th class="num">Unit cost</th><th class="num">Amount</th><th class="num">Landed</th>` : ''}<th></th></tr>
    ${lines.map(lineRow)}
  </table>
  ${editing ? html`<details class="card" ${lines.length ? '' : 'open'}><summary><b>Add a line</b></summary>${lineForm(d, null, L)}</details>` : ''}

  ${showCost ? html`
  <h2>Charges and landed cost</h2>
  <table class="list">
    <tr><td>Material (supplier price)</td><td class="num">${money(cost.material)}</td><td></td></tr>
    ${charges.map((c) => html`<tr><td>${P.CHARGE_LABEL[c.kind]}${c.description ? `: ${c.description}` : ''} ${c.estimated ? html`<span class="muted small">(estimate)</span>` : ''}</td>
      <td class="num">${money(c.amount)}</td><td>${canBuy() && po.status !== 'cancelled' ? html`<form method="post" action="/purchasing/orders/${po.po_id}/charges/${c.charge_id}/remove" class="inline"><button class="btn small">Remove</button></form>` : ''}</td></tr>`)}
    <tr><th>Total</th><th class="num">${money(cost.total)}</th><th></th></tr>
  </table>
  <p class="small">Charges are shared over the lines ${P.ALLOC_LABEL[cost.method]}${cost.fellBack ? html` <span class="warn-text">(some lines had no ${cost.method === 'weight' ? 'weight' : cost.method === 'lf' ? 'footage' : 'value'}, so by value instead)</span>` : ''}.</p>
  ${canBuy() && po.status !== 'cancelled' ? html`
  <form method="post" action="/purchasing/orders/${po.po_id}/charges" class="form-row no-print">
    <label>Charge<select name="kind">${optList(P.CHARGE_LABEL, 'freight')}</select></label>
    <label>Amount<input name="amount" inputmode="decimal" size="8" required></label>
    <label>Note<input name="description" size="18"></label>
    <label class="check"><input type="checkbox" name="estimated" value="0"> Final (from their invoice)</label>
    <button class="btn">Add charge</button></form>
  ${d.receipts.length ? html`<form method="post" action="/purchasing/orders/${po.po_id}/recost" class="form-row no-print">
    <label>Why<input name="reason" placeholder="Freight bill came in" size="22"></label>
    <label class="check"><input type="checkbox" name="final" value="1"> These are the final charges</label>
    <button class="btn">Update landed cost on what's received</button>
    <span class="muted small">Coil costs change from now on. Production already logged and order cost snapshots stay as they were.</span></form>` : ''}` : ''}
  ${po.landed_final_at ? html`<p class="small">Landed cost made final ${date(po.landed_final_at)} by ${po.landed_final_by}.</p>` : ''}
  ${d.adjustments.length ? html`<details><summary>Landed cost changes (${d.adjustments.length})</summary><table class="list small">
    <tr><th>When</th><th>Line</th><th class="num">Was</th><th class="num">Now</th><th class="num">Coil $/LF was</th><th class="num">now</th><th>Why</th><th>By</th></tr>
    ${d.adjustments.map((a) => html`<tr><td>${date(a.made_at)}</td><td>${a.line_no}</td><td class="num">${money(a.before_unit_cost)}</td><td class="num">${money(a.after_unit_cost)}</td>
      <td class="num">${a.coil_cost_before !== null ? num(a.coil_cost_before, 4) : ''}</td><td class="num">${a.coil_cost_after !== null ? num(a.coil_cost_after, 4) : ''}</td><td>${a.reason}</td><td>${a.made_by}</td></tr>`)}</table></details>` : ''}` : ''}

  <h2>Details</h2>
  ${canBuy() && !['closed', 'cancelled'].includes(po.status) ? html`
  <form method="post" action="/purchasing/orders/${po.po_id}/header" class="form-grid">
    <label>Ship to<textarea name="ship_to" rows="2">${po.ship_to || ''}</textarea></label>
    <label>Expected ship date<input type="date" name="expected_ship_on" value="${iso(po.expected_ship_on)}"></label>
    <label>Expected arrival<input type="date" name="expected_on" value="${iso(po.expected_on)}"></label>
    <label>Freight<input name="freight_terms" value="${po.freight_terms || ''}"></label>
    <label>Terms<input name="payment_terms" value="${po.payment_terms || ''}"></label>
    <label>Their order #<input name="supplier_ref" value="${po.supplier_ref || ''}"></label>
    <label>Share charges<select name="alloc_method">${optList(P.ALLOC_LABEL, po.alloc_method)}</select></label>
    <label>Notes to supplier (print on the PO)<textarea name="notes" rows="2">${po.notes || ''}</textarea></label>
    <label>Notes for us (never printed)<textarea name="internal_notes" rows="2">${po.internal_notes || ''}</textarea></label>
    <button class="btn">Save details</button>
  </form>` : html`<p>Expected ${date(po.expected_on) || '—'} · ${po.freight_terms || ''} · ${po.payment_terms || ''}${po.supplier_ref ? ` · their # ${po.supplier_ref}` : ''}</p>
    ${po.internal_notes ? html`<p class="muted">${po.internal_notes}</p>` : ''}`}

  ${d.deps.length ? html`<h2>Customer orders counting on this</h2><p class="small muted">These orders have coil promised from this PO, so they depend on it arriving.</p>
    <table class="list">${d.deps.map((o) => html`<tr><td><a href="/orders/${o.order_id}">${o.order_number}</a></td><td>${o.customer}</td><td>Need by ${date(o.need_by)}</td><td>line ${o.line_no}</td></tr>`)}</table>` : ''}

  ${d.receipts.length ? html`<h2>Receipts</h2>${d.receipts.map((r) => html`
    <div class="card"><b>Received ${date(r.received_on)}</b> by ${r.received_by}${r.packing_slip ? ` · packing slip ${r.packing_slip}` : ''}
      ${(r.lines || []).some((x) => x.coil_id) ? html` · <a href="/labels/coils?receipt=${r.receipt_id}">Print coil labels</a>` : ''}
      ${r.notes ? html`<div class="muted">${r.notes}</div>` : ''}
      <ul>${(r.lines || []).map((x) => html`<li>Line ${x.line}: ${qtyText(x.qty, x.uom)}${x.coil_tag ? html` → coil <a href="/coils/${x.coil_id}">${x.coil_tag}</a>` : ''}
        ${x.heat ? ` · heat ${x.heat}` : ''}${x.lot ? ` · paint lot ${x.lot}` : ''}${x.damaged ? html` · <b class="warn-text">damaged</b>` : ''}
        ${x.discrepancy ? html` · <span class="warn-text">${x.discrepancy}</span>` : ''}
        ${x.quarantine ? (x.released ? ' · released from quarantine' : x.rejected ? html` · <b>rejected</b>` : html` · <b class="warn-text">in quarantine</b>`) : ''}</li>`)}</ul>
      ${(r.files || []).length ? html`<p>Files: ${r.files.map((f) => html`<a href="/purchasing/files/${f.id}" target="_blank">${f.name}</a> (${f.kind}) `)}</p>` : ''}
      ${canReceive() ? html`<p class="no-print small">Add a file: <select data-upload-kind><option value="certification">Mill cert</option><option value="damage">Damage photo</option>
        <option value="packing_slip">Packing slip</option><option value="other">Other</option></select>
        <input type="file" accept="image/*,application/pdf" data-upload="/purchasing/receipts/${r.receipt_id}/files" multiple></p>` : ''}
    </div>`)}` : ''}

  <h2>History</h2>
  <table class="list small">${d.events.map((e) => html`<tr><td>${date(e.performed_at)} ${new Date(e.performed_at).toLocaleTimeString('en-US', { timeZone: 'America/Denver', hour: 'numeric', minute: '2-digit' })}</td>
    <td>${e.action.replace(/_/g, ' ')}</td><td>${e.detail || ''}${e.amount !== null && showCost ? ` (${money(e.amount)})` : ''}</td><td>${e.performed_by || ''}</td></tr>`)}</table>
  <p class="muted small">QuickBooks: purchasing isn't sent to QuickBooks. Enter the supplier's bill in QuickBooks as you do now.${po.qbo_bill_id ? ` (Bill ${po.qbo_bill_id})` : ''}</p>
  `);
});

const poAct = (path, perm, fn, notice) => router.post(`/purchasing/orders/:id(\\d+)${path}`, perm, async (req, res) => {
  const id = Number(req.params.id);
  await act(res, `/purchasing/orders/${id}`, (db) => fn(db, id, req), notice);
});
const buyer = anyOf(canBuy);
poAct('/header', buyer, (db, id, req) => P.saveHeader(db, id, req.body, userName()));
poAct('/lines', buyer, (db, id, req) => P.addLine(db, id, req.body, userName()));
poAct('/lines/:lid(\\d+)', buyer, (db, id, req) => P.updateLine(db, id, Number(req.params.lid), req.body, userName()));
poAct('/lines/:lid(\\d+)/remove', buyer, (db, id, req) => P.removeLine(db, id, Number(req.params.lid), userName()));
poAct('/charges', buyer, (db, id, req) => P.addCharge(db, id, req.body, userName()));
poAct('/charges/:cid(\\d+)/remove', buyer, (db, id, req) => P.removeCharge(db, id, Number(req.params.cid), userName()));
poAct('/submit', buyer, (db, id) => P.submit(db, id, userName(), { canApprove: canApprove() }),
  (s) => (s === 'approved' ? 'Approved. Send it to the supplier when you\'re ready: nothing goes until you do.' : 'Waiting for approval.'));
poAct('/approve', anyOf(canApprove), (db, id) => P.approve(db, id, userName()), 'Approved. It still has to be sent to the supplier.');
poAct('/reject', anyOf(canApprove), (db, id, req) => P.reject(db, id, userName(), req.body.reason), 'Sent back to draft.');
poAct('/mark', buyer, (db, id, req) => P.mark(db, id, req.body.to, userName(), { via: req.body.via, ref: req.body.ref }));
poAct('/close', buyer, (db, id) => P.close(db, id, userName()));
poAct('/cancel', buyer, (db, id, req) => P.cancel(db, id, userName(), req.body.reason), 'Cancelled. Any coil it was bringing is off the incoming list.');
poAct('/backorder/:lid(\\d+)', buyer, (db, id, req) => P.backorder(db, id, Number(req.params.lid), req.body, userName()));
poAct('/recost', buyer, (db, id, req) => P.recost(db, id, userName(), { reason: req.body.reason, final: req.body.final === '1' }),
  (n) => `${n} received line${n === 1 ? '' : 's'} changed cost.`);

// ---- print, PDF, email -------------------------------------------------------------------
router.get('/purchasing/orders/:id(\\d+)/print', seeAny, async (req, res) => {
  const d = await poData(Number(req.params.id));
  if (!d) return res.status(404).send('Not found');
  const { po, supplier, lines, charges, cost } = d;
  res.send(layout({
    title: po.po_number, active: '/purchasing',
    body: html`
    <p class="no-print"><a href="/purchasing/orders/${po.po_id}">← Back</a> · <button class="btn" onclick="window.print()">Print</button></p>
    <div class="po-print">
      <div class="po-head"><img src="/logo.png" alt="High Plains Custom Metal" height="60"><div><h1>PURCHASE ORDER ${po.po_number}</h1><p>${date(po.approved_at || po.created_at)}</p></div></div>
      <p class="small">805 E Fox Farm Rd Unit B · Cheyenne, WY 82007 · (307) 331-6449</p>
      <div class="cols"><div><h3>Supplier</h3><p>${supplier.name}<br>${raw(String(html`${supplier.billing_address || ''}`).replace(/\n/g, '<br>'))}<br>${supplier.order_email || supplier.email || ''}</p></div>
        <div><h3>Ship to</h3><p>${raw(String(html`${po.ship_to || ''}`).replace(/\n/g, '<br>'))}</p></div></div>
      <p>${supplier.account_number ? `Account ${supplier.account_number} · ` : ''}Ship by ${date(po.expected_ship_on) || '—'} · Needed by ${date(po.expected_on) || '—'}
        ${po.freight_terms ? ` · Freight: ${po.freight_terms}` : ''}${po.payment_terms ? ` · Terms: ${po.payment_terms}` : ''}</p>
      <table class="list"><tr><th>#</th><th>Your code</th><th>Description</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Amount</th></tr>
        ${lines.map((l) => html`<tr><td>${l.line_no}</td><td>${l.supplier_code || ''}</td><td>${l.description}${l.est_lf ? html`<div class="small">about ${num(l.est_lf, 0)} LF</div>` : ''}</td>
          <td class="num">${qtyText(l.qty, l.uom)}</td><td class="num">${money(l.unit_cost)}</td><td class="num">${money(Number(l.qty) * Number(l.unit_cost))}</td></tr>`)}
        <tr><td colspan="5" class="num">Material</td><td class="num">${money(cost.material)}</td></tr>
        ${charges.map((c) => html`<tr><td colspan="5" class="num">${P.CHARGE_LABEL[c.kind]}${c.description ? `: ${c.description}` : ''}</td><td class="num">${money(c.amount)}</td></tr>`)}
        <tr><th colspan="5" class="num">Total</th><th class="num">${money(cost.total)}</th></tr></table>
      ${po.notes ? html`<p><b>Notes:</b> ${po.notes}</p>` : ''}
      <p class="small">Please confirm this order, prices and ship date. Put ${po.po_number} on your acknowledgment, packing slip and invoice.</p>
    </div>`,
  }));
});

async function pdfFor(id) {
  const d = await poData(id);
  if (!d) return null;
  const { poPdf } = require('../po-pdf');
  return { d, pdf: await poPdf({ po: d.po, supplier: d.supplier, lines: d.lines, charges: d.charges, cost: d.cost }) };
}

router.get('/purchasing/orders/:id(\\d+)/pdf', seeAny, async (req, res) => {
  const r = await pdfFor(Number(req.params.id));
  if (!r) return res.status(404).send('Not found');
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `inline; filename="${r.d.po.po_number}.pdf"`);
  res.send(r.pdf);
});

// Email: shows exactly what will go and to whom; only a tick and a press sends it.
router.get('/purchasing/orders/:id(\\d+)/email', need('purchasing'), async (req, res) => {
  const d = await poData(Number(req.params.id));
  if (!d) return res.status(404).send('Not found');
  const mail = require('../mail');
  const to = d.supplier.order_email || d.supplier.email || '';
  const ready = mail.configured ? mail.configured() : Boolean(process.env.SMTP_USER);
  page(req, res, `Email ${d.po.po_number}`, '/purchasing/orders', html`
  <h1>Email ${d.po.po_number} to ${d.supplier.name}</h1>
  ${d.po.status !== 'approved' ? html`<div class="alert">It's ${P.STATUS_LABEL[d.po.status].toLowerCase()}: only an approved PO can be sent.</div>` : ''}
  ${ready ? '' : html`<div class="alert">Email isn't set up on this site, so it can't be sent from here. Download the <a href="/purchasing/orders/${d.po.po_id}/pdf">PDF</a>, send it yourself, then press "I sent it myself".</div>`}
  <form method="post" action="/purchasing/orders/${d.po.po_id}/email" class="form-grid">
    <label>To<input name="to" type="email" value="${to}" required></label>
    <label>Subject<input name="subject" value="Purchase order ${d.po.po_number} from High Plains Custom Metal" required></label>
    <label>Message<textarea name="text" rows="6">Hello${d.supplier.contact_name ? ` ${d.supplier.contact_name.split(' ')[0]}` : ''},

Please find purchase order ${d.po.po_number} attached. Please confirm the order, prices and ship date, and put ${d.po.po_number} on your packing slip and invoice.

Thank you,
${userName()}
High Plains Custom Metal
(307) 331-6449</textarea></label>
    <p>Attached: <a href="/purchasing/orders/${d.po.po_id}/pdf" target="_blank">${d.po.po_number}.pdf</a></p>
    <label class="check"><input type="checkbox" name="confirm" value="1" required> Yes, send this purchase order to the supplier now</label>
    <button class="btn primary" data-once ${d.po.status === 'approved' && ready ? '' : 'disabled'}>Send email</button>
    <a href="/purchasing/orders/${d.po.po_id}">Back</a>
  </form>`);
});

router.post('/purchasing/orders/:id(\\d+)/email', need('purchasing'), async (req, res) => {
  const id = Number(req.params.id);
  const url = `/purchasing/orders/${id}`;
  if (req.body.confirm !== '1') return back(res, `${url}/email`, 'Tick the box to confirm you want it sent.');
  const to = String(req.body.to || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return back(res, `${url}/email`, 'Enter the supplier\'s email.');
  const po = await P.load({ query }, id);
  if (!po || po.status !== 'approved') return back(res, url, 'Only an approved PO can be sent.');
  const r = await pdfFor(id);
  const mail = require('../mail');
  const sent = await mail.send({
    to, subject: String(req.body.subject || '').slice(0, 200), text: String(req.body.text || '').slice(0, 5000), kind: 'purchase_order',
    attachments: [{ filename: `${po.po_number}.pdf`, content: r.pdf, contentType: 'application/pdf' }],
  });
  if (!sent) return back(res, `${url}/email`, 'The email didn\'t go (email isn\'t set up here, or the mail server refused it). Nothing was marked sent.');
  await act(res, url, (db) => P.mark(db, id, 'sent', userName(), { via: `email to ${to}` }), `Emailed to ${to}.`);
});

// ---- receiving ---------------------------------------------------------------------------
router.get('/purchasing/orders/:id(\\d+)/receive', anyOf(canReceive), async (req, res) => {
  const d = await poData(Number(req.params.id));
  if (!d) return res.status(404).send('Not found');
  const { po } = d;
  const { rows: locations } = await query('SELECT code, description FROM stock_locations ORDER BY code');
  const todo = d.lines.filter((l) => !l.short_closed);
  const coil = (l) => P.COIL_KINDS.includes(l.kind);
  page(req, res, `Receive ${po.po_number}`, '/purchasing/orders', html`
  <h1>Receive ${po.po_number} <span class="muted">${d.supplier.name}</span></h1>
  ${P.OPEN.includes(po.status) ? '' : html`<div class="alert">It's ${P.STATUS_LABEL[po.status].toLowerCase()}, so it can't be received.</div>`}
  <form method="post" action="/purchasing/orders/${po.po_id}/receive" class="receive-form">
    <input type="hidden" name="token" value="${crypto.randomUUID()}">
    <div class="form-row">
      <label>Packing slip #<input name="packing_slip" inputmode="text"></label>
      <label>Received on<input type="date" name="received_on" value="${today()}"></label>
      <label>Notes<input name="notes" size="30"></label>
    </div>
    <datalist id="locations">${locations.map((l) => html`<option value="${l.code}">${l.description || ''}</option>`)}</datalist>
    ${todo.map((l, n) => {
      const left = Math.max(0, Number(l.qty) - Number(l.received_qty));
      return html`
    <fieldset class="card receive-line">
      <legend>Line ${l.line_no}: ${l.description}</legend>
      <p class="small">Ordered ${qtyText(l.qty, l.uom)} · in already ${qtyText(l.received_qty, l.uom)} · still to come ${qtyText(left, l.uom)}${l.supplier_code ? ` · their code ${l.supplier_code}` : ''}</p>
      ${coil(l) ? html`<p class="small muted">One coil per row. Press "Another coil" for each extra coil on the truck.</p>` : ''}
      <div data-rows>${rowFields(n * 100, l)}</div>
      ${coil(l) ? html`<button type="button" class="btn small" data-add-row>+ Another coil</button>` : ''}
    </fieldset>`;
    })}
    <label class="check"><input type="checkbox" name="over_ok" value="1"> More than ordered is OK</label>
    <p><button class="btn primary big" data-once>Save what came in</button> <a href="/purchasing/orders/${po.po_id}">Back</a></p>
    <p class="muted small">Damaged or held material goes into quarantine: it can't be used or promised until someone with approval releases it.
      Coils get a label to print after you save.</p>
  </form>`);
});

// Each received row's inputs carry its row number (lf_7, damaged_7…), so ticked boxes stay with
// their row. "Another coil" copies a coil row with the next number (public/purchasing.js).
function rowFields(i, l) {
  const coil = P.COIL_KINDS.includes(l.kind);
  return html`
  <div class="form-row receive-row" data-row="${i}">
    <input type="hidden" name="row" value="${i}"><input type="hidden" name="line_${i}" value="${l.po_line_id}">
    ${coil ? html`
    <label>Footage (LF)<input name="lf_${i}" inputmode="decimal" size="7"></label>
    <label>Weight (lb)<input name="weight_lb_${i}" inputmode="decimal" size="7"></label>
    <label>Our coil tag<input name="coil_tag_${i}" placeholder="made for you" size="10"></label>
    <label>Their coil #<input name="supplier_coil_id_${i}" size="10"></label>
    <label>Heat #<input name="heat_number_${i}" size="10"></label>
    <label>Paint lot<input name="paint_lot_${i}" size="10"></label>
    <label>Coating<input name="coating_${i}" placeholder="AZ50" size="7"></label>` : html`
    <label>Qty received (${P.UOM_LABEL[l.uom]})<input name="qty_${i}" inputmode="decimal" size="7"></label>`}
    <label>Location<input name="location_${i}" list="locations" size="7"></label>
    <label class="check"><input type="checkbox" name="damaged_${i}" value="1"> Damaged</label>
    <label class="check"><input type="checkbox" name="quarantine_${i}" value="1"> Hold (quarantine)</label>
    <label>Problem<input name="discrepancy_${i}" placeholder="wrong color, short…" size="16"></label>
  </div>`;
}

function receiptRows(b) {
  const rows = (Array.isArray(b.row) ? b.row : b.row === undefined ? [] : [b.row]).map(String).filter((i) => /^\d+$/.test(i));
  const f = (k, i) => b[`${k}_${i}`];
  return rows.map((i) => ({
    po_line_id: Number(f('line', i)), qty: f('qty', i) ?? null, lf: f('lf', i), weight_lb: f('weight_lb', i), coil_tag: f('coil_tag', i),
    supplier_coil_id: f('supplier_coil_id', i), heat_number: f('heat_number', i), paint_lot: f('paint_lot', i), coating: f('coating', i),
    location: f('location', i), discrepancy: f('discrepancy', i),
    damaged: f('damaged', i) === '1' ? '1' : '0', quarantine: f('quarantine', i) === '1' ? '1' : '0',
  }));
}

router.post('/purchasing/orders/:id(\\d+)/receive', anyOf(canReceive), async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body;
  const rows = receiptRows(b);
  try {
    const r = await tx((db) => P.receive(db, id, {
      token: b.token, packingSlip: b.packing_slip, receivedOn: b.received_on, notes: b.notes, rows, overOk: b.over_ok === '1',
    }, userName()));
    const { rows: [c] } = await query('SELECT count(*)::int AS n FROM po_receipt_lines WHERE receipt_id = $1 AND coil_id IS NOT NULL', [r.receiptId]);
    const msg = r.duplicate ? 'That was already saved (pressed twice): nothing was added again.' : 'Saved.';
    back(res, `/purchasing/orders/${id}`, null, `${msg}${c.n ? ` ${c.n} coil${c.n === 1 ? '' : 's'} added. Print the labels from the receipt below.` : ''}`);
  } catch (err) {
    const msg = friendly(err);
    if (!msg) throw err;
    back(res, `/purchasing/orders/${id}/receive`, msg);
  }
});

router.post('/purchasing/receipts/:rid(\\d+)/files', express.raw({ type: () => true, limit: FILE_MAX }), async (req, res) => {
  if (!canReceive()) return res.status(403).json({ error: 'Your account can\'t add receiving files.' });
  const type = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!FILE_TYPES.includes(type)) return res.status(400).json({ error: 'Add a PDF or a photo.' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'The file is empty.' });
  let filename = 'file';
  try { filename = decodeURIComponent(req.get('x-filename') || '') || filename; } catch { /* keep */ }
  const kind = ['damage', 'certification', 'packing_slip', 'other'].includes(req.query.kind) ? req.query.kind : 'other';
  const { rows: [f] } = await query(`INSERT INTO po_receipt_files (receipt_id, kind, filename, content_type, byte_size, data, uploaded_by)
    SELECT receipt_id, $2, $3, $4, $5, $6, $7 FROM po_receipts WHERE receipt_id = $1 RETURNING file_id`,
  [Number(req.params.rid), kind, filename.slice(0, 200), type, req.body.length, req.body, userName()]);
  if (!f) return res.status(404).json({ error: 'No such receipt.' });
  res.json({ ok: true, file_id: f.file_id });
});

router.get('/purchasing/files/:fid(\\d+)', seeAny, async (req, res) => {
  const { rows: [f] } = await query('SELECT * FROM po_receipt_files WHERE file_id = $1', [Number(req.params.fid)]);
  if (!f) return res.status(404).send('Not found');
  res.set('Content-Type', f.content_type);
  res.set('Content-Disposition', `inline; filename="${f.filename.replace(/"/g, '')}"`);
  res.send(f.data);
});

// ---- quarantine --------------------------------------------------------------------------
router.get('/purchasing/quarantine', seeAny, async (req, res) => {
  const { rows } = await query(`
    SELECT rl.*, l.line_no, l.description, l.uom, po.po_id, po.po_number, s.name AS supplier_name, r.received_on, r.received_by, c.coil_tag
    FROM po_receipt_lines rl JOIN po_receipts r USING (receipt_id) JOIN purchase_order_lines l USING (po_line_id)
      JOIN purchase_orders po ON po.po_id = l.po_id JOIN suppliers s ON s.supplier_id = po.supplier_id LEFT JOIN coils c ON c.coil_id = rl.coil_id
    WHERE rl.quarantine AND rl.released_at IS NULL AND rl.rejected_at IS NULL ORDER BY r.received_on, rl.receipt_line_id`);
  page(req, res, 'Quarantine', '/purchasing/quarantine', html`
  <h1>Quarantine</h1>
  <p class="muted">Material held at receiving: damaged, wrong or not checked yet. It isn't counted as on hand, can't be promised to orders,
    and coil in quarantine can't be run. Someone with purchase approval releases it into stock or rejects it.</p>
  ${rows.length ? html`<table class="list"><tr><th>Received</th><th>PO</th><th>Item</th><th class="num">Qty</th><th>Why held</th><th></th></tr>
  ${rows.map((x) => html`<tr><td>${date(x.received_on)}<div class="small muted">${x.received_by}</div></td>
    <td><a href="/purchasing/orders/${x.po_id}">${x.po_number}</a><div class="small">${x.supplier_name}</div></td>
    <td>${x.description}${x.coil_tag ? html`<div>coil <a href="/coils/${x.coil_id}">${x.coil_tag}</a></div>` : ''}${x.discrepancy ? html`<div class="warn-text small">${x.discrepancy}</div>` : ''}</td>
    <td class="num">${qtyText(x.qty, x.uom)}${x.lf ? html`<div class="small">${num(x.lf, 0)} LF</div>` : ''}</td>
    <td>${x.quarantine_reason}${x.damaged ? html` <b class="warn-text">damaged</b>` : ''}</td>
    <td>${canApprove() ? html`
      <form method="post" action="/purchasing/quarantine/${x.receipt_line_id}" class="inline"><input type="hidden" name="do" value="release"><button class="btn primary" data-once>Release into stock</button></form>
      <details><summary>Reject…</summary><form method="post" action="/purchasing/quarantine/${x.receipt_line_id}"><input type="hidden" name="do" value="reject">
        <input name="note" placeholder="What's wrong / going back" required> <button class="btn danger">Reject</button></form></details>` : html`<span class="muted small">Needs purchase approval</span>`}</td></tr>`)}
  </table>` : html`<p>Nothing is in quarantine.</p>`}`);
});

router.post('/purchasing/quarantine/:rlid(\\d+)', anyOf(canApprove), async (req, res) => {
  const id = Number(req.params.rlid);
  await act(res, '/purchasing/quarantine', (db) => (req.body.do === 'reject'
    ? P.rejectQuarantine(db, id, userName(), req.body.note)
    : P.releaseQuarantine(db, id, userName())), req.body.do === 'reject' ? 'Rejected. It\'s owed again on the PO.' : 'Released into stock.');
});

// ---- suppliers ---------------------------------------------------------------------------
router.get('/purchasing/suppliers', seeAny, async (req, res) => {
  const { rows } = await query(`SELECT s.*, (SELECT count(*) FROM supplier_items i WHERE i.supplier_id = s.supplier_id AND i.active)::int AS items,
      (SELECT count(*) FROM purchase_orders po WHERE po.supplier_id = s.supplier_id AND po.status NOT IN ('closed', 'cancelled'))::int AS open_pos
    FROM suppliers s ORDER BY s.active DESC, s.name`);
  const perf = new Map((await Plan.supplierPerformance({ query })).map((p) => [p.supplier_id, p]));
  page(req, res, 'Suppliers', '/purchasing/suppliers', html`
  <h1>Suppliers</h1>
  ${canBuy() ? html`<form method="post" action="/purchasing/suppliers" class="card form-row"><label>New supplier<input name="name" required></label><button class="btn">Add</button></form>` : ''}
  <table class="list"><tr><th>Supplier</th><th>Ordering email</th><th>Phone</th><th class="num">Lead time</th><th class="num">Items</th><th class="num">Open POs</th>
    <th class="num">On time</th>${seeCost() ? html`<th class="num">Bought</th>` : ''}</tr>
  ${rows.map((s) => { const p = perf.get(s.supplier_id); return html`<tr class="${s.active ? '' : 'muted'}"><td><a href="/purchasing/suppliers/${s.supplier_id}">${s.name}</a>${s.active ? '' : ' (inactive)'}</td>
    <td>${s.order_email || s.email || ''}</td><td>${s.phone || ''}</td><td class="num">${s.lead_time_days !== null ? `${s.lead_time_days} days` : ''}</td>
    <td class="num">${s.items}</td><td class="num">${s.open_pos}</td><td class="num">${p && p.on_time_pct !== null ? `${p.on_time_pct}%` : ''}</td>
    ${seeCost() ? html`<td class="num">${p ? money(p.total) : ''}</td>` : ''}</tr>`; })}
  </table>`);
});

router.post('/purchasing/suppliers', need('purchasing'), async (req, res) => {
  await act(res, '/purchasing/suppliers', async (db) => {
    const name = String(req.body.name || '').trim();
    if (!name) throw new P.PurchasingError('Enter the supplier\'s name.');
    const { rows: [s] } = await db.query('INSERT INTO suppliers (name, updated_by) VALUES ($1, $2) RETURNING supplier_id', [name.slice(0, 120), userName()]);
    return `/purchasing/suppliers/${s.supplier_id}`;
  });
});

router.get('/purchasing/suppliers/:id(\\d+)', seeAny, async (req, res) => {
  const id = Number(req.params.id);
  const { rows: [s] } = await query('SELECT * FROM suppliers WHERE supplier_id = $1', [id]);
  if (!s) return res.status(404).send(layout({ title: 'Not found', body: html`<h1>No such supplier</h1>` }));
  const L = await lists();
  const [{ rows: items }, { rows: docs }, { rows: prices }, [perf], { rows: pos }, { rows: colors }] = await Promise.all([
    query(`SELECT si.*, col.label AS color_label, g.gauge, p.name AS product_name FROM supplier_items si LEFT JOIN v_colors col USING (color_id)
      LEFT JOIN gauges g USING (gauge_id) LEFT JOIN products p USING (product_id) WHERE si.supplier_id = $1 ORDER BY si.active DESC, si.kind, si.description`, [id]),
    query('SELECT document_id, kind, filename, note, expires_on, uploaded_by, uploaded_at FROM supplier_documents WHERE supplier_id = $1 ORDER BY uploaded_at DESC', [id]),
    query(`SELECT p.*, si.description FROM supplier_prices p JOIN supplier_items si USING (supplier_item_id) WHERE si.supplier_id = $1 ORDER BY p.price_id DESC LIMIT 100`, [id]),
    Plan.supplierPerformance({ query }, id),
    query(`SELECT po_id, po_number, status, expected_on FROM purchase_orders WHERE supplier_id = $1 ORDER BY po_id DESC LIMIT 20`, [id]),
    query(`SELECT c.label, f.label AS finish, c.paint_system FROM v_colors c LEFT JOIN v_colors f ON false WHERE c.supplier_id = $1 AND c.active ORDER BY c.label`, [id]).catch(() => ({ rows: [] })),
  ]);
  const edit = canBuy();
  const f = (name, label, type = 'text', extra = '') => html`<label>${label}<input name="${name}" type="${type}" value="${s[name] ?? ''}" ${raw(extra)} ${edit ? '' : 'readonly'}></label>`;
  const itemForm = (i) => html`
  <form method="post" action="/purchasing/suppliers/${id}/items${i ? `/${i.supplier_item_id}` : ''}" class="form-row">
    <label>Kind<select name="kind">${optList(P.KIND_LABEL, i ? i.kind : 'coil')}</select></label>
    <label>Their code<input name="supplier_code" value="${i ? i.supplier_code || '' : ''}" size="10"></label>
    <label>Description<input name="description" value="${i ? i.description : ''}" required size="26"></label>
    <label>Their color name<input name="supplier_color_name" value="${i ? i.supplier_color_name || '' : ''}" size="12"></label>
    <label>Our color<select name="color_id">${opts(L.colors.filter((c) => c.supplier_id === id || !c.supplier_id), 'color_id', 'label', i && i.color_id, '—')}</select></label>
    <label>Gauge<select name="gauge_id">${opts(L.gauges, 'gauge_id', (g) => `${g.gauge} ga`, i && i.gauge_id, '—')}</select></label>
    <label>Width (in)<input name="width_in" value="${i && i.width_in ? num(i.width_in, 3) : ''}" size="6"></label>
    <label>Length (in)<input name="length_in" value="${i && i.length_in ? num(i.length_in, 3) : ''}" size="6"></label>
    <label>Substrate<input name="substrate" value="${i ? i.substrate || '' : ''}" size="10"></label>
    <label>Our item<select name="product_id">${opts(L.products, 'product_id', 'name', i && i.product_id, '—')}</select></label>
    <label>Unit<select name="uom">${optList(P.UOM_LABEL, i ? i.uom : 'lf')}</select></label>
    ${seeCost() ? html`<label>Price<input name="unit_cost" value="${i && i.unit_cost !== null ? num(i.unit_cost, 4) : ''}" size="8"></label>` : ''}
    <label>Min qty<input name="min_qty" value="${i && i.min_qty !== null ? num(i.min_qty, 3) : ''}" size="6"></label>
    <label>Lead days<input name="lead_time_days" value="${i && i.lead_time_days !== null ? i.lead_time_days : ''}" size="4"></label>
    ${i ? html`<label class="check"><input type="checkbox" name="active" value="1" ${i.active ? 'checked' : ''}> Active</label>` : html`<input type="hidden" name="active" value="1">`}
    <button class="btn">${i ? 'Save' : 'Add item'}</button>
  </form>`;
  page(req, res, s.name, '/purchasing/suppliers', html`
  <h1>${s.name}${s.active ? '' : ' (inactive)'}</h1>
  <p class="muted small">Supplier details are for HPCM staff only. They never show on quotes, the customer portal, cut sheets or labels.</p>
  <form method="post" action="/purchasing/suppliers/${id}" class="form-grid">
    ${f('name', 'Company name', 'text', 'required')}
    ${f('order_email', 'Ordering email (POs go here)', 'email')} ${f('email', 'General email', 'email')} ${f('phone', 'Phone', 'tel')}
    ${f('contact_name', 'Main contact')} ${f('contact_phone', 'Their phone', 'tel')} ${f('contact_email', 'Their email', 'email')}
    ${f('contact2_name', 'Second contact')} ${f('contact2_phone', 'Their phone', 'tel')} ${f('contact2_email', 'Their email', 'email')}
    ${f('reps', 'Sales reps')} ${f('account_number', 'Our account #')} ${f('payment_terms', 'Payment terms')}
    ${f('min_order', 'Minimum order')} ${f('lead_time_days', 'Usual lead time (days)', 'number', 'min="0"')} ${f('freight_terms', 'Freight')}
    <label>Billing address<textarea name="billing_address" rows="2" ${edit ? '' : 'readonly'}>${s.billing_address || ''}</textarea></label>
    <label>Ships from<textarea name="ship_from" rows="2" ${edit ? '' : 'readonly'}>${s.ship_from || ''}</textarea></label>
    <label>Notes (internal)<textarea name="notes" rows="3" ${edit ? '' : 'readonly'}>${s.notes || ''}</textarea></label>
    <label class="check"><input type="checkbox" name="active" value="1" ${s.active ? 'checked' : ''} ${edit ? '' : 'disabled'}> Active</label>
    ${edit ? html`<button class="btn primary">Save supplier</button>` : ''}
  </form>

  ${perf ? html`<h2>Performance</h2><div class="stats">
    <div class="card stat"><b>${perf.pos}</b><span>POs</span></div>
    <div class="card stat"><b>${perf.lead_days !== null ? `${perf.lead_days} d` : '—'}</b><span>average real lead time</span></div>
    <div class="card stat"><b>${perf.on_time_pct !== null ? `${perf.on_time_pct}%` : '—'}</b><span>on time</span></div>
    <div class="card stat"><b>${perf.damage_pct !== null ? `${perf.damage_pct}%` : '—'}</b><span>damaged</span></div>
    <div class="card stat"><b>${perf.discrepancy_pct !== null ? `${perf.discrepancy_pct}%` : '—'}</b><span>with a problem</span></div>
    ${seeCost() ? html`<div class="card stat"><b>${money(perf.total)}</b><span>bought</span></div>
    <div class="card stat"><b>${money(perf.freight)}</b><span>freight</span></div>
    <div class="card stat"><b>${perf.landed_per_lf !== null ? `${money(perf.landed_per_lf)}` : '—'}</b><span>average landed $/LF coil</span></div>` : ''}
  </div>` : ''}

  <h2>What they sell us</h2>
  <p class="muted small">Their codes, color names and descriptions, matched to our colors and items. A color belongs to one supplier and paint system,
    so a similar color from another supplier is a different item and is never swapped in by itself.</p>
  ${colors.length ? html`<p class="small">Their colors on our list: ${colors.map((c) => c.label).join(', ')}</p>` : ''}
  <table class="list small"><tr><th>Kind</th><th>Code</th><th>Description</th><th>Spec</th>${seeCost() ? html`<th class="num">Price</th>` : ''}<th></th></tr>
  ${items.map((i) => html`<tr class="${i.active ? '' : 'muted'}"><td>${P.KIND_LABEL[i.kind]}</td><td>${i.supplier_code || ''}</td>
    <td>${i.description}${i.supplier_color_name ? html`<div class="muted">their color: ${i.supplier_color_name}</div>` : ''}</td>
    <td>${[i.color_label, i.gauge ? `${i.gauge} ga` : null, i.width_in ? `${num(i.width_in, 3)}"` : null, i.length_in ? `× ${num(i.length_in, 3)}"` : null, i.substrate, i.product_name].filter(Boolean).join(' · ')}</td>
    ${seeCost() ? html`<td class="num">${i.unit_cost !== null ? html`${money(i.unit_cost)}/${P.UOM_LABEL[i.uom]}` : ''}</td>` : ''}
    <td>${edit ? html`<details><summary>Edit</summary>${itemForm(i)}</details>` : ''}</td></tr>`)}
  </table>
  ${edit ? html`<details class="card"><summary><b>Add an item</b></summary>${itemForm(null)}</details>` : ''}

  ${seeCost() && prices.length ? html`<h2>Price history</h2><table class="list small"><tr><th>When</th><th>Item</th><th class="num">Price</th><th>From</th><th>By</th></tr>
    ${prices.map((p) => html`<tr><td>${date(p.recorded_at)}</td><td>${p.description}</td><td class="num">${money(p.unit_cost)}/${P.UOM_LABEL[p.uom]}</td>
      <td>${p.source === 'po' ? html`<a href="/purchasing/orders/${p.po_id}">PO</a>` : 'typed in'}</td><td>${p.recorded_by}</td></tr>`)}</table>` : ''}

  <h2>Documents</h2>
  ${docs.length ? html`<ul>${docs.map((d) => html`<li><a href="/purchasing/supplier-docs/${d.document_id}" target="_blank">${d.filename}</a> · ${d.kind.replace('_', ' ')}
    ${d.expires_on ? html` · expires ${date(d.expires_on)}` : ''}${d.note ? ` · ${d.note}` : ''} <span class="muted small">${d.uploaded_by}, ${date(d.uploaded_at)}</span></li>`)}</ul>` : html`<p class="muted">None yet.</p>`}
  ${edit ? html`<p class="small">Add: <select data-upload-kind><option value="warranty">Warranty</option><option value="certification">Certification</option>
    <option value="price_sheet">Price sheet</option><option value="credit_application">Credit application</option><option value="other">Other</option></select>
    <input type="file" accept="image/*,application/pdf" data-upload="/purchasing/suppliers/${id}/docs"></p>` : ''}

  <h2>Recent purchase orders</h2>
  ${pos.length ? html`<table class="list">${pos.map((p) => html`<tr><td><a href="/purchasing/orders/${p.po_id}">${p.po_number}</a></td><td>${statusTag(p.status)}</td><td>${date(p.expected_on)}</td></tr>`)}</table>` : html`<p class="muted">None yet.</p>`}`);
});

router.post('/purchasing/suppliers/:id(\\d+)', need('purchasing'), async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body;
  const t = (k, n = 300) => (String(b[k] ?? '').trim().slice(0, n) || null);
  await act(res, `/purchasing/suppliers/${id}`, async (db) => {
    if (!t('name')) throw new P.PurchasingError('Enter the supplier\'s name.');
    const lead = t('lead_time_days') === null ? null : Number(b.lead_time_days);
    if (lead !== null && !(lead >= 0 && lead < 1000)) throw new P.PurchasingError('Lead time is in days.');
    await db.query(`UPDATE suppliers SET name = $2, order_email = $3, email = $4, phone = $5, contact_name = $6, contact_phone = $7, contact_email = $8,
        contact2_name = $9, contact2_phone = $10, contact2_email = $11, reps = $12, account_number = $13, payment_terms = $14, min_order = $15,
        lead_time_days = $16, freight_terms = $17, billing_address = $18, ship_from = $19, notes = $20, active = $21, updated_by = $22, updated_at = now()
      WHERE supplier_id = $1`,
    [id, t('name', 120), t('order_email'), t('email'), t('phone'), t('contact_name'), t('contact_phone'), t('contact_email'), t('contact2_name'),
      t('contact2_phone'), t('contact2_email'), t('reps', 500), t('account_number'), t('payment_terms'), t('min_order'), lead, t('freight_terms'),
      t('billing_address', 500), t('ship_from', 500), t('notes', 3000), b.active === '1', userName()]);
  }, 'Saved.');
});

async function saveItem(db, supplierId, itemId, b) {
  const n = (k) => (String(b[k] ?? '').trim() === '' ? null : Number(b[k]));
  const t = (k, len = 300) => (String(b[k] ?? '').trim().slice(0, len) || null);
  const kind = P.KIND_LABEL[b.kind] ? b.kind : 'other';
  if (!t('description')) throw new P.PurchasingError('Describe the item.');
  for (const k of ['width_in', 'length_in', 'unit_cost', 'min_qty', 'lead_time_days']) if (n(k) !== null && !(n(k) >= 0)) throw new P.PurchasingError('One of the numbers isn\'t right.');
  const colorId = n('color_id');
  if (colorId) {
    const { rows: [c] } = await db.query('SELECT supplier_id FROM colors WHERE color_id = $1', [colorId]);
    if (c && c.supplier_id && c.supplier_id !== supplierId) throw new P.PurchasingError('That color is another supplier\'s paint. Add their color to our color list first.');
  }
  const vals = [supplierId, kind, n('product_id'), colorId, n('gauge_id'), n('width_in'), n('length_in'), t('substrate', 60), t('supplier_code', 100),
    t('supplier_color_name', 100), t('description'), P.UOM_LABEL[b.uom] ? b.uom : 'ea', seeCost() ? n('unit_cost') : undefined, n('min_qty'), n('lead_time_days'), b.active === '1', userName()];
  if (itemId) {
    const { rows: [old] } = await db.query('SELECT unit_cost, uom FROM supplier_items WHERE supplier_item_id = $1 AND supplier_id = $2 FOR UPDATE', [itemId, supplierId]);
    if (!old) throw new P.PurchasingError('No such item.');
    const cost = vals[12] === undefined ? old.unit_cost : vals[12];
    await db.query(`UPDATE supplier_items SET kind = $1, product_id = $2, color_id = $3, gauge_id = $4, width_in = $5, length_in = $6, substrate = $7,
        supplier_code = $8, supplier_color_name = $9, description = $10, uom = $11, unit_cost = $12, min_qty = $13, lead_time_days = $14, active = $15,
        updated_by = $16, updated_at = now() WHERE supplier_item_id = $17`, [...vals.slice(1, 12), cost, ...vals.slice(13), itemId]);
    if (cost !== null && (Number(cost) !== Number(old.unit_cost) || vals[11] !== old.uom)) {
      await db.query("INSERT INTO supplier_prices (supplier_item_id, unit_cost, uom, source, recorded_by) VALUES ($1, $2, $3, 'manual', $4)", [itemId, cost, vals[11], userName()]);
    }
    return;
  }
  const { rows: [i] } = await db.query(`INSERT INTO supplier_items (supplier_id, kind, product_id, color_id, gauge_id, width_in, length_in, substrate, supplier_code,
      supplier_color_name, description, uom, unit_cost, min_qty, lead_time_days, active, updated_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING supplier_item_id, unit_cost, uom`, vals.map((v) => (v === undefined ? null : v)));
  if (i.unit_cost !== null) {
    await db.query("INSERT INTO supplier_prices (supplier_item_id, unit_cost, uom, source, recorded_by) VALUES ($1, $2, $3, 'manual', $4)", [i.supplier_item_id, i.unit_cost, i.uom, userName()]);
  }
}

router.post('/purchasing/suppliers/:id(\\d+)/items', need('purchasing'), async (req, res) => {
  const id = Number(req.params.id);
  await act(res, `/purchasing/suppliers/${id}`, (db) => saveItem(db, id, null, req.body), 'Item added.');
});
router.post('/purchasing/suppliers/:id(\\d+)/items/:iid(\\d+)', need('purchasing'), async (req, res) => {
  const id = Number(req.params.id);
  await act(res, `/purchasing/suppliers/${id}`, (db) => saveItem(db, id, Number(req.params.iid), req.body), 'Saved.');
});

router.post('/purchasing/suppliers/:id(\\d+)/docs', express.raw({ type: () => true, limit: FILE_MAX }), async (req, res) => {
  if (!canBuy()) return res.status(403).json({ error: 'Your account can\'t add supplier documents.' });
  const type = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!FILE_TYPES.includes(type)) return res.status(400).json({ error: 'Add a PDF or a photo.' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'The file is empty.' });
  let filename = 'document';
  try { filename = decodeURIComponent(req.get('x-filename') || '') || filename; } catch { /* keep */ }
  const kind = ['warranty', 'certification', 'price_sheet', 'credit_application', 'other'].includes(req.query.kind) ? req.query.kind : 'other';
  const { rows: [d] } = await query(`INSERT INTO supplier_documents (supplier_id, kind, filename, content_type, byte_size, data, uploaded_by)
    SELECT supplier_id, $2, $3, $4, $5, $6, $7 FROM suppliers WHERE supplier_id = $1 RETURNING document_id`,
  [Number(req.params.id), kind, filename.slice(0, 200), type, req.body.length, req.body, userName()]);
  if (!d) return res.status(404).json({ error: 'No such supplier.' });
  res.json({ ok: true, document_id: d.document_id });
});

router.get('/purchasing/supplier-docs/:did(\\d+)', seeAny, async (req, res) => {
  const { rows: [d] } = await query('SELECT * FROM supplier_documents WHERE document_id = $1', [Number(req.params.did)]);
  if (!d) return res.status(404).send('Not found');
  res.set('Content-Type', d.content_type);
  res.set('Content-Disposition', `inline; filename="${d.filename.replace(/"/g, '')}"`);
  res.send(d.data);
});

// ---- reorder -----------------------------------------------------------------------------
router.get('/purchasing/reorder', seeAny, async (req, res) => {
  const [coils, supplies] = await Promise.all([Plan.coilPlans({ query }), Plan.supplyPlans({ query })]);
  const { suppliers } = await lists();
  const admin = canAdmin();
  const settingForm = (x) => {
    const s = x.setting || {};
    return html`
    <form method="post" action="/purchasing/reorder/settings" class="form-row small">
      <input type="hidden" name="kind" value="${x.kind}">
      ${x.kind === 'coil' ? html`<input type="hidden" name="color_id" value="${x.color_id}"><input type="hidden" name="gauge_id" value="${x.gauge_id}">
        <input type="hidden" name="width_in" value="${x.width_in}">` : html`<input type="hidden" name="supply_id" value="${x.supply_id}">`}
      <label>Min<input name="min_qty" value="${s.min_qty ?? ''}" size="6"></label>
      <label>Max<input name="max_qty" value="${s.max_qty ?? ''}" size="6"></label>
      <label>Safety<input name="safety_qty" value="${s.safety_qty ?? ''}" size="6"></label>
      <label>Supplier<select name="preferred_supplier_id">${opts(suppliers.filter((v) => v.active), 'supplier_id', 'name', s.preferred_supplier_id ?? x.supplier_id, '—')}</select></label>
      <label>Lead days<input name="lead_time_days" value="${s.lead_time_days ?? ''}" size="4"></label>
      <label>Min buy<input name="order_min" value="${s.order_min ?? ''}" size="6"></label>
      <label>Buy in steps of<input name="order_increment" value="${s.order_increment ?? ''}" size="6"></label>
      <label>Usage over<select name="usage_days">${[30, 60, 90, 365].map((d) => html`<option value="${d}" ${Number(s.usage_days || x.usage_days) === d ? 'selected' : ''}>${d} days</option>`)}</select></label>
      <label>Leave out one order over<input name="ignore_order_over" value="${s.ignore_order_over ?? ''}" size="6"></label>
      <label>Season (Jan..Dec, 1 = normal)<input name="season" value="${s.season ? s.season.map(Number).join(' ') : ''}" placeholder="1 1 1.2 …" size="22"></label>
      <button class="btn small">Save</button>
    </form>`;
  };
  const table = (rows, unit) => html`<table class="list small">
    <tr><th>${canBuy() ? '' : ''}</th><th>Material</th><th class="num">On hand</th><th class="num">Promised</th><th class="num">Coming</th><th class="num">Short</th>
      <th class="num">Projected</th><th class="num">Use a day</th><th class="num">Days left</th><th class="num">Reorder at</th><th>Order by</th><th class="num">Suggest</th>
      ${seeCost() ? html`<th class="num">About</th>` : ''}<th></th></tr>
    ${rows.map((x) => html`<tr class="${x.below ? 'warn-row' : ''}">
      <td>${canBuy() && x.recommend > 0 && x.supplier_id ? html`<input type="checkbox" name="pick" value="${x.key}" form="draft-form" ${x.below ? 'checked' : ''}>` : ''}</td>
      <td>${x.label}${x.one_offs ? html`<div class="muted">${num(x.one_offs, 0)} ${unit} of one-off orders left out</div>` : ''}${x.quarantine ? html`<div class="muted">${num(x.quarantine, 0)} in quarantine</div>` : ''}</td>
      <td class="num">${num(x.on_hand, 0)}</td><td class="num">${num(x.reserved, 0)}</td><td class="num">${num(x.incoming, 0)}${x.next_arrival ? html`<div class="muted">${date(x.next_arrival)}</div>` : ''}</td>
      <td class="num">${x.short ? num(x.short, 0) : ''}</td><td class="num">${num(x.projected, 0)}</td><td class="num">${num(x.daily, 1)}</td>
      <td class="num">${x.days_left ?? ''}</td><td class="num">${num(x.reorder_point, 0)}</td><td>${x.order_by ? date(x.order_by) : ''}</td>
      <td class="num">${x.recommend ? num(x.recommend, 0) : ''}</td>${seeCost() ? html`<td class="num">${money(x.est_cost)}</td>` : ''}
      <td>${admin ? html`<details><summary>Settings</summary>${settingForm(x)}</details>` : ''}</td></tr>`)}
  </table>`;
  const sort = (a, b) => (b.below - a.below) || String(a.label).localeCompare(String(b.label));
  page(req, res, 'Reorder', '/purchasing/reorder', html`
  <h1>Reorder</h1>
  <p class="muted small">Projected = on hand − promised to orders + coming in (not yet promised) − still short. Each need counts once.
    Usage is what production used over the chosen days (one-off big orders can be left out), times the month's season factor.
    Reorder at = use a day × lead time + safety, at least the minimum. The suggestion fills up to the maximum, at least the minimum buy, rounded up to the buying step.
    Suggestions are only suggestions: ticked ones become draft POs you check and submit.</p>
  ${canBuy() ? html`<form method="post" action="/purchasing/reorder/draft" id="draft-form"><button class="btn primary">Make draft POs for the ticked ones</button></form>` : ''}
  <h2>Coil</h2>${table(coils.sort(sort), 'LF')}
  <h2>Supplies</h2>${table(supplies.sort(sort), 'each')}`);
});

router.post('/purchasing/reorder/settings', need('purchasing_admin'), async (req, res) => {
  const b = req.body;
  const n = (k) => (String(b[k] ?? '').trim() === '' ? null : Number(b[k]));
  await act(res, '/purchasing/reorder', async (db) => {
    for (const k of ['min_qty', 'max_qty', 'safety_qty', 'lead_time_days', 'order_min', 'order_increment', 'ignore_order_over']) {
      if (n(k) !== null && !(n(k) >= 0)) throw new P.PurchasingError('One of the numbers isn\'t right.');
    }
    let season = null;
    if (String(b.season || '').trim()) {
      season = String(b.season).trim().split(/[\s,]+/).map(Number);
      if (season.length !== 12 || season.some((v) => !(v >= 0 && v <= 5))) throw new P.PurchasingError('Season needs 12 numbers, January to December (1 = a normal month).');
    }
    const days = [30, 60, 90, 365].includes(Number(b.usage_days)) ? Number(b.usage_days) : 90;
    const vals = [n('min_qty'), n('max_qty'), n('safety_qty'), n('preferred_supplier_id'), n('lead_time_days'), n('order_min'), n('order_increment'), days, n('ignore_order_over'), season, userName()];
    const set = `min_qty = $1, max_qty = $2, safety_qty = $3, preferred_supplier_id = $4, lead_time_days = $5, order_min = $6, order_increment = $7,
      usage_days = $8, ignore_order_over = $9, season = $10, updated_by = $11, updated_at = now(), active = true`;
    if (b.kind === 'supply') {
      const { rowCount } = await db.query(`UPDATE reorder_settings SET ${set} WHERE kind = 'supply' AND supply_id = $12`, [...vals, n('supply_id')]);
      if (!rowCount) {
        await db.query(`INSERT INTO reorder_settings (kind, supply_id, min_qty, max_qty, safety_qty, preferred_supplier_id, lead_time_days, order_min, order_increment,
          usage_days, ignore_order_over, season, updated_by) VALUES ('supply', $12, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [...vals, n('supply_id')]);
      }
    } else {
      const key = [n('color_id'), n('gauge_id'), n('width_in')];
      const { rowCount } = await db.query(`UPDATE reorder_settings SET ${set} WHERE kind = 'coil' AND color_id = $12 AND gauge_id = $13 AND round(width_in, 3) = round($14::numeric, 3)`, [...vals, ...key]);
      if (!rowCount) {
        await db.query(`INSERT INTO reorder_settings (kind, color_id, gauge_id, width_in, min_qty, max_qty, safety_qty, preferred_supplier_id, lead_time_days, order_min,
          order_increment, usage_days, ignore_order_over, season, updated_by) VALUES ('coil', $12, $13, $14, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [...vals, ...key]);
      }
    }
  }, 'Saved.');
});

// Ticked suggestions -> one draft PO per supplier. Drafts only: someone checks, submits and sends.
async function draftsFrom(db, keys, who) {
  const [coils, supplies] = await Promise.all([Plan.coilPlans(db), Plan.supplyPlans(db)]);
  const picked = [...coils, ...supplies].filter((x) => keys.includes(x.key) && x.recommend > 0 && x.supplier_id);
  const bySupplier = new Map();
  for (const x of picked) {
    if (!bySupplier.has(x.supplier_id)) bySupplier.set(x.supplier_id, []);
    bySupplier.get(x.supplier_id).push(x);
  }
  const made = [];
  for (const [supplierId, xs] of bySupplier) {
    const { rows: [s] } = await db.query('SELECT lead_time_days FROM suppliers WHERE supplier_id = $1', [supplierId]);
    const lead = Math.max(...xs.map((x) => x.lead || 0), (s && s.lead_time_days) || 0);
    const expected = new Date(Date.now() + lead * 86400000).toISOString().slice(0, 10);
    const po = await P.create(db, {
      supplierId, who, expectedOn: expected,
      lines: xs.map((x) => (x.kind === 'coil'
        ? { kind: 'coil', supplier_item_id: x.supplier_item_id, color_id: x.color_id, gauge_id: x.gauge_id, width_in: x.width_in, qty: x.recommend, uom: 'lf', est_lf: x.recommend, unit_cost: x.unit_cost, note: 'From reorder suggestion' }
        : { kind: 'supply', supplier_item_id: x.supplier_item_id, product_id: x.product_id, color_id: x.color_id, qty: x.recommend, uom: x.uom, unit_cost: x.unit_cost, note: 'From reorder suggestion' })),
    });
    await P.event(db, po.po_id, 'from_reorder', `${xs.length} suggested line${xs.length === 1 ? '' : 's'}`, who);
    made.push(po);
  }
  return made;
}

router.post('/purchasing/reorder/draft', need('purchasing'), async (req, res) => {
  const keys = [].concat(req.body.pick || []).map(String);
  await act(res, '/purchasing/orders?status=draft', async (db) => {
    if (!keys.length) throw new P.PurchasingError('Tick what to order first.');
    const made = await draftsFrom(db, keys, userName());
    if (!made.length) throw new P.PurchasingError('Nothing ticked has a suggested amount and a supplier.');
    return made;
  }, (made) => `Made ${made.map((p) => p.po_number).join(', ')} as draft${made.length === 1 ? '' : 's'}. Check, submit and send each one.`);
});

// ---- settings ----------------------------------------------------------------------------
router.get('/purchasing/settings', seeAny, async (req, res) => {
  const st = await P.settings({ query });
  const { rows: locations } = await query('SELECT * FROM stock_locations ORDER BY code');
  const admin = canAdmin();
  page(req, res, 'Purchasing settings', '/purchasing/settings', html`
  <h1>Purchasing settings</h1>
  <form method="post" action="/purchasing/settings" class="form-grid">
    <label>POs over this total need purchase approval ($, blank = never)<input name="po_approval_over" value="${st.approvalOver ?? ''}" inputmode="decimal" ${admin ? '' : 'readonly'}></label>
    <label>Ship to (printed on POs)<textarea name="po_ship_to" rows="3" ${admin ? '' : 'readonly'}>${st.shipTo}</textarea></label>
    <label>Usage window for reorder suggestions<select name="purchasing_usage_days" ${admin ? '' : 'disabled'}>${[30, 60, 90, 365].map((d) => html`<option value="${d}" ${st.usageDays === d ? 'selected' : ''}>${d} days</option>`)}</select></label>
    <label>Slow-moving after (days not used)<input name="slow_moving_days" value="${st.slowDays}" inputmode="numeric" ${admin ? '' : 'readonly'}></label>
    <label>Dead stock after (days not used)<input name="dead_stock_days" value="${st.deadDays}" inputmode="numeric" ${admin ? '' : 'readonly'}></label>
    ${admin ? html`<button class="btn primary">Save</button>` : html`<p class="muted">Changing these needs the "Set purchasing rules" permission.</p>`}
  </form>
  <h2>Who can do what</h2>
  <ul class="small">
    <li><b>Purchasing</b>: write POs, edit suppliers and their prices, send POs. Managers have it.</li>
    <li><b>Purchase approval</b>: approve POs over the amount above, release or reject quarantine. Managers have it.</li>
    <li><b>Receiving</b>: receive against POs. Managers and Production have it.</li>
    <li><b>Purchasing rules</b>: these settings, reorder settings. Admins only unless given.</li>
    <li>Costs show to people with Purchasing, Purchase approval or See costs. Admins can do everything. Change people on the <a href="/admin/users">Users</a> page.</li>
  </ul>
  <h2>Storage locations</h2>
  <p class="small">Receiving matches a typed location to these codes: ${locations.map((l) => l.code).join(', ') || 'none yet'}. Anything else is written on the coil's notes.</p>
  <h2>QuickBooks</h2>
  <p class="small">Purchasing doesn't send anything to QuickBooks: no bills, purchase orders, expenses or payments. Keep entering supplier bills in QuickBooks as you do now.
    The purchase orders have a place for a QuickBooks link, so this can be turned on later once we agree how items and accounts map.</p>`);
});

router.post('/purchasing/settings', need('purchasing_admin'), async (req, res) => {
  const b = req.body;
  await act(res, '/purchasing/settings', async (db) => {
    const over = String(b.po_approval_over ?? '').trim();
    if (over !== '' && !(Number(over) >= 0)) throw new P.PurchasingError('The approval amount is a dollar amount.');
    const set = async (k, v) => db.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, String(v)]);
    await set('po_approval_over', over === '' ? '' : Number(over));
    await set('po_ship_to', String(b.po_ship_to || '').trim().slice(0, 500));
    await set('purchasing_usage_days', [30, 60, 90, 365].includes(Number(b.purchasing_usage_days)) ? Number(b.purchasing_usage_days) : 90);
    await set('slow_moving_days', Math.max(1, Number(b.slow_moving_days) || 90));
    await set('dead_stock_days', Math.max(1, Number(b.dead_stock_days) || 365));
  }, 'Saved.');
});

module.exports = router;
module.exports.draftsFrom = draftsFrom;
module.exports.receiptRows = receiptRows;
