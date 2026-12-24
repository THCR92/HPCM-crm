// Work orders (Tyler 2026-12-22): between an approved sales order and its production runs.
//   - An order in production gets one work order per work center its lines go to (routes:
//     the panel profile first, else the kind of item), made from the order's current revision.
//     sync() keeps them in step with the order: new lines join, quantities follow approved
//     change orders (a finished work order whose line grew opens again), and they're
//     cancelled with the order.
//   - Status: planned -> in_progress -> qc (finished, waiting for quality control) -> done;
//     on_hold from any open status and back; cancelled.
//   - Runs are logged on the order's run route as before (coil footage, scrap, reservations
//     unchanged) and also record the work order. A coil that doesn't match the line needs a
//     recorded OK from an Admin or Manager (material_overrides).
const CoilNeed = require('../public/coil-need');

const OPEN = ['planned', 'in_progress', 'on_hold', 'qc'];
const STARTED = ['in_progress', 'on_hold', 'qc'];
const STATUS_LABEL = {
  planned: 'Planned', in_progress: 'In progress', on_hold: 'On hold', qc: 'Waiting for QC', done: 'Done', cancelled: 'Cancelled',
};
const ACTIVE_ORDER = ['confirmed', 'in_production', 'ready'];

class WorkOrderError extends Error {}

const woNo = (w) => `${w.order_number}-W${w.seq}`;

async function event(db, workOrderId, action, detail, who) {
  await db.query('INSERT INTO work_order_events (work_order_id, action, detail, performed_by) VALUES ($1, $2, $3, $4)',
    [workOrderId, action, detail || null, who || null]);
}

// The work center each line goes to (null: no work order, e.g. services and delivery).
async function routes(db) {
  const { rows } = await db.query(`SELECT r.*, w.active FROM work_center_routes r JOIN work_centers w USING (work_center_id)`);
  const byProfile = new Map(rows.filter((r) => r.profile_id).map((r) => [r.profile_id, r.work_center_id]));
  const byCategory = new Map(rows.filter((r) => !r.profile_id).map((r) => [r.category, r.work_center_id]));
  return (line) => (line.profile_id && byProfile.get(line.profile_id)) || byCategory.get(line.category) || null;
}

async function nextSeq(db, orderId) {
  const { rows: [r] } = await db.query('SELECT COALESCE(max(seq), 0) + 1 AS n FROM work_orders WHERE order_id = $1', [orderId]);
  return r.n;
}

async function create(db, orderId, centerId, rev, who) {
  const { rows: [wc] } = await db.query('SELECT * FROM work_centers WHERE work_center_id = $1', [centerId]);
  const { rows: [w] } = await db.query(`INSERT INTO work_orders (order_id, seq, work_center_id, order_rev, machine, tooling, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, [orderId, await nextSeq(db, orderId), centerId, rev, wc.machine, wc.tooling, who]);
  await event(db, w.work_order_id, 'created', `${wc.name}${rev ? `, from Rev ${rev}` : ''}`, who);
  return w;
}

// Keep an order's work orders in step with it.
async function sync(db, orderId, who = 'CRM') {
  const { rows: [o] } = await db.query('SELECT order_id, status::text AS status, current_rev FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
  if (!o) return;
  const { rows: wos } = await db.query('SELECT * FROM work_orders WHERE order_id = $1 ORDER BY seq FOR UPDATE', [orderId]);
  if (['cancelled', 'quote'].includes(o.status)) {
    for (const w of wos.filter((x) => OPEN.includes(x.status))) {
      await db.query(`UPDATE work_orders SET status = 'cancelled', resolution = $2, resolution_reason = $3, resolved_by = $4, resolved_at = now()
        WHERE work_order_id = $1`, [w.work_order_id, o.status === 'cancelled' ? 'order_cancelled' : 'superseded',
        o.status === 'cancelled' ? 'Order cancelled' : 'Order sent back to a quote', who]);
      await require('./schedule').onStop(db, w.work_order_id);
      await require('./schedule').clearFuture(db, w.work_order_id, who, o.status === 'cancelled' ? 'Order cancelled' : 'Order sent back to a quote');
      await event(db, w.work_order_id, 'cancelled', o.status === 'cancelled' ? 'Order cancelled' : 'Order sent back to a quote', who);
    }
    return;
  }
  if (!ACTIVE_ORDER.includes(o.status)) return;
  // Bundles for Pack & check are made with the order's work, not when a page opens (finding 27).
  await require('./routes/labels').ensureBundles(orderId, db);
  await db.query("UPDATE work_orders SET est_at = NULL WHERE order_id = $1 AND status IN ('planned', 'in_progress', 'on_hold')", [orderId]);   // completed / invoiced: leave them as they are
  const centerOf = await routes(db);
  const { rows: items } = await db.query(`
    SELECT oi.order_item_id, oi.pieces, p.category, p.profile_id, wl.work_order_line_id, wl.qty_ordered, wl.work_order_id
    FROM order_items oi JOIN products p USING (product_id)
    LEFT JOIN work_order_lines wl USING (order_item_id)
    WHERE oi.order_id = $1 ORDER BY oi.line_no`, [orderId]);
  const reopen = new Set();
  for (const i of items) {
    const qty = Number(i.pieces);
    if (i.work_order_line_id) {
      if (Number(i.qty_ordered) !== qty) {
        await db.query('UPDATE work_order_lines SET qty_ordered = $2 WHERE work_order_line_id = $1', [i.work_order_line_id, qty]);
        await event(db, i.work_order_id, 'quantity', `Line quantity ${Number(i.qty_ordered)} -> ${qty}${o.current_rev ? ` (Rev ${o.current_rev})` : ''}`, who);
        if (qty > Number(i.qty_ordered)) reopen.add(i.work_order_id);
      }
      continue;
    }
    const centerId = centerOf(i);
    if (!centerId) continue;
    let w = wos.find((x) => x.work_center_id === centerId && OPEN.includes(x.status));
    if (!w) {
      w = await create(db, orderId, centerId, o.current_rev, who);
      wos.push(w);
    }
    await db.query('INSERT INTO work_order_lines (work_order_id, order_item_id, qty_ordered) VALUES ($1, $2, $3)', [w.work_order_id, i.order_item_id, qty]);
    if (w.created_at && Date.now() - new Date(w.created_at).getTime() > 5000) await event(db, w.work_order_id, 'line_added', 'A line was added to the order', who);
  }
  for (const w of wos) {
    // The revision it now follows.
    if (OPEN.includes(w.status) && o.current_rev && w.order_rev !== o.current_rev) {
      await db.query('UPDATE work_orders SET order_rev = $2 WHERE work_order_id = $1', [w.work_order_id, o.current_rev]);
      await event(db, w.work_order_id, 'revision', `Now Rev ${o.current_rev}${w.order_rev ? ` (was Rev ${w.order_rev})` : ''}`, who);
    }
    // More to make than before: a finished one opens again.
    if (reopen.has(w.work_order_id) && ['qc', 'done'].includes(w.status)) {
      await db.query(`UPDATE work_orders SET status = 'in_progress', qc_by = NULL, qc_at = NULL, qc_note = NULL, actual_finish = NULL,
        order_rev = COALESCE($2, order_rev) WHERE work_order_id = $1`, [w.work_order_id, o.current_rev]);
      await event(db, w.work_order_id, 'reopened', `More to make after Rev ${o.current_rev}`, who);
    }
    // Nothing left on an open work order nobody ran material on: it leaves the schedule as
    // superseded, kept as history (finding 28, decision 12).
    const { rows: [k] } = await db.query('SELECT count(*)::int AS n FROM work_order_lines WHERE work_order_id = $1', [w.work_order_id]);
    if (!k.n && OPEN.includes(w.status)) {
      const { rows: [runs] } = await db.query('SELECT count(*)::int AS n FROM production_runs WHERE work_order_id = $1', [w.work_order_id]);
      if (!runs.n) {
        await db.query(`UPDATE work_orders SET status = 'cancelled', resolution = 'superseded', resolution_reason = 'No lines left on it', resolved_by = $2, resolved_at = now()
          WHERE work_order_id = $1`, [w.work_order_id, who]);
        await require('./schedule').onStop(db, w.work_order_id);
        await require('./schedule').clearFuture(db, w.work_order_id, who, 'No lines left on it');
        await event(db, w.work_order_id, 'cancelled', 'No lines left on it', who);
      }
    }
  }
}

// Lines on a work order with how much is made, rejected and left.
async function lines(db, workOrderId) {
  const { rows } = await db.query(`
    SELECT wl.*, oi.line_no, oi.pieces, oi.color_id, oi.length_in, oi.per_length_in, oi.width_in, oi.done_at, p.category, p.name AS product_name,
           COALESCE((SELECT sum(r.pieces) FROM production_runs r WHERE r.order_item_id = wl.order_item_id), 0) AS produced,
           COALESCE((SELECT sum(x.qty) FROM work_order_rejects x WHERE x.work_order_line_id = wl.work_order_line_id), 0) AS rejected
    FROM work_order_lines wl JOIN order_items oi USING (order_item_id) JOIN products p USING (product_id)
    WHERE wl.work_order_id = $1 ORDER BY oi.line_no`, [workOrderId]);
  for (const l of rows) {
    // Warehouse lines are picked, not cut; a line ticked Done on the cut list counts as made.
    const made = l.category && ['panel', 'trim', 'custom_trim', 'downspout', 'flat_sheet'].includes(l.category)
      ? Number(l.produced) : Number(l.picked_qty);
    l.made = l.done_at && made < Number(l.qty_ordered) ? Number(l.qty_ordered) : made;
    l.good = Math.max(0, l.made - Number(l.rejected));
    l.remaining = Math.max(0, Number(l.qty_ordered) - l.good);
  }
  return rows;
}

// Lines that miss a manufacturing spec (src/specs.js, finding 18).
async function missingSpecs(db, workOrderId) {
  return require('./specs').missing(db, { workOrderId });
}

async function load(db, workOrderId, lock = false) {
  const { rows: [w] } = await db.query(`
    SELECT w.*, o.order_number, o.status::text AS order_status, o.current_rev, c.name AS center_name, c.code AS center_code, c.uses_coil, c.kind AS center_kind
    FROM work_orders w JOIN orders o USING (order_id) JOIN work_centers c USING (work_center_id)
    WHERE w.work_order_id = $1 ${lock ? 'FOR UPDATE OF w' : ''}`, [workOrderId]);
  if (!w) throw new WorkOrderError('Work order not found.');
  return w;
}

// ---- status changes --------------------------------------------------------------------
async function start(db, id, who, { operator = null } = {}) {
  const w = await load(db, id, true);
  if (w.status !== 'planned') throw new WorkOrderError(`It's ${STATUS_LABEL[w.status].toLowerCase()}, not planned.`);
  const missing = await missingSpecs(db, id);
  if (missing.length) throw new WorkOrderError(require('./specs').message(missing, 'before this can start'));
  // Credit hold, deposit and change orders, the same as the order page (src/order-status.js).
  await require('./order-status').startWork(db, w.order_id);
  // Everything else the release needs (machine not down, material when that setting is on).
  const Schedule = require('./schedule');
  try { await Schedule.assertReleasable(db, id); } catch (e) { throw new WorkOrderError(e.message); }
  const op = String(operator || '').trim() || null;
  await db.query(`UPDATE work_orders SET status = 'in_progress', actual_start = COALESCE(actual_start, now()),
    operator = COALESCE($3, operator, $2) WHERE work_order_id = $1`, [id, who, op]);
  await Schedule.onStart(db, id, op || w.operator || who);
  await event(db, id, 'started', null, who);
}

async function hold(db, id, who, reason) {
  if (!String(reason || '').trim()) throw new WorkOrderError('Say why it is on hold.');
  const w = await load(db, id, true);
  if (!['planned', 'in_progress', 'qc'].includes(w.status)) throw new WorkOrderError("It can't be put on hold now.");
  await db.query(`UPDATE work_orders SET status = 'on_hold', held_from = status, hold_reason = $2, hold_by = $3, hold_at = now()
    WHERE work_order_id = $1`, [id, reason.trim(), who]);
  await require('./schedule').onStop(db, id);
  await event(db, id, 'hold', reason.trim(), who);
}

async function release(db, id, who) {
  const w = await load(db, id, true);
  if (w.status !== 'on_hold') throw new WorkOrderError("It isn't on hold.");
  await db.query(`UPDATE work_orders SET status = COALESCE(held_from, 'planned'), held_from = NULL WHERE work_order_id = $1`, [id]);
  if ((w.held_from || 'planned') === 'in_progress') await require('./schedule').onStart(db, id, w.operator || who);
  await event(db, id, 'released', `Hold lifted (was: ${w.hold_reason})`, who);
}

async function finish(db, id, who, note) {
  const w = await load(db, id, true);
  if (!['planned', 'in_progress'].includes(w.status)) throw new WorkOrderError(`It's ${STATUS_LABEL[w.status].toLowerCase()}.`);
  const left = (await lines(db, id)).filter((l) => l.remaining > 0);
  if (left.length && !String(note || '').trim()) {
    throw new WorkOrderError(`Line ${left.map((l) => l.line_no).join(', ')} still has pieces to make. Log them, or say why it's finished short.`);
  }
  await db.query(`UPDATE work_orders SET status = 'qc', actual_start = COALESCE(actual_start, now()), actual_finish = now()
    WHERE work_order_id = $1`, [id]);
  await require('./schedule').onStop(db, id);
  await require('./schedule').clearFuture(db, id, who, 'Finished');
  await event(db, id, 'finished', left.length ? `Finished short: ${note.trim()}` : 'Ready for QC', who);
}

async function qc(db, id, who, pass, note) {
  const w = await load(db, id, true);
  if (w.status !== 'qc') throw new WorkOrderError("It isn't waiting for QC.");
  if (!pass && !String(note || '').trim()) throw new WorkOrderError('Say what failed QC.');
  if (pass) {
    await db.query("UPDATE work_orders SET status = 'done', qc_by = $2, qc_at = now(), qc_note = $3, resolution = 'qc_passed', resolved_by = $2, resolved_at = now() WHERE work_order_id = $1",
      [id, who, String(note || '').trim() || null]);
    await event(db, id, 'qc_pass', String(note || '').trim() || null, who);
  } else {
    await db.query("UPDATE work_orders SET status = 'in_progress', actual_finish = NULL, qc_note = $2 WHERE work_order_id = $1", [id, note.trim()]);
    await require('./schedule').onStart(db, id, w.operator || who);
    await event(db, id, 'qc_fail', note.trim(), who);
  }
}

async function cancel(db, id, who, reason) {
  if (!String(reason || '').trim()) throw new WorkOrderError('Say why it is cancelled.');
  const w = await load(db, id, true);
  if (!OPEN.includes(w.status)) throw new WorkOrderError("It's already closed.");
  await db.query(`UPDATE work_orders SET status = 'cancelled', resolution = 'waived', resolution_reason = $2, resolved_by = $3, resolved_at = now()
    WHERE work_order_id = $1`, [id, reason.trim(), who]);
  await require('./schedule').onStop(db, id);
  await require('./schedule').clearFuture(db, id, who, 'Cancelled');
  await event(db, id, 'cancelled', reason.trim(), who);
}

// Filled from stock already on the shelf (decision 7): nothing is made; the work order is closed
// as done that way, with who and why. Not for work already started (finish it instead).
async function fromStock(db, id, who, reason) {
  if (!String(reason || '').trim()) throw new WorkOrderError('Say what stock it came from.');
  const w = await load(db, id, true);
  if (!['planned', 'on_hold'].includes(w.status)) throw new WorkOrderError('Only a work order that has not started can be filled from stock.');
  const { rows: [r] } = await db.query('SELECT count(*)::int AS n FROM production_runs WHERE work_order_id = $1', [id]);
  if (r.n) throw new WorkOrderError('Material was already run on this work order. Finish it instead.');
  await db.query(`UPDATE work_orders SET status = 'done', actual_finish = now(), resolution = 'from_stock', resolution_reason = $2, resolved_by = $3, resolved_at = now()
    WHERE work_order_id = $1`, [id, reason.trim(), who]);
  await require('./schedule').onStop(db, id);
  await require('./schedule').clearFuture(db, id, who, 'Filled from stock');
  await event(db, id, 'from_stock', reason.trim(), who);
}

// Move a line to another work center: that center's open work order on the order (made if needed).
async function moveLine(db, id, lineId, centerId, who) {
  const w = await load(db, id, true);
  const { rows: [l] } = await db.query('SELECT * FROM work_order_lines WHERE work_order_line_id = $1 AND work_order_id = $2', [lineId, id]);
  if (!l) throw new WorkOrderError('That line is not on this work order.');
  const { rows: [to] } = await db.query(`SELECT * FROM work_orders WHERE order_id = $1 AND work_center_id = $2 AND status = ANY($3)
    AND work_order_id <> $4 ORDER BY seq LIMIT 1`, [w.order_id, centerId, OPEN, id]);
  const target = to || await create(db, w.order_id, centerId, w.current_rev, who);
  await db.query('UPDATE work_order_lines SET work_order_id = $2 WHERE work_order_line_id = $1', [lineId, target.work_order_id]);
  const { rows: [li] } = await db.query('SELECT line_no FROM order_items WHERE order_item_id = $1', [l.order_item_id]);
  await event(db, id, 'line_moved', `Line ${li.line_no} moved to ${woNo({ ...w, seq: target.seq })}`, who);
  await event(db, target.work_order_id, 'line_moved', `Line ${li.line_no} moved here from ${woNo(w)}`, who);
  return target.work_order_id;
}

async function reject(db, id, lineId, { qty, reason, note, who }) {
  const n = Number(qty);
  if (!(n > 0)) throw new WorkOrderError('Enter how many pieces were rejected.');
  const { rows: [r] } = await db.query('SELECT label FROM scrap_reasons WHERE code = $1', [reason]);
  if (!r) throw new WorkOrderError('Pick a reason.');
  const l = (await lines(db, id)).find((x) => x.work_order_line_id === Number(lineId));
  if (!l) throw new WorkOrderError('That line is not on this work order.');
  if (n > l.made - Number(l.rejected)) throw new WorkOrderError(`Only ${l.made - Number(l.rejected)} good pieces are logged on line ${l.line_no}.`);
  await db.query('INSERT INTO work_order_rejects (work_order_line_id, qty, reason_code, note, recorded_by) VALUES ($1, $2, $3, $4, $5)',
    [l.work_order_line_id, n, reason, String(note || '').trim() || null, who]);
  await event(db, id, 'reject', `Line ${l.line_no}: ${n} rejected, ${r.label}${note ? ` (${note})` : ''}`, who);
}

async function pick(db, id, lineId, qty, who) {
  const n = Number(qty);
  if (!(n >= 0)) throw new WorkOrderError('Enter the quantity picked.');
  const w = await load(db, id, true);
  // Picking is work on an open work order only, and a zero count starts nothing (finding 22).
  if (!['planned', 'in_progress', 'on_hold'].includes(w.status)) throw new WorkOrderError(`It's ${STATUS_LABEL[w.status].toLowerCase()}, so nothing can be picked on it.`);
  if (n > 0) await require('./order-status').startWork(db, w.order_id);
  const { rows: [l] } = await db.query(`UPDATE work_order_lines wl SET picked_qty = $3 FROM order_items oi
    WHERE wl.work_order_line_id = $1 AND wl.work_order_id = $2 AND oi.order_item_id = wl.order_item_id RETURNING oi.line_no`, [lineId, id, n]);
  if (!l) throw new WorkOrderError('That line is not on this work order.');
  if (n > 0) await db.query(`UPDATE work_orders SET status = 'in_progress', actual_start = COALESCE(actual_start, now()) WHERE work_order_id = $1 AND status = 'planned'`, [id]);
  await event(db, id, 'picked', `Line ${l.line_no}: ${n} picked`, who);
}

// ---- material checks ---------------------------------------------------------------------
// What doesn't match between a line and a coil: color (with finish and supplier), gauge,
// coil width (when the line's width is known) and base metal (when the item names one).
async function mismatch(db, orderItemId, coilId) {
  const { rows: [l] } = await db.query(`
    SELECT oi.*, p.category, p.girth_in, p.substrate AS need_substrate, p.standard_length_in,
           COALESCE(p.gauge_id, CASE WHEN p.category IN ('trim', 'custom_trim') THEN (SELECT gauge_id FROM gauges WHERE gauge = 26) END) AS need_gauge_id,
           pp.coil_extra_in, COALESCE(p.coil_width_in, pp.coil_width_in) AS coil_width, col.label AS color_label
    FROM order_items oi JOIN products p USING (product_id) LEFT JOIN panel_profiles pp ON pp.profile_id = p.profile_id
    LEFT JOIN v_colors col ON col.color_id = oi.color_id WHERE oi.order_item_id = $1`, [orderItemId]);
  const { rows: [c] } = await db.query('SELECT * FROM v_coils WHERE coil_id = $1', [coilId]);
  if (!l || !c) return [];
  const out = [];
  if (l.color_id && c.color_id !== l.color_id) out.push(`the coil is ${c.color_label} but the line is ${l.color_label}`);
  if (l.need_gauge_id && c.gauge_id !== l.need_gauge_id) out.push(`the coil is ${c.gauge} ga but the item is a different gauge`);
  const need = CoilNeed.lineCoil({ category: l.category, pieces: l.pieces || 1, length_in: l.length_in ?? l.per_length_in ?? l.standard_length_in ?? 120,
    width_in: l.width_in, girth: l.girth_in, coil_extra: l.coil_extra_in, coil_width: l.coil_width });
  if (need && need.width && Math.abs(Number(c.width_in) - Number(need.width)) > 0.0625) {
    // Trim can be slit from any coil wide enough.
    const slit = ['trim', 'custom_trim'].includes(l.category) || (l.category === 'downspout' && !Number(l.coil_width));
    if (!(slit && Number(c.width_in) >= Number(l.width_in || l.girth_in || 0))) {
      out.push(`the coil is ${CoilNeed.inches(c.width_in)}" wide but the line runs on ${CoilNeed.inches(need.width)}"`);
    }
  }
  if (l.need_substrate && String(c.substrate || '').toLowerCase() !== l.need_substrate.toLowerCase()) {
    out.push(`the item needs ${l.need_substrate} and the coil is ${c.substrate || 'not marked'}`);
  }
  return out;
}

// A coil OK that still counts: same line, coil and revision, and the same things don't match.
async function validOverride(db, orderItemId, coilId, problems) {
  const { rows: [ok] } = await db.query(`SELECT m.override_id FROM material_overrides m
      JOIN order_items oi USING (order_item_id) JOIN orders o USING (order_id)
    WHERE m.order_item_id = $1 AND m.coil_id = $2 AND m.mismatch = $3 AND m.order_rev IS NOT DISTINCT FROM o.current_rev`,
  [orderItemId, coilId, problems.join('; ')]);
  return ok || null;
}

async function override(db, { orderItemId, coilId, workOrderId, problems, reason, who }) {
  const { rows: [o] } = await db.query(`INSERT INTO material_overrides (order_item_id, coil_id, work_order_id, mismatch, reason, approved_by, order_rev)
    VALUES ($1, $2, $3, $4, $5, $6, (SELECT o.current_rev FROM order_items oi JOIN orders o USING (order_id) WHERE oi.order_item_id = $1))
    ON CONFLICT (order_item_id, coil_id) DO UPDATE SET reason = EXCLUDED.reason, approved_by = EXCLUDED.approved_by, approved_at = now(),
      mismatch = EXCLUDED.mismatch, order_rev = EXCLUDED.order_rev
    RETURNING *`, [orderItemId, coilId, workOrderId || null, problems.join('; '), reason, who]);
  if (workOrderId) {
    const { rows: [c] } = await db.query('SELECT coil_tag FROM coils WHERE coil_id = $1', [coilId]);
    await event(db, workOrderId, 'override', `Coil ${c.coil_tag} OK'd: ${problems.join('; ')}. Why: ${reason}`, who);
  }
  return o;
}

// The work order a line is on, if any.
async function forLine(db, orderItemId) {
  const { rows: [w] } = await db.query(`SELECT w.* FROM work_order_lines wl JOIN work_orders w USING (work_order_id)
    WHERE wl.order_item_id = $1`, [orderItemId]);
  return w || null;
}

// Orders in production without work orders (on start, after migration 095).
async function backfillAll() {
  const { tx, query } = require('./db');
  const { rows } = await query(`SELECT order_id FROM orders o WHERE status IN ('confirmed', 'in_production', 'ready')
    AND NOT EXISTS (SELECT 1 FROM work_orders w WHERE w.order_id = o.order_id) ORDER BY order_id`);
  for (const r of rows) {
    try { await tx((db) => sync(db, r.order_id, 'CRM')); } catch (err) { console.error('Work orders:', r.order_id, err.message); }
  }
  return rows.length;
}

// Open orders without bundles (made when a page opened, before finding 27).
async function backfillBundles() {
  const { tx, query } = require('./db');
  const { rows } = await query(`SELECT order_id FROM orders o WHERE status IN ('confirmed', 'in_production', 'ready') ORDER BY order_id`);
  for (const r of rows) {
    try { await tx((db) => require('./routes/labels').ensureBundles(r.order_id, db)); } catch (err) { console.error('Bundles:', r.order_id, err.message); }
  }
  return rows.length;
}

module.exports = {
  backfillBundles, fromStock,
  OPEN, STARTED, STATUS_LABEL, validOverride, WorkOrderError, woNo, sync, lines, missingSpecs, load, start, hold, release, finish, qc, cancel,
  moveLine, reject, pick, mismatch, override, forLine, backfillAll, event, routes,
};
