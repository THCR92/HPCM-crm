// Shipments, dispatch runs and pickups (Tyler 2026-12-23, Priority 9).
//
// One order can leave in several shipments (pickup, local or regional delivery, freight, run on
// site). A shipment carries bundles from Pack & check; a bundle is on one live shipment at a
// time, so nothing is sent twice. Deliveries are grouped into dispatch runs: one driver, one
// truck (and trailer), one or more stops.
//
// Equipment limits are only what someone entered from the maker's papers and marked checked.
// The CRM's warnings are planning help; a qualified person still checks every load and route.
// QuickBooks: shipments never make invoices. The one invoice per order stays as it was (made at
// Ready, updated when the last of the order is picked up or delivered).
const crypto = require('crypto');
const Delivery = require('./delivery');

class DispatchError extends Error {}
const KIND = { pickup: 'Pickup', local_delivery: 'Local delivery', regional_delivery: 'Regional delivery', freight: 'Freight (carrier)', run_on_site: 'Run on site' };
const STATUS = { planned: 'Planned', scheduled: 'Scheduled', loaded: 'Loaded', out: 'Out for delivery', arrived: 'Arrived', delivered: 'Delivered',
  picked_up: 'Picked up', failed: 'Failed', cancelled: 'Cancelled' };
const DONE = ['delivered', 'picked_up'];
const LIVE = ['planned', 'scheduled', 'loaded', 'out', 'arrived'];
const EXCEPTIONS = { customer_unavailable: 'Customer not there', inaccessible: 'Can\'t get to the job site', weather: 'Weather', equipment: 'Truck or equipment problem',
  damage: 'Material damaged', missing: 'Material missing', shortage: 'Short on the load', rescheduled: 'Rescheduled', other: 'Other' };
const r1 = (n) => Math.round(Number(n) * 10) / 10;
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const atSite = (kind) => kind !== 'pickup';

async function event(db, { bundleId = null, shipmentId = null, action, detail = null, who }) {
  await db.query('INSERT INTO bundle_events (bundle_id, shipment_id, action, detail, performed_by) VALUES ($1, $2, $3, $4, $5)', [bundleId, shipmentId, action, detail, who]);
}

// Every bundle of the order with its line, where it is and whether it's gone.
async function bundles(db, orderId) {
  await require('./routes/labels').ensureBundles(orderId, db);
  const { rows } = await db.query(`
    SELECT b.bundle_id, b.seq, b.pieces, b.packed_at, b.packed_by, b.location, b.est_weight_lb, b.dims, oi.order_item_id, oi.line_no, oi.pieces AS line_pieces,
      COALESCE(oi.length_in, oi.per_length_in, p.standard_length_in) AS length_in, oi.width_in, p.name AS product_name, p.category, g.weight_lb_per_sqft,
      col.name AS color, g.gauge, pp.name AS profile,
      (SELECT count(*) FROM order_bundles x WHERE x.order_item_id = oi.order_item_id)::int AS of,
      sb.shipment_id, sb.staged_at, sb.loaded_at, sb.done_at, s.ship_no, s.status AS ship_status
    FROM order_bundles b JOIN order_items oi USING (order_item_id) JOIN products p USING (product_id)
    LEFT JOIN gauges g ON g.gauge_id = p.gauge_id LEFT JOIN colors col ON col.color_id = oi.color_id LEFT JOIN panel_profiles pp ON pp.profile_id = p.profile_id
    LEFT JOIN shipment_bundles sb ON sb.bundle_id = b.bundle_id AND sb.live
    LEFT JOIN shipments s ON s.shipment_id = sb.shipment_id
    WHERE oi.order_id = $1 ORDER BY oi.line_no, b.seq`, [orderId]);
  const needs = new Map((await require('./reservations').lineNeeds(db, orderId)).map((n) => [n.order_item_id, n]));
  for (const b of rows) {
    // Weight estimate: coil area x the gauge's weight per sq ft (when both are on record).
    const n = needs.get(Number(b.order_item_id));
    b.weight = b.est_weight_lb !== null ? Number(b.est_weight_lb)
      : n && b.weight_lb_per_sqft && n.width_in ? r1((n.base_lf * (n.width_in / 12) * Number(b.weight_lb_per_sqft) * Number(b.pieces)) / Number(b.line_pieces)) : null;
    b.length_ft = b.length_in ? r1(Number(b.length_in) / 12) : null;
  }
  return rows;
}

// Per line: how much is packed, staged, loaded, on its way, delivered and still to go.
async function progress(db, orderId) {
  const bs = await bundles(db, orderId);
  const by = new Map();
  for (const b of bs) {
    const k = Number(b.order_item_id);
    const l = by.get(k) || { order_item_id: k, line_no: b.line_no, name: b.product_name, length_ft: b.length_ft, pieces: Number(b.line_pieces), packed: 0, staged: 0, loaded: 0, shipped: 0, delivered: 0 };
    const p = Number(b.pieces);
    if (b.packed_at) l.packed += p;
    if (b.staged_at) l.staged += p;
    if (b.loaded_at) l.loaded += p;
    if (b.shipment_id && ['out', 'arrived', 'delivered', 'picked_up'].includes(b.ship_status)) l.shipped += p;
    if (b.done_at) l.delivered += p;
    by.set(k, l);
  }
  return [...by.values()].map((l) => ({ ...l, remaining: r2(l.pieces - l.delivered) }));
}

async function siteFrom(db, { addressId = null, orderId }) {
  if (addressId) {
    const { rows: [a] } = await db.query('SELECT * FROM customer_addresses WHERE address_id = $1', [addressId]);
    if (a) {
      return { address_id: a.address_id, text: [a.line1, a.line2, [a.city, a.state].filter(Boolean).join(', '), a.postal_code].filter(Boolean).join(', '),
        project_name: a.project_name, contact_name: a.contact_name, contact_phone: a.contact_phone, contact_email: a.contact_email, lat: a.lat, lon: a.lon,
        instructions: a.instructions, gate_notes: a.gate_notes, road_restrictions: a.road_restrictions, vehicle_access: a.vehicle_access, unloading: a.unloading,
        forklift: a.forklift, crane: a.crane, max_length_ft: a.max_length_ft, staging_notes: a.staging_notes, special_handling: a.special_handling };
    }
  }
  const { rows: [o] } = await db.query(`SELECT o.job_address_text, o.job_name, o.contact_phone, o.contact_email, c.phone, c.email FROM orders o JOIN customers c USING (customer_id) WHERE o.order_id = $1`, [orderId]);
  return { text: o.job_address_text, project_name: o.job_name, contact_phone: o.contact_phone || o.phone, contact_email: o.contact_email || o.email };
}

// A new shipment of some (or all the rest) of the order's bundles.
async function create(db, orderId, { kind, bundleIds = null, addressId = null, addressText = null, requestedOn = null, apptOn = null, windowStart = null, windowEnd = null,
  contactName = null, contactPhone = null, contactEmail = null, instructions = null, carrier = null, who }) {
  if (!KIND[kind]) throw new DispatchError('Pick pickup, delivery, freight or run on site.');
  const { rows: [o] } = await db.query('SELECT order_id, status::text AS status, delivery_miles FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
  if (!o) throw new DispatchError('Order not found.');
  if (!['confirmed', 'in_production', 'ready'].includes(o.status)) throw new DispatchError('Shipments are for orders that are Ordered, In production or Ready.');
  const all = await bundles(db, orderId);
  const free = all.filter((b) => !b.shipment_id);
  const ids = bundleIds === null ? free.map((b) => Number(b.bundle_id)) : bundleIds.map(Number);
  if (!ids.length) throw new DispatchError(free.length ? 'Pick at least one bundle.' : 'Every bundle is already on a shipment.');
  for (const id of ids) {
    const b = all.find((x) => Number(x.bundle_id) === id);
    if (!b) throw new DispatchError('That bundle isn\'t on this order.');
    if (b.shipment_id) throw new DispatchError(`Line ${b.line_no} bundle ${b.seq} is already on shipment ${b.ship_no}.`);
  }
  const site = atSite(kind) ? await siteFrom(db, { addressId, orderId }) : {};
  const { rows: [n] } = await db.query('SELECT COALESCE(max(ship_no), 0) + 1 AS n FROM shipments WHERE order_id = $1', [orderId]);
  const { rows: [s] } = await db.query(`INSERT INTO shipments (order_id, ship_no, kind, status, address_id, address_text, lat, lon, miles, contact_name, contact_phone, contact_email,
      instructions, requested_on, appt_on, window_start, window_end, appt_status, carrier, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) RETURNING *`,
  [orderId, n.n, kind, apptOn ? 'scheduled' : 'planned', site.address_id || null, (addressText && addressText.trim()) || site.text || null, site.lat || null, site.lon || null,
    atSite(kind) && !addressId && !addressText ? o.delivery_miles : null, contactName || site.contact_name || null, contactPhone || site.contact_phone || null,
    contactEmail || site.contact_email || null, instructions || site.instructions || null, requestedOn, apptOn, windowStart, windowEnd, apptOn ? 'confirmed' : (requestedOn ? 'requested' : 'none'),
    carrier, who]);
  for (const id of ids) {
    try {
      await db.query('INSERT INTO shipment_bundles (shipment_id, bundle_id) VALUES ($1, $2)', [s.shipment_id, id]);
    } catch (err) {
      if (err.code === '23505') throw new DispatchError('A bundle was just put on another shipment. Reload and try again.');
      throw err;
    }
    await event(db, { bundleId: id, shipmentId: s.shipment_id, action: 'added', who });
  }
  return s;
}

async function load(db, shipmentId, { lock = false } = {}) {
  const { rows: [s] } = await db.query(`SELECT s.*, o.order_number, o.status::text AS order_status, o.customer_id, c.display_name AS customer, c.phone AS customer_phone,
      c.pickup_contacts, c.delivery_notices, o.job_name, o.po_number
    FROM shipments s JOIN orders o USING (order_id) JOIN customers c ON c.customer_id = o.customer_id WHERE s.shipment_id = $1 ${lock ? 'FOR UPDATE OF s' : ''}`, [shipmentId]);
  if (!s) throw new DispatchError('Shipment not found.');
  const all = await bundles(db, s.order_id);
  s.bundles = all.filter((b) => Number(b.shipment_id) === Number(shipmentId));
  s.max_length_ft = s.bundles.reduce((m, b) => Math.max(m, b.length_ft || 0), 0) || null;
  s.weight = s.bundles.some((b) => b.weight === null) ? null : r1(s.bundles.reduce((t, b) => t + b.weight, 0));
  s.label = `${s.order_number}-S${s.ship_no}`;
  return s;
}

// What has to be true before the shipment can leave (or be handed over).
async function releaseChecks(db, shipmentId) {
  const s = await load(db, shipmentId);
  const out = [];
  const block = (kind, message) => out.push({ kind, message, blocking: true });
  const warn = (kind, message) => out.push({ kind, message, blocking: false });
  if (!['confirmed', 'in_production', 'ready', 'completed'].includes(s.order_status)) block('status', `The order is ${s.order_status}.`);
  const { rows: [co] } = await db.query("SELECT co_no FROM change_orders WHERE order_id = $1 AND status = 'open' LIMIT 1", [s.order_id]);
  if (co) block('change_order', `Change order CO-${co.co_no} is waiting for approval.`);
  const Controls = require('./controls');
  const ok = await Controls.approvedKinds(db, s.order_id);
  for (const p of await Controls.problems(db, s.order_id, 'produce')) if (!ok.has(p.kind)) block(p.kind, p.message);
  if (!s.bundles.length) block('empty', 'No bundles on this shipment.');
  const unpacked = s.bundles.filter((b) => !b.packed_at);
  if (unpacked.length) block('unpacked', `${unpacked.length} bundle${unpacked.length === 1 ? ' isn\'t' : 's aren\'t'} checked in Pack & check (line ${[...new Set(unpacked.map((b) => b.line_no))].join(', ')}).`);
  const items = [...new Set(s.bundles.map((b) => Number(b.order_item_id)))];
  if (items.length) {
    const { rows: wos } = await db.query(`SELECT DISTINCT w.seq, w.status FROM work_orders w JOIN work_order_lines wl USING (work_order_id)
      WHERE wl.order_item_id = ANY($1) AND w.status IN ('planned', 'in_progress', 'on_hold', 'qc')`, [items]);
    for (const w of wos) block('work_order', `Work order W${w.seq} is ${w.status === 'qc' ? 'waiting for QC' : w.status.replace('_', ' ')}.`);
    const missing = (await require('./proof').blockingPhotos(s.order_id, db)).filter((m) => items.includes(Number(m.order_item_id)));
    if (missing.length) block('photos', require('./proof').missingText(missing));
  }
  if (atSite(s.kind)) {
    if (!s.address_text) block('address', 'No delivery address.');
    if (!s.contact_phone) warn('contact', 'No job site contact phone.');
  }
  if (s.kind === 'pickup' && !s.pickup_contacts) warn('pickup_contacts', 'No list of who may pick up for this customer (customer page).');
  return out;
}
const blocking = (checks) => checks.filter((c) => c.blocking);

// Scan a bundle at a step: stage (set out for pickup/loading), load, or deliver (handed over).
async function scan(db, shipmentId, code, step, who) {
  const s = await load(db, shipmentId, { lock: true });
  if (!LIVE.includes(s.status)) throw new DispatchError(`This shipment is ${STATUS[s.status].toLowerCase()}.`);
  const hit = await require('./routes/labels').resolve(code);
  if (!hit || hit.kind !== 'bundle') throw new DispatchError(`"${code}" isn't a bundle label.`);
  const b = s.bundles.find((x) => Number(x.bundle_id) === hit.id);
  if (!b) {
    if (hit.orderId !== Number(s.order_id)) {
      const { rows: [o] } = await db.query('SELECT order_number FROM orders WHERE order_id = $1', [hit.orderId]);
      throw new DispatchError(`WRONG ORDER: that bundle is for ${o.order_number}, not ${s.order_number}.`);
    }
    const { rows: [other] } = await db.query('SELECT s.ship_no FROM shipment_bundles sb JOIN shipments s USING (shipment_id) WHERE sb.bundle_id = $1 AND sb.live', [hit.id]);
    throw new DispatchError(other ? `That bundle is on shipment ${other.ship_no}, not this one.` : 'That bundle isn\'t on this shipment. Add it on the shipment page if it should go.');
  }
  const col = { stage: 'staged', load: 'loaded', deliver: 'done' }[step];
  if (!col) throw new DispatchError('Unknown step.');
  if (b[`${col}_at`]) return { bundle: b, already: true };
  await db.query(`UPDATE shipment_bundles SET ${col}_at = now(), ${col}_by = $3 WHERE shipment_id = $1 AND bundle_id = $2`, [shipmentId, hit.id, who]);
  await event(db, { bundleId: hit.id, shipmentId, action: step, who });
  return { bundle: b, already: false };
}

// Office corrections, kept in the history.
async function addBundle(db, shipmentId, bundleId, who, note) {
  const s = await load(db, shipmentId, { lock: true });
  if (!LIVE.includes(s.status)) throw new DispatchError('This shipment is closed.');
  const all = await bundles(db, s.order_id);
  const b = all.find((x) => Number(x.bundle_id) === Number(bundleId));
  if (!b) throw new DispatchError('That bundle isn\'t on this order.');
  if (b.shipment_id) throw new DispatchError(`It's already on shipment ${b.ship_no}.`);
  await db.query('DELETE FROM shipment_bundles WHERE shipment_id = $1 AND bundle_id = $2 AND NOT live', [shipmentId, bundleId]);
  await db.query('INSERT INTO shipment_bundles (shipment_id, bundle_id) VALUES ($1, $2)', [shipmentId, bundleId]);
  await event(db, { bundleId, shipmentId, action: 'added', detail: note, who });
}
async function removeBundle(db, shipmentId, bundleId, who, note) {
  const s = await load(db, shipmentId, { lock: true });
  if (!LIVE.includes(s.status)) throw new DispatchError('This shipment is closed.');
  if (!String(note || '').trim()) throw new DispatchError('Say why it comes off.');
  const { rowCount } = await db.query('UPDATE shipment_bundles SET live = false WHERE shipment_id = $1 AND bundle_id = $2 AND live AND done_at IS NULL', [shipmentId, bundleId]);
  if (!rowCount) throw new DispatchError('That bundle isn\'t on this shipment (or it was already handed over).');
  await event(db, { bundleId, shipmentId, action: 'removed', detail: note, who });
}

// Idempotent saves from phones: the same token does the work once.
async function once(db, token, shipmentId, action, fn) {
  if (!token) return fn();
  if (!/^[0-9a-f-]{36}$/i.test(token)) throw new DispatchError('Bad save token.');
  // Claim the token first: a second copy arriving at the same time waits here, then sees it.
  const { rows: [mine] } = await db.query('INSERT INTO shipment_submissions (token, shipment_id, action) VALUES ($1, $2, $3) ON CONFLICT (token) DO NOTHING RETURNING token',
    [token, shipmentId, action]);
  if (!mine) {
    const { rows: [had] } = await db.query('SELECT result FROM shipment_submissions WHERE token = $1', [token]);
    return { ...((had && had.result) || {}), repeated: true };
  }
  const result = await fn();
  await db.query('UPDATE shipment_submissions SET result = $2 WHERE token = $1', [token, result || {}]);
  return result;
}

async function setStatus(db, shipmentId, to, who) {
  const s = await load(db, shipmentId, { lock: true });
  const from = s.status;
  const allowed = { scheduled: ['planned'], loaded: ['planned', 'scheduled'], out: ['planned', 'scheduled', 'loaded'], arrived: ['out', 'loaded', 'scheduled'] };
  if (!allowed[to] || !allowed[to].includes(from)) {
    if (from === to) return s;
    throw new DispatchError(`Can't go from ${STATUS[from]} to ${STATUS[to]}.`);
  }
  if (to === 'loaded' || to === 'out') {
    const b = blocking(await releaseChecks(db, shipmentId));
    if (b.length) throw new DispatchError(`Not released: ${b.map((x) => x.message).join(' ')}`);
  }
  if (to === 'loaded') {
    const notLoaded = s.bundles.filter((b) => !b.loaded_at);
    if (notLoaded.length) throw new DispatchError(`${notLoaded.length} bundle${notLoaded.length === 1 ? ' isn\'t' : 's aren\'t'} scanned onto the truck yet.`);
  }
  await db.query(`UPDATE shipments SET status = $2, arrived_at = CASE WHEN $2 = 'arrived' THEN now() ELSE arrived_at END WHERE shipment_id = $1`, [shipmentId, to]);
  await event(db, { shipmentId, action: to, who });
  if (to === 'out') await notify(db, shipmentId, 'out');
  return s;
}

// Handed over: the bundles scanned (or all, when ticked) are delivered or picked up. Bundles not
// handed over come off this shipment (a shortage), so they can go on another.
async function complete(db, shipmentId, { recipientName, recipientId = null, signature = null, note = null, allBundles = false, who, hasPhoto = false }) {
  const s = await load(db, shipmentId, { lock: true });
  if (DONE.includes(s.status)) throw new DispatchError(`Already ${STATUS[s.status].toLowerCase()}.`);
  if (!LIVE.includes(s.status)) throw new DispatchError(`This shipment is ${STATUS[s.status].toLowerCase()}.`);
  if (!String(recipientName || '').trim()) throw new DispatchError('Enter the name of the person who took it.');
  if (signature && !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signature)) throw new DispatchError('The signature didn\'t save. Sign again.');
  if (!signature && !hasPhoto) throw new DispatchError('Get a signature, or take a photo of the material where it was left.');
  const b = blocking(await releaseChecks(db, shipmentId));
  if (b.length) throw new DispatchError(`Can't release it: ${b.map((x) => x.message).join(' ')}`);
  if (allBundles) {
    await db.query('UPDATE shipment_bundles SET done_at = COALESCE(done_at, now()), done_by = COALESCE(done_by, $2) WHERE shipment_id = $1 AND live', [shipmentId, who]);
  }
  const { rows: given } = await db.query('SELECT bundle_id FROM shipment_bundles WHERE shipment_id = $1 AND live AND done_at IS NOT NULL', [shipmentId]);
  if (!given.length) throw new DispatchError('No bundles were handed over. Scan them, or tick "All bundles on this shipment".');
  const { rows: short } = await db.query('UPDATE shipment_bundles SET live = false WHERE shipment_id = $1 AND live AND done_at IS NULL RETURNING bundle_id', [shipmentId]);
  if (short.length) {
    await db.query("INSERT INTO shipment_exceptions (shipment_id, kind, note, reported_by) VALUES ($1, 'shortage', $2, $3)",
      [shipmentId, `${short.length} bundle${short.length === 1 ? '' : 's'} not handed over; back to the order to send later.`, who]);
    for (const x of short) await event(db, { bundleId: x.bundle_id, shipmentId, action: 'not handed over', who });
  }
  const site = s.address_id ? await siteFrom(db, { addressId: s.address_id, orderId: s.order_id }) : { text: s.address_text };
  const status = s.kind === 'pickup' ? 'picked_up' : 'delivered';
  await db.query(`UPDATE shipments SET status = $2, done_at = now(), done_by = $3, recipient_name = $4, recipient_id = $5, signature = $6, site = $7,
      notes = COALESCE(notes || E'\\n', '') || COALESCE($8, ''), arrived_at = COALESCE(arrived_at, now()) WHERE shipment_id = $1`,
  [shipmentId, status, who, recipientName.trim(), recipientId, signature, site, note ? String(note).trim() : null]);
  await event(db, { shipmentId, action: status, detail: `${given.length} bundles to ${recipientName.trim()}`, who });
  if (s.kind !== 'pickup') await notify(db, shipmentId, 'delivered');
  const finished = await finishOrderIfAllOut(db, s.order_id, s.kind, recipientName.trim(), who);
  return { status, handed: given.length, short: short.length, orderCompleted: finished };
}

// When every bundle has been delivered or picked up, the order is completed, the same as the
// Picked up / Delivered page: its checks, supplies, and the one QuickBooks invoice updated.
async function finishOrderIfAllOut(db, orderId, kind, receivedBy, who) {
  const all = await bundles(db, orderId);
  if (!all.length || all.some((b) => !b.done_at)) return false;
  const { rows: [o] } = await db.query('SELECT status::text AS status FROM orders WHERE order_id = $1', [orderId]);
  if (['completed', 'invoiced'].includes(o.status)) return false;
  await require('./order-status').finishChecks(db, orderId, who, { tickAll: true, leaving: true });
  const { rows: ships } = await db.query("SELECT count(*)::int AS n FROM shipments WHERE order_id = $1 AND status IN ('delivered', 'picked_up')", [orderId]);
  await db.query(`UPDATE orders SET status = 'completed', completed_at = COALESCE(completed_at, now()), completed_by = COALESCE(completed_by, $2), handed_off_at = now(),
      handed_off_by = $2, handoff_method = $3, received_by = $4, handoff_note = $5, updated_by = $2, delivered_on = (now() AT TIME ZONE 'America/Denver')::date
    WHERE order_id = $1`, [orderId, who, kind === 'pickup' ? 'pickup' : 'delivery', receivedBy, ships[0].n > 1 ? `Last of ${ships[0].n} shipments` : null]);
  await require('./supplies').syncOrderSupplies(db, orderId, who);
  await require('./reservations').sync(db, orderId, who, null);
  await require('./qbo').invoiceNeeded(db, orderId, { reason: 'Picked up or delivered', by: who });
  return true;
}

// The old Picked up / Delivered page: records the rest of the order as one handed-over shipment,
// so the delivered counts and reports stay right.
async function recordHandoff(db, orderId, method, receivedBy, note, who) {
  const all = await bundles(db, orderId);
  const left = all.filter((b) => !b.done_at && !b.shipment_id);
  if (!left.length) return null;
  const { rows: [n] } = await db.query('SELECT COALESCE(max(ship_no), 0) + 1 AS n FROM shipments WHERE order_id = $1', [orderId]);
  const { rows: [o] } = await db.query('SELECT job_address_text FROM orders WHERE order_id = $1', [orderId]);
  const kind = method === 'pickup' ? 'pickup' : 'local_delivery';
  const { rows: [s] } = await db.query(`INSERT INTO shipments (order_id, ship_no, kind, status, address_text, done_at, done_by, recipient_name, notes, created_by, site)
    VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8, $6, $9) RETURNING shipment_id`,
  [orderId, n.n, kind, kind === 'pickup' ? 'picked_up' : 'delivered', kind === 'pickup' ? null : o.job_address_text, who, receivedBy, note,
    kind === 'pickup' ? null : { text: o.job_address_text }]);
  for (const b of left) {
    await db.query('INSERT INTO shipment_bundles (shipment_id, bundle_id, done_at, done_by) VALUES ($1, $2, now(), $3)', [s.shipment_id, b.bundle_id, who]);
  }
  await event(db, { shipmentId: s.shipment_id, action: kind === 'pickup' ? 'picked_up' : 'delivered', detail: 'From the Picked up / Delivered page', who });
  return s.shipment_id;
}

// Didn't happen: the bundles go back to the order to be sent again.
async function fail(db, shipmentId, { kind, note, who }) {
  const s = await load(db, shipmentId, { lock: true });
  if (!LIVE.includes(s.status)) throw new DispatchError(`This shipment is ${STATUS[s.status].toLowerCase()}.`);
  if (!EXCEPTIONS[kind]) throw new DispatchError('Pick why.');
  await db.query("INSERT INTO shipment_exceptions (shipment_id, kind, note, reported_by) VALUES ($1, $2, $3, $4)", [shipmentId, kind, note || null, who]);
  await db.query('UPDATE shipment_bundles SET live = false WHERE shipment_id = $1 AND live AND done_at IS NULL', [shipmentId]);
  await db.query("UPDATE shipments SET status = 'failed', failed_reason = $2 WHERE shipment_id = $1", [shipmentId, `${EXCEPTIONS[kind]}${note ? `: ${note}` : ''}`]);
  await event(db, { shipmentId, action: 'failed', detail: EXCEPTIONS[kind], who });
  await notify(db, shipmentId, 'delayed', String(Date.now()));
}
async function reschedule(db, shipmentId, { apptOn, windowStart = null, windowEnd = null, kind = 'rescheduled', note = null, who }) {
  const s = await load(db, shipmentId, { lock: true });
  if (!LIVE.includes(s.status)) throw new DispatchError(`This shipment is ${STATUS[s.status].toLowerCase()}.`);
  if (!apptOn) throw new DispatchError('Pick the new day.');
  await db.query("INSERT INTO shipment_exceptions (shipment_id, kind, note, reported_by) VALUES ($1, $2, $3, $4)", [shipmentId, EXCEPTIONS[kind] ? kind : 'rescheduled', note || `Moved to ${apptOn}`, who]);
  await db.query(`UPDATE shipments SET appt_on = $2, window_start = $3, window_end = $4, appt_status = 'confirmed',
      status = CASE WHEN status IN ('out', 'arrived', 'loaded') THEN 'scheduled' ELSE 'scheduled' END,
      run_id = CASE WHEN (SELECT run_date FROM dispatch_runs WHERE run_id = shipments.run_id) = $2::date THEN run_id ELSE NULL END
    WHERE shipment_id = $1`, [shipmentId, apptOn, windowStart, windowEnd]);
  await event(db, { shipmentId, action: 'rescheduled', detail: `${apptOn}${note ? `: ${note}` : ''}`, who });
  if (s.appt_on) await notify(db, shipmentId, 'delayed', String(apptOn));
  await notify(db, shipmentId, s.kind === 'pickup' ? 'pickup_appt' : 'scheduled', `${apptOn} ${windowStart || ''}`);
}
async function cancel(db, shipmentId, who, note) {
  const s = await load(db, shipmentId, { lock: true });
  if (!LIVE.includes(s.status)) throw new DispatchError('Only an open shipment can be cancelled.');
  if (s.bundles.some((b) => b.done_at)) throw new DispatchError('Some bundles were handed over already.');
  await db.query('UPDATE shipment_bundles SET live = false WHERE shipment_id = $1', [shipmentId]);
  await db.query("UPDATE shipments SET status = 'cancelled', run_id = NULL, notes = COALESCE(notes || E'\\n', '') || $2 WHERE shipment_id = $1", [shipmentId, `Cancelled: ${note || ''}`]);
  await event(db, { shipmentId, action: 'cancelled', detail: note, who });
}

// ---- customer news ----------------------------------------------------------------------------
const NOTICE = {
  pickup_appt: (s) => ({ subject: `Pickup set: ${s.order_number}`, text: `Your order ${s.order_number}${s.job_name ? ` (${s.job_name})` : ''} is set for pickup ${dayText(s)} at our shop, 805 E Fox Farm Rd, Cheyenne.` }),
  scheduled: (s) => ({ subject: `Delivery scheduled: ${s.order_number}`, text: `Your order ${s.order_number}${s.job_name ? ` (${s.job_name})` : ''} is scheduled for delivery ${dayText(s)}.` }),
  out: (s) => ({ subject: `Out for delivery: ${s.order_number}`, text: `Your order ${s.order_number}${s.job_name ? ` (${s.job_name})` : ''} is on its way.` }),
  delivered: (s) => ({ subject: `Delivered: ${s.order_number}`, text: `Your order ${s.order_number} was delivered${s.recipient_name ? ` and received by ${s.recipient_name}` : ''}.` }),
  delayed: (s) => ({ subject: `Delivery change: ${s.order_number}`, text: `Your delivery for ${s.order_number} has changed${s.appt_on ? `: it's now ${dayText(s)}` : ''}. We'll be in touch to set a new time.` }),
};
function dayText(s) {
  if (!s.appt_on) return 'soon';
  const d = new Date(`${String(s.appt_on instanceof Date ? s.appt_on.toISOString().slice(0, 10) : s.appt_on).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const t = (x) => (x ? String(x).slice(0, 5) : '');
  return `${d}${s.window_start ? `, between ${t(s.window_start)} and ${t(s.window_end) || 'later'}` : ''}`;
}
// Sent once per shipment and kind (and change), only when turned on in settings and the
// customer gets email news. Nothing goes out on the test site (no email there).
async function notify(db, shipmentId, kind, dedupe = '') {
  const s = await load(db, shipmentId);
  const { rows: [st] } = await db.query("SELECT value FROM app_settings WHERE key = 'dispatch_notices'");
  const on = new Set(String((st && st.value) || '').split(',').map((x) => x.trim()).filter(Boolean));
  const to = s.contact_email || null;
  let status = 'sent';
  if (!on.has(kind)) status = 'held';
  else if (s.delivery_notices === 'none') status = 'customer_off';
  else if (!to) status = 'no_email';
  const { rows: [row] } = await db.query(`INSERT INTO shipment_notices (shipment_id, kind, dedupe, sent_to, status) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (shipment_id, kind, dedupe) DO NOTHING RETURNING notice_id`, [shipmentId, kind, dedupe, to, status]);
  if (!row || status !== 'sent') return null;
  const m = NOTICE[kind](s);
  setImmediate(() => {
    require('./mail').send({ to, subject: m.subject, text: `${m.text}\n\nQuestions? Call us at (307) 634-6111.`, kind: `dispatch_${kind}`, orderId: s.order_id })
      .then((ok) => (ok ? null : require('./db').query("UPDATE shipment_notices SET status = 'not_sent' WHERE notice_id = $1", [row.notice_id])))
      .catch(() => require('./db').query("UPDATE shipment_notices SET status = 'failed' WHERE notice_id = $1", [row.notice_id]).catch(() => {}));
  });
  return row.notice_id;
}

// ---- runs, conflicts and routes ---------------------------------------------------------------
async function runStops(db, runId) {
  const { rows } = await db.query("SELECT shipment_id FROM shipments WHERE run_id = $1 AND status <> 'cancelled' ORDER BY stop_seq NULLS LAST, shipment_id", [runId]);
  const out = [];
  for (const r of rows) out.push(await load(db, r.shipment_id));
  return out;
}

async function runConflicts(db, runId) {
  const { rows: [run] } = await db.query('SELECT * FROM dispatch_runs WHERE run_id = $1', [runId]);
  const out = [];
  const add = (kind, message, blocking = true) => out.push({ kind, message, blocking });
  if (!run || run.status === 'cancelled') return out;
  const stops = await runStops(db, runId);
  const { rows: [driver] } = run.driver_id ? await db.query('SELECT * FROM drivers WHERE driver_id = $1', [run.driver_id]) : { rows: [] };
  const vs = (await db.query('SELECT * FROM vehicles WHERE vehicle_id = ANY($1)', [[run.truck_id, run.trailer_id].filter(Boolean)])).rows;
  const truck = vs.find((v) => v.vehicle_id === run.truck_id);
  const trailer = vs.find((v) => v.vehicle_id === run.trailer_id);
  if (!driver) add('driver', 'No driver assigned.');
  if (!truck) add('truck', 'No truck assigned.');
  const day = run.run_date;
  const overlap = `r.run_id <> $1 AND r.run_date = $2 AND r.status <> 'cancelled'
    AND (r.depart_at IS NULL OR $3::time IS NULL OR r.return_est IS NULL OR $4::time IS NULL OR (r.depart_at < $4::time AND $3::time < r.return_est))`;
  if (driver) {
    const { rows } = await db.query(`SELECT r.run_id FROM dispatch_runs r WHERE ${overlap} AND r.driver_id = $5`, [runId, day, run.depart_at, run.return_est, driver.driver_id]);
    if (rows.length) add('driver_double', `${driver.name} is on another run then (run ${rows.map((x) => x.run_id).join(', ')}).`);
    if (driver.license_expires && new Date(driver.license_expires) < new Date(day)) add('license', `${driver.name}'s license on file expired.`);
    if (driver.medical_expires && new Date(driver.medical_expires) < new Date(day)) add('medical', `${driver.name}'s medical card on file expired.`);
    if (!driver.active) add('driver_inactive', `${driver.name} is marked inactive.`);
  }
  for (const v of [truck, trailer].filter(Boolean)) {
    const { rows } = await db.query(`SELECT r.run_id FROM dispatch_runs r WHERE ${overlap} AND (r.truck_id = $5 OR r.trailer_id = $5)`, [runId, day, run.depart_at, run.return_est, v.vehicle_id]);
    if (rows.length) add('vehicle_double', `${v.name} is on another run then (run ${rows.map((x) => x.run_id).join(', ')}).`);
    const { rows: down } = await db.query('SELECT reason FROM vehicle_downtime WHERE vehicle_id = $1 AND $2::date BETWEEN starts_on AND ends_on', [v.vehicle_id, day]);
    if (down.length) add('vehicle_down', `${v.name} is out of service: ${down[0].reason}.`);
    if (!v.active) add('vehicle_inactive', `${v.name} is marked inactive.`);
    if (!v.specs_checked_at) add('specs', `${v.name}: capacity not checked by a qualified person yet.`, false);
    if (driver) {
      const { rows: auth } = await db.query('SELECT 1 FROM vehicle_drivers WHERE vehicle_id = $1', [v.vehicle_id]);
      const { rows: me } = await db.query('SELECT 1 FROM vehicle_drivers WHERE vehicle_id = $1 AND driver_id = $2', [v.vehicle_id, driver.driver_id]);
      if (!auth.length) add('authorized', `${v.name}: no authorized drivers set.`, false);
      else if (!me.length) add('authorized', `${driver.name} isn't authorized for ${v.name}.`);
    }
  }
  // Load: the longest piece and the weight, against what's on record (never guessed).
  const longest = stops.reduce((m, s) => Math.max(m, s.max_length_ft || 0), 0);
  const carrier = trailer || truck;
  const limit = carrier ? (carrier.max_load_length_ft !== null ? Number(carrier.max_load_length_ft) : carrier.deck_length_ft !== null ? Number(carrier.deck_length_ft) : null) : null;
  if (carrier && longest) {
    if (limit === null) add('length_unknown', `${carrier.name}: deck or load length not set, so the ${longest}' pieces can't be checked.`, false);
    else if (longest > limit) add('length', `Longest pieces are ${longest}', more than ${carrier.name}'s ${limit}' on record.`);
  }
  const weight = stops.some((s) => s.weight === null) ? null : stops.reduce((t, s) => t + s.weight, 0);
  const payload = trailer ? (trailer.payload_lb !== null ? Number(trailer.payload_lb) : null) : truck && truck.payload_lb !== null ? Number(truck.payload_lb) : null;
  if (carrier) {
    if (weight === null) add('weight_unknown', 'Load weight unknown for some bundles (gauge weight or bundle weight not on record).', false);
    else if (payload === null) add('payload_unknown', `${carrier.name}: payload not set, so the ${Math.round(weight)} lb load can't be checked.`, false);
    else if (weight > payload) add('weight', `Load about ${Math.round(weight)} lb, more than ${carrier.name}'s ${payload} lb on record.`);
  }
  for (const s of stops) {
    if (!LIVE.includes(s.status)) continue;
    for (const c of await releaseChecks(db, s.shipment_id)) out.push({ ...c, message: `${s.label}: ${c.message}` });
    if (s.window_end && run.return_est && String(s.window_start || '') > String(run.return_est)) add('window', `${s.label}: delivery window is after the truck is back.`, false);
    const { rows: [site] } = s.address_id ? await db.query('SELECT max_length_ft FROM customer_addresses WHERE address_id = $1', [s.address_id]) : { rows: [] };
    if (site && site.max_length_ft && s.max_length_ft > Number(site.max_length_ft)) add('site_length', `${s.label}: ${s.max_length_ft}' pieces, but the job site takes ${site.max_length_ft}' at most.`);
  }
  if (!run.reviewed_at) add('review', 'Not yet reviewed by the driver or dispatcher (load, truck, access and route).', false);
  return out;
}

const hav = (a, b) => {
  const R = 3958.8; const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat); const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
// Plan a run's route with the free map services already used for delivery charges (no paid
// map service). Suggests an order (nearest stop next), and road miles and hours with the
// loading and unloading time from settings. A suggestion: the driver or dispatcher decides.
async function planRoute(db, runId) {
  const stops = await runStops(db, runId);
  const missing = [];
  for (const s of stops) {
    if (s.lat === null && s.address_text) {
      const at = await Delivery.geocode(s.address_text).catch(() => null);
      if (at) { s.lat = at.lat; s.lon = at.lon; await db.query('UPDATE shipments SET lat = $2, lon = $3 WHERE shipment_id = $1', [s.shipment_id, at.lat, at.lon]); }
    }
    if (s.lat === null) missing.push(s.label);
  }
  const placed = stops.filter((s) => s.lat !== null).map((s) => ({ ...s, lat: Number(s.lat), lon: Number(s.lon) }));
  const order = [];
  let here = Delivery.SHOP;
  const left = [...placed];
  while (left.length) {
    left.sort((a, b) => hav(here, a) - hav(here, b));
    const next = left.shift();
    order.push(next);
    here = next;
  }
  const { rows: set } = await db.query("SELECT key, value FROM app_settings WHERE key IN ('dispatch_load_minutes', 'dispatch_unload_minutes')");
  const st = Object.fromEntries(set.map((x) => [x.key, Number(x.value) || 0]));
  let legs = null; let miles = null; let minutes = null;
  if (order.length) {
    const pts = [Delivery.SHOP, ...order, Delivery.SHOP].map((p) => `${p.lon},${p.lat}`).join(';');
    const r = await Delivery.io.getJson(`https://router.project-osrm.org/route/v1/driving/${pts}?overview=false`).catch(() => null);
    if (r && r.code === 'Ok' && r.routes && r.routes[0]) {
      legs = (r.routes[0].legs || []).map((l) => ({ miles: r1(l.distance / 1609.344), minutes: Math.round((l.duration || 0) / 60) }));
      miles = r1(r.routes[0].distance / 1609.344);
      minutes = Math.round((r.routes[0].duration || 0) / 60) + (st.dispatch_load_minutes || 0) + order.length * (st.dispatch_unload_minutes || 0);
    } else {
      // Map service didn't answer: straight-line miles x 1.25 as a rough guide, marked as such.
      const pts2 = [Delivery.SHOP, ...order, Delivery.SHOP];
      legs = pts2.slice(1).map((p, i) => ({ miles: r1(hav(pts2[i], p) * 1.25), minutes: null, rough: true }));
      miles = r1(legs.reduce((t, l) => t + l.miles, 0));
    }
  }
  const detail = { suggested: order.map((s) => s.shipment_id), legs, rough: Boolean(legs && legs[0] && legs[0].rough), missing, planned_at: new Date().toISOString() };
  await db.query('UPDATE dispatch_runs SET planned_miles = $2, planned_minutes = $3, route_detail = $4 WHERE run_id = $1', [runId, miles, minutes, detail]);
  // One-way miles to each stop, for splitting the run's cost.
  for (const s of order) {
    if (s.miles === null) {
      const r = await Delivery.io.getJson(`https://router.project-osrm.org/route/v1/driving/${Delivery.SHOP.lon},${Delivery.SHOP.lat};${s.lon},${s.lat}?overview=false`).catch(() => null);
      const m = r && r.code === 'Ok' ? r1(r.routes[0].distance / 1609.344) : r1(hav(Delivery.SHOP, s) * 1.25);
      await db.query('UPDATE shipments SET miles = $2 WHERE shipment_id = $1', [s.shipment_id, m]);
    }
  }
  return { order, miles, minutes, legs, missing };
}
async function useSuggested(db, runId, who) {
  const { rows: [run] } = await db.query('SELECT route_detail FROM dispatch_runs WHERE run_id = $1 FOR UPDATE', [runId]);
  const ids = run && run.route_detail ? run.route_detail.suggested || [] : [];
  for (const [i, id] of ids.entries()) await db.query('UPDATE shipments SET stop_seq = $2 WHERE shipment_id = $1 AND run_id = $3', [id, i + 1, runId]);
  await db.query('UPDATE dispatch_runs SET version = version + 1 WHERE run_id = $1', [runId]);
  await event(db, { action: 'route order', detail: `run ${runId}: ${ids.join(', ')}`, who });
}
const navLink = (s) => (s.lat !== null && s.lat !== undefined
  ? `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}`
  : `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(s.address_text || '')}`);
const routeLink = (stops) => `https://www.google.com/maps/dir/?api=1&origin=${Delivery.SHOP.lat},${Delivery.SHOP.lon}&destination=${Delivery.SHOP.lat},${Delivery.SHOP.lon}&waypoints=${
  encodeURIComponent(stops.map((s) => (s.lat !== null ? `${s.lat},${s.lon}` : s.address_text)).join('|'))}`;

async function assign(db, shipmentId, runId, who) {
  const s = await load(db, shipmentId, { lock: true });
  if (!LIVE.includes(s.status)) throw new DispatchError('Only an open shipment can go on a run.');
  if (s.kind === 'pickup') throw new DispatchError('Pickups don\'t go on a truck run.');
  if (runId) {
    const { rows: [run] } = await db.query('SELECT * FROM dispatch_runs WHERE run_id = $1 FOR UPDATE', [runId]);
    if (!run || run.status === 'cancelled' || run.status === 'done') throw new DispatchError('That run is closed.');
    const { rows: [n] } = await db.query('SELECT COALESCE(max(stop_seq), 0) + 1 AS n FROM shipments WHERE run_id = $1', [runId]);
    await db.query(`UPDATE shipments SET run_id = $2, stop_seq = $3, appt_on = COALESCE(appt_on, $4), status = CASE WHEN status = 'planned' THEN 'scheduled' ELSE status END
      WHERE shipment_id = $1`, [shipmentId, runId, n.n, run.run_date]);
    await db.query('UPDATE dispatch_runs SET version = version + 1, reviewed_at = NULL, reviewed_by = NULL WHERE run_id = $1', [runId]);
    await event(db, { shipmentId, action: 'on run', detail: `run ${runId}`, who });
    await notify(db, shipmentId, 'scheduled', String(run.run_date instanceof Date ? run.run_date.toISOString().slice(0, 10) : run.run_date));
  } else {
    await db.query('UPDATE shipments SET run_id = NULL, stop_seq = NULL WHERE shipment_id = $1', [shipmentId]);
    if (s.run_id) await db.query('UPDATE dispatch_runs SET version = version + 1, reviewed_at = NULL, reviewed_by = NULL WHERE run_id = $1', [s.run_id]);
    await event(db, { shipmentId, action: 'off run', who });
  }
}

// ---- cost -----------------------------------------------------------------------------------
async function runCost(db, runId) {
  const { rows: [run] } = await db.query('SELECT * FROM dispatch_runs WHERE run_id = $1', [runId]);
  const vs = (await db.query('SELECT * FROM vehicles WHERE vehicle_id = ANY($1)', [[run.truck_id, run.trailer_id].filter(Boolean)])).rows;
  const truck = vs.find((v) => v.vehicle_id === run.truck_id);
  const trailer = vs.find((v) => v.vehicle_id === run.trailer_id);
  const { rows: set } = await db.query("SELECT key, value FROM app_settings WHERE key IN ('driver_cost_per_hour', 'fuel_cost_per_mile')");
  const st = Object.fromEntries(set.map((x) => [x.key, x.value === '' ? null : Number(x.value)]));
  const missing = [];
  const miles = run.actual_miles !== null ? Number(run.actual_miles) : run.end_odometer !== null && run.start_odometer !== null ? Number(run.end_odometer) - Number(run.start_odometer)
    : run.planned_miles !== null ? Number(run.planned_miles) : null;
  if (miles === null) missing.push('Miles not planned or entered');
  const m = miles || 0;
  const c = { miles, truck: 0, trailer: 0, fuel: 0, driver: 0, other: Number(run.other_cost || 0), hours: null };
  if (truck) { if (truck.cost_per_mile !== null) c.truck = m * Number(truck.cost_per_mile); else missing.push(`${truck.name}: cost per mile not set`); }
  if (trailer) { if (trailer.cost_per_mile !== null) c.trailer = m * Number(trailer.cost_per_mile); else missing.push(`${trailer.name}: cost per mile not set`); }
  // Fuel and the driver are added only when the truck's mile rate doesn't already include them.
  if (!truck || !truck.mile_rate_includes_fuel) {
    if (run.fuel_cost !== null) c.fuel = Number(run.fuel_cost);
    else if (st.fuel_cost_per_mile !== null) c.fuel = m * st.fuel_cost_per_mile;
    else missing.push('Fuel cost not entered (and no fuel cost per mile set)');
  }
  if (!truck || !truck.mile_rate_includes_driver) {
    const hours = run.started_at && run.finished_at ? (new Date(run.finished_at) - new Date(run.started_at)) / 3600000 : run.planned_minutes !== null ? run.planned_minutes / 60 : null;
    c.hours = hours === null ? null : r2(hours);
    let rate = st.driver_cost_per_hour;
    if (rate === null && run.driver_id) {
      const { rows: [d] } = await db.query('SELECT name FROM drivers WHERE driver_id = $1', [run.driver_id]);
      const JC = require('./job-cost');
      const lr = JC.laborRate(await JC.rateTables(db), { person: d && d.name, on: run.run_date });
      rate = lr ? lr.per_hour : null;
    }
    if (hours === null) missing.push('Driver time not known');
    else if (rate === null) missing.push('No driver rate (Cost setup labor rate, or driver cost per hour)');
    else c.driver = hours * rate;
  }
  const total = r2(c.truck + c.trailer + c.fuel + c.driver + c.other);
  return { ...Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v === null ? null : r2(v)])), total, missing };
}

// A shipment's delivery cost: its share of the run (by one-way miles to each stop, else evenly),
// plus freight and extra unloading.
async function shipmentCost(db, shipmentId) {
  const { rows: [s] } = await db.query('SELECT * FROM shipments WHERE shipment_id = $1', [shipmentId]);
  const out = { run: 0, freight: Number(s.freight_cost || 0), unloading: Number(s.unloading_cost || 0), missing: [] };
  if (s.run_id) {
    const rc = await runCost(db, s.run_id);
    const { rows: mates } = await db.query("SELECT shipment_id, miles FROM shipments WHERE run_id = $1 AND status NOT IN ('cancelled')", [s.run_id]);
    const known = mates.every((x) => x.miles !== null && Number(x.miles) > 0);
    const share = known ? Number(s.miles) / mates.reduce((t, x) => t + Number(x.miles), 0) : 1 / mates.length;
    out.run = r2(rc.total * share);
    out.share = share;
    out.missing = rc.missing;
  } else if (s.kind === 'freight' && s.freight_cost === null) out.missing.push('Freight cost not entered');
  out.total = r2(out.run + out.freight + out.unloading);
  return out;
}
async function orderDeliveryCost(db, orderId) {
  // Only shipments that carry a cost: on a truck run, or with freight or unloading entered.
  const { rows } = await db.query(`SELECT shipment_id, kind FROM shipments WHERE order_id = $1 AND status <> 'cancelled'
    AND (run_id IS NOT NULL OR freight_cost IS NOT NULL OR unloading_cost IS NOT NULL)`, [orderId]);
  let total = 0; let count = 0; const missing = [];
  for (const r of rows) {
    if (r.kind === 'pickup') continue;
    const c = await shipmentCost(db, r.shipment_id);
    total += c.total; count += 1; missing.push(...c.missing);
  }
  return { total: r2(total), count, missing: [...new Set(missing)] };
}

module.exports = {
  DispatchError, KIND, STATUS, DONE, LIVE, EXCEPTIONS, atSite, bundles, progress, create, load, releaseChecks, blocking, scan, addBundle, removeBundle, once, setStatus,
  complete, finishOrderIfAllOut, recordHandoff, fail, reschedule, cancel, notify, runStops, runConflicts, planRoute, useSuggested, navLink, routeLink, assign, runCost, shipmentCost,
  orderDeliveryCost, event, uuid: () => crypto.randomUUID(),
};
