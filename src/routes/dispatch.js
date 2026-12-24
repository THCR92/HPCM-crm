// Delivery, dispatch and pickup pages (Tyler 2026-12-23, Priority 9).
const express = require('express');
const { query, tx } = require('../db');
const { html, raw, layout, num } = require('../html');
const { need, can, userName, currentUser } = require('../auth');
const X = require('../dispatch');

const router = require('../async-router')();
const money = (n) => (n === null || n === undefined ? '—' : `${Number(n) < 0 ? '−' : ''}$${Math.abs(Number(n)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const iso = (d) => (!d ? '' : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
const dayName = (d) => new Date(`${iso(d)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const when = (d) => (d ? new Date(d).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' }) : '');
const hm = (t) => (t ? String(t).slice(0, 5) : '');
const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const optNum = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : Number(v));
const back = (res, to, msg, err = false) => res.redirect(`${to}${to.includes('?') ? '&' : '?'}${err ? 'error' : 'notice'}=${encodeURIComponent(msg)}`);
const flash = (q) => html`${q.notice ? html`<p class="notice">${q.notice}</p>` : ''}${q.error ? html`<p class="alert">${q.error}</p>` : ''}`;
const canPlan = () => can('dispatch');
const canWork = () => can('dispatch') || can('driver') || can('production');
const guard = async (res, to, fn) => {
  try { return await fn(); } catch (err) {
    if (err instanceof X.DispatchError || err instanceof require('../order-status').StatusError) { back(res, to, err.message, true); return null; }
    if (err instanceof require('../controls').ControlsError) { back(res, to, `${err.message} An Admin or Manager can approve an exception on the order page.`, true); return null; }
    throw err;
  }
};
const statusBadge = (s) => html`<span class="badge ship-${s}">${X.STATUS[s]}</span>`;
const checkList = (checks) => (checks.length ? html`<ul class="checks">${checks.map((c) => html`<li class="${c.blocking ? 'bad' : 'warn'}">${c.blocking ? '✗' : '!'} ${c.message}</li>`)}</ul>` : html`<p class="good">✓ Nothing holding it back.</p>`);

// ---- the order's Shipments box ------------------------------------------------------------------
async function orderSection(o) {
  if (!['confirmed', 'in_production', 'ready', 'completed', 'invoiced'].includes(o.status) || !canWork()) return '';
  const db = { query };
  const prog = await X.progress(db, o.order_id);
  const bs = await X.bundles(db, o.order_id);
  const { rows: ships } = await query('SELECT * FROM shipments WHERE order_id = $1 ORDER BY ship_no', [o.order_id]);
  const { rows: sites } = await query("SELECT * FROM customer_addresses WHERE customer_id = $1 AND active ORDER BY address_type = 'job_site' DESC, address_id DESC", [o.customer_id]);
  const free = bs.filter((b) => !b.shipment_id && !b.done_at);
  const open = ['confirmed', 'in_production', 'ready'].includes(o.status);
  const defKind = o.fulfillment === 'pickup' ? 'pickup' : o.fulfillment === 'run_on_site' ? 'run_on_site' : (Number(o.delivery_miles) > 100 ? 'regional_delivery' : 'local_delivery');
  return html`
  <section class="card no-print" id="shipments">
    <h2>Pickup and delivery</h2>
    <table class="small"><thead><tr><th>Line</th><th class="num">Pieces</th><th class="num">Packed</th><th class="num">Staged</th><th class="num">Loaded</th><th class="num">Shipped</th><th class="num">Delivered / picked up</th><th class="num">Still to go</th></tr></thead>
    <tbody>${prog.map((l) => html`<tr><td>${l.line_no}. ${l.name}${l.length_ft ? ` (${l.length_ft}')` : ''}</td>${['pieces', 'packed', 'staged', 'loaded', 'shipped', 'delivered', 'remaining'].map((k) => html`<td class="num">${num(l[k])}</td>`)}</tr>`)}</tbody></table>
    ${ships.length ? html`<ul>${ships.map((s) => html`<li><a href="/shipments/${s.shipment_id}">Shipment ${s.ship_no}</a>: ${X.KIND[s.kind]} ${statusBadge(s.status)}
      ${s.appt_on ? html` · ${dayName(s.appt_on)}${s.window_start ? ` ${hm(s.window_start)}–${hm(s.window_end)}` : ''}` : s.requested_on ? html` · asked for ${dayName(s.requested_on)}` : ''}</li>`)}</ul>` : ''}
    ${open && free.length ? html`<details ${ships.length ? '' : 'open'}><summary>New shipment (${free.length} bundle${free.length === 1 ? '' : 's'} not on one yet)</summary>
      <form method="post" action="/orders/${o.order_id}/shipments" class="grid2">
        <label>How<select name="kind">${Object.entries(X.KIND).map(([k, v]) => html`<option value="${k}" ${k === defKind ? 'selected' : ''}>${v}</option>`)}</select></label>
        <label>Job site<select name="address_id"><option value="">The order's job address${o.job_address_text ? `: ${o.job_address_text}` : ''}</option>
          ${sites.map((a) => html`<option value="${a.address_id}">${a.project_name || a.label || ''} ${a.line1}, ${a.city}</option>`)}</select></label>
        <label>Asked for (day)<input type="date" name="requested_on"></label>
        <label>Appointment<input type="date" name="appt_on"></label>
        <label>Window from<input type="time" name="window_start"></label><label>to<input type="time" name="window_end"></label>
        <label>Contact<input name="contact_name"></label><label>Contact phone<input name="contact_phone" type="tel"></label>
        <label class="span2">Instructions<input name="instructions" placeholder="Gate code, where to unload, who to call…"></label>
        <fieldset class="span2"><legend>Bundles going</legend><input type="hidden" name="picked" value="1">
          ${free.map((b) => html`<label class="check"><input type="checkbox" name="bundle_id" value="${b.bundle_id}" checked> Line ${b.line_no}, bundle ${b.seq} of ${b.of}: ${num(b.pieces)} ${b.product_name}${b.length_ft ? ` × ${b.length_ft}'` : ''}${b.packed_at ? '' : ' (not packed yet)'}</label>`)}</fieldset>
        <div class="span2"><button class="btn primary">Make the shipment</button> <span class="small muted">Untick bundles to send part now and the rest later.</span></div>
      </form></details>` : ''}
  </section>`;
}

router.post('/orders/:id(\\d+)/shipments', async (req, res) => {
  if (!canPlan() && !can('production') && !can('quotes')) return res.status(403).send('Not allowed');
  const id = Number(req.params.id); const b = req.body;
  // From the order page the ticks count (none ticked = none); without them, all the rest go.
  const ids = b.bundle_id !== undefined ? [].concat(b.bundle_id) : b.picked === '1' ? [] : null;
  const s = await guard(res, `/orders/${id}#shipments`, () => tx((db) => X.create(db, id, {
    kind: b.kind, bundleIds: ids, addressId: optNum(b.address_id), requestedOn: clean(b.requested_on), apptOn: clean(b.appt_on), windowStart: clean(b.window_start),
    windowEnd: clean(b.window_end), contactName: clean(b.contact_name), contactPhone: clean(b.contact_phone), instructions: clean(b.instructions), who: userName() })));
  if (!s) return;
  if (s.appt_on) await X.notify({ query }, s.shipment_id, s.kind === 'pickup' ? 'pickup_appt' : 'scheduled', iso(s.appt_on));
  res.redirect(`/shipments/${s.shipment_id}`);
});

// ---- one shipment --------------------------------------------------------------------------------
router.get('/shipments/:id(\\d+)', async (req, res) => {
  if (!canWork() && !can('quotes')) return res.status(403).send('Not allowed');
  const db = { query };
  let s;
  try { s = await X.load(db, Number(req.params.id)); } catch { return res.status(404).send('Not found'); }
  const checks = await X.releaseChecks(db, s.shipment_id);
  const { rows: exc } = await query('SELECT * FROM shipment_exceptions WHERE shipment_id = $1 ORDER BY exception_id', [s.shipment_id]);
  const { rows: photos } = await query('SELECT photo_id, kind FROM shipment_photos WHERE shipment_id = $1 ORDER BY photo_id', [s.shipment_id]);
  const { rows: events } = await query('SELECT * FROM bundle_events WHERE shipment_id = $1 ORDER BY event_id', [s.shipment_id]);
  const { rows: notices } = await query('SELECT * FROM shipment_notices WHERE shipment_id = $1 ORDER BY notice_id', [s.shipment_id]);
  const { rows: runs } = await query("SELECT r.*, d.name AS driver FROM dispatch_runs r LEFT JOIN drivers d USING (driver_id) WHERE r.status IN ('planned', 'loading') AND r.run_date >= current_date - 1 ORDER BY run_date, depart_at");
  const all = await X.bundles(db, s.order_id);
  const addable = all.filter((b) => !b.shipment_id && !b.done_at);
  const live = X.LIVE.includes(s.status);
  const cost = can('costs') && s.kind !== 'pickup' ? await X.shipmentCost(db, s.shipment_id) : null;
  const step = s.status === 'out' || s.status === 'arrived' || s.kind === 'pickup' ? 'deliver' : s.bundles.every((b) => b.staged_at) ? 'load' : 'stage';
  res.send(layout({ title: `Shipment ${s.label}`, active: '/dispatch', scripts: ['/signature.js'], body: html`
    <p><a href="/orders/${s.order_id}#shipments">← ${s.order_number}</a> · <a href="/dispatch?date=${iso(s.appt_on) || today()}">Dispatch</a></p>
    <h1>${s.label}: ${X.KIND[s.kind]} ${statusBadge(s.status)}</h1>
    ${flash(req.query)}
    <div class="grid2">
      <div class="card"><h2>${s.customer}</h2>
        <p>${s.job_name ? html`${s.job_name}<br>` : ''}${s.po_number ? html`PO ${s.po_number}<br>` : ''}
        ${X.atSite(s.kind) ? html`${s.address_text || html`<span class="alert">No address</span>`} ${s.address_text ? html`<a href="${X.navLink(s)}" target="_blank" rel="noopener">Map</a>` : ''}` : 'At our shop'}</p>
        <p>${s.contact_name || ''} ${s.contact_phone ? html`<a href="tel:${s.contact_phone}">${s.contact_phone}</a>` : ''} ${s.contact_email || ''}</p>
        ${s.instructions ? html`<p><strong>Instructions:</strong> ${s.instructions}</p>` : ''}
        ${s.kind === 'pickup' ? html`<p><strong>May pick up:</strong> ${s.pickup_contacts || html`<span class="muted">not listed on the customer page</span>`}</p>` : ''}
        <p class="small">Longest pieces ${s.max_length_ft ? `${s.max_length_ft}'` : '—'} · weight ${s.weight === null ? 'not known' : `about ${Math.round(s.weight)} lb (from gauge weights)`} · ${s.bundles.length} bundles
          ${s.miles ? html` · ${s.miles} miles from the shop` : ''}</p>
      </div>
      <div class="card"><h2>Before it goes</h2>${checkList(checks)}
        ${live && canPlan() ? html`<form method="post" action="/shipments/${s.shipment_id}/schedule" class="grid2">
          <label>Appointment<input type="date" name="appt_on" value="${iso(s.appt_on)}"></label>
          <label>Staging spot<input name="staging_location" value="${s.staging_location || ''}"></label>
          <label>Window from<input type="time" name="window_start" value="${hm(s.window_start)}"></label><label>to<input type="time" name="window_end" value="${hm(s.window_end)}"></label>
          ${s.kind === 'freight' ? html`<label>Carrier<input name="carrier" value="${s.carrier || ''}"></label><label>Tracking / PRO<input name="tracking_no" value="${s.tracking_no || ''}"></label>
            ${can('costs') ? html`<label>Freight cost ($)<input name="freight_cost" type="number" step="0.01" min="0" value="${s.freight_cost || ''}"></label>` : ''}` : ''}
          ${can('costs') && s.kind !== 'pickup' ? html`<label>Extra unloading cost ($)<input name="unloading_cost" type="number" step="0.01" min="0" value="${s.unloading_cost || ''}"></label>` : ''}
          <label class="span2">Instructions<input name="instructions" value="${s.instructions || ''}"></label>
          <div class="span2"><button class="btn">Save</button></div></form>` : ''}
        ${live && canPlan() && X.atSite(s.kind) && s.kind !== 'freight' ? html`<form method="post" action="/shipments/${s.shipment_id}/run" class="inline-form">
          <select name="run_id"><option value="">Not on a run</option>${runs.map((r) => html`<option value="${r.run_id}" ${r.run_id === s.run_id ? 'selected' : ''}>Run ${r.run_id}: ${dayName(r.run_date)} ${hm(r.depart_at)} ${r.driver || ''}</option>`)}</select>
          <button class="btn small">Put on run</button> <a class="small" href="/dispatch?date=${iso(s.appt_on) || today()}">New run…</a></form>` : ''}
        ${s.run_id ? html`<p class="small">On <a href="/dispatch/runs/${s.run_id}">run ${s.run_id}</a>, stop ${s.stop_seq || ''}.</p>` : ''}
      </div>
    </div>
    <h2>Bundles</h2>
    ${live ? html`<form method="post" action="/shipments/${s.shipment_id}/scan" class="card scan-big">
      <label>Scan a bundle <input name="code" autofocus autocomplete="off" placeholder="Scan, or type a code like B123"></label>
      <select name="step"><option value="stage" ${step === 'stage' ? 'selected' : ''}>Staged</option><option value="load" ${step === 'load' ? 'selected' : ''}>Loaded</option>
        <option value="deliver" ${step === 'deliver' ? 'selected' : ''}>${s.kind === 'pickup' ? 'Picked up' : 'Delivered'}</option></select>
      <button class="btn primary">Check</button></form>` : ''}
    <table class="list"><thead><tr><th>Bundle</th><th>Where</th><th>Packed</th><th>Staged</th><th>Loaded</th><th>${s.kind === 'pickup' ? 'Picked up' : 'Delivered'}</th><th></th></tr></thead><tbody>
      ${s.bundles.map((b) => html`<tr><td>B${b.bundle_id} · line ${b.line_no}, ${b.seq} of ${b.of}: ${num(b.pieces)} ${b.product_name}${b.length_ft ? ` × ${b.length_ft}'` : ''} ${b.color || ''} ${b.gauge ? `${b.gauge} ga` : ''}</td>
        <td>${b.location || ''}</td><td>${b.packed_at ? '✓' : html`<span class="warn-text">no</span>`}</td><td>${b.staged_at ? '✓' : ''}</td><td>${b.loaded_at ? '✓' : ''}</td><td>${b.done_at ? '✓' : ''}</td>
        <td>${live && canPlan() && !b.done_at ? html`<form method="post" action="/shipments/${s.shipment_id}/bundles/${b.bundle_id}/remove" class="inline"><input name="note" placeholder="Why off" required size="10"><button class="btn small">Take off</button></form>` : ''}</td></tr>`)}
    </tbody></table>
    ${live && canPlan() && addable.length ? html`<form method="post" action="/shipments/${s.shipment_id}/bundles" class="inline-form"><select name="bundle_id">${addable.map((b) => html`<option value="${b.bundle_id}">Line ${b.line_no} bundle ${b.seq}: ${num(b.pieces)} ${b.product_name}</option>`)}</select>
      <input name="note" placeholder="Why (kept in the history)"><button class="btn small">Add bundle</button></form>` : ''}
    ${live ? html`
    <div class="actions">
      ${s.kind !== 'pickup' ? html`
        ${['planned', 'scheduled'].includes(s.status) ? html`<form method="post" action="/shipments/${s.shipment_id}/status" class="inline"><input type="hidden" name="to" value="loaded"><button class="btn">Loaded</button></form>` : ''}
        ${['planned', 'scheduled', 'loaded'].includes(s.status) ? html`<form method="post" action="/shipments/${s.shipment_id}/status" class="inline"><input type="hidden" name="to" value="out"><button class="btn">Left the shop</button></form>` : ''}
        ${['out', 'loaded', 'scheduled'].includes(s.status) ? html`<form method="post" action="/shipments/${s.shipment_id}/status" class="inline"><input type="hidden" name="to" value="arrived"><button class="btn">Arrived</button></form>` : ''}` : ''}
    </div>
    <form method="post" action="/shipments/${s.shipment_id}/complete" class="card grid2 sign-form" id="complete">
      <h2 class="span2">${s.kind === 'pickup' ? 'Hand over to the customer' : 'Delivered'}</h2>
      <label>Received by *<input name="recipient_name" required></label>
      ${s.kind === 'pickup' ? html`<label>ID checked (type and last 4)<input name="recipient_id" placeholder="WY DL 1234"></label>` : ''}
      <div class="span2"><span class="small">Signature</span><canvas class="sig" width="600" height="160"></canvas><input type="hidden" name="signature">
        <button type="button" class="btn small sig-clear">Clear</button></div>
      <label class="check span2"><input type="checkbox" name="all_bundles" value="1" ${s.bundles.some((b) => b.done_at) ? '' : 'checked'}> All bundles on this shipment (else only the ones scanned)</label>
      <label class="span2">Note<input name="note"></label>
      <div class="span2"><button class="btn primary">${s.kind === 'pickup' ? 'Picked up' : 'Mark delivered'}</button>
        <span class="small muted">Bundles not handed over come off this shipment and go back to the order.</span></div>
    </form>
    <details class="card"><summary>Didn't happen, or moved</summary>
      <form method="post" action="/shipments/${s.shipment_id}/fail" class="inline-form"><select name="kind">${Object.entries(X.EXCEPTIONS).filter(([k]) => !['rescheduled', 'shortage'].includes(k)).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select>
        <input name="note" placeholder="What happened"><button class="btn">Failed: bring it back</button></form>
      <form method="post" action="/shipments/${s.shipment_id}/reschedule" class="inline-form"><input type="date" name="appt_on" required><input type="time" name="window_start"><input type="time" name="window_end">
        <select name="kind"><option value="rescheduled">Rescheduled</option><option value="weather">Weather</option><option value="customer_unavailable">Customer asked</option><option value="equipment">Equipment</option></select>
        <input name="note" placeholder="Why"><button class="btn">Move it</button></form>
      <form method="post" action="/shipments/${s.shipment_id}/exception" class="inline-form"><select name="kind">${Object.entries(X.EXCEPTIONS).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select>
        <input name="note" placeholder="Damage, shortage…" required><button class="btn">Report a problem</button></form>
      ${canPlan() ? html`<form method="post" action="/shipments/${s.shipment_id}/cancel" class="inline-form"><input name="note" placeholder="Why cancel" required><button class="btn">Cancel this shipment</button></form>` : ''}
    </details>` : html`
    ${s.done_at ? html`<p>${X.STATUS[s.status]} ${when(s.done_at)} by ${s.done_by}, received by <strong>${s.recipient_name}</strong>${s.recipient_id ? ` (ID ${s.recipient_id})` : ''}.</p>
      ${s.signature ? html`<img src="${s.signature}" alt="Signature" class="sig-img">` : ''}` : ''}
    ${s.failed_reason ? html`<p class="alert">Failed: ${s.failed_reason}</p>` : ''}`}
    <h2>Photos</h2>
    <p>${photos.map((p) => html`<a href="/shipments/photo/${p.photo_id}" target="_blank"><img src="/shipments/photo/${p.photo_id}" alt="${p.kind}" class="thumb"></a>`)}</p>
    <label class="btn">Add photos<input type="file" accept="image/*" capture="environment" multiple hidden class="ship-photo" data-url="/shipments/${s.shipment_id}/photos?kind=${s.kind === 'pickup' ? 'pickup' : 'delivery'}"></label>
    ${exc.length ? html`<h2>Problems</h2><ul>${exc.map((e) => html`<li>${X.EXCEPTIONS[e.kind]}: ${e.note || ''} <span class="muted small">${e.reported_by} ${when(e.reported_at)}</span></li>`)}</ul>` : ''}
    ${cost ? html`<p class="small">Delivery cost: ${money(cost.total)} (run share ${money(cost.run)}, freight ${money(cost.freight)}, unloading ${money(cost.unloading)})${cost.missing.length ? html` <span class="warn-text">Missing: ${cost.missing.join('; ')}</span>` : ''}</p>` : ''}
    ${notices.length ? html`<p class="small muted">Customer news: ${notices.map((n) => `${n.kind} (${n.status})`).join(', ')}</p>` : ''}
    <details><summary>History</summary><ul class="small">${events.map((e) => html`<li>${when(e.occurred_at)} ${e.performed_by}: ${e.action}${e.bundle_id ? ` B${e.bundle_id}` : ''}${e.detail ? `: ${e.detail}` : ''}</li>`)}</ul></details>` }));
});

const sBack = (id) => `/shipments/${id}`;
const act = (path, fn, perm = canWork) => router.post(`/shipments/:id(\\d+)/${path}`, async (req, res) => {
  if (!perm()) return res.status(403).send('Not allowed');
  const id = Number(req.params.id);
  const out = await guard(res, sBack(id), () => tx((db) => fn(db, id, req.body)));
  if (out === null) return;
  require('../qbo-queue').kick();
  back(res, out && out.to ? out.to : sBack(id), (out && out.msg) || 'Saved.');
});
act('scan', async (db, id, b) => {
  const r = await X.scan(db, id, String(b.code || ''), b.step, userName());
  return { msg: `${r.already ? 'Already done: ' : '✓ '}line ${r.bundle.line_no}, bundle ${r.bundle.seq} of ${r.bundle.of} (${num(r.bundle.pieces)} ${r.bundle.product_name}).` };
});
act('status', async (db, id, b) => { await X.setStatus(db, id, b.to, userName()); return { msg: X.STATUS[b.to] }; });
act('complete', async (db, id, b) => {
  const { rows: [p] } = await db.query('SELECT count(*)::int AS n FROM shipment_photos WHERE shipment_id = $1', [id]);
  const r = await X.complete(db, id, { recipientName: b.recipient_name, recipientId: clean(b.recipient_id), signature: clean(b.signature), note: clean(b.note),
    allBundles: b.all_bundles === '1', who: userName(), hasPhoto: p.n > 0 });
  return { msg: `${X.STATUS[r.status]}: ${r.handed} bundle${r.handed === 1 ? '' : 's'}.${r.short ? ` ${r.short} not handed over went back to the order.` : ''}${r.orderCompleted ? ' The order is completed.' : ''}` };
});
act('fail', async (db, id, b) => { await X.fail(db, id, { kind: b.kind, note: clean(b.note), who: userName() }); return { msg: 'Marked failed. The bundles are back on the order to send again.' }; });
act('reschedule', async (db, id, b) => { await X.reschedule(db, id, { apptOn: clean(b.appt_on), windowStart: clean(b.window_start), windowEnd: clean(b.window_end), kind: b.kind, note: clean(b.note), who: userName() }); return { msg: 'Moved.' }; });
act('exception', async (db, id, b) => {
  if (!X.EXCEPTIONS[b.kind] || !clean(b.note)) throw new X.DispatchError('Pick what and say what happened.');
  await db.query('INSERT INTO shipment_exceptions (shipment_id, kind, note, reported_by) VALUES ($1, $2, $3, $4)', [id, b.kind, clean(b.note), userName()]);
  return { msg: 'Problem recorded.' };
});
act('cancel', async (db, id, b) => { await X.cancel(db, id, userName(), clean(b.note)); return { msg: 'Cancelled. Its bundles are back on the order.' }; }, canPlan);
act('schedule', async (db, id, b) => {
  const s = await X.load(db, id, { lock: true });
  await db.query(`UPDATE shipments SET appt_on = $2, window_start = $3, window_end = $4, staging_location = $5, instructions = $6, carrier = COALESCE($7, carrier),
      tracking_no = COALESCE($8, tracking_no), freight_cost = CASE WHEN $11 THEN $9 ELSE freight_cost END, unloading_cost = CASE WHEN $11 THEN $10 ELSE unloading_cost END,
      appt_status = CASE WHEN $2::date IS NOT NULL THEN 'confirmed' ELSE appt_status END, status = CASE WHEN status = 'planned' AND $2::date IS NOT NULL THEN 'scheduled' ELSE status END
    WHERE shipment_id = $1`, [id, clean(b.appt_on), clean(b.window_start), clean(b.window_end), clean(b.staging_location), clean(b.instructions), clean(b.carrier), clean(b.tracking_no),
    optNum(b.freight_cost), optNum(b.unloading_cost), can('costs')]);
  if (clean(b.staging_location)) await db.query('UPDATE order_bundles SET location = $2 WHERE bundle_id IN (SELECT bundle_id FROM shipment_bundles WHERE shipment_id = $1 AND live)', [id, clean(b.staging_location)]);
  if (clean(b.appt_on) && clean(b.appt_on) !== iso(s.appt_on)) {
    if (s.appt_on) await X.notify(db, id, 'delayed', clean(b.appt_on));
    await X.notify(db, id, s.kind === 'pickup' ? 'pickup_appt' : 'scheduled', `${clean(b.appt_on)} ${clean(b.window_start) || ''}`);
  }
  return { msg: 'Saved.' };
}, canPlan);
act('run', async (db, id, b) => { await X.assign(db, id, optNum(b.run_id), userName()); return { msg: b.run_id ? 'On the run.' : 'Off the run.' }; }, canPlan);
act('bundles', async (db, id, b) => { await X.addBundle(db, id, Number(b.bundle_id), userName(), clean(b.note)); return { msg: 'Bundle added.' }; }, canPlan);
router.post('/shipments/:id(\\d+)/bundles/:bid(\\d+)/remove', async (req, res) => {
  if (!canPlan()) return res.status(403).send('Not allowed');
  const id = Number(req.params.id);
  if (await guard(res, sBack(id), () => tx((db) => X.removeBundle(db, id, Number(req.params.bid), userName(), req.body.note))) === null) return;
  back(res, sBack(id), 'Taken off. It\'s back on the order.');
});
router.post('/shipments/:id(\\d+)/photos', express.raw({ type: () => true, limit: 15 * 1024 * 1024 }), async (req, res) => {
  if (!canWork() && !can('quotes')) return res.status(403).json({ error: 'Not allowed' });
  const type = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('image/') || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'That isn\'t a photo.' });
  const kind = ['delivery', 'pickup', 'load', 'damage'].includes(req.query.kind) ? req.query.kind : 'delivery';
  const token = req.get('x-token') || null;
  const out = await tx((db) => X.once(db, token, Number(req.params.id), 'photo', async () => {
    const { rows: [p] } = await db.query('INSERT INTO shipment_photos (shipment_id, kind, content_type, data, uploaded_by) VALUES ($1, $2, $3, $4, $5) RETURNING photo_id',
      [Number(req.params.id), kind, type, req.body, userName()]);
    return { photo_id: p.photo_id };
  }));
  res.json({ ok: true, ...out });
});
router.get('/shipments/photo/:id(\\d+)', async (req, res) => {
  if (!canWork() && !can('quotes')) return res.status(403).send('Not allowed');
  const { rows: [p] } = await query('SELECT content_type, data FROM shipment_photos WHERE photo_id = $1', [Number(req.params.id)]);
  if (!p) return res.status(404).send('Not found');
  res.type(p.content_type).send(p.data);
});

// ---- dispatch calendar --------------------------------------------------------------------------
router.get('/dispatch', need('dispatch', 'driver'), async (req, res) => {
  const view = ['day', 'week', 'month'].includes(req.query.view) ? req.query.view : 'week';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : today();
  const d0 = new Date(`${date}T12:00:00Z`);
  let from; let to;
  if (view === 'day') { from = date; to = date; } else if (view === 'week') {
    const m = new Date(d0); m.setUTCDate(m.getUTCDate() - ((m.getUTCDay() + 6) % 7)); from = iso(m); const e = new Date(m); e.setUTCDate(e.getUTCDate() + 6); to = iso(e);
  } else { from = `${date.slice(0, 7)}-01`; const e = new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() + 1, 0)); to = iso(e); }
  const f = req.query;
  const { rows: runs } = await query(`SELECT r.*, d.name AS driver, t.name AS truck, tr.name AS trailer FROM dispatch_runs r LEFT JOIN drivers d USING (driver_id)
    LEFT JOIN vehicles t ON t.vehicle_id = r.truck_id LEFT JOIN vehicles tr ON tr.vehicle_id = r.trailer_id
    WHERE r.run_date BETWEEN $1 AND $2 AND r.status <> 'cancelled' AND ($3::int IS NULL OR r.driver_id = $3) AND ($4::int IS NULL OR r.truck_id = $4 OR r.trailer_id = $4)
    ORDER BY r.run_date, r.depart_at NULLS LAST, r.run_id`, [from, to, optNum(f.driver), optNum(f.vehicle)]);
  const db = { query };
  for (const r of runs) { r.stops = await X.runStops(db, r.run_id); r.conflicts = view === 'month' ? [] : await X.runConflicts(db, r.run_id); }
  const { rows: pickups } = await query(`SELECT s.*, o.order_number, c.display_name FROM shipments s JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE s.kind = 'pickup' AND s.status IN ('planned', 'scheduled', 'loaded') AND s.appt_on BETWEEN $1 AND $2 ORDER BY s.appt_on, s.window_start`, [from, to]);
  const { rows: queue } = await query(`SELECT s.*, o.order_number, o.status::text AS order_status, o.need_by, c.display_name FROM shipments s JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE s.run_id IS NULL AND s.kind NOT IN ('pickup', 'freight') AND s.status IN ('planned', 'scheduled') AND ($1::text IS NULL OR c.display_name ILIKE '%' || $1 || '%' OR o.order_number ILIKE '%' || $1 || '%')
    ORDER BY COALESCE(s.appt_on, s.requested_on, o.need_by), s.shipment_id`, [clean(f.q)]);
  const { rows: freight } = await query(`SELECT s.*, o.order_number, c.display_name FROM shipments s JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE s.kind = 'freight' AND s.status IN ('planned', 'scheduled', 'loaded', 'out') ORDER BY s.appt_on NULLS LAST`);
  const { rows: noShip } = await query(`SELECT o.order_id, o.order_number, o.status::text AS status, o.fulfillment::text AS fulfillment, o.need_by, c.display_name FROM orders o JOIN customers c USING (customer_id)
    WHERE o.status IN ('in_production', 'ready') AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.order_id AND s.status NOT IN ('cancelled', 'failed'))
    ORDER BY o.need_by NULLS LAST LIMIT 40`);
  const { rows: drivers } = await query('SELECT * FROM drivers WHERE active ORDER BY name');
  const { rows: vehicles } = await query('SELECT * FROM vehicles WHERE active ORDER BY kind, name');
  const days = [];
  for (let x = new Date(`${from}T12:00:00Z`); iso(x) <= to; x.setUTCDate(x.getUTCDate() + 1)) days.push(iso(x));
  const shift = (n) => { const x = new Date(d0); if (view === 'month') x.setUTCMonth(x.getUTCMonth() + n); else x.setUTCDate(x.getUTCDate() + n * (view === 'week' ? 7 : 1)); return iso(x); };
  const qs = (o) => new URLSearchParams({ view, date, ...(f.driver ? { driver: f.driver } : {}), ...(f.vehicle ? { vehicle: f.vehicle } : {}), ...o }).toString();
  const runCard = (r) => {
    const bundles = r.stops.reduce((t, s) => t + s.bundles.length, 0);
    const longest = r.stops.reduce((m, s) => Math.max(m, s.max_length_ft || 0), 0);
    const weight = r.stops.some((s) => s.weight === null) ? null : r.stops.reduce((t, s) => t + s.weight, 0);
    const bad = r.conflicts.filter((c) => c.blocking);
    return html`<div class="run-card ${bad.length ? 'has-conflict' : ''}"><a href="/dispatch/runs/${r.run_id}"><strong>Run ${r.run_id}</strong></a> ${hm(r.depart_at)}${r.return_est ? `–${hm(r.return_est)}` : ''}
      <span class="badge">${r.status}</span><br><span class="small">${r.driver || 'No driver'} · ${r.truck || 'No truck'}${r.trailer ? ` + ${r.trailer}` : ''}</span>
      <ol class="small">${r.stops.map((s) => html`<li><a href="/shipments/${s.shipment_id}">${s.label}</a> ${s.customer}, ${s.address_text ? s.address_text.split(',').slice(-2).join(',') : '?'}
        ${s.window_start ? ` ${hm(s.window_start)}–${hm(s.window_end)}` : ''} ${statusBadge(s.status)} ${s.appt_status === 'confirmed' ? html`<span class="muted">appt confirmed</span>` : s.appt_status === 'requested' ? html`<span class="muted">appt asked for</span>` : ''}</li>`)}</ol>
      <span class="small">${bundles} bundle${bundles === 1 ? '' : 's'} · longest ${longest || '—'}' · ${weight === null ? 'weight ?' : `~${Math.round(weight)} lb`}${r.planned_miles ? ` · ${r.planned_miles} mi` : ''}</span>
      ${bad.length ? html`<ul class="small checks">${bad.slice(0, 4).map((c) => html`<li class="bad">✗ ${c.message}</li>`)}${bad.length > 4 ? html`<li>${bad.length - 4} more…</li>` : ''}</ul>` : ''}
      ${r.conflicts.length > bad.length ? html`<span class="small warn-text">${r.conflicts.length - bad.length} to check</span>` : ''}</div>`;
  };
  res.send(layout({ title: 'Dispatch', active: '/dispatch', body: html`
    <div class="page-head"><h1>Dispatch</h1><div class="actions"><a class="btn" href="/driver">Driver screen</a><a class="btn" href="/pickups">Pickups</a>
      ${canPlan() ? html`<a class="btn" href="/dispatch/equipment">Trucks, trailers and drivers</a>` : ''}<a class="btn" href="/dispatch/reports">Reports</a></div></div>
    ${flash(req.query)}
    <form class="filters"><input type="hidden" name="date" value="${date}">
      <label>View<select name="view">${['day', 'week', 'month'].map((v) => html`<option ${v === view ? 'selected' : ''}>${v}</option>`)}</select></label>
      <label>Driver<select name="driver"><option value="">All</option>${drivers.map((d) => html`<option value="${d.driver_id}" ${String(d.driver_id) === f.driver ? 'selected' : ''}>${d.name}</option>`)}</select></label>
      <label>Truck or trailer<select name="vehicle"><option value="">All</option>${vehicles.map((v) => html`<option value="${v.vehicle_id}" ${String(v.vehicle_id) === f.vehicle ? 'selected' : ''}>${v.name}</option>`)}</select></label>
      <label>Customer or order<input name="q" value="${f.q || ''}"></label><button class="btn">Show</button>
      <a class="btn" href="?${qs({ date: shift(-1) })}">‹ Earlier</a><a class="btn" href="?${qs({ date: today() })}">Today</a><a class="btn" href="?${qs({ date: shift(1) })}">Later ›</a></form>
    <p class="small muted">Truck, trailer and load warnings use only what's entered under Trucks, trailers and drivers. They're planning help, not a safety clearance: the driver or dispatcher checks every load, truck and route.</p>
    <div class="dispatch-grid ${view}">
      ${days.map((d) => html`<div class="dispatch-day ${d === today() ? 'today' : ''}"><h3><a href="?${qs({ view: 'day', date: d })}">${dayName(d)}</a></h3>
        ${runs.filter((r) => iso(r.run_date) === d).map(runCard)}
        ${pickups.filter((p) => iso(p.appt_on) === d).map((p) => html`<div class="run-card pickup"><a href="/shipments/${p.shipment_id}">Pickup ${p.order_number}</a> ${p.display_name} ${hm(p.window_start)}</div>`)}
        ${canPlan() && view !== 'month' ? html`<form method="post" action="/dispatch/runs" class="small new-run"><input type="hidden" name="run_date" value="${d}"><button class="btn small">+ Run</button></form>` : ''}
      </div>`)}
    </div>
    <h2>Deliveries not on a run (${queue.length})</h2>
    <table class="list"><thead><tr><th>Shipment</th><th>Customer</th><th>Where</th><th>Asked / appt</th><th>Order</th><th></th></tr></thead><tbody>
      ${queue.map((s) => html`<tr><td><a href="/shipments/${s.shipment_id}">${s.order_number}-S${s.ship_no}</a> ${X.KIND[s.kind]}</td><td>${s.display_name}</td><td>${s.address_text || html`<span class="warn-text">no address</span>`}</td>
        <td>${s.appt_on ? dayName(s.appt_on) : s.requested_on ? `asked ${dayName(s.requested_on)}` : s.need_by ? `need by ${dayName(s.need_by)}` : ''}</td><td>${s.order_status}</td>
        <td>${canPlan() ? html`<form method="post" action="/shipments/${s.shipment_id}/run" class="inline"><select name="run_id">${runs.filter((r) => ['planned', 'loading'].includes(r.status)).map((r) => html`<option value="${r.run_id}">Run ${r.run_id} ${dayName(r.run_date)}</option>`)}</select><button class="btn small">Put on run</button></form>` : ''}</td></tr>`)}
    </tbody></table>
    ${freight.length ? html`<h2>Freight</h2><ul>${freight.map((s) => html`<li><a href="/shipments/${s.shipment_id}">${s.order_number}-S${s.ship_no}</a> ${s.display_name}: ${s.carrier || 'carrier not set'} ${statusBadge(s.status)}</li>`)}</ul>` : ''}
    ${noShip.length ? html`<h2>In production or ready, no shipment yet</h2><ul class="small">${noShip.map((o) => html`<li><a href="/orders/${o.order_id}#shipments">${o.order_number}</a> ${o.display_name}: ${o.fulfillment.replace(/_/g, ' ')}, ${o.status}${o.need_by ? `, need by ${dayName(o.need_by)}` : ''}</li>`)}</ul>` : ''}` }));
});

router.post('/dispatch/runs', need('dispatch'), async (req, res) => {
  const { rows: [r] } = await query("INSERT INTO dispatch_runs (run_date, depart_at, created_by) VALUES ($1, COALESCE($2::time, '07:00'), $3) RETURNING run_id", [req.body.run_date || today(), clean(req.body.depart_at), userName()]);
  res.redirect(`/dispatch/runs/${r.run_id}`);
});

router.get('/dispatch/runs/:id(\\d+)', need('dispatch', 'driver'), async (req, res) => {
  const db = { query };
  const { rows: [r] } = await query(`SELECT r.*, d.name AS driver FROM dispatch_runs r LEFT JOIN drivers d USING (driver_id) WHERE run_id = $1`, [Number(req.params.id)]);
  if (!r) return res.status(404).send('Not found');
  const stops = await X.runStops(db, r.run_id);
  const conflicts = await X.runConflicts(db, r.run_id);
  const { rows: drivers } = await query('SELECT * FROM drivers WHERE active ORDER BY name');
  const { rows: vehicles } = await query('SELECT * FROM vehicles WHERE active ORDER BY kind, name');
  const cost = can('costs') ? await X.runCost(db, r.run_id) : null;
  const sug = r.route_detail && r.route_detail.suggested ? r.route_detail.suggested : null;
  const sameOrder = sug && sug.join(',') === stops.map((s) => s.shipment_id).join(',');
  const { rows: queue } = await query(`SELECT s.shipment_id, s.ship_no, o.order_number, c.display_name FROM shipments s JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE s.run_id IS NULL AND s.kind NOT IN ('pickup', 'freight') AND s.status IN ('planned', 'scheduled') ORDER BY s.shipment_id`);
  const edit = canPlan() && ['planned', 'loading'].includes(r.status);
  res.send(layout({ title: `Run ${r.run_id}`, active: '/dispatch', body: html`
    <p><a href="/dispatch?date=${iso(r.run_date)}">← Dispatch</a></p>
    <h1>Run ${r.run_id}: ${dayName(r.run_date)} <span class="badge">${r.status}</span></h1>
    ${flash(req.query)}
    ${edit ? html`<form method="post" action="/dispatch/runs/${r.run_id}" class="grid2 card"><input type="hidden" name="version" value="${r.version}">
      <label>Day<input type="date" name="run_date" value="${iso(r.run_date)}"></label>
      <label>Leaves<input type="time" name="depart_at" value="${hm(r.depart_at)}"></label><label>Back about<input type="time" name="return_est" value="${hm(r.return_est)}"></label>
      <label>Driver<select name="driver_id"><option value="">—</option>${drivers.map((d) => html`<option value="${d.driver_id}" ${d.driver_id === r.driver_id ? 'selected' : ''}>${d.name}</option>`)}</select></label>
      <label>Truck<select name="truck_id"><option value="">—</option>${vehicles.filter((v) => v.kind !== 'trailer').map((v) => html`<option value="${v.vehicle_id}" ${v.vehicle_id === r.truck_id ? 'selected' : ''}>${v.name}</option>`)}</select></label>
      <label>Trailer<select name="trailer_id"><option value="">None</option>${vehicles.filter((v) => v.kind === 'trailer').map((v) => html`<option value="${v.vehicle_id}" ${v.vehicle_id === r.trailer_id ? 'selected' : ''}>${v.name}</option>`)}</select></label>
      <label class="span2">Notes<input name="notes" value="${r.notes || ''}"></label>
      <div class="span2"><button class="btn primary">Save</button></div></form>` : html`<p>${r.driver || 'No driver'} · leaves ${hm(r.depart_at)}${r.return_est ? `, back about ${hm(r.return_est)}` : ''}</p>`}
    <h2>Checks</h2>${checkList(conflicts)}
    <p class="small muted">These checks use only what's on record. They're planning help, not a safety clearance.</p>
    ${edit ? html`<form method="post" action="/dispatch/runs/${r.run_id}/review" class="card"><label class="check"><input type="checkbox" name="ok" value="1" required>
      I checked the truck and trailer, the load (length, weight, tie-down), job site access and the route for this run.</label> <button class="btn">Reviewed</button>
      ${r.reviewed_at ? html`<span class="small">Last reviewed by ${r.reviewed_by} ${when(r.reviewed_at)}</span>` : ''}</form>` : r.reviewed_at ? html`<p class="small">Reviewed by ${r.reviewed_by} ${when(r.reviewed_at)}.</p>` : ''}
    <h2>Stops</h2>
    <table class="list"><thead><tr><th>#</th><th>Shipment</th><th>Where</th><th>Window</th><th>Bundles</th><th>Longest</th><th>Status</th><th></th></tr></thead><tbody>
      ${stops.map((s, i) => html`<tr><td>${i + 1}</td><td><a href="/shipments/${s.shipment_id}">${s.label}</a> ${s.customer}</td><td>${s.address_text || ''} <a href="${X.navLink(s)}" target="_blank" rel="noopener">map</a></td>
        <td>${s.window_start ? `${hm(s.window_start)}–${hm(s.window_end)}` : ''}</td><td>${s.bundles.length}</td><td>${s.max_length_ft || ''}'</td><td>${statusBadge(s.status)}</td>
        <td>${edit ? html`<form method="post" action="/dispatch/runs/${r.run_id}/move" class="inline"><input type="hidden" name="shipment_id" value="${s.shipment_id}">
          <button class="btn small" name="dir" value="up" ${i === 0 ? 'disabled' : ''}>↑</button><button class="btn small" name="dir" value="down" ${i === stops.length - 1 ? 'disabled' : ''}>↓</button></form>
          <form method="post" action="/shipments/${s.shipment_id}/run" class="inline"><input type="hidden" name="run_id" value=""><button class="btn small">Off</button></form>` : ''}</td></tr>`)}
    </tbody></table>
    ${edit && queue.length ? html`<form method="post" action="/dispatch/runs/${r.run_id}/add" class="inline-form"><select name="shipment_id">${queue.map((q) => html`<option value="${q.shipment_id}">${q.order_number}-S${q.ship_no} ${q.display_name}</option>`)}</select><button class="btn small">Add a stop</button></form>` : ''}
    <h2>Route</h2>
    ${r.planned_miles ? html`<p>About <strong>${r.planned_miles} miles</strong>${r.planned_minutes ? html`, <strong>${Math.floor(r.planned_minutes / 60)} h ${r.planned_minutes % 60} min</strong> with loading and unloading` : ''}${r.route_detail && r.route_detail.rough ? ' (rough: the map service didn\'t answer)' : ''}.
      ${r.depart_at && r.planned_minutes ? html` Back about ${new Date(Date.UTC(2000, 0, 1, Number(hm(r.depart_at).slice(0, 2)), Number(hm(r.depart_at).slice(3)) + r.planned_minutes)).toISOString().slice(11, 16)}.` : ''}</p>` : html`<p class="muted">Not planned yet.</p>`}
    ${r.route_detail && r.route_detail.missing && r.route_detail.missing.length ? html`<p class="warn-text">Couldn't find on the map: ${r.route_detail.missing.join(', ')}.</p>` : ''}
    ${stops.length ? html`<p><a class="btn" href="${X.routeLink(stops)}" target="_blank" rel="noopener">Open the route in Google Maps</a></p>` : ''}
    ${edit ? html`<form method="post" action="/dispatch/runs/${r.run_id}/plan" class="inline"><button class="btn">Plan the route</button></form>
      ${sug && !sameOrder ? html`<form method="post" action="/dispatch/runs/${r.run_id}/use-suggested" class="inline"><button class="btn primary">Use the suggested order: ${sug.map((id) => (stops.find((s) => s.shipment_id === id) || {}).label).join(' → ')}</button></form>` : ''}
      <p class="small muted">Free map services (the same ones used for delivery charges). A suggestion only: check access, low bridges, weight limits and road restrictions.</p>` : ''}
    ${canPlan() ? html`<h2>Out and back</h2><form method="post" action="/dispatch/runs/${r.run_id}/trip" class="grid2">
      <label>Odometer out<input name="start_odometer" type="number" step="0.1" value="${r.start_odometer || ''}"></label><label>Odometer back<input name="end_odometer" type="number" step="0.1" value="${r.end_odometer || ''}"></label>
      <label>Actual miles<input name="actual_miles" type="number" step="0.1" value="${r.actual_miles || ''}"></label>
      ${can('costs') ? html`<label>Fuel ($)<input name="fuel_cost" type="number" step="0.01" value="${r.fuel_cost || ''}"></label><label>Other cost ($)<input name="other_cost" type="number" step="0.01" value="${r.other_cost || ''}"></label>` : ''}
      <div class="span2"><button class="btn">Save</button>
        ${r.status === 'planned' || r.status === 'loading' ? html`<button class="btn" name="state" value="out">Left the shop</button>` : ''}
        ${r.status === 'out' ? html`<button class="btn" name="state" value="done">Back at the shop</button>` : ''}
        ${['planned', 'loading'].includes(r.status) ? html`<button class="btn" name="state" value="cancelled">Cancel run</button>` : ''}</div></form>` : ''}
    ${cost ? html`<h2>Cost</h2><p>${money(cost.total)}: truck ${money(cost.truck)}, trailer ${money(cost.trailer)}, fuel ${money(cost.fuel)}, driver ${money(cost.driver)}${cost.hours !== null ? ` (${cost.hours} h)` : ''}, other ${money(cost.other)} · ${cost.miles ?? '?'} miles.
      ${cost.missing.length ? html`<br><span class="warn-text">Missing: ${cost.missing.join('; ')}</span>` : ''}</p>
      <p class="small muted">Split between stops by their miles from the shop. Fuel and driver aren't added when the truck's cost per mile already includes them.</p>` : ''}` }));
});

const rBack = (id) => `/dispatch/runs/${id}`;
const runAct = (path, fn) => router.post(`/dispatch/runs/:id(\\d+)/${path}`, need('dispatch'), async (req, res) => {
  const id = Number(req.params.id);
  const out = await guard(res, rBack(id), () => tx((db) => fn(db, id, req.body)));
  if (out === null) return;
  back(res, rBack(id), (out && out.msg) || 'Saved.');
});
router.post('/dispatch/runs/:id(\\d+)', need('dispatch'), async (req, res) => {
  const id = Number(req.params.id); const b = req.body;
  const { rowCount } = await query(`UPDATE dispatch_runs SET run_date = $2, depart_at = $3, return_est = $4, driver_id = $5, truck_id = $6, trailer_id = $7, notes = $8,
      version = version + 1, reviewed_at = NULL, reviewed_by = NULL WHERE run_id = $1 AND version = $9`,
  [id, b.run_date, clean(b.depart_at), clean(b.return_est), optNum(b.driver_id), optNum(b.truck_id), optNum(b.trailer_id), clean(b.notes), Number(b.version)]);
  if (!rowCount) return back(res, rBack(id), 'Someone else changed this run. Here it is now; make your change again.', true);
  await query('UPDATE shipments SET appt_on = $2 WHERE run_id = $1 AND appt_on IS DISTINCT FROM $2', [id, b.run_date]);
  back(res, rBack(id), 'Saved.');
});
runAct('review', async (db, id, b) => {
  if (b.ok !== '1') throw new X.DispatchError('Tick the box once you\'ve checked it.');
  await db.query('UPDATE dispatch_runs SET reviewed_by = $2, reviewed_at = now() WHERE run_id = $1', [id, userName()]);
  return { msg: 'Marked reviewed.' };
});
runAct('plan', async (db, id) => { const p = await X.planRoute(db, id); return { msg: p.miles ? `About ${p.miles} miles.` : 'Couldn\'t plan: no stops found on the map.' }; });
runAct('use-suggested', async (db, id) => { await X.useSuggested(db, id, userName()); await X.planRoute(db, id); return { msg: 'Stops put in the suggested order.' }; });
runAct('add', async (db, id, b) => { await X.assign(db, Number(b.shipment_id), id, userName()); return { msg: 'Stop added.' }; });
runAct('move', async (db, id, b) => {
  const stops = await X.runStops(db, id);
  const i = stops.findIndex((s) => s.shipment_id === Number(b.shipment_id));
  const j = b.dir === 'up' ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= stops.length) return { msg: 'Saved.' };
  [stops[i], stops[j]] = [stops[j], stops[i]];
  for (const [k, s] of stops.entries()) await db.query('UPDATE shipments SET stop_seq = $2 WHERE shipment_id = $1', [s.shipment_id, k + 1]);
  await db.query('UPDATE dispatch_runs SET version = version + 1 WHERE run_id = $1', [id]);
  return { msg: 'Moved.' };
});
runAct('trip', async (db, id, b) => {
  const costs = can('costs');
  await db.query(`UPDATE dispatch_runs SET start_odometer = $2, end_odometer = $3, actual_miles = COALESCE($4, CASE WHEN $3::numeric IS NOT NULL AND $2::numeric IS NOT NULL THEN $3::numeric - $2::numeric END),
      fuel_cost = CASE WHEN $5 THEN $6 ELSE fuel_cost END, other_cost = CASE WHEN $5 THEN $7 ELSE other_cost END WHERE run_id = $1`,
  [id, optNum(b.start_odometer), optNum(b.end_odometer), optNum(b.actual_miles), costs, optNum(b.fuel_cost), optNum(b.other_cost)]);
  if (b.state === 'out') {
    await db.query("UPDATE dispatch_runs SET status = 'out', started_at = COALESCE(started_at, now()) WHERE run_id = $1", [id]);
    for (const s of await X.runStops(db, id)) if (['planned', 'scheduled', 'loaded'].includes(s.status)) await X.setStatus(db, s.shipment_id, 'out', userName());
  } else if (b.state === 'done') {
    await db.query("UPDATE dispatch_runs SET status = 'done', finished_at = COALESCE(finished_at, now()) WHERE run_id = $1", [id]);
  } else if (b.state === 'cancelled') {
    await db.query("UPDATE shipments SET run_id = NULL, stop_seq = NULL WHERE run_id = $1 AND status IN ('planned', 'scheduled')", [id]);
    await db.query("UPDATE dispatch_runs SET status = 'cancelled' WHERE run_id = $1", [id]);
  }
  return { msg: b.state === 'out' ? 'Out: customers told if news is on.' : b.state === 'done' ? 'Run finished.' : 'Saved.' };
});

// ---- equipment and drivers ----------------------------------------------------------------------
const VFIELDS = [['name', 'Name *', 'text'], ['unit_no', 'Unit number', 'text'], ['make_model', 'Make and model', 'text'], ['plate', 'Plate', 'text'], ['vin', 'VIN', 'text'],
  ['deck_length_ft', 'Usable deck length (ft)', 'number'], ['deck_width_ft', 'Usable deck width (ft)', 'number'], ['max_load_length_ft', 'Longest load it may carry (ft)', 'number'],
  ['payload_lb', 'Payload (lb)', 'number'], ['gvwr_lb', 'GVWR (lb)', 'number'], ['gcwr_lb', 'GCWR (lb)', 'number'], ['tow_rating_lb', 'Towing (lb)', 'number'],
  ['cost_per_mile', 'Operating cost per mile ($)', 'number'], ['restrictions', 'Restrictions', 'text'], ['notes', 'Notes', 'text']];
router.get('/dispatch/equipment', need('dispatch'), async (req, res) => {
  const { rows: vs } = await query('SELECT * FROM vehicles ORDER BY active DESC, kind, name');
  const { rows: ds } = await query('SELECT d.*, u.email FROM drivers d LEFT JOIN users u USING (user_id) ORDER BY active DESC, name');
  const { rows: vd } = await query('SELECT * FROM vehicle_drivers');
  const { rows: down } = await query('SELECT d.*, v.name FROM vehicle_downtime d JOIN vehicles v USING (vehicle_id) WHERE ends_on >= current_date ORDER BY starts_on');
  const { rows: users } = await query('SELECT user_id, full_name FROM users WHERE active ORDER BY full_name');
  const edit = Number(req.query.edit) || null;
  const v = vs.find((x) => x.vehicle_id === edit) || {};
  const form = html`<form method="post" action="/dispatch/equipment/vehicles${v.vehicle_id ? `/${v.vehicle_id}` : ''}" class="grid2 card">
    <h2 class="span2">${v.vehicle_id ? `Edit ${v.name}` : 'Add a truck, trailer or other equipment'}</h2>
    <label>Kind<select name="kind">${['truck', 'trailer', 'other'].map((k) => html`<option ${v.kind === k ? 'selected' : ''}>${k}</option>`)}</select></label>
    ${VFIELDS.filter(([k]) => k !== 'cost_per_mile' || can('costs')).map(([k, l, t]) => html`<label>${l}<input name="${k}" type="${t}" ${t === 'number' ? 'step="any" min="0"' : ''} value="${v[k] ?? ''}"></label>`)}
    <label class="check"><input type="checkbox" name="mile_rate_includes_fuel" value="1" ${v.mile_rate_includes_fuel ? 'checked' : ''}> Cost per mile includes fuel</label>
    <label class="check"><input type="checkbox" name="mile_rate_includes_driver" value="1" ${v.mile_rate_includes_driver ? 'checked' : ''}> Cost per mile includes the driver</label>
    <label class="check span2"><input type="checkbox" name="checked" value="1"> I checked these numbers against the maker's papers (door sticker, title, manual) and they're right for how we load</label>
    ${v.specs_checked_at ? html`<p class="span2 small">Checked by ${v.specs_checked_by} ${when(v.specs_checked_at)}. Changing a number clears it.</p>` : ''}
    <label class="check"><input type="checkbox" name="active" value="1" ${v.vehicle_id && !v.active ? '' : 'checked'}> In use</label>
    <fieldset class="span2"><legend>Drivers allowed to drive it</legend>${ds.filter((d) => d.active).map((d) => html`<label class="check"><input type="checkbox" name="driver_id" value="${d.driver_id}" ${vd.some((x) => x.vehicle_id === v.vehicle_id && x.driver_id === d.driver_id) ? 'checked' : ''}> ${d.name}</label>`)}</fieldset>
    <div class="span2"><button class="btn primary">Save</button></div></form>`;
  res.send(layout({ title: 'Trucks, trailers and drivers', active: '/dispatch', body: html`
    <p><a href="/dispatch">← Dispatch</a></p><h1>Trucks, trailers and drivers</h1>${flash(req.query)}
    <p class="muted">Enter limits only from the maker's papers (door sticker, title, owner's manual). The CRM never fills them in, and its warnings are planning help, not a legal or safety clearance.</p>
    <table class="list"><thead><tr><th>Name</th><th>Kind</th><th>Deck</th><th>Longest load</th><th>Payload</th><th>GVWR / GCWR</th>${can('costs') ? html`<th>Per mile</th>` : ''}<th>Checked</th><th>Drivers</th></tr></thead><tbody>
      ${vs.map((x) => html`<tr class="${x.active ? '' : 'muted'}"><td><a href="?edit=${x.vehicle_id}">${x.name}</a> ${x.make_model || ''}</td><td>${x.kind}</td>
        <td>${x.deck_length_ft ? `${num(x.deck_length_ft)}' × ${num(x.deck_width_ft)}'` : html`<span class="warn-text">not set</span>`}</td><td>${x.max_load_length_ft ? `${num(x.max_load_length_ft)}'` : html`<span class="warn-text">not set</span>`}</td>
        <td>${x.payload_lb ? `${num(x.payload_lb, 0)} lb` : html`<span class="warn-text">not set</span>`}</td><td>${x.gvwr_lb ? num(x.gvwr_lb, 0) : '—'} / ${x.gcwr_lb ? num(x.gcwr_lb, 0) : '—'}</td>
        ${can('costs') ? html`<td>${x.cost_per_mile !== null ? money(x.cost_per_mile) : html`<span class="warn-text">not set</span>`}</td>` : ''}<td>${x.specs_checked_at ? `✓ ${x.specs_checked_by}` : html`<span class="warn-text">no</span>`}</td>
        <td>${ds.filter((d) => vd.some((y) => y.vehicle_id === x.vehicle_id && y.driver_id === d.driver_id)).map((d) => d.name).join(', ')}</td></tr>`)}</tbody></table>
    ${form}
    <h2>Out of service</h2>
    <ul>${down.map((d) => html`<li>${d.name}: ${d.starts_on.toISOString().slice(0, 10)} to ${d.ends_on.toISOString().slice(0, 10)}, ${d.reason}</li>`)}</ul>
    <form method="post" action="/dispatch/equipment/downtime" class="inline-form"><select name="vehicle_id">${vs.map((x) => html`<option value="${x.vehicle_id}">${x.name}</option>`)}</select>
      <input type="date" name="starts_on" required><input type="date" name="ends_on" required><input name="reason" placeholder="Service, repair, inspection…" required><button class="btn">Add</button></form>
    <h2>Drivers</h2>
    <table class="list"><thead><tr><th>Name</th><th>Phone</th><th>License</th><th>Expires</th><th>Medical card</th><th>Sign-in</th><th></th></tr></thead><tbody>
      ${ds.map((d) => html`<tr class="${d.active ? '' : 'muted'}"><form method="post" action="/dispatch/equipment/drivers/${d.driver_id}">
        <td><input name="name" value="${d.name}" required></td><td><input name="phone" value="${d.phone || ''}"></td><td><input name="license_class" value="${d.license_class || ''}" size="6"></td>
        <td><input type="date" name="license_expires" value="${iso(d.license_expires)}"></td><td><input type="date" name="medical_expires" value="${iso(d.medical_expires)}"></td>
        <td><select name="user_id"><option value="">—</option>${users.map((u) => html`<option value="${u.user_id}" ${u.user_id === d.user_id ? 'selected' : ''}>${u.full_name}</option>`)}</select></td>
        <td><label class="check"><input type="checkbox" name="active" value="1" ${d.active ? 'checked' : ''}> active</label><button class="btn small">Save</button></td></form></tr>`)}</tbody></table>
    <form method="post" action="/dispatch/equipment/drivers" class="inline-form"><input name="name" placeholder="Driver's name" required><input name="phone" placeholder="Phone">
      <select name="user_id"><option value="">Their CRM sign-in…</option>${users.map((u) => html`<option value="${u.user_id}">${u.full_name}</option>`)}</select><button class="btn">Add driver</button></form>` }));
});
router.post('/dispatch/equipment/vehicles/:id(\\d+)?', need('dispatch'), async (req, res) => {
  const b = req.body; const id = optNum(req.params.id);
  if (!clean(b.name)) return back(res, '/dispatch/equipment', 'Give it a name.', true);
  const vals = VFIELDS.map(([k, , t]) => (t === 'number' ? optNum(b[k]) : clean(b[k])));
  // Only people who may see costs set the cost per mile (finding 23); others keep what's there.
  const keepCost = !can('costs');
  const drivers = b.driver_id === undefined ? [] : [].concat(b.driver_id).map(Number);
  await tx(async (db) => {
    let vid = id;
    if (id) {
      const { rows: [old] } = await db.query('SELECT * FROM vehicles WHERE vehicle_id = $1', [id]);
      if (keepCost) vals[VFIELDS.findIndex(([k]) => k === 'cost_per_mile')] = old.cost_per_mile;
      const changed = VFIELDS.some(([k], i) => String(old[k] ?? '') !== String(vals[i] ?? '') && !['notes', 'name', 'plate', 'unit_no', 'cost_per_mile'].includes(k));
      await db.query(`UPDATE vehicles SET kind = $2, ${VFIELDS.map(([k], i) => `${k} = $${i + 3}`).join(', ')}, mile_rate_includes_fuel = $${VFIELDS.length + 3},
          mile_rate_includes_driver = $${VFIELDS.length + 4}, active = $${VFIELDS.length + 5},
          specs_checked_by = CASE WHEN $${VFIELDS.length + 6} THEN $${VFIELDS.length + 7} WHEN $${VFIELDS.length + 8} THEN NULL ELSE specs_checked_by END,
          specs_checked_at = CASE WHEN $${VFIELDS.length + 6} THEN now() WHEN $${VFIELDS.length + 8} THEN NULL ELSE specs_checked_at END WHERE vehicle_id = $1`,
      [id, b.kind, ...vals, b.mile_rate_includes_fuel === '1', b.mile_rate_includes_driver === '1', b.active === '1', b.checked === '1', userName(), changed]);
    } else {
      if (keepCost) vals[VFIELDS.findIndex(([k]) => k === 'cost_per_mile')] = null;
      const { rows: [v] } = await db.query(`INSERT INTO vehicles (kind, ${VFIELDS.map(([k]) => k).join(', ')}, mile_rate_includes_fuel, mile_rate_includes_driver, active, specs_checked_by, specs_checked_at)
        VALUES ($1, ${VFIELDS.map((_, i) => `$${i + 2}`).join(', ')}, $${VFIELDS.length + 2}, $${VFIELDS.length + 3}, true, $${VFIELDS.length + 4}, $${VFIELDS.length + 5}) RETURNING vehicle_id`,
      [['truck', 'trailer', 'other'].includes(b.kind) ? b.kind : 'truck', ...vals, b.mile_rate_includes_fuel === '1', b.mile_rate_includes_driver === '1',
        b.checked === '1' ? userName() : null, b.checked === '1' ? new Date() : null]);
      vid = v.vehicle_id;
    }
    await db.query('DELETE FROM vehicle_drivers WHERE vehicle_id = $1', [vid]);
    for (const d of drivers) await db.query('INSERT INTO vehicle_drivers (vehicle_id, driver_id) VALUES ($1, $2)', [vid, d]);
  });
  back(res, '/dispatch/equipment', 'Saved.');
});
router.post('/dispatch/equipment/downtime', need('dispatch'), async (req, res) => {
  const b = req.body;
  if (!b.starts_on || !b.ends_on || b.ends_on < b.starts_on || !clean(b.reason)) return back(res, '/dispatch/equipment', 'Enter the days and why.', true);
  await query('INSERT INTO vehicle_downtime (vehicle_id, starts_on, ends_on, reason, created_by) VALUES ($1, $2, $3, $4, $5)', [Number(b.vehicle_id), b.starts_on, b.ends_on, clean(b.reason), userName()]);
  back(res, '/dispatch/equipment', 'Added.');
});
router.post('/dispatch/equipment/drivers/:id(\\d+)?', need('dispatch'), async (req, res) => {
  const b = req.body; const id = optNum(req.params.id);
  if (!clean(b.name)) return back(res, '/dispatch/equipment', 'Enter the name.', true);
  if (id) {
    await query(`UPDATE drivers SET name = $2, phone = $3, license_class = $4, license_expires = $5, medical_expires = $6, user_id = $7, active = $8 WHERE driver_id = $1`,
      [id, clean(b.name), clean(b.phone), clean(b.license_class), clean(b.license_expires), clean(b.medical_expires), optNum(b.user_id), b.active === '1']);
  } else await query('INSERT INTO drivers (name, phone, user_id) VALUES ($1, $2, $3)', [clean(b.name), clean(b.phone), optNum(b.user_id)]);
  back(res, '/dispatch/equipment', 'Saved.');
});

// ---- the driver's phone screen ----------------------------------------------------------------
router.get('/driver', need('driver', 'dispatch'), async (req, res) => {
  const me = currentUser();
  const { rows: ds } = await query('SELECT * FROM drivers WHERE active ORDER BY name');
  const mine = ds.find((d) => d.user_id === me.user_id);
  const driverId = optNum(req.query.driver) || (mine && mine.driver_id) || null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : today();
  const { rows: runs } = await query(`SELECT r.*, t.name AS truck, tr.name AS trailer FROM dispatch_runs r LEFT JOIN vehicles t ON t.vehicle_id = r.truck_id LEFT JOIN vehicles tr ON tr.vehicle_id = r.trailer_id
    WHERE r.run_date = $1 AND r.status <> 'cancelled' AND ($2::int IS NULL OR r.driver_id = $2) ORDER BY r.depart_at NULLS LAST`, [date, driverId]);
  const db = { query };
  for (const r of runs) r.stops = await X.runStops(db, r.run_id);
  // No prices, totals or balances on this screen.
  const stopCard = (s) => html`<section class="drv-stop card" data-id="${s.shipment_id}" data-kind="${s.kind}">
    <h2>${s.stop_seq || ''}. ${s.customer} <span class="small">${s.label}</span> ${statusBadge(s.status)}</h2>
    ${s.job_name ? html`<p>${s.job_name}</p>` : ''}
    <p>${s.address_text || 'No address'}</p>
    <p class="drv-buttons">${s.address_text ? html`<a class="btn big-btn" href="${X.navLink(s)}" target="_blank" rel="noopener">Navigate</a>` : ''}
      ${s.contact_phone ? html`<a class="btn big-btn" href="tel:${s.contact_phone}">Call ${s.contact_name || 'the site'}</a>` : ''}</p>
    ${s.instructions ? html`<p><strong>Instructions:</strong> ${s.instructions}</p>` : ''}
    ${s.window_start ? html`<p>Window ${hm(s.window_start)}–${hm(s.window_end)}</p>` : ''}
    <ul class="drv-bundles">${s.bundles.map((b) => html`<li data-code="B${b.bundle_id}" class="${b.done_at ? 'done' : b.loaded_at ? 'loaded' : ''}">
      <label><input type="checkbox" class="drv-b" value="B${b.bundle_id}" ${b.done_at ? 'checked disabled' : ''}> Line ${b.line_no}, bundle ${b.seq} of ${b.of}: ${num(b.pieces)} ${b.product_name}${b.length_ft ? ` × ${b.length_ft}'` : ''} ${b.color || ''}</label>
      <span class="drv-state small">${b.done_at ? 'delivered' : b.loaded_at ? 'loaded' : ''}</span></li>`)}</ul>
    ${X.LIVE.includes(s.status) ? html`
    <div class="drv-actions">
      <input class="drv-scan" placeholder="Scan a bundle" autocomplete="off">
      <button class="btn drv-do" data-action="load">Load ticked</button>
      <button class="btn drv-do" data-action="arrive">Arrived</button>
      <button class="btn drv-do" data-action="deliver">Delivered ticked</button>
    </div>
    <div class="drv-finish">
      <label>Received by<input class="drv-recipient"></label>
      <canvas class="sig" width="600" height="160"></canvas><button type="button" class="btn small sig-clear">Clear signature</button>
      <label class="btn">Photo<input type="file" accept="image/*" capture="environment" class="drv-photo" hidden></label>
      <button class="btn primary big-btn drv-do" data-action="complete">Done here</button>
      <details><summary>Problem</summary>
        <select class="drv-exc">${Object.entries(X.EXCEPTIONS).filter(([k]) => k !== 'rescheduled').map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select>
        <input class="drv-note" placeholder="What happened">
        <button class="btn drv-do" data-action="exception">Report</button> <button class="btn drv-do" data-action="fail">Couldn't deliver: bring it back</button></details>
    </div>` : html`<p class="good">${X.STATUS[s.status]}${s.recipient_name ? `: ${s.recipient_name}` : ''}</p>`}
  </section>`;
  res.send(layout({ title: 'Driver', active: '/dispatch', scripts: ['/signature.js', '/driver.js'], body: html`
    <div class="drv-sync" id="drv-sync">All saved.</div>
    <form class="filters"><label>Driver<select name="driver" onchange="this.form.submit()"><option value="">All</option>${ds.map((d) => html`<option value="${d.driver_id}" ${d.driver_id === driverId ? 'selected' : ''}>${d.name}</option>`)}</select></label>
      <label>Day<input type="date" name="date" value="${date}" onchange="this.form.submit()"></label></form>
    ${!runs.length ? html`<p class="muted">No runs ${date === today() ? 'today' : `on ${dayName(date)}`}.</p>` : ''}
    ${runs.map((r) => html`<h1>Run ${r.run_id}: leave ${hm(r.depart_at)} · ${r.truck || ''}${r.trailer ? ` + ${r.trailer}` : ''}</h1>
      ${r.stops.length ? html`<p><a class="btn" href="${X.routeLink(r.stops)}" target="_blank" rel="noopener">Whole route in Maps</a></p>` : ''}
      ${r.stops.map(stopCard)}`)}` }));
});

// Phone saves: JSON, each with a token so a repeat (poor signal) is done once. The phone keeps
// unsent saves and retries; "Saved" shows only after the server answers.
router.post('/driver/api/shipments/:id(\\d+)', need('driver', 'dispatch'), express.json({ limit: '2mb' }), async (req, res) => {
  const id = Number(req.params.id); const b = req.body || {};
  try {
    const out = await tx((db) => X.once(db, b.token, id, b.action, async () => {
      const who = userName();
      if (b.action === 'load' || b.action === 'deliver') {
        const done = [];
        for (const code of [].concat(b.codes || [])) { await X.scan(db, id, code, b.action === 'load' ? 'load' : 'deliver', who); done.push(code); }
        if (b.action === 'load') {
          const s = await X.load(db, id);
          if (s.bundles.every((x) => x.loaded_at) && ['planned', 'scheduled'].includes(s.status)) await X.setStatus(db, id, 'loaded', who);
        }
        return { ok: true, done };
      }
      if (b.action === 'arrive') { await X.setStatus(db, id, 'arrived', who); return { ok: true }; }
      if (b.action === 'complete') {
        const { rows: [p] } = await db.query('SELECT count(*)::int AS n FROM shipment_photos WHERE shipment_id = $1', [id]);
        return { ok: true, ...(await X.complete(db, id, { recipientName: b.recipient_name, signature: b.signature || null, note: b.note || null, allBundles: false, who, hasPhoto: p.n > 0 })) };
      }
      if (b.action === 'exception') {
        if (!X.EXCEPTIONS[b.kind]) throw new X.DispatchError('Pick what happened.');
        await db.query('INSERT INTO shipment_exceptions (shipment_id, kind, note, reported_by) VALUES ($1, $2, $3, $4)', [id, b.kind, b.note || null, who]);
        return { ok: true };
      }
      if (b.action === 'fail') { await X.fail(db, id, { kind: b.kind, note: b.note, who }); return { ok: true }; }
      throw new X.DispatchError('Unknown action.');
    }));
    require('../qbo-queue').kick();
    res.json(out);
  } catch (err) {
    if (err instanceof X.DispatchError || err instanceof require('../order-status').StatusError || err instanceof require('../controls').ControlsError) return res.status(422).json({ error: err.message });
    throw err;
  }
});

// ---- pickups at the counter ----------------------------------------------------------------------
router.get('/pickups', async (req, res) => {
  if (!canWork() && !can('quotes')) return res.status(403).send('Not allowed');
  const { rows: appts } = await query(`SELECT s.*, o.order_number, c.display_name, c.pickup_contacts FROM shipments s JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id
    WHERE s.kind = 'pickup' AND s.status IN ('planned', 'scheduled', 'loaded') ORDER BY s.appt_on NULLS LAST, s.window_start`);
  const { rows: waiting } = await query(`SELECT o.order_id, o.order_number, o.ready_at, c.display_name, c.phone,
      (now() - o.ready_at) AS waited, (SELECT count(*) FROM shipments s WHERE s.order_id = o.order_id AND s.kind = 'pickup' AND s.status IN ('planned', 'scheduled', 'loaded'))::int AS appts
    FROM orders o JOIN customers c USING (customer_id) WHERE o.status = 'ready' AND o.fulfillment = 'pickup' ORDER BY o.ready_at`);
  res.send(layout({ title: 'Pickups', active: '/dispatch', body: html`
    <h1>Pickups</h1>
    <h2>Set for pickup</h2>
    <table class="list"><thead><tr><th>When</th><th>Order</th><th>Customer</th><th>May pick up</th><th>Staged at</th><th></th></tr></thead><tbody>
      ${appts.map((s) => html`<tr><td>${s.appt_on ? dayName(s.appt_on) : 'Any time'} ${hm(s.window_start)}</td><td>${s.order_number}-S${s.ship_no}</td><td>${s.display_name}</td>
        <td>${s.pickup_contacts || html`<span class="muted">not listed</span>`}</td><td>${s.staging_location || ''}</td><td><a class="btn small primary" href="/shipments/${s.shipment_id}">Hand over</a></td></tr>`)}</tbody></table>
    <h2>Ready, waiting to be picked up</h2>
    <table class="list"><thead><tr><th>Order</th><th>Customer</th><th>Ready since</th><th>Waiting</th><th></th></tr></thead><tbody>
      ${waiting.map((o) => html`<tr><td><a href="/orders/${o.order_id}#shipments">${o.order_number}</a></td><td>${o.display_name} ${o.phone ? html`<a href="tel:${o.phone}">${o.phone}</a>` : ''}</td>
        <td>${when(o.ready_at)}</td><td>${o.waited ? `${o.waited.days || 0} days` : ''}</td><td>${o.appts ? 'Appointment set' : html`<a class="small" href="/orders/${o.order_id}#shipments">Set a pickup</a>`}</td></tr>`)}</tbody></table>` }));
});

// ---- saved job sites (customer page) ----------------------------------------------------------------
const SITE_FIELDS = ['label', 'project_name', 'line1', 'line2', 'city', 'state', 'postal_code', 'contact_name', 'contact_phone', 'contact_email', 'instructions', 'gate_notes',
  'road_restrictions', 'vehicle_access', 'staging_notes', 'special_handling'];
async function customerSection(c) {
  if (!can('customers') && !canPlan()) return '';
  const { rows } = await query("SELECT * FROM customer_addresses WHERE customer_id = $1 AND active ORDER BY address_id DESC", [c.customer_id]);
  return html`<section class="card" id="sites"><h2>Job sites and pickup</h2>
    <form method="post" action="/customers/${c.customer_id}/pickup" class="grid2"><label class="span2">Who may pick up for them<input name="pickup_contacts" value="${c.pickup_contacts || ''}" placeholder="Names, and anyone with an order number"></label>
      <label>Delivery news by email<select name="delivery_notices"><option value="email" ${c.delivery_notices !== 'none' ? 'selected' : ''}>Yes</option><option value="none" ${c.delivery_notices === 'none' ? 'selected' : ''}>No</option></select></label>
      <div><button class="btn small">Save</button></div></form>
    ${rows.map((a) => html`<details><summary>${a.project_name || a.label || 'Job site'}: ${a.line1}, ${a.city}</summary>${siteForm(c.customer_id, a)}</details>`)}
    <details><summary>Add a job site</summary>${siteForm(c.customer_id, {})}</details></section>`;
}
function siteForm(customerId, a) {
  return html`<form method="post" action="/customers/${customerId}/sites${a.address_id ? `/${a.address_id}` : ''}" class="grid2">
    ${SITE_FIELDS.map((k) => html`<label>${k.replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase())}<input name="${k}" value="${a[k] || ''}"></label>`)}
    <label>Who unloads<select name="unloading"><option value="">—</option>${['customer', 'hpcm', 'shared', 'other'].map((u) => html`<option value="${u}" ${a.unloading === u ? 'selected' : ''}>${u === 'hpcm' ? 'HPCM' : u}</option>`)}</select></label>
    <label>Longest pieces the site takes (ft)<input name="max_length_ft" type="number" step="0.5" value="${a.max_length_ft || ''}"></label>
    <label>GPS latitude<input name="lat" type="number" step="any" value="${a.lat || ''}"></label><label>GPS longitude<input name="lon" type="number" step="any" value="${a.lon || ''}"></label>
    <label class="check"><input type="checkbox" name="forklift" value="1" ${a.forklift ? 'checked' : ''}> Forklift on site</label>
    <label class="check"><input type="checkbox" name="crane" value="1" ${a.crane ? 'checked' : ''}> Crane needed</label>
    <div class="span2"><button class="btn small">Save</button>${a.address_id ? html` <label class="check"><input type="checkbox" name="remove" value="1"> Remove</label>` : ''}</div></form>`;
}
router.post('/customers/:id(\\d+)/pickup', need('customers', 'dispatch'), async (req, res) => {
  await query('UPDATE customers SET pickup_contacts = $2, delivery_notices = $3 WHERE customer_id = $1', [Number(req.params.id), clean(req.body.pickup_contacts), req.body.delivery_notices === 'none' ? 'none' : 'email']);
  res.redirect(`/customers/${req.params.id}#sites`);
});
router.post('/customers/:id(\\d+)/sites/:aid(\\d+)?', need('customers', 'dispatch'), async (req, res) => {
  const b = req.body; const cid = Number(req.params.id); const aid = optNum(req.params.aid);
  if (aid && b.remove === '1') {
    await query('UPDATE customer_addresses SET active = false WHERE address_id = $1 AND customer_id = $2', [aid, cid]);
    return res.redirect(`/customers/${cid}#sites`);
  }
  if (!clean(b.line1) || !clean(b.city)) return res.redirect(`/customers/${cid}?error=${encodeURIComponent('A job site needs a street and city.')}#sites`);
  const vals = [...SITE_FIELDS.map((k) => (k === 'state' ? (clean(b.state) || 'WY').slice(0, 2).toUpperCase() : clean(b[k]))), ['customer', 'hpcm', 'shared', 'other'].includes(b.unloading) ? b.unloading : null,
    optNum(b.max_length_ft), optNum(b.lat), optNum(b.lon), b.forklift === '1', b.crane === '1'];
  const cols = [...SITE_FIELDS, 'unloading', 'max_length_ft', 'lat', 'lon', 'forklift', 'crane'];
  if (aid) await query(`UPDATE customer_addresses SET ${cols.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE address_id = $1 AND customer_id = $2`, [aid, cid, ...vals]);
  else await query(`INSERT INTO customer_addresses (customer_id, address_type, ${cols.join(', ')}) VALUES ($1, 'job_site', ${cols.map((_, i) => `$${i + 2}`).join(', ')})`, [cid, ...vals]);
  res.redirect(`/customers/${cid}#sites`);
});

// ---- reports ---------------------------------------------------------------------------------------
router.get('/dispatch/reports', need('dispatch', 'reports'), async (req, res) => {
  const t = today();
  const from = req.query.from || `${t.slice(0, 4)}-01-01`; const to = req.query.to || t;
  const db = { query };
  const { rows: ships } = await query(`SELECT s.*, o.order_number, o.delivery_charge, o.ready_at, o.fulfillment::text AS fulfillment, c.display_name, r.truck_id, v.name AS truck,
      (SELECT count(*) FROM shipments x WHERE x.order_id = s.order_id AND x.status IN ('delivered', 'picked_up') AND x.kind <> 'pickup')::int AS order_ships
    FROM shipments s JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id LEFT JOIN dispatch_runs r USING (run_id) LEFT JOIN vehicles v ON v.vehicle_id = r.truck_id
    WHERE COALESCE(s.done_at, s.created_at)::date BETWEEN $1 AND $2`, [from, to]);
  const done = ships.filter((s) => X.DONE.includes(s.status));
  const deliveries = done.filter((s) => s.kind !== 'pickup');
  const onTime = deliveries.filter((s) => s.appt_on).map((s) => {
    const day = new Date(s.done_at).toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
    const t2 = new Date(s.done_at).toLocaleTimeString('en-GB', { timeZone: 'America/Denver', hour: '2-digit', minute: '2-digit' });
    return day < iso(s.appt_on) || (day === iso(s.appt_on) && (!s.window_end || t2 <= hm(s.window_end)));
  });
  const failed = ships.filter((s) => s.status === 'failed');
  const { rows: [exc] } = await query(`SELECT count(*) FILTER (WHERE e.kind = 'damage')::int AS damage, count(*)::int AS total FROM shipment_exceptions e JOIN shipments s USING (shipment_id)
    WHERE e.reported_at::date BETWEEN $1 AND $2`, [from, to]);
  const { rows: [miles] } = await query(`SELECT COALESCE(sum(COALESCE(actual_miles, planned_miles)), 0) AS m, count(*)::int AS runs FROM dispatch_runs WHERE status = 'done' AND run_date BETWEEN $1 AND $2`, [from, to]);
  const pickups = done.filter((s) => s.kind === 'pickup' && s.ready_at);
  const waitDays = pickups.length ? pickups.reduce((t2, s) => t2 + (new Date(s.done_at) - new Date(s.ready_at)) / 86400000, 0) / pickups.length : null;
  const { rows: uncollected } = await query(`SELECT o.order_id, o.order_number, c.display_name, o.ready_at FROM orders o JOIN customers c USING (customer_id)
    WHERE o.status = 'ready' AND o.ready_at < now() - interval '3 days' ORDER BY o.ready_at`);
  const showCost = can('costs');
  const rows = [];
  if (showCost) {
    for (const s of deliveries) {
      const c = await X.shipmentCost(db, s.shipment_id);
      const charge = Number(s.delivery_charge || 0) / Math.max(1, s.order_ships);
      rows.push({ ...s, cost: c.total, charge, profit: charge - c.total, missing: c.missing.length > 0 });
    }
  }
  const group = (key) => {
    const m = new Map();
    for (const r of rows) { const k = key(r) || '(none)'; const g = m.get(k) || { n: 0, cost: 0, charge: 0, miles: 0 }; g.n += 1; g.cost += r.cost; g.charge += r.charge; g.miles += Number(r.miles || 0); m.set(k, g); }
    return [...m].sort((a, b) => b[1].charge - a[1].charge);
  };
  const band = (r) => (r.miles === null ? '(miles unknown)' : r.miles <= 10 ? '0-10 mi' : r.miles <= 50 ? '11-50 mi' : r.miles <= 150 ? '51-150 mi' : r.miles <= 300 ? '151-300 mi' : 'Over 300 mi');
  const city = (r) => (r.address_text ? r.address_text.split(',').slice(-2, -1)[0] || r.address_text : null);
  const gt = (title, g) => html`<h3>${title}</h3><table class="list small"><thead><tr><th></th><th class="num">Deliveries</th><th class="num">Charged</th><th class="num">Cost</th><th class="num">Profit</th><th class="num">Avg cost</th></tr></thead>
    <tbody>${g.map(([k, v]) => html`<tr><td>${k}</td><td class="num">${v.n}</td><td class="num">${money(v.charge)}</td><td class="num">${money(v.cost)}</td><td class="num">${money(v.charge - v.cost)}</td><td class="num">${money(v.cost / v.n)}</td></tr>`)}</tbody></table>`;
  res.send(layout({ title: 'Delivery reports', active: '/dispatch', body: html`
    <p><a href="/dispatch">← Dispatch</a></p><h1>Delivery reports</h1>
    <form class="filters"><label>From<input type="date" name="from" value="${from}"></label><label>To<input type="date" name="to" value="${to}"></label><button class="btn">Show</button></form>
    <div class="stat-row">
      <div class="card"><strong>${deliveries.length}</strong> deliveries, <strong>${done.length - deliveries.length}</strong> pickups</div>
      <div class="card">On time: <strong>${onTime.length ? `${Math.round((100 * onTime.filter(Boolean).length) / onTime.length)}%` : '—'}</strong> <span class="small">(${onTime.length} with an appointment)</span></div>
      <div class="card">Failed: <strong>${failed.length}</strong></div>
      <div class="card">Miles driven: <strong>${num(miles.m, 0)}</strong> on ${miles.runs} runs</div>
      <div class="card">Damage reports: <strong>${exc.damage}</strong>${done.length ? ` (${Math.round((100 * exc.damage) / done.length)}% of shipments)` : ''}</div>
      <div class="card">Pickup wait after Ready: <strong>${waitDays === null ? '—' : `${waitDays.toFixed(1)} days`}</strong></div>
      ${showCost ? html`<div class="card">Average delivery cost: <strong>${rows.length ? money(rows.reduce((t2, r) => t2 + r.cost, 0) / rows.length) : '—'}</strong>${rows.some((r) => r.missing) ? html` <span class="warn-text small">some costs missing</span>` : ''}</div>` : ''}
    </div>
    ${showCost ? html`<h2>Delivery profit</h2><p class="small muted">Charged = the order's delivery charge (split if the order went in several deliveries). Cost = the share of each run (truck, trailer, fuel, driver) plus freight and unloading.</p>
      ${gt('By customer', group((r) => r.display_name))}${gt('By city', group(city))}${gt('By distance', group(band))}${gt('By truck', group((r) => r.truck || (r.kind === 'freight' ? 'Freight carrier' : null)))}
      ${gt('By route (run)', group((r) => (r.run_id ? `Run ${r.run_id}` : null)))}${gt('By kind', group((r) => X.KIND[r.kind]))}` : ''}
    <h2>Failed deliveries</h2><ul>${failed.map((s) => html`<li><a href="/shipments/${s.shipment_id}">${s.order_number}-S${s.ship_no}</a> ${s.display_name}: ${s.failed_reason}</li>`)}</ul>
    <h2>Ready but not collected (over 3 days)</h2><ul>${uncollected.map((o) => html`<li><a href="/orders/${o.order_id}">${o.order_number}</a> ${o.display_name}, ready ${when(o.ready_at)}</li>`)}</ul>` }));
});

module.exports = router;
module.exports.orderSection = orderSection;
module.exports.customerSection = customerSection;
