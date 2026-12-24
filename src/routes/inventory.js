// Coil inventory (one row per coil tag, tracked by linear feet) and finished stock
// (panels and trim already cut, by product, color and length).
const { query, tx } = require('../db');
const { html, layout, money, num, date, printButton, printedLine } = require('../html');
const { feetInches } = require('../length');
const { footage, reverseRun, runError } = require('../production');
const Reservations = require('../reservations');
const { can, need, userName, currentUser } = require('../auth');

const router = require('../async-router')();

const COIL_STATUS = {
  in_stock: 'In stock', on_machine: 'On machine', received: 'Received',
  depleted: 'Used up', scrapped: 'Scrapped', returned: 'Returned',
};
const TXN_LABEL = {
  receive: 'Received', production: 'Run', scrap: 'Scrap', reweigh_adjust: 'Footage corrected',
  return_to_vendor: 'Returned to supplier', run_reversal: 'Run taken back',
};
const ON_HAND = "status IN ('received','in_stock','on_machine')";

const back = (res, path, error) =>
  res.redirect(`${path}${error ? `${path.includes('?') ? '&' : '?'}error=${encodeURIComponent(error)}` : ''}`);
const alert = (req) => (req.query.error ? html`<div class="alert">${req.query.error}</div>` : '');
const lf = (n) => (n === null || n === undefined ? '' : `${num(n, 1)} LF`);

async function colorOptions(selected) {
  const { rows } = await query(`
    SELECT color_id, name, finish, finish_label, supplier_name FROM v_colors
    WHERE active OR color_id = $1 ORDER BY supplier_name NULLS FIRST, name, finish_sort`, [selected || null]);
  const groups = new Map();
  for (const c of rows) {
    const k = c.supplier_name || 'No supplier';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  return html`<option value="">Pick a color…</option>${[...groups].map(([sup, list]) => html`
    <optgroup label="${sup}">${list.map((c) => html`<option value="${c.color_id}" ${c.color_id === Number(selected) ? 'selected' : ''}>${c.name}${c.finish !== 'smooth' ? ` (${c.finish_label})` : ''}</option>`)}</optgroup>`)}`;
}

// ---------------------------------------------------------------------------
// Coils
// ---------------------------------------------------------------------------
// ---- Coil reservations (Tyler 2026-12-22): shortages, coil on the way, waste allowance ----
const SUBSTRATES = html`<datalist id="substrates"><option value="Galvalume"><option value="Galvanized"><option value="Aluminum"><option value="Copper"></datalist>`;
const CATEGORY_LABEL = { panel: 'Panels', trim: 'Trim', custom_trim: 'Custom trim', downspout: 'Gutter supplies', flat_sheet: 'Flat sheets' };

function shortageTable(rows) {
  if (!rows.length) return '';
  return html`<h2 id="short">Short for orders</h2>
    <p class="muted small">Order lines that need more coil than is free on hand or on the way. Receive a coil, add coil on the way, or reserve by hand on the order.</p>
    <table class="list">
      <thead><tr><th>Order</th><th>Need by</th><th>Line</th><th>Coil</th><th class="num">Needs</th><th class="num">Short</th></tr></thead>
      <tbody>${rows.map((r) => html`<tr><td><a href="/orders/${r.order_id}#coil-reserved">${r.order_number}</a></td><td>${date(r.need_by)}</td>
        <td>${r.line_no}. ${r.product_name}</td><td>${r.color_label}, ${r.gauge} ga, ${num(r.width_in, 3)}"${r.substrate ? `, ${r.substrate}` : ''}</td>
        <td class="num">${lf(r.need_lf)}</td><td class="num"><strong class="warn-text">${lf(r.short_lf)}</strong></td></tr>`)}</tbody>
    </table>`;
}

function incomingSection(rows, gauges, colorOpts) {
  return html`<h2 id="incoming">Coil on the way</h2>
    ${rows.length ? html`<table class="list">
      <thead><tr><th>Color</th><th>Gauge</th><th class="num">Width</th><th class="num">Feet</th><th class="num">Reserved</th><th>Due</th><th>PO</th><th>For</th>${can('inventory') ? html`<th></th>` : ''}</tr></thead>
      <tbody>${rows.map((i) => html`<tr><td>${i.color_label}${i.substrate ? html` <span class="muted small">${i.substrate}</span>` : ''}</td><td>${i.gauge}</td>
        <td class="num">${num(i.width_in, 3)}"</td><td class="num">${lf(i.lf)}</td><td class="num">${Number(i.reserved_lf) ? lf(i.reserved_lf) : ''}</td>
        <td>${i.expected_on ? date(i.expected_on) : html`<span class="muted">not set</span>`}</td><td>${i.supplier_po || ''}</td><td>${i.for_orders || ''}</td>
        ${can('inventory') && i.po_line_id ? html`<td class="num small"><a href="/purchasing/orders/${i.po_id}/receive">Receive on the PO</a></td>`
    : can('inventory') ? html`<td class="num">
          <form method="post" action="/coils/incoming/${i.incoming_id}/receive" class="inline">
            <input name="coil_tag" placeholder="Coil tag" required size="8"> <input name="lf" type="number" step="0.1" min="1" placeholder="${num(i.lf, 0)} LF" style="width:6rem">
            <button class="btn small primary">Received</button></form>
          <form method="post" action="/coils/incoming/${i.incoming_id}/cancel" class="inline" onsubmit="return confirm('Cancel this coil on the way? Orders reserved on it go back to short.')">
            <button class="btn small">Cancel</button></form></td>` : ''}</tr>`)}</tbody>
    </table>` : html`<p class="muted">Nothing on the way. Add coil you've ordered so orders can reserve it.</p>`}
    ${can('inventory') ? html`<details class="card">
      <summary><strong>Add coil on the way</strong></summary>
      <form method="post" action="/coils/incoming" class="form-grid" style="margin-top:.8rem">
        <label class="span2">Color *<select name="color_id" required>${colorOpts}</select></label>
        <label>Gauge *<select name="gauge_id" required>${gauges.map((g) => html`<option value="${g.gauge_id}" ${g.gauge === 26 ? 'selected' : ''}>${g.gauge} ga</option>`)}</select></label>
        <label>Width (in) *<input name="width_in" type="number" step="0.001" min="1" required></label>
        <label>Linear feet *<input name="lf" type="number" step="0.1" min="1" required></label>
        <label>Expected<input name="expected_on" type="date"></label>
        <label>Supplier PO #<input name="supplier_po"></label>
        <label>Base metal (optional)<input name="substrate" list="substrates"></label>
        <label class="span2">Note<input name="note"></label>
        <div class="span2 actions"><button class="btn primary">Add</button></div>
      </form></details>` : ''}
    ${SUBSTRATES}`;
}

function wasteCard(rows) {
  return html`<details class="card" id="waste">
    <summary><strong>Waste allowance</strong> <span class="muted small">${rows.map((r) => `${CATEGORY_LABEL[r.category] || r.category} ${num(r.pct, 1)}%`).join(' · ')}</span></summary>
    <p class="muted small">Extra footage each order reserves on top of what its pieces take, for setup and offcuts.</p>
    ${can('inventory') ? html`<form method="post" action="/coils/waste" class="form-row">
      ${rows.map((r) => html`<label>${CATEGORY_LABEL[r.category] || r.category} (%)<input name="pct_${r.category}" type="number" step="0.5" min="0" max="50" value="${num(r.pct, 1)}" style="width:5rem"></label>`)}
      <button class="btn">Save</button></form>` : ''}
  </details>`;
}

async function reservedFor(coilId) {
  const { rows } = await query(`
    SELECT r.*, o.order_number, o.need_by, oi.line_no, p.name AS product_name
    FROM coil_reservations r JOIN orders o USING (order_id)
    LEFT JOIN order_items oi USING (order_item_id) LEFT JOIN products p ON p.product_id = oi.product_id
    WHERE r.coil_id = $1 AND r.status = 'active' ORDER BY o.need_by NULLS LAST, r.reservation_id`, [coilId]);
  if (!rows.length) return '';
  return html`<h2>Reserved for</h2>
    <table class="list"><thead><tr><th>Order</th><th>Need by</th><th>Line</th><th class="num">Reserved</th><th>How</th></tr></thead>
    <tbody>${rows.map((r) => html`<tr><td><a href="/orders/${r.order_id}#coil-reserved">${r.order_number}</a></td><td>${date(r.need_by)}</td>
      <td>${r.line_no ? `${r.line_no}. ${r.product_name}` : ''}</td><td class="num">${lf(r.lf - r.consumed_lf)}</td>
      <td>${r.source === 'manual' ? html`By hand (${r.created_by}): ${r.reason}` : 'By the CRM'}</td></tr>`)}</tbody></table>`;
}

const resMsg = (err) => (err instanceof Reservations.ReservationError || err.code === 'P0001' ? err.message
  : err.code === '23505' ? 'That coil tag is already in the system.' : null);

router.post('/coils/incoming', need('inventory'), async (req, res) => {
  const b = req.body;
  if (!Number(b.color_id) || !Number(b.gauge_id) || !(Number(b.width_in) > 0) || !(Number(b.lf) > 0)) {
    return back(res, '/coils#incoming', 'Color, gauge, width and linear feet are required.');
  }
  await tx((db) => Reservations.addIncoming(db, {
    color_id: Number(b.color_id), gauge_id: Number(b.gauge_id), width_in: Number(b.width_in), lf: Number(b.lf),
    expected_on: b.expected_on || null, supplier_po: (b.supplier_po || '').trim() || null,
    substrate: (b.substrate || '').trim() || null, note: (b.note || '').trim() || null,
  }, userName()));
  res.redirect('/coils#incoming');
});

router.post('/coils/incoming/:id(\\d+)/receive', need('inventory'), async (req, res) => {
  try {
    const coilId = await tx((db) => Reservations.receiveIncoming(db, Number(req.params.id),
      { tag: req.body.coil_tag, lf: Number(req.body.lf) || null, who: userName() }));
    res.redirect(`/coils/${coilId}`);
  } catch (err) {
    const msg = resMsg(err);
    if (!msg) throw err;
    back(res, '/coils#incoming', msg);
  }
});

router.post('/coils/incoming/:id(\\d+)/cancel', need('inventory'), async (req, res) => {
  try {
    await tx((db) => Reservations.cancelIncoming(db, Number(req.params.id), userName(), (req.body.reason || '').trim()));
    res.redirect('/coils#incoming');
  } catch (err) {
    const msg = resMsg(err);
    if (!msg) throw err;
    back(res, '/coils#incoming', msg);
  }
});

router.post('/coils/waste', need('inventory'), async (req, res) => {
  const who = userName();
  await tx(async (db) => {
    const { rows } = await db.query('SELECT category, pct FROM coil_waste_allowances FOR UPDATE');
    let changed = false;
    for (const r of rows) {
      const v = Number(req.body[`pct_${r.category}`]);
      if (!(v >= 0 && v <= 50) || Math.abs(v - Number(r.pct)) < 0.001) continue;
      await db.query('UPDATE coil_waste_allowances SET pct = $2, updated_by = $3, updated_at = now() WHERE category = $1', [r.category, v, who]);
      await db.query(`INSERT INTO coil_reservation_events (action, reason, performed_by) VALUES ('waste_setting', $1, $2)`,
        [`${CATEGORY_LABEL[r.category] || r.category}: ${num(r.pct, 1)}% to ${num(v, 1)}%`, who]);
      changed = true;
    }
    // Orders in production reserve the new amount.
    if (changed) {
      const { rows: os } = await db.query("SELECT order_id FROM orders WHERE status IN ('confirmed', 'in_production') ORDER BY order_id");
      for (const o of os) await Reservations.sync(db, o.order_id, who, 'Waste allowance changed');
    }
  });
  res.redirect('/coils#waste');
});

router.get('/coils', async (req, res) => {
  const all = req.query.show === 'all';
  const { rows: coils } = await query(`
    SELECT c.*, a.reserved_lf, a.available_lf FROM v_coils c LEFT JOIN v_coil_availability a USING (coil_id)
    ${all ? '' : `WHERE ${ON_HAND}`}
    ORDER BY ${all ? 'received_on DESC, coil_id DESC' : 'color_label, gauge, width_in, received_on'}`);
  // On hand, reserved, available and on the way, by color, gauge and width (Tyler 2026-12-22).
  const { rows: summary } = await query(`
    WITH here AS (
      SELECT c.color_id, c.color_label, c.gauge_id, c.gauge, c.width_in, count(*) AS coils, sum(c.current_lf) AS lf,
             sum(a.reserved_lf) AS reserved, sum(a.available_lf) AS available
      FROM v_coils c JOIN v_coil_availability a USING (coil_id) GROUP BY 1, 2, 3, 4, 5),
    coming AS (
      SELECT i.color_id, col.label AS color_label, i.gauge_id, g.gauge, i.width_in, sum(i.lf) AS lf, sum(a.reserved_lf) AS reserved,
             min(i.expected_on) AS first_due
      FROM coil_incoming i JOIN v_incoming_availability a USING (incoming_id) JOIN v_colors col ON col.color_id = i.color_id
      JOIN gauges g ON g.gauge_id = i.gauge_id GROUP BY 1, 2, 3, 4, 5)
    SELECT COALESCE(h.color_label, w.color_label) AS color_label, COALESCE(h.gauge, w.gauge) AS gauge,
           COALESCE(h.width_in, w.width_in) AS width_in, COALESCE(h.coils, 0) AS coils, COALESCE(h.lf, 0) AS lf,
           COALESCE(h.reserved, 0) AS reserved, COALESCE(h.available, 0) AS available,
           w.lf AS coming_lf, w.reserved AS coming_reserved, w.first_due
    FROM here h FULL JOIN coming w ON w.color_id = h.color_id AND w.gauge_id = h.gauge_id AND w.width_in = h.width_in
    ORDER BY 1, 2, 3`);
  const { rows: gauges } = await query('SELECT gauge_id, gauge FROM gauges ORDER BY gauge');
  const { rows: incoming } = await query(`
    SELECT i.*, col.label AS color_label, g.gauge, a.reserved_lf, a.available_lf,
           (SELECT string_agg(DISTINCT o.order_number, ', ') FROM coil_reservations r JOIN orders o USING (order_id)
             WHERE r.incoming_id = i.incoming_id AND r.status = 'active') AS for_orders,
           (SELECT l.po_id FROM purchase_order_lines l WHERE l.po_line_id = i.po_line_id) AS po_id
    FROM coil_incoming i JOIN v_incoming_availability a USING (incoming_id) JOIN v_colors col ON col.color_id = i.color_id
    JOIN gauges g ON g.gauge_id = i.gauge_id ORDER BY i.expected_on NULLS LAST, i.incoming_id`);
  const { rows: shortages } = await query(`
    SELECT n.*, o.order_number, o.need_by, oi.line_no, p.name AS product_name, col.label AS color_label, g.gauge
    FROM coil_line_needs n JOIN orders o USING (order_id) JOIN order_items oi USING (order_item_id) JOIN products p USING (product_id)
    LEFT JOIN v_colors col ON col.color_id = n.color_id LEFT JOIN gauges g ON g.gauge_id = n.gauge_id
    WHERE n.status = 'short' AND o.status IN ('confirmed', 'in_production')
    ORDER BY o.need_by NULLS LAST, o.order_id, oi.line_no`);
  const { rows: waste } = await query(`SELECT category, pct FROM coil_waste_allowances ORDER BY array_position(
    ARRAY['panel','trim','custom_trim','downspout','flat_sheet'], category), category`);
  res.send(layout({
    title: 'Coils', active: '/coils',
    body: html`
    <div class="page-head"><h1>Coils</h1><div class="actions">${printButton('/count-sheets/coils')}<a class="btn" href="/labels/coils">Print coil labels</a></div></div>
    ${printedLine(all ? 'All coils' : 'Coils on hand')}
    ${alert(req)}
    ${can('inventory') ? html`<details class="card" ${coils.length ? '' : 'open'}>
      <summary><strong>Receive a coil</strong></summary>
      <form method="post" action="/coils" class="form-grid" style="margin-top:.8rem">
        <label>Coil tag *<input name="coil_tag" required></label>
        <label class="span2">Color * (the color sets the supplier)<select name="color_id" required>${await colorOptions()}</select></label>
        <label>Gauge *<select name="gauge_id" required>${gauges.map((g) =>
          html`<option value="${g.gauge_id}" ${g.gauge === 26 ? 'selected' : ''}>${g.gauge} ga</option>`)}</select></label>
        <label>Width (in) *<input name="width_in" type="number" step="0.001" min="1" required></label>
        <label>Linear feet *<input name="initial_lf" type="number" step="0.1" min="1" required></label>
        ${can('costs') ? html`<label>Cost per LF<input name="cost_per_lf" type="number" step="0.0001" min="0"></label>` : ''}
        <label>Weight on tag (lb, optional)<input name="initial_weight_lb" type="number" step="0.1" min="0"></label>
        <label>Received on<input name="received_on" type="date"></label>
        <label>Supplier PO #<input name="supplier_po"></label>
        <label>Heat / lot #<input name="heat_number"></label>
        <label>Base metal (optional)<input name="substrate" list="substrates" placeholder="Galvalume"></label>
        <label class="span2">Notes<input name="notes"></label>
        <div class="span2 actions"><button class="btn primary">Add coil</button></div>
      </form>
    </details>` : ''}

    ${summary.length ? html`
    <h2>On hand by color</h2>
    <p class="muted small">Reserved = footage promised to orders and not cut yet. Available = on hand less reserved.</p>
    <table class="list">
      <thead><tr><th>Color</th><th>Gauge</th><th class="num">Width</th><th class="num">Coils</th>
        <th class="num">On hand</th><th class="num">Reserved</th><th class="num">Available</th><th class="num">On the way</th></tr></thead>
      <tbody>${summary.map((s) => html`<tr><td>${s.color_label}</td><td>${s.gauge}</td>
        <td class="num">${num(s.width_in, 3)}"</td><td class="num">${s.coils}</td>
        <td class="num">${lf(s.lf)}</td><td class="num">${Number(s.reserved) ? lf(s.reserved) : ''}</td>
        <td class="num"><strong>${lf(s.available)}</strong></td>
        <td class="num">${s.coming_lf ? html`${lf(s.coming_lf)}${s.first_due ? html` <span class="muted small">due ${date(s.first_due)}</span>` : ''}` : ''}</td></tr>`)}</tbody>
    </table>` : ''}
    ${shortageTable(shortages)}
    ${incomingSection(incoming, gauges, await colorOptions())}
    ${wasteCard(waste)}

    <div class="page-head" style="margin-top:1.6rem">
      <h2 style="margin:0">${all ? 'All coils' : 'Coils on hand'}</h2>
      <a href="${all ? '/coils' : '/coils?show=all'}">${all ? 'Show only coils on hand' : 'Show used-up and returned coils too'}</a>
    </div>
    <table class="list">
      <thead><tr><th>Tag</th><th>Color</th><th>Gauge</th><th class="num">Width</th>
        <th class="num">Feet left</th><th class="num">Reserved</th><th class="num">Available</th><th>Received</th><th>Status</th></tr></thead>
      <tbody>${coils.length ? coils.map((c) => html`
        <tr><td><a href="/coils/${c.coil_id}">${c.coil_tag}</a></td><td>${c.color_label}${c.substrate ? html` <span class="muted small">${c.substrate}</span>` : ''}</td><td>${c.gauge}</td>
        <td class="num">${num(c.width_in, 3)}"</td>
        <td class="num">${lf(c.current_lf)} <span class="muted small">of ${num(c.initial_lf, 0)}</span></td>
        <td class="num">${Number(c.reserved_lf) ? lf(c.reserved_lf) : ''}</td>
        <td class="num">${c.available_lf === null || c.available_lf === undefined ? '' : lf(c.available_lf)}</td>
        <td>${date(c.received_on)}</td><td>${COIL_STATUS[c.status]}</td></tr>`)
      : html`<tr><td colspan="9" class="empty">No coils yet.</td></tr>`}</tbody>
    </table>`,
  }));
});

router.post('/coils', need('inventory'), async (req, res) => {
  const b = req.body;
  const tag = (b.coil_tag || '').trim();
  const feet = Number(b.initial_lf);
  const width = Number(b.width_in);
  if (!tag || !(feet > 0) || !(width > 0) || !Number(b.color_id)) {
    return back(res, '/coils', 'Coil tag, color, width and linear feet are required.');
  }
  const optional = (v) => (v === '' || v === undefined ? null : Number(v));
  try {
    const c = await tx(async (db) => {
      const { rows: [row] } = await db.query(`
        INSERT INTO coils (coil_tag, color_id, gauge_id, width_in, initial_lf, current_lf,
                           cost_per_lf, initial_weight_lb, received_on, supplier_po, heat_number, notes, substrate)
        VALUES ($1, $2, $3, $4, $5, $5, $6, $11, COALESCE($7::date, current_date), $8, $9, $10, $12)
        RETURNING coil_id`,
      [tag, Number(b.color_id), Number(b.gauge_id), width, feet, can('costs') ? optional(b.cost_per_lf) : null,
        b.received_on || null, (b.supplier_po || '').trim() || null, (b.heat_number || '').trim() || null,
        (b.notes || '').trim() || null, optional(b.initial_weight_lb), (b.substrate || '').trim() || null]);
      // Orders short on this color reserve from it (Tyler 2026-12-22).
      await Reservations.fillShortages(db, Number(b.color_id), userName(), `Coil ${tag} received`);
      return row;
    });
    res.redirect(`/coils/${c.coil_id}`);
  } catch (err) {
    back(res, '/coils', err.code === '23505' ? `Coil tag ${tag} is already in the system.` : err.message);
  }
});

router.get('/coils/:id(\\d+)', async (req, res) => {
  const { rows: [c] } = await query('SELECT * FROM v_coils WHERE coil_id = $1', [req.params.id]);
  if (!c) return res.status(404).send('Coil not found');
  c.avail = (await query('SELECT * FROM v_coil_availability WHERE coil_id = $1', [c.coil_id])).rows[0];
  const { rows: history } = await query(`
    SELECT t.*, r.pieces, fn_format_length(r.length_in) AS length_display,
           o.order_id, o.order_number, oi.line_no, p.name AS product_name,
           fp.name AS stock_product
    FROM coil_transactions t
    LEFT JOIN production_runs r USING (production_run_id)
    LEFT JOIN order_items oi ON oi.order_item_id = r.order_item_id
    LEFT JOIN orders o ON o.order_id = oi.order_id
    LEFT JOIN products p ON p.product_id = oi.product_id
    LEFT JOIN finished_goods fg ON fg.finished_good_id = r.finished_good_id
    LEFT JOIN products fp ON fp.product_id = fg.product_id
    WHERE t.coil_id = $1 ORDER BY t.occurred_at, t.coil_txn_id`, [c.coil_id]);
  const onHand = ['received', 'in_stock', 'on_machine'].includes(c.status);
  const what = (t) => {
    if (t.order_id) {
      return html`<a href="/orders/${t.order_id}">${t.order_number}</a> line ${t.line_no}: ${t.pieces} × ${t.length_display} ${t.product_name}`;
    }
    if (t.stock_product) return html`To stock: ${t.pieces} × ${t.length_display} ${t.stock_product}`;
    return t.note || '';
  };
  res.send(layout({
    title: `Coil ${c.coil_tag}`, active: '/coils',
    body: html`
    <div class="page-head"><h1>Coil ${c.coil_tag} <span class="badge">${COIL_STATUS[c.status]}</span></h1>
      <div class="actions"><a class="btn" href="/labels/coils?id=${c.coil_id}">Print label</a> <a href="/coils">All coils</a></div></div>
    ${alert(req)}
    <div class="card"><dl class="details">
      <dt>Color</dt><dd>${c.color_label}</dd>
      <dt>Supplier</dt><dd>${c.supplier_name}</dd>
      <dt>Gauge / width</dt><dd>${c.gauge} ga, ${num(c.width_in, 3)}" wide${c.substrate ? `, ${c.substrate}` : ''}</dd>
      <dt>Feet left</dt><dd><strong>${lf(c.current_lf)}</strong> of ${lf(c.initial_lf)}</dd>
      ${c.avail ? html`<dt>Reserved</dt><dd>${lf(c.avail.reserved_lf)} · <strong>${lf(c.avail.available_lf)} available</strong></dd>` : ''}
      ${c.initial_weight_lb ? html`<dt>Weight on tag</dt><dd>${num(c.initial_weight_lb, 1)} lb</dd>` : ''}
      ${c.cost_per_lf && can('costs') ? html`<dt>Cost</dt><dd>${money(c.cost_per_lf)}/LF · ${money(c.current_lf * c.cost_per_lf)} left</dd>` : ''}
      <dt>Received</dt><dd>${date(c.received_on)}${c.supplier_po ? ` · PO ${c.supplier_po}` : ''}${c.heat_number ? ` · heat ${c.heat_number}` : ''}</dd>
      ${c.notes ? html`<dt>Notes</dt><dd>${c.notes}</dd>` : ''}
    </dl></div>
    ${onHand && can('inventory') ? html`
    <div class="form-row">
      <form method="post" action="/coils/${c.coil_id}/correct" class="card form-row">
        <label>Measured it? Actual feet left<input name="actual_lf" type="number" step="0.1" min="0" required></label>
        <button class="btn">Correct footage</button>
      </form>
      <form method="post" action="/coils/${c.coil_id}/close" class="card form-row"
            onsubmit="return confirm('Take this coil off the on-hand list?')">
        <label>Done with this coil?
          <select name="reason"><option value="used_up">Used up (rest is scrap)</option>
            <option value="returned">Returned to supplier</option></select></label>
        <button class="btn">Close coil</button>
      </form>
    </div>` : ''}
    ${await reservedFor(c.coil_id)}
    <h2>History</h2>
    <table class="list">
      <thead><tr><th>Date</th><th>What</th><th>By</th><th class="num">Feet</th></tr></thead>
      <tbody>${history.map((t) => html`<tr>
        <td>${date(t.occurred_at)}</td>
        <td>${TXN_LABEL[t.txn_type]}${t.txn_type === 'production' || t.txn_type === 'scrap' ? html`: ${what(t)}` : t.note && t.txn_type !== 'receive' ? `: ${t.note}` : ''}
</td>
        <td>${t.performed_by}</td>
        <td class="num">${t.lf_delta > 0 ? '+' : ''}${num(t.lf_delta, 1)} LF</td></tr>`)}</tbody>
    </table>`,
  }));
});

router.post('/coils/:id(\\d+)/correct', need('inventory'), async (req, res) => {
  const id = Number(req.params.id);
  const actual = Number(req.body.actual_lf);
  if (!(actual >= 0)) return back(res, `/coils/${id}`, 'Enter the feet left on the coil.');
  try {
    await tx(async (db) => {
      const { rows: [c] } = await db.query('SELECT current_lf, initial_lf, color_id FROM coils WHERE coil_id = $1 FOR UPDATE', [id]);
      if (actual > c.initial_lf) throw new Error('That is more footage than the coil came with.');
      const delta = Math.round((actual - c.current_lf) * 10) / 10;
      if (delta !== 0) {
        await db.query(`INSERT INTO coil_transactions (coil_id, txn_type, lf_delta, note)
                        VALUES ($1, 'reweigh_adjust', $2, $3)`, [id, delta, `Measured ${actual} LF left`]);
      }
      await Reservations.rebalance(db, { coilId: id }, userName(), `Coil measured at ${actual} LF`);
      if (delta > 0) await Reservations.fillShortages(db, c.color_id, userName(), 'Coil measured');
    });
    res.redirect(`/coils/${id}`);
  } catch (err) {
    back(res, `/coils/${id}`, err.message);
  }
});

router.post('/coils/:id(\\d+)/close', need('inventory'), async (req, res) => {
  const id = Number(req.params.id);
  const returned = req.body.reason === 'returned';
  await tx(async (db) => {
    const { rows: [c] } = await db.query('SELECT current_lf FROM coils WHERE coil_id = $1 FOR UPDATE', [id]);
    if (c.current_lf > 0) {
      await db.query(`INSERT INTO coil_transactions (coil_id, txn_type, lf_delta, note)
                      VALUES ($1, $2, $3, $4)`,
      [id, returned ? 'return_to_vendor' : 'scrap', -c.current_lf,
        returned ? 'Returned to supplier' : 'Coil closed out']);
    }
    await db.query('UPDATE coils SET status = $2 WHERE coil_id = $1',
      [id, returned ? 'returned' : 'depleted']);
    await Reservations.rebalance(db, { coilId: id }, userName(), returned ? 'Coil returned to supplier' : 'Coil closed out');
  });
  res.redirect(`/coils/${id}`);
});

// ---------------------------------------------------------------------------
// Finished stock
// ---------------------------------------------------------------------------
router.get('/stock', async (req, res) => {
  const { rows: stock } = await query(`
    SELECT fg.*, p.name AS product_name, p.category, col.label AS color_label,
           fn_format_length(fg.length_in) AS length_display
    FROM finished_goods fg JOIN products p USING (product_id) JOIN v_colors col ON col.color_id = fg.color_id
    WHERE fg.qty_on_hand > 0
    ORDER BY p.name, col.label, fg.length_in DESC`);
  const { rows: products } = await query(`
    SELECT product_id, name, category FROM products
    WHERE active AND category IN ('panel', 'trim', 'custom_trim')
    ORDER BY array_position(enum_range(NULL::product_category), category), name`);
  const { rows: coils } = await query(`SELECT coil_id, coil_tag, color_label, gauge, current_lf
                                       FROM v_coils WHERE ${ON_HAND} ORDER BY coil_tag`);
  res.send(layout({
    title: 'Stock', active: '/stock',
    body: html`
    <div class="page-head"><h1>Finished stock</h1><div class="actions">${printButton('/count-sheets/stock')}</div></div>
    ${printedLine('Finished stock')}
    <p class="muted">Panels and trim already cut: run ahead to stock, or remnants left over from a job.</p>
    ${alert(req)}
    ${can('inventory') ? html`<details class="card" ${stock.length ? '' : 'open'}>
      <summary><strong>Add to stock</strong></summary>
      <form method="post" action="/stock" class="form-grid" style="margin-top:.8rem">
        <label class="span2">Product *<select name="product_id" required><option value="">Pick a product…</option>
          ${products.map((p) => html`<option value="${p.product_id}">${p.name}</option>`)}</select></label>
        <label class="span2">Color *<select name="color_id" required>${await colorOptions()}</select></label>
        <label>Pieces *<input name="qty" type="number" min="1" step="1" required></label>
        <label>Length *<span class="row"><input name="ft" inputmode="numeric" placeholder="ft" required><span class="unit">'</span>
          <input name="inch" placeholder="in"><span class="unit">"</span></span></label>
        <label class="check"><input type="checkbox" name="remnant" value="1"> Remnant / leftover</label>
        <span></span>
        <label class="span2">Cut from coil (optional, takes the footage off the coil)
          <select name="coil_id"><option value="">Not from a coil / already counted</option>
          ${coils.map((c) => html`<option value="${c.coil_id}">${c.coil_tag}: ${c.color_label}, ${c.gauge} ga (${num(c.current_lf, 0)} LF left)</option>`)}</select></label>
        <label>Coil feet used<input name="lf_used" type="number" step="0.1" min="0" placeholder="pieces × length"></label>
        <label class="check"><input type="checkbox" name="use_reserved" value="1"> Cut into coil reserved for other orders</label>
        <label>By<input name="operator" value="${userName()}"></label>
        <div class="span2 actions"><button class="btn primary">Add to stock</button></div>
      </form>
    </details>` : ''}
    <table class="list">
      <thead><tr><th>Product</th><th>Color</th><th>Length</th><th class="num">On hand</th><th></th><th></th></tr></thead>
      <tbody>${stock.length ? stock.map((s) => html`
        <tr><td>${s.product_name}</td><td>${s.color_label}</td><td>${s.length_display}</td>
        <td class="num">${s.qty_on_hand}</td><td>${s.is_remnant ? 'Remnant' : ''}</td>
        <td class="num">${can('inventory') ? html`<form method="post" action="/stock/${s.finished_good_id}/remove" class="inline">
          <input name="qty" type="number" min="1" max="${s.qty_on_hand}" step="1" placeholder="Pieces" required style="width:5.5rem">
          <select name="reason"><option value="sell">Sold / used on a job</option><option value="scrap">Scrapped</option>
            <option value="adjust">Count correction</option></select>
          <button class="btn small">Take out</button></form>` : ''}</td></tr>`)
      : html`<tr><td colspan="6" class="empty">Nothing in stock.</td></tr>`}</tbody>
    </table>`,
  }));
});

router.post('/stock', need('inventory'), async (req, res) => {
  const b = req.body;
  const qty = Number(b.qty);
  const len = feetInches(b.ft, b.inch);
  const productId = Number(b.product_id);
  const colorId = Number(b.color_id);
  if (!productId || !colorId || !(qty > 0) || !Number.isInteger(qty)) {
    return back(res, '/stock', 'Pick a product and color and enter a whole number of pieces.');
  }
  if (!(len > 0)) return back(res, '/stock', 'Enter the length in feet and inches, like 12 and 6 1/2.');
  try {
    await tx(async (db) => {
      const { rows: [fg] } = await db.query(`
        INSERT INTO finished_goods (product_id, color_id, length_in, is_remnant)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (product_id, color_id, length_in, location_id, is_remnant)
        DO UPDATE SET updated_at = now() RETURNING finished_good_id`,
      [productId, colorId, len, b.remnant === '1']);
      const coilId = Number(b.coil_id) || null;
      if (coilId) {
        const typed = Number(b.lf_used);
        // Trim is slit from the coil: as many pieces across as its flat width allows (finding 17).
        const { rows: [pc] } = await db.query(`SELECT p.girth_in, p.category::text AS category, c.width_in FROM products p, coils c
          WHERE p.product_id = $1 AND c.coil_id = $2`, [productId, coilId]);
        const girth = pc && pc.category !== 'panel' ? Number(pc.girth_in) || null : null;
        const used = typed > 0 ? typed : footage(qty, len, { girth, coilWidth: pc ? Number(pc.width_in) : null });
        // The same coil checks as order runs: usable, and not footage promised to orders.
        await require('../production').protect(db, { coilId, lf: used, useReserved: b.use_reserved === '1' });
        // The run trigger takes the footage off the coil and adds the pieces to stock.
        await db.query(`
          INSERT INTO production_runs (coil_id, finished_good_id, pieces, length_in, lf_used, operator)
          VALUES ($1, $2, $3, $4, $5, $6)`,
        [coilId, fg.finished_good_id, qty, len, used, (b.operator || '').trim() || null]);
        await require('../reservations').rebalance(db, { coilId }, userName(), 'Coil cut for stock');
      } else {
        await db.query(`INSERT INTO finished_goods_transactions (finished_good_id, txn_type, qty_delta, performed_by, note)
                        VALUES ($1, 'adjust', $2, $3, 'Added to stock')`,
        [fg.finished_good_id, qty, (b.operator || '').trim() || null]);
      }
    });
    res.redirect('/stock');
  } catch (err) {
    if (err instanceof require('../production').CoilUseError) return back(res, '/stock', err.message);
    back(res, '/stock', runError(err) || err.message);
  }
});

router.post('/stock/:id(\\d+)/remove', need('inventory'), async (req, res) => {
  const qty = Number(req.body.qty);
  const reason = ['sell', 'scrap', 'adjust'].includes(req.body.reason) ? req.body.reason : 'adjust';
  if (!(qty > 0) || !Number.isInteger(qty)) return back(res, '/stock', 'Enter a whole number of pieces.');
  try {
    await query(`INSERT INTO finished_goods_transactions (finished_good_id, txn_type, qty_delta, note)
                 VALUES ($1, $2, $3, 'Taken out of stock')`, [req.params.id, reason, -qty]);
    res.redirect('/stock');
  } catch (err) {
    back(res, '/stock', err.code === '23514' ? "There aren't that many pieces in stock." : err.message);
  }
});

// Undo a run logged by mistake (from the coil or order page).
router.post('/runs/:id(\\d+)/undo', need('production'), async (req, res) => {
  const backTo = typeof req.body.back === 'string' && req.body.back.startsWith('/') ? req.body.back : '/coils';
  // Reversed with a reason and kept as history (finding 24). Runs on finished orders need an
  // Admin or Manager with the status permission (decision 2).
  const boss = require('../auth').canCorrect();
  try {
    await tx(async (db) => {
      const run = await reverseRun(db, Number(req.params.id), { who: userName(), reason: req.body.reason, authorizedBy: boss ? userName() : null });
      // The line's reservation comes back (database trigger); the order squares up what it holds.
      const { rows: [l] } = run && run.order_item_id
        ? await db.query('SELECT order_id FROM order_items WHERE order_item_id = $1', [run.order_item_id]) : { rows: [] };
      if (l) await Reservations.sync(db, l.order_id, userName(), 'Run undone');
    });
    res.redirect(backTo);
  } catch (err) {
    const msg = runError(err);
    if (!msg) throw err;
    back(res, backTo, msg);
  }
});

module.exports = router;
