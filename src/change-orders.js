// Change orders (Tyler 2026-12-22). Once a quote is an order, editing it doesn't change the
// order: a material change (lines, specs, colors, lengths, drawings, prices, delivery, an
// earlier Need by) becomes a change order. It records the previous and revised values, who
// asked and why, and whether the lines it touches were already cut. The shop signs off when
// cut or in-production work is affected, the customer OKs a spec change or a higher price,
// and an Admin or Manager approves it. Only then do the order, the cut sheet and QuickBooks
// change, and the order gets its next revision. Small edits (PO #, notes, contact, a later
// Need by) save straight away and are logged.
const { query, tx } = require('./db');
const Revisions = require('./revisions');
const {
  html, money, date,
} = require('./html');

class UserError extends Error {}
// Thrown inside saveOrder to roll a trial save back and see what it would have done.
class Preview extends Error {
  constructor(before, after) { super('preview'); this.before = before; this.after = after; }
}

const SHOP_BUSY = ['in_production', 'ready'];
const DISPOSITIONS = { recut: 'Recut', stock: 'Put in stock', scrap: 'Scrap' };
const METHODS = { phone: 'Phone call', email: 'Email', text: 'Text message', in_person: 'In person', portal: 'Customer portal' };
const CUT = { not_started: 'Not started', started: 'Cutting started', done: 'Done', packed: 'Packed' };
const when = (d) => (d ? new Date(d).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' }) : '');

// How far along each line of an order is in the shop.
async function cutStates(db, orderId) {
  const { rows } = await db.query(`
    SELECT oi.order_item_id, oi.pieces, oi.done_at, oi.packed_at,
           COALESCE((SELECT sum(r.pieces) FROM production_runs r WHERE r.order_item_id = oi.order_item_id), 0)::int AS run_pieces
    FROM order_items oi WHERE oi.order_id = $1`, [orderId]);
  return new Map(rows.map((r) => [r.order_item_id, {
    state: r.packed_at ? 'packed' : r.done_at ? 'done' : r.run_pieces > 0 ? 'started' : 'not_started',
    pieces: r.run_pieces || (r.done_at ? Number(r.pieces) : 0),
  }]));
}

async function openFor(orderId, db = { query }) {
  const { rows: [co] } = await db.query("SELECT * FROM change_orders WHERE order_id = $1 AND status = 'open'", [orderId]);
  return co || null;
}
// The lines with how far the shop is now, for showing an open change order (worked out, not saved).
async function viewLines(co) {
  const lines = await linesOf(co.change_order_id);
  if (co.status !== 'open') return lines;
  const states = await cutStates({ query }, co.order_id);
  return lines.map((l) => {
    const s = l.order_item_id ? states.get(Number(l.order_item_id)) : null;
    return { ...l, cut_state: s ? s.state : (l.action === 'add' || l.action === 'order' ? null : 'not_started'), cut_pieces: s ? s.pieces : null };
  });
}

async function linesOf(coId, db = { query }) {
  return (await db.query('SELECT * FROM change_order_lines WHERE change_order_id = $1 ORDER BY sort, co_line_id', [coId])).rows;
}
// Lines of an order a change is waiting on: the shop shouldn't make them as they are.
async function heldLines(orderId) {
  const { rows } = await query(`SELECT DISTINCT l.order_item_id FROM change_order_lines l JOIN change_orders co USING (change_order_id)
    WHERE co.order_id = $1 AND co.status = 'open' AND l.order_item_id IS NOT NULL AND l.spec`, [orderId]);
  return new Set(rows.map((r) => Number(r.order_item_id)));
}

// A new open change order (no edits yet, e.g. for a drawing).
async function create(db, orderId, { kind = 'change', reason, who, before, proposed = null, after = null }) {
  const { rows: [o] } = await db.query('SELECT current_rev FROM orders WHERE order_id = $1', [orderId]);
  const snap = before || await Revisions.snapshot(db, orderId);
  const { rows: [co] } = await db.query(`
    INSERT INTO change_orders (order_id, co_no, kind, base_rev, reason, proposed, before_snapshot, after_snapshot,
      total_before, total_after, requested_by)
    SELECT $1, COALESCE(max(co_no), 0) + 1, $2, $3, $4, $5, $6, $7, $8, $9, $10 FROM change_orders WHERE order_id = $1
    RETURNING *`,
  [orderId, kind, o.current_rev, reason, proposed, snap, after, snap.totals.grand_total,
    after ? after.totals.grand_total : snap.totals.grand_total, who]);
  return co;
}

// Works out again what the shop has already made of a change's lines, and whether the shop
// has to sign off (never undone once needed).
// write: false works it out for a page without saving (finding 27).
async function refresh(db, co, { write = true } = {}) {
  if (co.status !== 'open') return co;
  const states = await cutStates(db, co.order_id);
  const lines = await linesOf(co.change_order_id, db);
  for (const l of lines) {
    const s = l.order_item_id ? states.get(Number(l.order_item_id)) : null;
    const state = s ? s.state : (l.action === 'add' || l.action === 'order' ? null : 'not_started');
    if (!write) { co.cut = co.cut || new Map(); co.cut.set(l.co_line_id, { state, pieces: s ? s.pieces : null }); continue; }
    if (state !== l.cut_state || (s && s.pieces !== l.cut_pieces)) {
      await db.query('UPDATE change_order_lines SET cut_state = $2, cut_pieces = $3 WHERE co_line_id = $1',
        [l.co_line_id, state, s ? s.pieces : null]);
    }
  }
  if (co.kind === 'change' && !co.needs_production) {
    const { rows: [o] } = await db.query('SELECT status FROM orders WHERE order_id = $1', [co.order_id]);
    const shopWork = lines.some((l) => l.spec || l.field === 'need_by');
    const started = lines.some((l) => l.order_item_id && states.get(Number(l.order_item_id))?.state !== 'not_started' && l.spec);
    if (shopWork && (started || SHOP_BUSY.includes(o.status))) {
      if (write) await db.query('UPDATE change_orders SET needs_production = true WHERE change_order_id = $1', [co.change_order_id]);
      co.needs_production = true;
    }
  }
  return co;
}

// The change order was changed after it was written (a drawing added or taken off): any customer
// OK or shop sign-off was for what it said before, so they are cleared and asked for again (finding
// 20). What was cleared is kept in change_order_events.
async function modified(db, coId, who, what) {
  const { rows: [c] } = await db.query(`SELECT customer_ok_by, customer_ok_at, customer_ok_method, production_ack_by, production_ack_at
    FROM change_orders WHERE change_order_id = $1 FOR UPDATE`, [coId]);
  const cleared = [];
  if (c.customer_ok_at) cleared.push(`customer OK from ${c.customer_ok_by} (${METHODS[c.customer_ok_method] || c.customer_ok_method || 'recorded'}, ${when(c.customer_ok_at)})`);
  if (c.production_ack_at) cleared.push(`shop sign-off by ${c.production_ack_by} (${when(c.production_ack_at)})`);
  if (!cleared.length) return false;
  await db.query(`UPDATE change_orders SET customer_ok_by = NULL, customer_ok_at = NULL, customer_ok_method = NULL, customer_ok_note = NULL,
      customer_ok_recorded_by = NULL, production_ack_by = NULL, production_ack_at = NULL, production_ack_note = NULL
    WHERE change_order_id = $1`, [coId]);
  await db.query(`INSERT INTO change_order_events (change_order_id, action, detail, performed_by) VALUES ($1, 'signoffs_cleared', $2, $3)`,
    [coId, `${what}; cleared ${cleared.join(' and ')}`, who]);
  return true;
}

// The change list rows for a diff.
async function addLines(db, coId, changes) {
  const { rows: [{ n }] } = await db.query('SELECT COALESCE(max(sort), 0)::int AS n FROM change_order_lines WHERE change_order_id = $1', [coId]);
  let sort = n;
  for (const c of changes) {
    sort += 1;
    await db.query(`INSERT INTO change_order_lines (change_order_id, sort, order_item_id, line_label, action, field, field_label,
        previous, revised, spec) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [coId, sort, c.order_item_id || null, c.line_label || null, c.action, c.field, c.field_label, c.previous, c.revised, Boolean(c.spec)]);
  }
}

// ---- someone pressed Save on an order's edit form ----------------------------------------
// Returns { kind: 'none' | 'light' | 'change', change_order_id }.
async function propose(orderId, body, who) {
  const { saveOrder } = require('./routes/orders');
  await Revisions.ensureRevision(orderId);
  const { rows: [o] } = await query('SELECT status, correcting, current_rev FROM orders WHERE order_id = $1', [orderId]);
  let trial;
  try {
    await saveOrder(orderId, body, { who, preview: true });
  } catch (err) {
    if (!(err instanceof Preview)) throw err;
    trial = err;
  }
  const d = Revisions.diff(trial.before, trial.after);
  const correcting = o.correcting;
  let reason = String(body.change_reason || '').trim().slice(0, 1000);
  // Screws and closures figured again from today's rules aren't a change someone made: with
  // nothing else material and no reason given, only the small edits save.
  const material = d.changes.filter((c) => !c.light);
  const onlyRefigured = material.length > 0 && material.every((c) => c.auto) && !reason;
  if (!material.length || onlyRefigured) {
    const light = d.changes.filter((c) => c.light);
    if (!light.length) {
      if (correcting) await stopCorrecting(orderId);
      return { kind: 'none' };
    }
    await tx(async (db) => {
      for (const c of light) {
        await db.query(`UPDATE orders SET ${c.field} = $2, updated_by = $3, edit_version = edit_version + 1 WHERE order_id = $1`, [orderId, trial.after.order[c.field], who]);
        await db.query(`INSERT INTO order_edits (order_id, rev_no, field, field_label, previous, revised, edited_by)
          VALUES ($1, $2, $3, $4, $5, $6, $7)`, [orderId, o.current_rev, c.field, c.field_label, c.previous, c.revised, who]);
      }
    });
    if (correcting) await stopCorrecting(orderId);
    return { kind: 'light' };
  }
  const open = await openFor(orderId);
  if (open) {
    throw new UserError(`Change order CO-${open.co_no} is already waiting for approval on this order. Withdraw it on the order page, then make all the changes in one edit.`);
  }
  const kind = correcting ? 'correction' : 'change';
  if (!reason && correcting) {
    reason = (await query('SELECT reason FROM order_corrections WHERE order_id = $1 AND saved_at IS NULL ORDER BY correction_id DESC LIMIT 1',
      [orderId])).rows[0]?.reason || '';
  }
  if (!reason) throw new UserError('Say why this order is changing ("Reason for this change" at the top), so the change order keeps a record.');
  const coId = await tx(async (db) => {
    const co = await create(db, orderId, { kind, reason, who, before: trial.before, proposed: body, after: trial.after });
    await addLines(db, co.change_order_id, d.changes);
    const states = await cutStates(db, orderId);
    const touched = d.changes.filter((c) => c.spec && c.order_item_id);
    const started = touched.some((c) => states.get(Number(c.order_item_id))?.state !== 'not_started');
    const needsProduction = kind === 'change' && (d.spec || d.needByEarlier) && (started || SHOP_BUSY.includes(o.status));
    const needsCustomer = kind === 'correction' ? d.totalUp : (d.spec || d.totalUp);
    await db.query('UPDATE change_orders SET needs_production = $2, needs_customer = $3 WHERE change_order_id = $1',
      [co.change_order_id, needsProduction, needsCustomer]);
    // The order locks again while the correction waits for approval.
    if (correcting) await db.query('UPDATE orders SET correcting = false WHERE order_id = $1', [orderId]);
    await refresh(db, { ...co, needs_production: needsProduction });
    return co.change_order_id;
  });
  require('./notices').changeOrderCreated?.(coId);
  return { kind: 'change', change_order_id: coId };
}

async function stopCorrecting(orderId) {
  await query('UPDATE orders SET correcting = false WHERE order_id = $1', [orderId]);
  await query('DELETE FROM order_corrections WHERE order_id = $1 AND saved_at IS NULL', [orderId]);
}

// ---- drawings on an order -----------------------------------------------------------------
// A drawing added to an order waits as part of a change order (a new one, with `reason`, if
// none is open). Without a reason and no open change, it waits on its own.
async function drawingAdded(attachmentId, orderId, { who, reason = '' }) {
  return tx(async (db) => {
    const { rows: [a] } = await db.query(`SELECT a.filename, a.order_item_id, oi.line_no FROM order_attachments a
      LEFT JOIN order_items oi USING (order_item_id) WHERE a.attachment_id = $1`, [attachmentId]);
    let co = await openFor(orderId, db);
    if (!co && reason) {
      const { rows: [o] } = await db.query('SELECT correcting FROM orders WHERE order_id = $1', [orderId]);
      co = await create(db, orderId, { kind: o.correcting ? 'correction' : 'change', reason, who });
    }
    if (!co) return null;
    await db.query('UPDATE order_attachments SET change_order_id = $2 WHERE attachment_id = $1', [attachmentId, co.change_order_id]);
    await addLines(db, co.change_order_id, [{ action: 'drawing', field: 'add', field_label: 'Drawing added', previous: '',
      revised: a.filename, order_item_id: a.order_item_id, line_label: a.line_no ? `Line ${a.line_no}` : 'Whole order', spec: true }]);
    await modified(db, co.change_order_id, who, `Drawing ${a.filename} added`);
    if (co.kind === 'change') await db.query('UPDATE change_orders SET needs_customer = true WHERE change_order_id = $1', [co.change_order_id]);
    await refresh(db, co);
    return co.change_order_id;
  });
}

async function retireDrawing(attachmentId, orderId, { who, reason = '' }) {
  return tx(async (db) => {
    const { rows: [a] } = await db.query(`SELECT a.filename, a.order_item_id, a.pending, oi.line_no FROM order_attachments a
      LEFT JOIN order_items oi USING (order_item_id) WHERE a.attachment_id = $1 AND a.order_id = $2 AND a.retired_at IS NULL`, [attachmentId, orderId]);
    if (!a) throw new UserError('That drawing isn\'t on this order.');
    let co = await openFor(orderId, db);
    if (!co) {
      if (!reason) throw new UserError('Say why the drawing is coming off, so the change order keeps a record.');
      co = await create(db, orderId, { kind: 'change', reason, who });
    }
    await db.query('UPDATE order_attachments SET retire_change_order_id = $2 WHERE attachment_id = $1', [attachmentId, co.change_order_id]);
    await addLines(db, co.change_order_id, [{ action: 'drawing', field: 'retire', field_label: 'Drawing removed', previous: a.filename,
      revised: '', order_item_id: a.order_item_id, line_label: a.line_no ? `Line ${a.line_no}` : 'Whole order', spec: true }]);
    await modified(db, co.change_order_id, who, `Drawing ${a.filename} taken off`);
    if (co.kind === 'change') await db.query('UPDATE change_orders SET needs_customer = true WHERE change_order_id = $1', [co.change_order_id]);
    await refresh(db, co);
    return co.change_order_id;
  });
}

// ---- sign-offs ----------------------------------------------------------------------------
async function load(orderId, coId) {
  const { rows: [co] } = await query('SELECT * FROM change_orders WHERE change_order_id = $1 AND order_id = $2', [coId, orderId]);
  if (!co) throw new UserError('Change order not found.');
  return co;
}

// The shop has seen the change; for each line already cut, what happens to what was made.
async function acknowledge(orderId, coId, { who, note, dispositions }) {
  return tx(async (db) => {
    const co = await refresh(db, await load(orderId, coId));
    if (co.status !== 'open') throw new UserError('This change order is closed.');
    const lines = await linesOf(coId, db);
    const cut = lines.filter((l) => l.cut_state && l.cut_state !== 'not_started' && ['change', 'remove'].includes(l.action));
    const byLine = new Map();
    for (const l of cut) {
      const key = String(l.order_item_id);
      const pick = dispositions[key];
      if (!DISPOSITIONS[pick]) throw new UserError(`Pick Recut, Put in stock or Scrap for what was already made of ${l.line_label}.`);
      byLine.set(key, pick);
    }
    for (const l of cut) {
      await db.query('UPDATE change_order_lines SET disposition = $2 WHERE co_line_id = $1', [l.co_line_id, byLine.get(String(l.order_item_id))]);
    }
    await db.query(`UPDATE change_orders SET production_ack_by = $2, production_ack_at = now(), production_ack_note = $3
      WHERE change_order_id = $1`, [coId, who, note || null]);
  });
}

async function customerOk(orderId, coId, { by, method, note, recordedBy }) {
  const co = await load(orderId, coId);
  if (co.status !== 'open') throw new UserError('This change order is closed.');
  if (!by) throw new UserError('Enter who at the customer said OK.');
  if (!METHODS[method]) throw new UserError('Pick how the customer said OK.');
  await query(`UPDATE change_orders SET customer_ok_by = $2, customer_ok_at = now(), customer_ok_method = $3, customer_ok_note = $4,
      customer_ok_recorded_by = $5, customer_declined_by = NULL, customer_declined_at = NULL, customer_decline_note = NULL
    WHERE change_order_id = $1`, [coId, by, method, note || null, recordedBy]);
}

async function customerDeclined(orderId, coId, { by, note }) {
  const co = await load(orderId, coId);
  if (co.status !== 'open' || co.customer_ok_at) throw new UserError('This change can\'t be answered anymore.');
  await query(`UPDATE change_orders SET customer_declined_by = $2, customer_declined_at = now(), customer_decline_note = $3
    WHERE change_order_id = $1`, [coId, by, note || null]);
}

// Withdrawn (by whoever asked, or the office) or rejected (by an approver): the order stays
// as it was. Drawings added for it wait on their own; ones it would have removed stay.
async function close(orderId, coId, { who, status, note }) {
  await tx(async (db) => {
    const { rowCount } = await db.query(`UPDATE change_orders SET status = $3, closed_by = $4, closed_at = now(), close_note = $5
      WHERE change_order_id = $1 AND order_id = $2 AND status = 'open'`, [coId, orderId, status, who, note || null]);
    if (!rowCount) throw new UserError('This change order is already closed.');
    await db.query('UPDATE order_attachments SET change_order_id = NULL WHERE change_order_id = $1 AND pending', [coId]);
    await db.query('UPDATE order_attachments SET retire_change_order_id = NULL WHERE retire_change_order_id = $1', [coId]);
    await db.query('DELETE FROM order_corrections WHERE order_id = $1 AND saved_at IS NULL', [orderId]);
  });
}

// What still has to happen before an approver can approve it.
function waitingOn(co) {
  const out = [];
  if (co.needs_production && !co.production_ack_at) out.push('the shop');
  if (co.needs_customer && !co.customer_ok_at) out.push('the customer');
  return out;
}
function stage(co) {
  if (co.status !== 'open') return { approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn' }[co.status];
  const w = waitingOn(co);
  if (co.customer_declined_at && !co.customer_ok_at) return 'Declined by the customer';
  return w.length ? `Waiting on ${w.join(' and ')}` : 'Ready to approve';
}

// An approver applies the change: the order takes the edit, drawings are added or retired,
// the next revision is recorded, then QuickBooks gets it.
async function approve(orderId, coId, who) {
  const { saveOrder, loadOrder } = require('./routes/orders');
  const { bodyFromOrder } = require('./refigure');
  const co = await load(orderId, coId);
  if (co.status !== 'open') throw new UserError('This change order is already closed.');
  await tx((db) => refresh(db, co));
  const w = waitingOn(co);
  if (w.length) throw new UserError(`It still needs ${w.join(' and ')} to sign off.`);
  const { rows: [o] } = await query('SELECT current_rev FROM orders WHERE order_id = $1', [orderId]);
  if (co.base_rev !== null && o.current_rev !== co.base_rev) {
    throw new UserError(`The order changed since this was written (it's Rev ${o.current_rev} now). Withdraw it and make the change again.`);
  }
  const finish = async (db) => {
    // The changed order must still have every manufacturing spec (finding 18).
    const Specs = require('./specs');
    const specMsg = Specs.message(await Specs.missing(db, { orderId }), 'before this change can be approved');
    if (specMsg) throw new UserError(specMsg);
    // More money owed: credit and margin again at the new total (integrity review, Tyler 2026-12-22).
    const { rows: [t] } = await db.query('SELECT grand_total FROM v_order_totals WHERE order_id = $1', [orderId]);
    if (Number(t.grand_total) > Number(co.total_before) + 0.004) {
      const OrderStatus = require('./order-status');
      try {
        await OrderStatus.changeChecks(db, orderId);
      } catch (err) {
        if (!(err instanceof OrderStatus.StatusError)) throw err;
        throw new UserError(`Not approved: ${err.message} An Admin or Manager can approve an exception for CO-${co.co_no} under Credit and margin.`);
      }
    }
    await db.query('UPDATE order_attachments SET pending = false WHERE change_order_id = $1 AND pending', [coId]);
    await db.query('UPDATE order_attachments SET retired_at = now(), retired_by = $2 WHERE retire_change_order_id = $1 AND retired_at IS NULL', [coId, who]);
    const rev = await Revisions.createRevision(db, orderId, {
      kind: co.kind === 'correction' ? 'correction' : 'change', by: who, changeOrderId: coId,
      method: co.customer_ok_at ? METHODS[co.customer_ok_method] || co.customer_ok_method : 'Approved by HPCM (no customer OK needed)',
      authorizedBy: co.customer_ok_by || who, authorizedAt: co.customer_ok_at || new Date(), note: co.reason,
    });
    const after = await Revisions.snapshot(db, orderId);
    await db.query(`UPDATE change_orders SET status = 'approved', approved_by = $2, approved_at = now(), applied_rev = $3, after_snapshot = $4,
        total_after = $5 WHERE change_order_id = $1`, [coId, who, rev, after, after.totals.grand_total]);
    // A correction with only drawings: the correction record is done too.
    await db.query(`UPDATE order_corrections SET saved_at = now(), total_after = $2
      WHERE order_id = $1 AND saved_at IS NULL`, [orderId, after.totals.grand_total]);
    // Coil follows the approved revision: changed lines let go and reserve again (Tyler 2026-12-22).
    await require('./reservations').sync(db, orderId, who, `CO-${co.co_no} approved`);
    await require('./work-orders').sync(db, orderId, who);
    // The cost estimate at the new revision is kept (the original stays as it was).
    await require('./job-cost').snapshot(db, orderId, 'revision', who);
    return rev;
  };
  if (co.proposed) {
    const cur = await loadOrder(orderId);
    const body = { ...bodyFromOrder(cur), sections: co.proposed.sections };
    // Order fields this change touches come from it; the rest (PO #, notes...) stay as they are now.
    for (const l of await linesOf(coId)) if (l.action === 'order' && l.field in co.proposed) body[l.field] = co.proposed[l.field];
    let rev;
    await saveOrder(orderId, body, { who, applying: true, correction: co.kind === 'correction', after: async (db) => { rev = await finish(db); } });
    return rev;
  }
  return tx(finish);
}

// ---- showing it ---------------------------------------------------------------------------
// The change list as a table. `prices`: show money rows.
function changeTable(lines, { prices = true, shop = true, dispositionInputs = false } = {}) {
  const rows = lines.filter((l) => prices || !(l.field === 'unit_price' || Revisions.MONEY.has(l.field)));
  if (!rows.length) return html`<p class="muted small">Only prices change.</p>`;
  return html`<table class="list co-lines">
    <thead><tr><th>Line</th><th>What</th><th>Was</th><th>Now</th>${shop ? html`<th>In the shop</th>` : ''}</tr></thead>
    <tbody>${rows.map((l) => html`<tr class="co-${l.action}">
      <td>${l.action === 'order' ? 'Order' : l.line_label || ''}</td><td>${l.field_label}</td>
      <td>${l.action === 'add' ? '' : l.previous}</td><td><strong>${l.action === 'remove' ? 'Removed' : l.revised}</strong></td>
      ${shop ? html`<td>${l.cut_state ? html`${CUT[l.cut_state]}${l.cut_pieces && l.cut_state === 'started' ? ` (${l.cut_pieces} pcs)` : ''}` : ''}${
        l.disposition ? html` · <strong>${DISPOSITIONS[l.disposition]}</strong>` : ''}${
        dispositionInputs && l.cut_state && l.cut_state !== 'not_started' && ['change', 'remove'].includes(l.action) && l.order_item_id ? html`
        <select name="disp_${l.order_item_id}" required><option value="">What happens to what was made…</option>
          ${Object.entries(DISPOSITIONS).map(([v, t]) => html`<option value="${v}">${t}</option>`)}</select>` : ''}</td>` : ''}</tr>`)}</tbody>
  </table>`;
}

// The open change order (or a closed one) on the staff order page.
function staffBox(o, co, lines, { canAck, canOk, canApprove, canWithdraw, prices }) {
  const base = `/orders/${o.order_id}/change-orders/${co.change_order_id}`;
  const open = co.status === 'open';
  const w = waitingOn(co);
  // One pick per line already made (a line with two changes shows once).
  const cutLines = lines.filter((l, i) => l.cut_state && l.cut_state !== 'not_started' && ['change', 'remove'].includes(l.action) && l.order_item_id
    && lines.findIndex((x) => x.order_item_id === l.order_item_id && ['change', 'remove'].includes(x.action)) === i);
  return html`<section class="change-order card${open ? ' co-open' : ''} no-print" id="co-${co.co_no}">
    <h2>Change order CO-${co.co_no} <span class="badge badge-${open ? 'quote' : co.status === 'approved' ? 'completed' : 'cancelled'}">${stage(co)}</span></h2>
    <p><strong>Why:</strong> ${co.reason}<br><span class="muted small">${co.kind === 'correction' ? 'Correction to a completed order. ' : ''}Asked by ${co.requested_by || 'someone'}, ${when(co.requested_at)}.
      Changes Rev ${co.base_rev || '?'}${co.applied_rev ? html`, made Rev ${co.applied_rev}` : ''}.</span></p>
    ${changeTable(lines, { prices, dispositionInputs: false })}
    ${prices && Number(co.total_before) !== Number(co.total_after) ? html`<p>Total <strong>${money(co.total_before)}</strong> → <strong>${money(co.total_after)}</strong>
      (${Number(co.total_after) > Number(co.total_before) ? '+' : '−'}${money(Math.abs(co.total_after - co.total_before))})</p>` : ''}
    <ul class="co-steps">
      ${co.needs_production ? html`<li>${co.production_ack_at ? html`✓ Shop signed off: ${co.production_ack_by}, ${when(co.production_ack_at)}${co.production_ack_note ? html` (“${co.production_ack_note}”)` : ''}`
    : html`○ The shop signs off (lines are cut or the order is in production)`}</li>` : ''}
      ${co.needs_customer ? html`<li>${co.customer_ok_at ? html`✓ Customer OK: ${co.customer_ok_by} by ${METHODS[co.customer_ok_method] || co.customer_ok_method}, ${when(co.customer_ok_at)}${
      co.customer_ok_recorded_by && co.customer_ok_method !== 'portal' ? ` (recorded by ${co.customer_ok_recorded_by})` : ''}${co.customer_ok_note ? html` (“${co.customer_ok_note}”)` : ''}`
    : co.customer_declined_at ? html`✗ Customer declined: ${co.customer_declined_by}, ${when(co.customer_declined_at)}${co.customer_decline_note ? html` (“${co.customer_decline_note}”)` : ''}`
      : html`○ The customer OKs it (${co.kind === 'correction' ? 'the total goes up' : 'the spec or the price changes'}). They can in the portal, or record it below.`}</li>` : ''}
      <li>${co.approved_at ? html`✓ Approved by ${co.approved_by}, ${when(co.approved_at)}` : co.closed_at ? html`${stage(co)} by ${co.closed_by}, ${when(co.closed_at)}${co.close_note ? html` (“${co.close_note}”)` : ''}`
    : html`○ An Admin or Manager approves it`}</li>
    </ul>
    ${open ? html`
      ${co.needs_production && !co.production_ack_at && canAck ? html`<form method="post" action="${base}/ack" class="co-form">
        <h3>Shop sign-off</h3>
        ${cutLines.length ? html`<p class="small">Some of these lines are already made. Say what happens to what was made:</p>
          ${changeTable(cutLines, { prices: false, dispositionInputs: true })}` : html`<p class="small muted">Nothing on these lines is made yet.</p>`}
        <label>Note (optional)<input name="note" maxlength="500"></label>
        <button class="btn primary">Shop has seen this change</button></form>` : ''}
      ${co.needs_customer && !co.customer_ok_at && canOk ? html`<details class="co-form"><summary class="btn small">Record the customer's OK…</summary>
        <form method="post" action="${base}/customer-ok" class="row">
          <label>Who said OK *<input name="by" required maxlength="200"></label>
          <label>How *<select name="method" required><option value="">Pick one…</option>
            ${Object.entries(METHODS).filter(([k]) => k !== 'portal').map(([k, t]) => html`<option value="${k}">${t}</option>`)}</select></label>
          <label>Note<input name="note" maxlength="500"></label>
          <button class="btn">Save customer OK</button></form></details>` : ''}
      <div class="row">
        ${canApprove ? html`<form method="post" action="${base}/approve" class="inline"
          onsubmit="return confirm('Approve this change? The order, cut sheet and QuickBooks invoice change, and it becomes Rev ${(o.current_rev || 0) + 1}.')">
          <button class="btn primary" ${w.length ? 'disabled' : ''} title="${w.length ? `Waiting on ${w.join(' and ')}` : ''}">Approve change</button></form>` : html`<span class="muted small">An Admin or Manager approves changes.</span>`}
        ${canWithdraw ? html`<details class="inline"><summary class="btn small">Withdraw or reject…</summary>
          <form method="post" action="${base}/close" class="row">
            <label>Why<input name="note" maxlength="500"></label>
            <button class="btn small" name="status" value="withdrawn">Withdraw</button>
            ${canApprove ? html`<button class="btn small danger" name="status" value="rejected">Reject</button>` : ''}
          </form></details>` : ''}
      </div>` : ''}
  </section>`;
}

// The customer's view in the portal: what changes, and OK / decline when it needs them.
function portalBox(o, co, lines, { canAnswer, prices }) {
  const visible = lines.filter((l) => !['internal_notes', 'completed_by', 'inspected_by', 'customer_login_id'].includes(l.field));
  const base = `/portal/orders/${o.order_id}/changes/${co.change_order_id}`;
  const ask = co.needs_customer && !co.customer_ok_at;
  return html`<section class="change-order card co-open no-print" id="co-${co.co_no}">
    <h2>${ask ? 'Change to your order: needs your OK' : 'Change to your order'} (CO-${co.co_no})</h2>
    <p><strong>Why:</strong> ${co.reason}</p>
    ${changeTable(visible, { prices, shop: false })}
    ${prices && Number(co.total_before) !== Number(co.total_after) ? html`<p>Order total <strong>${money(co.total_before)}</strong> → <strong>${money(co.total_after)}</strong></p>` : ''}
    ${co.customer_ok_at ? html`<p class="notice">OK'd by ${co.customer_ok_by}, ${when(co.customer_ok_at)}. We'll update your order.</p>`
    : co.customer_declined_at ? html`<p class="alert">Declined by ${co.customer_declined_by}, ${when(co.customer_declined_at)}. We'll be in touch.</p>`
      : ask && canAnswer ? html`<form method="post" action="${base}" class="form-grid">
        <label class="span2">Note to us (optional)<input name="note" maxlength="500"></label>
        <label class="check span2 confirm-check"><input type="checkbox" name="checked" value="1">
          I checked the changes above (needed to OK it).</label>
        <div class="span2 actions"><button class="btn primary" name="answer" value="ok">OK the change</button>
          <button class="btn" name="answer" value="decline">Decline</button></div></form>`
        : ask ? html`<p class="muted">A manager or admin on your team needs to OK this change.</p>` : ''}
    <p class="muted small">Your order stays as it was (Rev ${co.base_rev || 1}) until the change is approved.</p>
  </section>`;
}

module.exports = {
  modified, viewLines,
  UserError, Preview, DISPOSITIONS, METHODS, CUT, cutStates, openFor, linesOf, heldLines, propose, drawingAdded, retireDrawing,
  acknowledge, customerOk, customerDeclined, close, approve, waitingOn, stage, refresh, staffBox, portalBox, changeTable, load, date,
};
