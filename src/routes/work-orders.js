// Work orders and work centers (Tyler 2026-12-22). See src/work-orders.js.
const { query, tx } = require('../db');
const { html, layout, num, date } = require('../html');
const { can, need, userName, currentUser } = require('../auth');
const WorkOrders = require('../work-orders');
const ChangeOrders = require('../change-orders');
const CoilNeed = require('../../public/coil-need');
const proof = require('../proof');

const router = require('../async-router')();
const { STATUS_LABEL, WorkOrderError } = WorkOrders;
const BADGE = {
  planned: 'badge-quote', in_progress: 'badge-in_production', on_hold: 'badge-cancelled', qc: 'badge-confirmed', done: 'badge-completed', cancelled: 'badge-quote',
};
// How a work order was closed (decision 7): one meaning for each.
const RESOLUTION = { qc_passed: 'made and passed QC', made: 'made (every line ticked Done)', from_stock: 'filled from stock', waived: 'not needed (waived)',
  superseded: 'no longer on the order', order_cancelled: 'order cancelled' };
const badge = (s) => html`<span class="badge ${BADGE[s]}">${STATUS_LABEL[s]}</span>`;
const isManager = () => ['admin', 'manager'].includes(currentUser()?.role);
const CUT = ['panel', 'trim', 'custom_trim', 'downspout', 'flat_sheet'];
const AREA = { roof: 'Roof', wall: 'Wall', trim: 'Trim', other: 'Other' };
const dt = (d) => (d ? new Date(d).toLocaleString('en-US', { timeZone: 'America/Denver', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

// ---- list --------------------------------------------------------------------------------
router.get('/work-orders', async (req, res) => {
  const center = Number(req.query.center) || null;
  const show = ['open', 'all', 'done'].includes(req.query.show) ? req.query.show : 'open';
  const { rows: centers } = await query('SELECT * FROM work_centers WHERE active ORDER BY sort_order, name');
  const { rows } = await query(`
    SELECT w.*, o.order_number, o.need_by, c.display_name AS customer_name, wc.name AS center_name,
           (SELECT count(*) FROM work_order_lines wl WHERE wl.work_order_id = w.work_order_id) AS line_count
    FROM work_orders w JOIN orders o USING (order_id) JOIN customers c USING (customer_id) JOIN work_centers wc USING (work_center_id)
    WHERE ($1::int IS NULL OR w.work_center_id = $1)
      AND (${show === 'open' ? "w.status IN ('planned','in_progress','on_hold','qc')" : show === 'done' ? "w.status IN ('done','cancelled')" : 'true'})
    ORDER BY ${show === 'open' ? 'w.planned_start NULLS LAST, o.need_by NULLS LAST, w.work_order_id' : 'w.work_order_id DESC'} LIMIT 300`, [center]);
  const link = (q) => `/work-orders?${new URLSearchParams({ ...(center ? { center } : {}), show, ...q })}`;
  res.send(layout({
    title: 'Work orders', active: '/work-orders',
    body: html`
    <div class="page-head"><h1>Work orders</h1><div class="actions">${isManager() ? html`<a class="btn" href="/work-centers">Work centers</a>` : ''}</div></div>
    <p class="muted small">Each order in production gets a work order for each work center its lines go to.</p>
    <div class="tabs">
      <a class="${!center ? 'active' : ''}" href="/work-orders?show=${show}">All centers</a>
      ${centers.map((c) => html`<a class="${center === c.work_center_id ? 'active' : ''}" href="/work-orders?show=${show}&center=${c.work_center_id}">${c.name}</a>`)}
    </div>
    <p class="small">${[['open', 'Open'], ['done', 'Done or cancelled'], ['all', 'All']].map(([k, l]) => (k === show ? html`<strong>${l}</strong> ` : html`<a href="${link({ show: k })}">${l}</a> `))}</p>
    <table class="list">
      <thead><tr><th>Work order</th><th>Center</th><th>Customer</th><th>Need by</th><th>Planned</th><th>Operator</th><th>Lines</th><th>Status</th></tr></thead>
      <tbody>${rows.length ? rows.map((w) => html`<tr>
        <td><a href="/work-orders/${w.work_order_id}">${WorkOrders.woNo(w)}</a>${w.order_rev ? html` <span class="muted small">Rev ${w.order_rev}</span>` : ''}</td>
        <td>${w.center_name}</td><td>${w.customer_name}</td><td>${date(w.need_by)}</td>
        <td>${w.planned_start ? date(w.planned_start) : ''}${w.planned_finish ? ` to ${date(w.planned_finish)}` : ''}</td>
        <td>${w.operator || ''}</td><td>${w.line_count}</td><td>${badge(w.status)}${w.status === 'on_hold' ? html` <span class="muted small">${w.hold_reason}</span>` : ''}</td></tr>`)
      : html`<tr><td colspan="8" class="empty">No work orders here.</td></tr>`}</tbody>
    </table>`,
  }));
});

// ---- one work order ------------------------------------------------------------------------
async function pageData(id) {
  const w = await WorkOrders.load({ query }, id);
  const { loadOrder } = require('./orders');
  const o = await loadOrder(w.order_id);
  const lines = await WorkOrders.lines({ query }, id);
  const items = new Map(o.sections.flatMap((s) => s.items.map((i) => [Number(i.order_item_id), { ...i, area: s.area }])));
  for (const l of lines) l.item = items.get(Number(l.order_item_id)) || {};
  const ids = lines.map((l) => l.order_item_id);
  const { rows: reserved } = await query(`SELECT r.order_item_id, r.lf - r.consumed_lf AS lf, c.coil_tag, r.coil_id, i.expected_on
    FROM coil_reservations r LEFT JOIN coils c USING (coil_id) LEFT JOIN coil_incoming i USING (incoming_id)
    WHERE r.order_item_id = ANY($1) AND r.status = 'active' ORDER BY r.reservation_id`, [ids]);
  const { rows: runs } = await query(`SELECT r.*, fn_format_length(r.length_in) AS length_display, c.coil_tag, oi.line_no, s.label AS scrap_label
    FROM production_runs r JOIN coils c USING (coil_id) JOIN order_items oi USING (order_item_id) LEFT JOIN scrap_reasons s ON s.code = r.scrap_reason
    WHERE r.order_item_id = ANY($1) ORDER BY r.run_at, r.production_run_id`, [ids]);
  const { rows: rejects } = await query(`SELECT x.*, s.label, oi.line_no FROM work_order_rejects x JOIN work_order_lines wl USING (work_order_line_id)
    JOIN order_items oi USING (order_item_id) JOIN scrap_reasons s ON s.code = x.reason_code WHERE wl.work_order_id = $1 ORDER BY x.recorded_at`, [id]);
  const { rows: overrides } = await query(`SELECT m.*, c.coil_tag, oi.line_no FROM material_overrides m JOIN coils c USING (coil_id)
    JOIN order_items oi USING (order_item_id) WHERE m.order_item_id = ANY($1) ORDER BY m.approved_at`, [ids]);
  const { rows: events } = await query('SELECT * FROM work_order_events WHERE work_order_id = $1 ORDER BY occurred_at DESC, event_id DESC', [id]);
  const missing = await WorkOrders.missingSpecs({ query }, id);
  const held = await ChangeOrders.heldLines(w.order_id);
  return { w, o, lines, reserved, runs, rejects, overrides, events, missing, held };
}

// What the shop needs to know to make a line.
function spec(i) {
  const bits = [];
  if (i.color_name) bits.push(i.color_name);
  else if (i.no_color) bits.push('No color');
  if (i.gauge) bits.push(`${i.gauge} ga`);
  if (i.category === 'panel' && i.width_in) bits.push(`${num(i.width_in, 3)}" coverage`);
  else if (i.width_in && ['trim', 'custom_trim', 'downspout'].includes(i.category)) bits.push(`${num(i.width_in, 3)}" flat`);
  if (i.coil_width || (i.coil_extra && i.width_in)) bits.push(`${CoilNeed.inches(Number(i.coil_width) || Number(i.width_in) + Number(i.coil_extra))}" coil`);
  if (i.rib) bits.push(`rib: ${i.rib}`);
  if (i.pitch) bits.push(`pitch ${i.pitch}`);
  if (i.dims) bits.push(i.dims);
  return bits.join(' · ');
}

router.get('/work-orders/:id(\\d+)', async (req, res) => {
  let d;
  try { d = await pageData(Number(req.params.id)); } catch (err) {
    if (err instanceof WorkOrderError) return res.status(404).send('Work order not found');
    throw err;
  }
  const { w, o, lines, reserved, runs, rejects, overrides, events, missing, held } = d;
  const open = WorkOrders.OPEN.includes(w.status);
  const prod = can('production');
  const back = `/work-orders/${w.work_order_id}`;
  const cutLines = lines.filter((l) => CUT.includes(l.category));
  const { rows: centers } = await query('SELECT work_center_id, name FROM work_centers WHERE active ORDER BY sort_order, name');
  const { rows: reasons } = await query('SELECT code, label FROM scrap_reasons WHERE active ORDER BY sort_order');
  const { rows: staff } = await query('SELECT full_name FROM users WHERE active AND full_name IS NOT NULL ORDER BY full_name');
  const canLog = prod && ['planned', 'in_progress'].includes(w.status) && w.uses_coil && cutLines.length;
  const { rows: coils } = canLog ? await query(`SELECT c.coil_id, c.coil_tag, c.color_id, c.color_label, c.gauge_id, c.gauge, c.width_in, a.available_lf, c.current_lf
    FROM v_coils c JOIN v_coil_availability a USING (coil_id) ORDER BY c.color_label, c.gauge, c.coil_tag`) : { rows: [] };
  const photos = await proof.photosByLine(w.order_id);
  // One machine runs several profiles (Tuff Rib, PBR, R): say which ones this needs.
  const profiles = [...new Set(lines.map((l) => l.item.profile_name).filter(Boolean))];
  const resFor = (l) => reserved.filter((r) => Number(r.order_item_id) === Number(l.order_item_id));
  const runPieces = (l) => runs.filter((r) => Number(r.order_item_id) === Number(l.order_item_id)).reduce((a, r) => a + r.pieces, 0);

  res.send(layout({
    title: `Work order ${WorkOrders.woNo(w)}`, active: '/work-orders',
    body: html`
    <div class="page-head">
      <h1>Work order ${WorkOrders.woNo(w)} ${badge(w.status)}</h1>
      ${w.resolution ? html`<p class="muted">Closed as <strong>${RESOLUTION[w.resolution]}</strong>${w.resolution_reason ? `: ${w.resolution_reason}` : ''}${w.resolved_by ? ` (${w.resolved_by})` : ''}.</p>` : ''}
      <div class="actions no-print">
        <button class="btn" onclick="window.print()">Print cut list</button>
        <a class="btn" href="${back}/cut-list.csv">Export (CSV)</a>
        <a href="/orders/${w.order_id}">Order ${w.order_number}</a>
      </div>
    </div>
    ${req.query.error ? html`<div class="alert no-print">${req.query.error}</div>` : ''}
    ${w.status === 'on_hold' ? html`<div class="alert">On hold: ${w.hold_reason} (${w.hold_by}, ${dt(w.hold_at)})</div>` : ''}
    ${missing.length ? html`<div class="alert">${require('../specs').message(missing, 'before it can start')}</div>` : ''}
    ${lines.some((l) => held.has(Number(l.order_item_id))) ? html`<div class="alert">A change order is waiting on line ${lines.filter((l) => held.has(Number(l.order_item_id))).map((l) => l.line_no).join(', ')}: don't cut ${lines.filter((l) => held.has(Number(l.order_item_id))).length === 1 ? 'it' : 'them'} until it's approved.</div>` : ''}
    <div class="card"><dl class="details">
      <dt>Order</dt><dd><a href="/orders/${w.order_id}">${w.order_number}</a> · ${o.customer_name}${o.job_name ? ` · ${o.job_name}` : ''}${o.po_number ? ` · PO ${o.po_number}` : ''}</dd>
      <dt>Revision</dt><dd><strong>Rev ${w.order_rev || w.current_rev || 1}</strong>${w.current_rev && w.order_rev && w.current_rev !== w.order_rev ? html` <span class="warn-text">(order is Rev ${w.current_rev} now)</span>` : ''}</dd>
      <dt>Need by</dt><dd>${date(o.need_by)}</dd>
      <dt>Work center</dt><dd>${w.center_name}</dd>
      <dt>Machine / tooling</dt><dd>${w.machine || html`<span class="muted">not set</span>`}${w.tooling ? ` · ${w.tooling}` : ''}</dd>
      ${profiles.length ? html`<dt>Profiles</dt><dd><strong>${profiles.join(', ')}</strong></dd>` : ''}
      <dt>Operator</dt><dd>${w.operator || html`<span class="muted">not assigned</span>`}</dd>
      <dt>Planned</dt><dd>${w.planned_start ? date(w.planned_start) : html`<span class="muted">not set</span>`}${w.planned_finish ? ` to ${date(w.planned_finish)}` : ''}</dd>
      <dt>Actual</dt><dd>${w.actual_start ? `Started ${dt(w.actual_start)}` : html`<span class="muted">not started</span>`}${w.actual_finish ? ` · finished ${dt(w.actual_finish)}` : ''}</dd>
      ${w.qc_at ? html`<dt>QC</dt><dd>Passed by ${w.qc_by}, ${dt(w.qc_at)}${w.qc_note ? ` · ${w.qc_note}` : ''}</dd>` : w.qc_note ? html`<dt>QC</dt><dd class="warn-text">Failed: ${w.qc_note}</dd>` : ''}
    </dl></div>

    ${await require('./schedule').woSection(w)}

    ${prod && open ? html`<details class="card no-print"><summary><strong>Plan and assign</strong></summary>
      <form method="post" action="${back}/plan" class="form-grid" style="margin-top:.8rem">
        <label>Machine<input name="machine" value="${w.machine || ''}"></label>
        <label>Tooling<input name="tooling" value="${w.tooling || ''}"></label>
        <label>Operator<input name="operator" value="${w.operator || ''}" list="wo-staff"><datalist id="wo-staff">${staff.map((s) => html`<option value="${s.full_name}">`)}</datalist></label>
        <label>Planned start<input type="date" name="planned_start" value="${w.planned_start ? iso(w.planned_start) : ''}"></label>
        <label>Planned finish<input type="date" name="planned_finish" value="${w.planned_finish ? iso(w.planned_finish) : ''}"></label>
        <div class="span2 actions"><button class="btn primary">Save</button></div>
      </form></details>` : ''}

    ${open && (prod || can('quality') || isManager()) ? html`<div class="form-row no-print wo-actions">
      ${prod && w.status === 'planned' ? html`<form method="post" action="${back}/start" class="inline"><input name="operator" placeholder="Operator" list="wo-staff" value="${w.operator || ''}"> <button class="btn primary">Start</button></form>` : ''}
      ${prod && ['planned', 'in_progress'].includes(w.status) ? html`<form method="post" action="${back}/finish" class="inline"
          onsubmit="${lines.some((l) => l.remaining > 0) ? "const w = prompt('Some lines still have pieces to make. Why is it finished short?'); if (!w) return false; this.note.value = w;" : ''}">
          <input type="hidden" name="note"><button class="btn">Finished: send to QC</button></form>` : ''}
      ${w.status === 'qc' && can('quality') ? html`<form method="post" action="${back}/qc" class="inline">
          <input name="note" placeholder="QC note (needed to fail)"> <button class="btn primary" name="pass" value="1">Pass QC</button>
          <button class="btn" name="pass" value="0">Fail: back to production</button></form>` : ''}
      ${prod && w.status !== 'on_hold' ? html`<form method="post" action="${back}/hold" class="inline"
          onsubmit="const w = prompt('Why is it on hold?'); if (!w) return false; this.reason.value = w;"><input type="hidden" name="reason"><button class="btn">Put on hold</button></form>` : ''}
      ${prod && w.status === 'on_hold' ? html`<form method="post" action="${back}/release" class="inline"><button class="btn primary">Lift hold</button></form>` : ''}
      ${isManager() ? html`<form method="post" action="${back}/cancel" class="inline"
          onsubmit="const w = prompt('Why is this work not needed? (Its lines stay on the order.)'); if (!w) return false; this.reason.value = w;"><input type="hidden" name="reason"><button class="btn">Not needed (waive)</button></form>` : ''}
      ${isManager() && ['planned', 'on_hold'].includes(w.status) ? html`<form method="post" action="${back}/from-stock" class="inline"
          onsubmit="const w = prompt('What stock filled it? (e.g. 12 pieces from rack 3)'); if (!w) return false; this.reason.value = w;"><input type="hidden" name="reason"><button class="btn">Filled from stock</button></form>` : ''}
    </div>` : ''}

    <h2>Cut list</h2>
    <table class="lines wo-lines">
      <thead><tr><th>Line</th><th>Item</th><th>Spec</th><th class="num">Length</th><th class="num">Ordered</th><th class="num">Made</th><th class="num">Rejected</th><th class="num">Left</th><th>Coil</th><th class="no-print">Drawings and photos</th></tr></thead>
      <tbody>${lines.map((l) => {
    const i = l.item;
    return html`<tr${held.has(Number(l.order_item_id)) ? html` class="held-row"` : ''}>
        <td>${l.line_no}${i.area ? html`<div class="muted small">${AREA[i.area] || ''}</div>` : ''}</td>
        <td>${i.product_name}${held.has(Number(l.order_item_id)) ? html` <span class="held-tag">On hold</span>` : ''}</td>
        <td>${spec(i)}</td>
        <td class="num">${i.length_display || ''}</td>
        <td class="num"><strong>${num(l.qty_ordered)}</strong></td><td class="num">${num(l.made)}</td>
        <td class="num">${Number(l.rejected) ? num(l.rejected) : ''}</td><td class="num"><strong>${num(l.remaining)}</strong></td>
        <td>${resFor(l).map((r) => html`<div>${r.coil_id ? html`<a href="/coils/${r.coil_id}">${r.coil_tag}</a>` : html`on the way${r.expected_on ? `, ${date(r.expected_on)}` : ''}`} <span class="muted small">${num(r.lf, 1)} LF</span></div>`)}</td>
        <td class="no-print">${(i.attachments || []).map((a) => html`<div><a href="/orders/${w.order_id}/attachments/${a.attachment_id}" target="_blank" rel="noopener">📄 ${a.filename}</a></div>`)}
          ${proof.photoCell({ orderId: w.order_id, lineId: l.order_item_id, photos: photos.get(l.order_item_id) || [], canAdd: prod || can('drawings'), base: `/orders/${w.order_id}/attachments` })}
          ${prod && open ? html`<details class="small"><summary>More…</summary>
            ${l.made > Number(l.rejected) ? html`<form method="post" action="${back}/lines/${l.work_order_line_id}/reject" class="form-row">
              <label>Rejected<input name="qty" type="number" min="1" step="1" style="width:4rem" required></label>
              <label>Why<select name="reason" required><option value="">Pick…</option>${reasons.map((r) => html`<option value="${r.code}">${r.label}</option>`)}</select></label>
              <input name="note" placeholder="note"><button class="btn small">Record</button></form>` : ''}
            ${!CUT.includes(l.category) ? html`<form method="post" action="${back}/lines/${l.work_order_line_id}/pick" class="form-row">
              <label>Picked<input name="qty" type="number" min="0" step="1" value="${num(l.picked_qty)}" style="width:5rem"></label><button class="btn small">Save</button></form>` : ''}
            <form method="post" action="${back}/lines/${l.work_order_line_id}/move" class="form-row">
              <label>Move to<select name="work_center_id">${centers.filter((c) => c.work_center_id !== w.work_center_id).map((c) => html`<option value="${c.work_center_id}">${c.name}</option>`)}</select></label>
              <button class="btn small">Move</button></form></details>` : ''}</td></tr>`;
  })}</tbody>
    </table>

    ${w.uses_coil && cutLines.length ? html`<section id="runs">
    <h2>Runs</h2>
    <table class="list">
      <thead><tr><th>Line</th><th>Run</th><th>Coil</th><th class="num">Used</th><th>Scrap reason</th><th>By</th><th>When</th><th class="no-print"></th></tr></thead>
      <tbody>${runs.length ? runs.map((r) => html`<tr><td>${r.line_no}</td><td>${r.pieces} × ${r.length_display}</td>
        <td><a href="/coils/${r.coil_id}">${r.coil_tag}</a>${r.override_id ? html` <span class="badge badge-cancelled">OK'd mismatch</span>` : ''}</td>
        <td class="num">${num(r.lf_used, 1)} LF${Number(r.scrap_lf) ? html` <span class="muted small">(${num(r.scrap_lf, 1)} scrap)</span>` : ''}</td>
        <td>${r.scrap_label || ''}</td><td>${r.operator || ''}</td><td>${dt(r.run_at)}</td>
        <td class="num no-print">${prod && open ? html`<form method="post" action="/runs/${r.production_run_id}/undo" class="inline" onsubmit="return confirm('Take this run back? The footage goes back on the coil and the run is kept in the history.')">
          <input type="hidden" name="back" value="${back}#runs"><input name="reason" placeholder="Why" required size="10"><button class="btn small">Take back</button></form>` : ''}</td></tr>`)
      : html`<tr><td colspan="8" class="empty">Nothing run yet.</td></tr>`}</tbody>
    </table>
    ${canLog ? html`<form method="post" action="/orders/${w.order_id}/runs" class="card form-grid run-form no-print" style="margin-top:1rem">
      <input type="hidden" name="work_order_id" value="${w.work_order_id}">
      <label class="span2">Line *<select name="order_item_id" required><option value="">Pick a line…</option>
        ${cutLines.map((l) => html`<option value="${l.order_item_id}" data-pieces="${Math.max(0, l.qty_ordered - runPieces(l))}" data-length="${l.item.length_in ?? l.item.per_length_in ?? ''}"
          data-girth="${(l.category === 'panel' ? l.item.product_girth_in : l.item.width_in ?? l.item.product_girth_in) ?? ''}" data-color="${l.color_id ?? ''}" data-gauge="${l.item.product_gauge_id ?? ''}">
          ${l.line_no}. ${l.item.product_name} ${l.item.color_name ? `, ${l.item.color_name}` : ''} (${num(l.remaining)} left)</option>`)}</select></label>
      <label class="span2">Coil *<select name="coil_id" required><option value="">Pick a coil…</option>
        ${coils.map((c) => html`<option value="${c.coil_id}" data-color="${c.color_id}" data-gauge="${c.gauge_id}" data-width="${c.width_in}">
          ${c.coil_tag}: ${c.color_label}, ${c.gauge} ga, ${num(c.width_in, 3)}" (${num(c.current_lf, 0)} LF, ${num(c.available_lf, 0)} free)</option>`)}</select></label>
      <div class="span2 alert run-warning" hidden></div>
      <label>Pieces *<input name="pieces" type="number" min="1" step="1" required></label>
      <label>Length<span class="row"><input name="ft" inputmode="numeric" placeholder="ft"><span class="unit">'</span>
        <input name="inch" placeholder="in"><span class="unit">"</span></span></label>
      <label>Coil feet used<input name="lf_used" type="number" step="0.1" min="0"></label>
      <label>Of that, scrap (LF)<input name="scrap_lf" type="number" step="0.1" min="0" placeholder="0"></label>
      <label>Scrap reason<select name="scrap_reason"><option value="">Pick if there's scrap…</option>${reasons.map((r) => html`<option value="${r.code}">${r.label}</option>`)}</select></label>
      <label>By<input name="operator" value="${w.operator || userName()}"></label>
      ${isManager() ? html`<label class="span2 run-confirm" hidden>OK a coil that doesn't match (Admin/Manager, recorded)<input name="override_reason" placeholder="Why this coil is OK"></label>` : ''}
      <details class="span2 scrap-more"><summary>More about the scrap (optional)</summary><div class="grid2">
        <label>Kind<select name="scrap_class"><option value="">Pick…</option><option value="unrecoverable">Unrecoverable scrap</option><option value="recyclable">Recyclable scrap</option>
          <option value="remnant">Leftover we can use (remnant)</option><option value="supplier_claim">Bad from the supplier (claim)</option><option value="customer_billable">Customer pays for it</option></select></label>
        <label>Scrap width (in)<input name="scrap_width_in" type="number" step="0.001" min="0" placeholder="whole coil width"></label>
        <label>Scrap weight (lb)<input name="scrap_weight_lb" type="number" step="0.1" min="0"></label>
        <label>Scrap sold for ($)<input name="scrap_recovery" type="number" step="0.01" min="0"></label>
      </div></details>
      ${await require('./profit').remakePick(w.order_id)}
      <label class="check span2"><input type="checkbox" name="use_reserved" value="1"> Cut into coil reserved for other orders</label>
      ${held.size ? html`<label class="check span2"><input type="checkbox" name="held_ok" value="1"> Cut a line on hold anyway (a change to it is waiting)</label>` : ''}
      <div class="span2 actions"><button class="btn primary">Log run</button></div>
      <p class="span2 muted small"><span class="run-across"></span> A coil that doesn't match the line's color, gauge, width or base metal needs an Admin or Manager's OK, which is recorded.</p>
    </form>` : ''}
    </section>` : ''}

    ${rejects.length ? html`<h2>Rejected pieces</h2><table class="list"><tbody>${rejects.map((x) => html`<tr><td>${dt(x.recorded_at)}</td><td>Line ${x.line_no}</td>
      <td class="num">${num(x.qty)}</td><td>${x.label}${x.note ? ` · ${x.note}` : ''}</td><td>${x.recorded_by}</td></tr>`)}</tbody></table>` : ''}
    ${overrides.length ? html`<h2>Coils OK'd that don't match</h2><table class="list"><tbody>${overrides.map((m) => html`<tr><td>${dt(m.approved_at)}</td><td>Line ${m.line_no}</td>
      <td>${m.coil_tag}</td><td>${m.mismatch}</td><td>Why: ${m.reason}</td><td>${m.approved_by}</td></tr>`)}</tbody></table>` : ''}
    <details class="no-print"><summary class="muted small">History (${events.length})</summary>
      <table class="list small"><tbody>${events.map((e) => html`<tr><td>${dt(e.occurred_at)}</td><td>${e.action.replace(/_/g, ' ')}</td><td>${e.detail || ''}</td><td>${e.performed_by || ''}</td></tr>`)}</tbody></table></details>
    <p class="print-only printed-line">${WorkOrders.woNo(w)} · Rev ${w.order_rev || 1} · ${w.center_name} · printed ${new Date().toLocaleString('en-US', { timeZone: 'America/Denver' })}</p>`,
    scripts: ['/production.js', '/photos.js'],
  }));
});

// Cut list as a spreadsheet file.
router.get('/work-orders/:id(\\d+)/cut-list.csv', async (req, res) => {
  const { w, lines, reserved } = await pageData(Number(req.params.id));
  const cell = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    // Leading = + - @ would be read as a formula by a spreadsheet.
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const rows = [['Work order', 'Order', 'Rev', 'Work center', 'Line', 'Item', 'Color', 'Gauge', 'Length', 'Length (in)', 'Width (in)', 'Pitch', 'Rib', 'Size',
    'Ordered', 'Made', 'Rejected', 'Left', 'Coil reserved']];
  for (const l of lines) {
    const i = l.item;
    rows.push([WorkOrders.woNo(w), w.order_number, w.order_rev || '', w.center_name, l.line_no, i.product_name, i.color_name || '', i.gauge || '',
      i.length_display || '', i.length_in ?? '', i.width_in ?? '', i.pitch || '', i.rib || '', i.dims || '',
      Number(l.qty_ordered), l.made, Number(l.rejected), l.remaining,
      reserved.filter((r) => Number(r.order_item_id) === Number(l.order_item_id)).map((r) => `${r.coil_tag || 'on the way'} ${Number(r.lf)} LF`).join('; ')]);
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${WorkOrders.woNo(w)}-cut-list.csv"`);
  res.send(rows.map((r) => r.map(cell).join(',')).join('\r\n'));
});

// ---- actions -----------------------------------------------------------------------------
const act = (fn) => async (req, res) => {
  const id = Number(req.params.id);
  try {
    const to = await tx((db) => fn(db, id, req.body || {}, req));
    res.redirect(`/work-orders/${typeof to === 'number' ? to : id}`);
  } catch (err) {
    if (!(err instanceof WorkOrderError) && !(err instanceof require('../order-status').StatusError) && !(err instanceof require('../schedule').ScheduleError) && err.code !== 'P0001') throw err;
    res.redirect(`/work-orders/${id}?error=${encodeURIComponent(err.message)}`);
  }
};
const iso = (d) => (!d ? '' : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const dateOrNull = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);

router.post('/work-orders/:id(\\d+)/plan', need('production'), act(async (db, id, b) => {
  const w = await WorkOrders.load(db, id, true);
  const next = {
    machine: String(b.machine || '').trim() || null, tooling: String(b.tooling || '').trim() || null, operator: String(b.operator || '').trim() || null,
    planned_start: dateOrNull(b.planned_start), planned_finish: dateOrNull(b.planned_finish),
  };
  if (next.planned_start && next.planned_finish && next.planned_finish < next.planned_start) throw new WorkOrderError('The planned finish is before the start.');
  const changed = Object.keys(next).filter((k) => String(next[k] ?? '') !== String((k.startsWith('planned') ? iso(w[k]) : w[k]) ?? ''));
  if (!changed.length) return;
  await db.query(`UPDATE work_orders SET machine = $2, tooling = $3, operator = $4, planned_start = $5, planned_finish = $6 WHERE work_order_id = $1`,
    [id, next.machine, next.tooling, next.operator, next.planned_start, next.planned_finish]);
  await WorkOrders.event(db, id, 'planned', changed.map((k) => `${k.replace('_', ' ')}: ${next[k] || 'blank'}`).join(', '), userName());
}));
router.post('/work-orders/:id(\\d+)/start', need('production'), act((db, id, b) => WorkOrders.start(db, id, userName(), { operator: b.operator })));
router.post('/work-orders/:id(\\d+)/hold', need('production'), act((db, id, b) => WorkOrders.hold(db, id, userName(), b.reason)));
router.post('/work-orders/:id(\\d+)/release', need('production'), act((db, id) => WorkOrders.release(db, id, userName())));
router.post('/work-orders/:id(\\d+)/finish', need('production'), act((db, id, b) => WorkOrders.finish(db, id, userName(), b.note)));
router.post('/work-orders/:id(\\d+)/qc', need('quality'), act((db, id, b) => WorkOrders.qc(db, id, userName(), b.pass === '1', b.note)));
router.post('/work-orders/:id(\\d+)/cancel', act((db, id, b) => {
  if (!isManager()) throw new WorkOrderError('Only an Admin or Manager can cancel a work order.');
  return WorkOrders.cancel(db, id, userName(), b.reason);
}));
router.post('/work-orders/:id(\\d+)/from-stock', act((db, id, b) => {
  if (!isManager()) throw new WorkOrderError('Only an Admin or Manager can close a work order as filled from stock.');
  return WorkOrders.fromStock(db, id, userName(), b.reason);
}));
router.post('/work-orders/:id(\\d+)/lines/:line(\\d+)/reject', need('production'), act((db, id, b, req) => WorkOrders.reject(db, id, Number(req.params.line),
  { qty: b.qty, reason: b.reason, note: b.note, who: userName() })));
router.post('/work-orders/:id(\\d+)/lines/:line(\\d+)/pick', need('production'), act((db, id, b, req) => WorkOrders.pick(db, id, Number(req.params.line), b.qty, userName())));
router.post('/work-orders/:id(\\d+)/lines/:line(\\d+)/move', need('production'), act((db, id, b, req) => WorkOrders.moveLine(db, id, Number(req.params.line), Number(b.work_center_id), userName())));

// ---- work centers (Admin and Manager) -----------------------------------------------------
const CATEGORIES = [['panel', 'Panels (no profile route)'], ['trim', 'Trim'], ['custom_trim', 'Custom trim'], ['flat_sheet', 'Flat sheets'],
  ['downspout', 'Gutter supplies'], ['boot', 'Boots'], ['jack', 'Jacks'], ['fastener', 'Screws and fasteners'], ['accessory', 'Accessories']];
const managerOnly = (req, res, next) => (isManager() ? next() : res.status(403).send('Only an Admin or Manager can change work centers.'));

router.get('/work-centers', managerOnly, async (req, res) => {
  const { rows: centers } = await query('SELECT * FROM work_centers ORDER BY sort_order, name');
  const { rows: routes } = await query('SELECT * FROM work_center_routes');
  const { rows: profiles } = await query('SELECT profile_id, name FROM panel_profiles ORDER BY name');
  const centerFor = (pred) => (routes.find(pred) || {}).work_center_id;
  const form = (c) => html`<form method="post" action="/work-centers${c.work_center_id ? `/${c.work_center_id}` : ''}" class="card form-grid">
    <label>Name *<input name="name" value="${c.name || ''}" required></label>
    <label>Short code *<input name="code" value="${c.code || ''}" required maxlength="8"></label>
    <label>Machine<input name="machine" value="${c.machine || ''}"></label>
    <label>Tooling<input name="tooling" value="${c.tooling || ''}"></label>
    <label>Kind<select name="kind">${[['machine', 'Machine'], ['bench', 'Bench'], ['warehouse', 'Warehouse']].map(([v, l]) => html`<option value="${v}" ${c.kind === v ? 'selected' : ''}>${l}</option>`)}</select></label>
    <label>Order<input name="sort_order" type="number" value="${c.sort_order ?? 80}"></label>
    ${can('costs') ? html`<label>Shop cost per foot of coil run ($, for margins)<input name="cost_per_lf" type="number" step="0.0001" min="0" value="${c.cost_per_lf ?? ''}"></label>` : ''}
    <label class="check"><input type="checkbox" name="uses_coil" value="1" ${c.uses_coil !== false ? 'checked' : ''}> Cuts from coil</label>
    <label class="check"><input type="checkbox" name="active" value="1" ${c.active !== false ? 'checked' : ''}> In use</label>
    <div class="span2 actions"><button class="btn primary">${c.work_center_id ? 'Save' : 'Add work center'}</button></div></form>`;
  res.send(layout({
    title: 'Work centers', active: '/work-orders',
    body: html`<div class="page-head"><h1>Work centers</h1><a href="/work-orders">Work orders</a></div>
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    <h2>Where lines go</h2>
    <p class="muted small">New work orders send each line by its panel profile, else by the kind of item. Lines already on a work order stay where they are (move them from the work order).</p>
    <form method="post" action="/work-centers/routes" class="card">
      <table class="list"><tbody>
        ${profiles.map((p) => html`<tr><td>${p.name}</td><td><select name="profile_${p.profile_id}"><option value="">(by kind of item)</option>
          ${centers.map((c) => html`<option value="${c.work_center_id}" ${centerFor((r) => r.profile_id === p.profile_id) === c.work_center_id ? 'selected' : ''}>${c.name}</option>`)}</select></td></tr>`)}
        ${CATEGORIES.map(([k, l]) => html`<tr><td>${l}</td><td><select name="cat_${k}"><option value="">(no work order)</option>
          ${centers.map((c) => html`<option value="${c.work_center_id}" ${centerFor((r) => !r.profile_id && r.category === k) === c.work_center_id ? 'selected' : ''}>${c.name}</option>`)}</select></td></tr>`)}
      </tbody></table>
      <div class="actions"><button class="btn primary">Save where lines go</button></div>
    </form>
    <h2>Centers</h2>
    ${centers.map((c) => html`<details class="card"><summary><strong>${c.name}</strong> <span class="muted small">${c.code}${c.machine ? ` · ${c.machine}` : ''}${c.active ? '' : ' · not in use'}</span></summary>${form(c)}</details>`)}
    <details class="card"><summary><strong>Add a work center</strong></summary>${form({})}</details>`,
  }));
});

const centerBody = (b) => ({
  name: String(b.name || '').trim(), code: String(b.code || '').trim().toUpperCase().slice(0, 8), machine: String(b.machine || '').trim() || null,
  tooling: String(b.tooling || '').trim() || null, kind: ['machine', 'bench', 'warehouse'].includes(b.kind) ? b.kind : 'machine',
  sort_order: Number(b.sort_order) || 0, uses_coil: b.uses_coil === '1', active: b.active === '1',
});
const centerSave = async (req, res, id) => {
  const c = centerBody(req.body);
  if (!c.name || !c.code) return res.redirect(`/work-centers?error=${encodeURIComponent('A name and a short code are needed.')}`);
  try {
    // The shop's cost per foot, for estimated margins (Tyler 2026-12-22): only people who see costs.
    const cpl = String(req.body.cost_per_lf ?? '').trim() === '' ? null : Number(req.body.cost_per_lf);
    const setCost = (wid) => (can('costs') && (cpl === null || cpl >= 0)
      ? query('UPDATE work_centers SET cost_per_lf = $2 WHERE work_center_id = $1', [wid, cpl]) : null);
    if (id) {
      await setCost(id);
      await query(`UPDATE work_centers SET name = $2, code = $3, machine = $4, tooling = $5, kind = $6, sort_order = $7, uses_coil = $8, active = $9
        WHERE work_center_id = $1`, [id, c.name, c.code, c.machine, c.tooling, c.kind, c.sort_order, c.uses_coil, c.active]);
    } else {
      await query(`INSERT INTO work_centers (name, code, machine, tooling, kind, sort_order, uses_coil, active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [c.name, c.code, c.machine, c.tooling, c.kind, c.sort_order, c.uses_coil, c.active]);
    }
  } catch (err) {
    if (err.code !== '23505') throw err;
    return res.redirect(`/work-centers?error=${encodeURIComponent('Another work center uses that code.')}`);
  }
  res.redirect('/work-centers');
};
router.post('/work-centers', managerOnly, (req, res) => centerSave(req, res, null));
router.post('/work-centers/:id(\\d+)', managerOnly, (req, res) => centerSave(req, res, Number(req.params.id)));
router.post('/work-centers/routes', managerOnly, async (req, res) => {
  await tx(async (db) => {
    await db.query('DELETE FROM work_center_routes');
    for (const [k, v] of Object.entries(req.body)) {
      if (!Number(v)) continue;
      if (k.startsWith('profile_')) await db.query('INSERT INTO work_center_routes (work_center_id, profile_id) VALUES ($1, $2)', [Number(v), Number(k.slice(8))]);
      else if (k.startsWith('cat_') && CATEGORIES.some(([c]) => c === k.slice(4))) await db.query('INSERT INTO work_center_routes (work_center_id, category) VALUES ($1, $2)', [Number(v), k.slice(4)]);
    }
  });
  res.redirect('/work-centers');
});

// ---- on the order page -----------------------------------------------------------------
async function orderSection(o) {
  const { rows } = await query(`SELECT w.*, wc.name AS center_name,
      (SELECT count(*) FROM work_order_lines wl WHERE wl.work_order_id = w.work_order_id) AS line_count
    FROM work_orders w JOIN work_centers wc USING (work_center_id) WHERE w.order_id = $1 ORDER BY w.seq`, [o.order_id]);
  if (!rows.length) return '';
  const progress = new Map();
  for (const w of rows) {
    const ls = await WorkOrders.lines({ query }, w.work_order_id);
    progress.set(w.work_order_id, { good: ls.reduce((a, l) => a + l.good, 0), ordered: ls.reduce((a, l) => a + Number(l.qty_ordered), 0) });
  }
  return html`<section class="no-print" id="work-orders"><h2>Work orders</h2>
    <table class="list"><thead><tr><th>Work order</th><th>Center</th><th>Lines</th><th>Made</th><th>Operator</th><th>Planned</th><th>Status</th></tr></thead>
    <tbody>${rows.map((w) => html`<tr><td><a href="/work-orders/${w.work_order_id}">${o.order_number}-W${w.seq}</a>${w.order_rev ? html` <span class="muted small">Rev ${w.order_rev}</span>` : ''}</td>
      <td>${w.center_name}</td><td>${w.line_count}</td><td>${num(progress.get(w.work_order_id).good)} of ${num(progress.get(w.work_order_id).ordered)}</td>
      <td>${w.operator || ''}</td><td>${w.planned_start ? date(w.planned_start) : ''}</td><td>${badge(w.status)}</td></tr>`)}</tbody></table></section>`;
}

module.exports = router;
module.exports.orderSection = orderSection;
