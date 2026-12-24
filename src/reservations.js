// Coil reservations (Tyler 2026-12-22). An order holds the coil footage its cut lines
// need from the time it's ordered until the pieces are cut:
//   - sync(db, orderId) works out each line's coil (CoilNeed + the waste allowance), lets go
//     of what's no longer needed or no longer fits the line, and reserves the rest from
//     matching coils on hand (several if one isn't enough), then coil on the way. What's
//     left is short. Run on ordering, every status change, approved change orders, runs,
//     undos and Done ticks.
//   - Matching: same color (the color carries its finish and supplier), same gauge (trim with
//     no gauge is 26), coil width within 1/16" of what the line runs on, and the product's
//     base metal when it names one.
//   - The database (migration 094) refuses to reserve more than a coil has free, uses up
//     reservations as runs are logged and puts them back when a run is undone.
//   - Manual changes (reserve from a coil of your choosing, don't reserve for a line) need a
//     reason and are logged with who did them.
const CoilNeed = require('../public/coil-need');

const ACTIVE = ['confirmed', 'in_production'];
const ON_HAND = ['received', 'in_stock', 'on_machine'];
const TOL = 0.0625;
const round1 = (n) => Math.round(Number(n) * 10) / 10;
const EPS = 0.05;

const specKey = (n) => [n.color_id, n.gauge_id, n.width_in === null ? '' : Number(n.width_in).toFixed(3), (n.substrate || '').toLowerCase()].join('|');

async function wasteAllowances(db) {
  const { rows } = await db.query('SELECT category, pct FROM coil_waste_allowances');
  return Object.fromEntries(rows.map((r) => [r.category, Number(r.pct)]));
}

async function log(db, r, action, lf, reason, who) {
  await db.query(`INSERT INTO coil_reservation_events (reservation_id, order_id, order_item_id, coil_id, incoming_id, action, lf, reason, performed_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
  [r.reservation_id || null, r.order_id, r.order_item_id || null, r.coil_id || null, r.incoming_id || null, action,
    lf === null || lf === undefined ? null : round1(lf), reason || null, who || null]);
}

// Each cut line's coil: what it runs on and how much it still needs.
async function lineNeeds(db, orderId) {
  const waste = await wasteAllowances(db);
  const { rows } = await db.query(`
    SELECT oi.order_item_id, oi.order_id, oi.line_no, oi.pieces, oi.length_in, oi.per_length_in, oi.width_in, oi.color_id,
           oi.done_at, p.category, p.standard_length_in, p.girth_in, NULLIF(trim(p.substrate), '') AS substrate,
           COALESCE(p.gauge_id, CASE WHEN p.category IN ('trim', 'custom_trim') THEN (SELECT gauge_id FROM gauges WHERE gauge = 26) END) AS gauge_id,
           pp.coil_extra_in AS coil_extra, COALESCE(p.coil_width_in, pp.coil_width_in) AS coil_width,
           COALESCE((SELECT sum(r.lf_used) FROM production_runs r WHERE r.order_item_id = oi.order_item_id), 0) AS cut_lf,
           COALESCE((SELECT sum(r.pieces) FROM production_runs r WHERE r.order_item_id = oi.order_item_id), 0) AS cut_pieces,
           ln.hold_off
    FROM order_items oi JOIN products p USING (product_id)
    LEFT JOIN panel_profiles pp ON pp.profile_id = p.profile_id
    LEFT JOIN coil_line_needs ln ON ln.order_item_id = oi.order_item_id
    WHERE oi.order_id = $1 ORDER BY oi.line_no`, [orderId]);
  const out = [];
  for (const l of rows) {
    const c = CoilNeed.lineCoil({
      category: l.category, pieces: l.pieces, length_in: l.length_in ?? l.per_length_in ?? l.standard_length_in,
      width_in: l.width_in, girth: l.girth_in, coil_extra: l.coil_extra, coil_width: l.coil_width,
    });
    if (!c || !c.lf) continue;   // not cut from coil
    const n = {
      order_item_id: Number(l.order_item_id), order_id: l.order_id, line_no: l.line_no, category: l.category,
      color_id: l.color_id, gauge_id: l.gauge_id, width_in: c.width, substrate: l.substrate,
      base_lf: c.lf, waste_pct: waste[l.category] || 0, cut_lf: Number(l.cut_lf), hold_off: Boolean(l.hold_off),
    };
    n.need_lf = round1(c.lf * (1 + n.waste_pct / 100));
    n.tracked = Boolean(n.color_id && n.gauge_id && n.width_in);
    n.done = Boolean(l.done_at) || Number(l.cut_pieces) >= Number(l.pieces);
    n.open = n.done ? 0 : Math.max(0, round1(n.need_lf - n.cut_lf));   // still to cut
    n.remaining = n.hold_off || !n.tracked ? 0 : n.open;                // still to reserve
    n.key = specKey(n);
    out.push(n);
  }
  return out;
}

// Coils and coil on the way that fit a line, with what's free on each. Locked by the caller.
const fits = (n, x) => x.color_id === n.color_id && Number(x.gauge_id) === Number(n.gauge_id)
  && Math.abs(Number(x.width_in) - Number(n.width_in)) <= TOL
  && (!n.substrate || String(x.substrate || '').toLowerCase() === n.substrate.toLowerCase());

async function lockCandidates(db, needs) {
  const colors = [...new Set(needs.filter((n) => n.tracked).map((n) => n.color_id))];
  if (!colors.length) return { coils: [], incoming: [] };
  const { rows: coils } = await db.query(`
    SELECT c.coil_id, c.coil_tag, c.color_id, c.gauge_id, c.width_in, c.substrate, c.status::text AS status, c.current_lf
    FROM coils c WHERE c.color_id = ANY($1) AND c.status IN ('received', 'in_stock', 'on_machine')
    ORDER BY c.coil_id FOR UPDATE`, [colors]);
  const { rows: incoming } = await db.query(`
    SELECT i.* FROM coil_incoming i WHERE i.color_id = ANY($1) AND i.status = 'open'
    ORDER BY i.incoming_id FOR UPDATE`, [colors]);
  const free = async (table, idCol, ids) => {
    if (!ids.length) return new Map();
    const { rows } = await db.query(`SELECT ${idCol} AS id, sum(lf - consumed_lf) AS r FROM coil_reservations
      WHERE status = 'active' AND ${idCol} = ANY($1) GROUP BY ${idCol}`, [ids]);
    return new Map(rows.map((x) => [x.id, Number(x.r)]));
  };
  const rc = await free('coils', 'coil_id', coils.map((c) => c.coil_id));
  const ri = await free('coil_incoming', 'incoming_id', incoming.map((i) => i.incoming_id));
  for (const c of coils) c.free = round1(Number(c.current_lf) - (rc.get(c.coil_id) || 0));
  for (const i of incoming) i.free = round1(Number(i.lf) - (ri.get(i.incoming_id) || 0));
  return { coils, incoming };
}

// Pick footage: one coil that covers it all if there is one (the one with the least to
// spare, so full coils stay whole; the coil on the machine wins a tie), else the most free first.
function pick(cands, want) {
  const out = [];
  let left = want;
  const pool = cands.filter((c) => c.free > EPS);
  const whole = pool.filter((c) => c.free + EPS >= left)
    .sort((a, b) => a.free - b.free || (b.status === 'on_machine') - (a.status === 'on_machine'));
  if (whole.length) return [{ c: whole[0], lf: round1(left) }];
  for (const c of pool.sort((a, b) => b.free - a.free)) {
    if (left <= EPS) break;
    const take = round1(Math.min(c.free, left));
    if (take > 0) out.push({ c, lf: take });
    left = round1(left - take);
  }
  return out;
}

// Let go of footage on a reservation (all of what's left if amount is missing).
async function release(db, r, amount, who, reason) {
  const remaining = round1(r.lf - r.consumed_lf);
  const amt = amount === undefined || amount === null ? remaining : Math.min(round1(amount), remaining);
  if (!(amt > 0)) return 0;
  if (amt + EPS >= remaining) {
    if (Number(r.consumed_lf) > 0) {
      await db.query('UPDATE coil_reservations SET lf = consumed_lf, released_by = $2, released_at = now(), release_reason = $3 WHERE reservation_id = $1',
        [r.reservation_id, who, reason]);
    } else {
      await db.query(`UPDATE coil_reservations SET status = 'released', released_by = $2, released_at = now(), release_reason = $3
        WHERE reservation_id = $1`, [r.reservation_id, who, reason]);
    }
  } else {
    await db.query('UPDATE coil_reservations SET lf = lf - $2 WHERE reservation_id = $1', [r.reservation_id, amt]);
  }
  await log(db, r, 'release', amt, reason, who);
  r.lf = round1(r.lf - amt);
  return amt;
}

async function reserve(db, { order_id, order_item_id, coil_id, incoming_id, lf, source, key, reason, who }) {
  const { rows: [r] } = await db.query(`
    INSERT INTO coil_reservations (order_id, order_item_id, coil_id, incoming_id, lf, source, spec_key, reason, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
  [order_id, order_item_id, coil_id || null, incoming_id || null, round1(lf), source, key, reason || null, who || null]);
  await log(db, r, source === 'manual' ? 'manual_reserve' : 'reserve', lf, reason, who);
  return r;
}

const STATUS_WHY = {
  cancelled: 'Order cancelled', quote: 'Sent back to a quote', ready: 'Order finished', completed: 'Order finished', invoiced: 'Order finished',
};

// Bring an order's reservations in line with what its lines need now.
async function sync(db, orderId, who = 'CRM', why = null, { cascade = true } = {}) {
  const { rows: [o] } = await db.query('SELECT order_id, status::text AS status FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
  if (!o) return null;
  const { rows: held } = await db.query(`SELECT * FROM coil_reservations WHERE order_id = $1 AND status = 'active'
    ORDER BY reservation_id FOR UPDATE`, [orderId]);
  if (!ACTIVE.includes(o.status)) {
    for (const r of held) await release(db, r, null, who, STATUS_WHY[o.status] || 'Order not in production');
    await db.query('DELETE FROM coil_line_needs WHERE order_id = $1 AND NOT hold_off', [orderId]);
    await db.query("UPDATE coil_line_needs SET status = 'hold_off', reserved_lf = 0, incoming_lf = 0, short_lf = 0 WHERE order_id = $1", [orderId]);
    await db.query('UPDATE orders SET material_status = NULL WHERE order_id = $1 AND material_status IS NOT NULL', [orderId]);
    return { status: null, lines: [] };
  }
  const needs = await lineNeeds(db, orderId);
  const byId = new Map(needs.map((n) => [n.order_item_id, n]));
  const cand = await lockCandidates(db, needs);
  const coilById = new Map(cand.coils.map((c) => [c.coil_id, c]));
  const incById = new Map(cand.incoming.map((i) => [i.incoming_id, i]));
  const freed = new Set();   // colors with coil footage let go, for orders waiting on it
  const freeUp = (r, amt) => {
    const x = r.coil_id ? coilById.get(r.coil_id) : incById.get(r.incoming_id);
    if (x) x.free = round1(x.free + amt);
    if (r.coil_id && amt > 0 && x) freed.add(x.color_id);
  };

  // 1. Reservations for lines that are gone, changed or no longer need coil.
  const kept = [];
  for (const r of held) {
    const n = r.order_item_id && byId.get(Number(r.order_item_id));
    let reason = null;
    if (!n) reason = 'Line no longer cut from coil';
    else if (n.hold_off) reason = 'Not reserved for this line (by hand)';
    else if (r.spec_key !== n.key) reason = why ? `Line changed (${why})` : 'Line changed';
    else if (!n.remaining) reason = n.done ? 'Line cut' : 'No longer needed';
    if (reason) freeUp(r, await release(db, r, null, who, reason));
    else kept.push(r);
  }

  // 2. Each line: let go of extra, reserve what's missing.
  const lines = [];
  for (const n of needs) {
    let mine = kept.filter((r) => Number(r.order_item_id) === n.order_item_id);
    // Coil here beats coil on the way: swap when a matching coil has room now.
    const roomHere = round1(cand.coils.filter((c) => fits(n, c)).reduce((a, c) => a + Math.max(0, c.free), 0));
    if (roomHere > EPS) {
      let swap = roomHere;
      for (const r of mine.filter((x) => x.incoming_id && x.status !== 'released')) {
        if (swap <= EPS) break;
        const amt = await release(db, r, swap, who, 'Coil on hand now');
        freeUp(r, amt);
        swap = round1(swap - amt);
      }
      mine = mine.filter((r) => r.lf - r.consumed_lf > EPS && !(r.incoming_id && r.lf <= r.consumed_lf));
    }
    let have = round1(mine.reduce((a, r) => a + (r.lf - r.consumed_lf), 0));
    if (have > n.remaining + EPS) {
      // Coil on the way goes first, then the CRM's own picks, newest first; by-hand ones last.
      const order = [...mine].sort((a, b) => (Boolean(b.incoming_id) - Boolean(a.incoming_id))
        || ((a.source === 'manual') - (b.source === 'manual')) || (b.reservation_id - a.reservation_id));
      for (const r of order) {
        if (have <= n.remaining + EPS) break;
        const amt = await release(db, r, Math.min(have - n.remaining, r.lf - r.consumed_lf), who, why ? `Needs less (${why})` : 'Needs less');
        freeUp(r, amt);
        have = round1(have - amt);
      }
    }
    if (n.remaining > have + EPS && n.tracked) {
      let want = round1(n.remaining - have);
      const reason = why || 'Reserved by the CRM';
      for (const { c, lf } of pick(cand.coils.filter((c) => fits(n, c)), want)) {
        await reserve(db, { order_id: orderId, order_item_id: n.order_item_id, coil_id: c.coil_id, lf, source: 'auto', key: n.key, reason, who });
        c.free = round1(c.free - lf);
        want = round1(want - lf);
      }
      if (want > EPS) {
        const inc = cand.incoming.filter((i) => fits(n, i))
          .sort((a, b) => (a.expected_on ? new Date(a.expected_on) : Infinity) - (b.expected_on ? new Date(b.expected_on) : Infinity) || a.incoming_id - b.incoming_id);
        for (const i of inc) {
          if (want <= EPS) break;
          const lf = round1(Math.min(i.free, want));
          if (!(lf > 0)) continue;
          await reserve(db, { order_id: orderId, order_item_id: n.order_item_id, incoming_id: i.incoming_id, lf, source: 'auto', key: n.key, reason, who });
          i.free = round1(i.free - lf);
          want = round1(want - lf);
        }
      }
    }
    // What the line holds now.
    const { rows: [t] } = await db.query(`SELECT COALESCE(sum(lf - consumed_lf) FILTER (WHERE coil_id IS NOT NULL), 0) AS here,
        COALESCE(sum(lf - consumed_lf) FILTER (WHERE incoming_id IS NOT NULL), 0) AS coming
      FROM coil_reservations WHERE order_item_id = $1 AND status = 'active'`, [n.order_item_id]);
    const here = round1(t.here);
    const coming = round1(t.coming);
    const short = Math.max(0, round1(n.remaining - here - coming));
    const status = n.hold_off ? 'hold_off' : !n.tracked ? 'not_tracked' : n.done || !n.remaining ? 'done'
      : short > EPS ? 'short' : coming > EPS ? 'incoming' : 'covered';
    lines.push({ ...n, here, coming, short, status });
    await db.query(`
      INSERT INTO coil_line_needs (order_item_id, order_id, color_id, gauge_id, width_in, substrate, base_lf, waste_pct, need_lf,
                                   cut_lf, reserved_lf, incoming_lf, short_lf, status, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now())
      ON CONFLICT (order_item_id) DO UPDATE SET order_id = EXCLUDED.order_id, color_id = EXCLUDED.color_id, gauge_id = EXCLUDED.gauge_id,
        width_in = EXCLUDED.width_in, substrate = EXCLUDED.substrate, base_lf = EXCLUDED.base_lf, waste_pct = EXCLUDED.waste_pct,
        need_lf = EXCLUDED.need_lf, cut_lf = EXCLUDED.cut_lf, reserved_lf = EXCLUDED.reserved_lf, incoming_lf = EXCLUDED.incoming_lf,
        short_lf = EXCLUDED.short_lf, status = EXCLUDED.status, updated_at = now()`,
    [n.order_item_id, orderId, n.color_id, n.gauge_id, n.width_in, n.substrate, n.base_lf, n.waste_pct, n.need_lf,
      round1(n.cut_lf), here, coming, short, status]);
  }
  await db.query('DELETE FROM coil_line_needs WHERE order_id = $1 AND NOT (order_item_id = ANY($2::bigint[]))',
    [orderId, needs.map((n) => n.order_item_id)]);
  const worst = lines.some((l) => l.status === 'short') ? 'short' : lines.some((l) => l.status === 'incoming') ? 'incoming'
    : lines.some((l) => l.status === 'covered') ? 'covered' : null;
  await db.query('UPDATE orders SET material_status = $2 WHERE order_id = $1 AND material_status IS DISTINCT FROM $2', [orderId, worst]);
  // Footage this order let go goes to orders still short or waiting on coil on the way.
  if (cascade) for (const colorId of freed) await fillShortages(db, colorId, who, 'Coil freed up', { except: orderId });
  return { status: worst, lines };
}

// A coil (or coil on the way) with more reserved than it has, after a correction, a close,
// a run cut for another order or a short delivery: let go of the newest reservations until
// it fits, then let those orders find coil elsewhere.
async function rebalance(db, { coilId, incomingId }, who, reason) {
  const col = coilId ? 'coil_id' : 'incoming_id';
  const id = coilId || incomingId;
  let have;
  if (coilId) {
    const { rows: [c] } = await db.query('SELECT current_lf, status::text AS status FROM coils WHERE coil_id = $1 FOR UPDATE', [coilId]);
    have = c && ON_HAND.includes(c.status) ? Number(c.current_lf) : 0;
  } else {
    const { rows: [i] } = await db.query('SELECT lf, status FROM coil_incoming WHERE incoming_id = $1 FOR UPDATE', [incomingId]);
    have = i && i.status === 'open' ? Number(i.lf) : 0;
  }
  const { rows: res } = await db.query(`SELECT * FROM coil_reservations WHERE ${col} = $1 AND status = 'active'
    ORDER BY (source = 'manual'), reservation_id DESC FOR UPDATE`, [id]);
  let over = round1(res.reduce((a, r) => a + (r.lf - r.consumed_lf), 0) - have);
  const orders = new Set();
  for (const r of res) {
    if (over <= EPS) break;
    over = round1(over - await release(db, r, over, who, reason));
    orders.add(r.order_id);
  }
  for (const oid of [...orders].sort((a, b) => a - b)) await sync(db, oid, who, reason);
  return [...orders];
}

// New coil here or on the way: orders short on that color take another look.
async function fillShortages(db, colorId, who, why, { except = null } = {}) {
  const { rows } = await db.query(`SELECT n.order_id FROM coil_line_needs n JOIN orders o USING (order_id)
    WHERE n.color_id = $1 AND n.status IN ('short', 'incoming') AND n.order_id IS DISTINCT FROM $2
    GROUP BY n.order_id, o.need_by ORDER BY o.need_by NULLS LAST, n.order_id`, [colorId, except]);
  for (const r of rows) await sync(db, r.order_id, who, why, { cascade: false });
  return rows.map((r) => r.order_id);
}

// ---- by hand ---------------------------------------------------------------------------
class ReservationError extends Error {}

async function manualReserve(db, { orderId, orderItemId, coilId, incomingId, lf, who, reason }) {
  if (!String(reason || '').trim()) throw new ReservationError('Give a reason for reserving by hand.');
  const amount = round1(lf);
  const needs = await lineNeeds(db, orderId);
  const n = needs.find((x) => x.order_item_id === Number(orderItemId));
  if (!n) throw new ReservationError('Pick a line that is cut from coil.');
  if (!(amount > 0)) {
    // Blank: what the line still needs.
    const { rows: [t] } = await db.query(`SELECT COALESCE(sum(lf - consumed_lf), 0) AS h FROM coil_reservations
      WHERE order_item_id = $1 AND status = 'active' AND source = 'manual'`, [n.order_item_id]);
    const left = round1(n.open - Number(t.h));
    if (!(left > 0)) throw new ReservationError('Enter how many feet to reserve.');
    return manualReserve(db, { orderId, orderItemId, coilId, incomingId, lf: left, who, reason });
  }
  if (n.hold_off) await db.query('UPDATE coil_line_needs SET hold_off = false WHERE order_item_id = $1', [n.order_item_id]);
  const r = await reserve(db, { order_id: orderId, order_item_id: n.order_item_id, coil_id: coilId, incoming_id: incomingId, lf: amount, source: 'manual', key: n.key, reason: reason.trim(), who });
  await sync(db, orderId, who, 'Reserved by hand');
  return r;
}

async function manualRelease(db, { orderId, reservationId, who, reason }) {
  if (!String(reason || '').trim()) throw new ReservationError('Give a reason for letting go of it.');
  const { rows: [r] } = await db.query(`SELECT * FROM coil_reservations WHERE reservation_id = $1 AND order_id = $2 AND status = 'active' FOR UPDATE`,
    [reservationId, orderId]);
  if (!r) throw new ReservationError('That reservation was already used or let go.');
  await release(db, r, null, who, `By hand: ${reason.trim()}`);
  // The line stops reserving until someone reserves for it again, or it'd just come back.
  if (r.order_item_id) {
    await db.query(`UPDATE coil_line_needs SET hold_off = true, hold_off_reason = $2, hold_off_by = $3, hold_off_at = now()
      WHERE order_item_id = $1`, [r.order_item_id, reason.trim(), who]);
    await log(db, r, 'hold_off', null, reason.trim(), who);
  }
  await sync(db, orderId, who, 'Let go by hand');
}

async function setHoldOff(db, { orderId, orderItemId, hold, who, reason }) {
  if (hold && !String(reason || '').trim()) throw new ReservationError('Give a reason for not reserving coil for this line.');
  const { rowCount } = await db.query(`UPDATE coil_line_needs SET hold_off = $2, hold_off_reason = $3, hold_off_by = $4, hold_off_at = now()
    WHERE order_item_id = $1 AND order_id = $5`, [orderItemId, Boolean(hold), hold ? reason.trim() : null, who, orderId]);
  if (!rowCount) throw new ReservationError('Pick a line that is cut from coil.');
  await log(db, { order_id: orderId, order_item_id: orderItemId }, hold ? 'hold_off' : 'resume', null, hold ? reason.trim() : 'Reserve again', who);
  await sync(db, orderId, who, hold ? 'Not reserved by hand' : 'Reserve again');
}

// ---- coil on the way --------------------------------------------------------------------
async function addIncoming(db, b, who) {
  const { rows: [i] } = await db.query(`
    INSERT INTO coil_incoming (color_id, gauge_id, width_in, substrate, lf, expected_on, supplier_po, note, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
  [b.color_id, b.gauge_id, b.width_in, b.substrate || null, round1(b.lf), b.expected_on || null, b.supplier_po || null, b.note || null, who]);
  await fillShortages(db, i.color_id, who, 'Coil on the way');
  return i;
}

// It arrived: it becomes a coil, and what was reserved on it moves to the coil (up to what came).
// Coil on a purchase order is received and cancelled on the purchase order only (finding 15):
// that's where its cost, the PO line and inspection are recorded.
async function poOf(db, i) {
  if (!i.po_line_id) return null;
  const { rows: [p] } = await db.query(`SELECT p.po_id, p.po_number FROM purchase_order_lines l JOIN purchase_orders p USING (po_id)
    WHERE l.po_line_id = $1`, [i.po_line_id]);
  return p || { po_number: 'a purchase order' };
}

async function receiveIncoming(db, incomingId, { tag, lf, who }) {
  const { rows: [i] } = await db.query("SELECT * FROM coil_incoming WHERE incoming_id = $1 AND status = 'open' FOR UPDATE", [incomingId]);
  if (!i) throw new ReservationError('That coil was already received or cancelled.');
  const po = await poOf(db, i);
  if (po) throw new ReservationError(`This coil is on ${po.po_number}. Receive it on the purchase order, so its cost and the PO are recorded.`);
  const feet = round1(lf || i.lf);
  if (!String(tag || '').trim()) throw new ReservationError('Enter the coil tag.');
  const { rows: [c] } = await db.query(`
    INSERT INTO coils (coil_tag, color_id, gauge_id, width_in, substrate, initial_lf, current_lf, supplier_po, notes)
    VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8) RETURNING coil_id`,
  [String(tag).trim(), i.color_id, i.gauge_id, i.width_in, i.substrate, feet, i.supplier_po, i.note]);
  // Came in short: the newest reservations on it give way first.
  const { rows: res } = await db.query(`SELECT * FROM coil_reservations WHERE incoming_id = $1 AND status = 'active'
    ORDER BY (source = 'manual') DESC, reservation_id FOR UPDATE`, [incomingId]);
  let room = feet;
  const orders = new Set();
  for (const r of res) {
    const rem = round1(r.lf - r.consumed_lf);
    if (rem > room + EPS) await release(db, r, rem - room, who, `Coil ${String(tag).trim()} came with ${feet} LF`);
    if (r.status === 'active' && round1(r.lf - r.consumed_lf) > 0) {
      await db.query('UPDATE coil_reservations SET incoming_id = NULL, coil_id = $2 WHERE reservation_id = $1', [r.reservation_id, c.coil_id]);
      await log(db, { ...r, coil_id: c.coil_id }, 'move', r.lf - r.consumed_lf, `Coil on the way arrived as ${String(tag).trim()}`, who);
      room = round1(room - (r.lf - r.consumed_lf));
    }
    orders.add(r.order_id);
  }
  await db.query(`UPDATE coil_incoming SET status = 'received', coil_id = $2, closed_by = $3, closed_at = now() WHERE incoming_id = $1`,
    [incomingId, c.coil_id, who]);
  for (const oid of [...orders].sort((a, b) => a - b)) await sync(db, oid, who, 'Coil arrived');
  await fillShortages(db, i.color_id, who, 'Coil arrived');
  return c.coil_id;
}

async function cancelIncoming(db, incomingId, who, reason, { fromPo = false } = {}) {
  const { rows: [i] } = await db.query("SELECT * FROM coil_incoming WHERE incoming_id = $1 AND status = 'open' FOR UPDATE", [incomingId]);
  if (!i) throw new ReservationError('That coil was already received or cancelled.');
  const po = fromPo ? null : await poOf(db, i);
  if (po) throw new ReservationError(`This coil is on ${po.po_number}. Cancel the line on the purchase order instead.`);
  const { rows: res } = await db.query("SELECT * FROM coil_reservations WHERE incoming_id = $1 AND status = 'active' FOR UPDATE", [incomingId]);
  for (const r of res) await release(db, r, null, who, `Coil on the way cancelled${reason ? `: ${reason}` : ''}`);
  await db.query(`UPDATE coil_incoming SET status = 'cancelled', closed_by = $2, closed_at = now(), note = COALESCE(note || ' · ', '') || $3
    WHERE incoming_id = $1`, [incomingId, who, `Cancelled${reason ? `: ${reason}` : ''}`]);
  for (const oid of [...new Set(res.map((r) => r.order_id))].sort((a, b) => a - b)) await sync(db, oid, who, 'Coil on the way cancelled');
}

// Every order in production that hasn't been looked at yet (on start, after migration 094).
async function backfillAll() {
  const { tx, query } = require('./db');
  const { rows } = await query(`SELECT order_id FROM orders o WHERE status IN ('confirmed', 'in_production')
    AND NOT EXISTS (SELECT 1 FROM coil_line_needs n WHERE n.order_id = o.order_id)
    AND NOT EXISTS (SELECT 1 FROM coil_reservation_events e WHERE e.order_id = o.order_id)
    ORDER BY need_by NULLS LAST, order_id`);
  for (const r of rows) {
    try { await tx((db) => sync(db, r.order_id, 'CRM', 'Reserved when coil reservations started')); } catch (err) { console.error('Reservations:', r.order_id, err.message); }
  }
  return rows.length;
}

module.exports = {
  ACTIVE, sync, rebalance, fillShortages, lineNeeds, wasteAllowances, manualReserve, manualRelease, setHoldOff,
  addIncoming, receiveIncoming, cancelIncoming, backfillAll, ReservationError, specKey, pick, release,
};
