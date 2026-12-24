// The rules for moving an order forward, in one place (integrity review, Tyler 2026-12-22), so
// every screen gets the same answer: the order page's status box, Done ticks, production runs,
// work orders, picking, Pack & check and Picked up / Delivered.
//
// Each runs inside the caller's transaction with the order row locked, so a change order opened
// or a work order started at the same moment is seen.
const Controls = require('./controls');

class StatusError extends Error {}

const exceptionHint = ' An Admin or Manager can approve an exception under Credit and margin on the order page.';

async function lock(db, orderId) {
  const { rows: [o] } = await db.query('SELECT order_id, status::text AS status FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
  if (!o) throw new StatusError('Order not found.');
  return o;
}

async function gate(db, orderId, stage) {
  try {
    await Controls.gate(db, orderId, stage);
  } catch (err) {
    if (err instanceof Controls.ControlsError) throw new StatusError(`${err.message}${exceptionHint}`);
    throw err;
  }
}

// Work on an order (a Done tick, a run, starting or picking a work order): not on credit hold,
// deposit paid. An Ordered order becomes In production.
async function startWork(db, orderId) {
  const o = await lock(db, orderId);
  if (!['confirmed', 'in_production', 'ready', 'completed'].includes(o.status)) {
    throw new StatusError('Work starts once the quote is Ordered.');
  }
  await gate(db, orderId, 'produce');
  if (o.status === 'confirmed') {
    // The first release to the shop: a change waiting for approval has to be settled first.
    const { rows: [co] } = await db.query("SELECT co_no FROM change_orders WHERE order_id = $1 AND status = 'open' LIMIT 1", [orderId]);
    if (co) throw new StatusError(`Change order CO-${co.co_no} is waiting for approval. Approve or withdraw it before production starts.`);
  }
  if (o.status === 'confirmed') await db.query("UPDATE orders SET status = 'in_production' WHERE order_id = $1", [orderId]);
  return o;
}

// Ready, Completed, or out the door: no change waiting, every work order finished (a planned one
// whose lines are all ticked Done or picked closes itself), not on credit hold, deposit paid.
// tickAll: "It's all made": lines not ticked yet are ticked Done by this person first.
// leaving: the material goes to the customer (Completed, picked up or delivered, finding 19): every
// bundle checked in Pack & check and the length check photos, whichever screen does it.
async function finishChecks(db, orderId, who = 'CRM', { tickAll = false, leaving = false } = {}) {
  const o = await lock(db, orderId);
  const { rows: [co] } = await db.query("SELECT co_no FROM change_orders WHERE order_id = $1 AND status = 'open' LIMIT 1", [orderId]);
  if (co) throw new StatusError(`Change order CO-${co.co_no} is waiting for approval. Approve or withdraw it first.`);
  if (tickAll) {
    const initials = String(who || '').split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase()).join('') || null;
    await db.query(`UPDATE order_items SET done_at = now(), done_by = $2, done_by_name = $3 WHERE order_id = $1 AND done_at IS NULL`,
      [orderId, initials, who]);
  }
  const WorkOrders = require('./work-orders');
  const { rows: wos } = await db.query(`SELECT w.work_order_id, w.seq, w.status,
      count(wl.*) FILTER (WHERE oi.done_at IS NULL AND COALESCE(wl.picked_qty, 0) < wl.qty_ordered) AS not_done,
      string_agg(oi.line_no::text, ', ' ORDER BY oi.line_no) FILTER (WHERE oi.done_at IS NULL AND COALESCE(wl.picked_qty, 0) < wl.qty_ordered) AS lines
    FROM work_orders w LEFT JOIN work_order_lines wl USING (work_order_id) LEFT JOIN order_items oi ON oi.order_item_id = wl.order_item_id
    WHERE w.order_id = $1 AND w.status = ANY($2) GROUP BY w.work_order_id ORDER BY w.seq`, [orderId, WorkOrders.OPEN]);
  const started = wos.filter((w) => w.status !== 'planned');
  if (started.length) {
    throw new StatusError(`Work order ${started.map((w) => `W${w.seq} (${WorkOrders.STATUS_LABEL[w.status].toLowerCase()})`).join(', ')} has to pass QC first.`);
  }
  const untouched = wos.filter((w) => Number(w.not_done) > 0);
  if (untouched.length) {
    throw new StatusError(`Work order ${untouched.map((w) => `W${w.seq}`).join(', ')} hasn't been made yet: tick line ${untouched.map((w) => w.lines).join(', ')} Done (or start the work order) first.`);
  }
  for (const w of wos) {
    await db.query(`UPDATE work_orders SET status = 'done', actual_finish = COALESCE(actual_finish, now()), qc_by = $2, qc_at = now(),
      qc_note = 'Every line ticked Done (no QC step)', resolution = 'made', resolution_reason = 'Every line ticked Done', resolved_by = $2, resolved_at = now()
      WHERE work_order_id = $1 AND status = 'planned'`, [w.work_order_id, who]);
    await require('./schedule').clearFuture(db, w.work_order_id, who, 'Every line ticked Done');
    await WorkOrders.event(db, w.work_order_id, 'done', 'Every line ticked Done', who);
  }
  await gate(db, orderId, 'produce');
  if (leaving) {
    await require('./routes/labels').ensureBundles(orderId, db);
    const { rows: [u] } = await db.query(`SELECT count(*)::int AS n, string_agg(DISTINCT oi.line_no::text, ', ') AS lines
      FROM order_bundles b JOIN order_items oi USING (order_item_id) WHERE oi.order_id = $1 AND b.packed_at IS NULL`, [orderId]);
    if (u.n) throw new StatusError(`${u.n} bundle${u.n === 1 ? ' isn\'t' : 's aren\'t'} checked in Pack & check (line ${u.lines}). Check them first.`);
    const proof = require('./proof');
    const missing = await proof.blockingPhotos(orderId, db);
    if (missing.length) throw new StatusError(proof.missingText(missing));
  }
  return o;
}

// Who may record material leaving (Completed, picked up, delivered): the same people the order
// page's status box lets complete an order (finding 19).
const canRelease = (can) => can('status') || can('production');

// A change order that raises the total: credit and margin again, at the new total (inside the
// approval, after the lines changed). An exception approved for the change order's total counts.
async function changeChecks(db, orderId) {
  const found = await Controls.problems(db, orderId, 'order', { lock: true });
  const ok = await Controls.approvedKinds(db, orderId);
  const left = found.filter((p) => !ok.has(p.kind) && p.kind !== 'credit_stale');
  if (left.length) throw new StatusError(left.map((p) => p.message).join(' '));
}

module.exports = { StatusError, startWork, finishChecks, changeChecks, lock, canRelease };
