// Job costing: estimated and actual cost and profit of an order (Tyler 2026-12-23, Priority 8).
//
// QuickBooks stays the books. This is the shop's own view of what a job cost to make; it never
// posts anything to QuickBooks.
//
// Revenue = what the customer is charged before sales tax: the lines less the discount, plus
//   delivery and the machine setup fee; less credits given to the customer (a credit entered on
//   the order, or a QuickBooks credit memo numbered for the order). Deposits are payments, not
//   sales, so they don't change it. A cancelled order has no revenue.
// Estimated cost (per line, then added up):
//   material  coil the line takes, including the waste allowance, at the coil cost by the method
//             chosen in settings (inventory: what the coil on hand cost us, landed; replacement:
//             the latest supplier price); else the flat sheet cost; else the item's own cost; else
//             the average stock cost (inventory) or the supplier price (replacement)
//   labor     each work center's time estimate x people on it x the labor rate
//   machine   time estimate x the machine's operating cost per hour, plus its setup cost
//   overhead  time estimate x the overhead parts switched on (maintenance, consumables, energy,
//             other overhead), shown apart from direct cost
//   packing   the packing materials cost per order, delivery: miles both ways x cost per mile
// Actual cost:
//   material  each production run's feet x what that coil cost per foot when it was run (feet
//             used already include the scrap, so scrap is part of it once, not added again);
//             stock pieces sold from finished stock at what making them cost (leftover pieces put
//             back from a job cost nothing: the first job paid for them); supplies used on the
//             order at their cost then, less returns; less supplier credits entered on the order
//   labor     each person's time on the work order (the operator on the clock, plus helpers for
//             the time they were on it, while it ran or was down, not paused), at their rate on
//             that day; a person on two jobs at once has the time split between them; plus time
//             entered by hand (packing, delivery, setup)
//   machine   running time x operating cost, plus setup cost once per work order started
//   overhead  running time x the overhead parts switched on
//   rework    remakes: their runs, time and costs, kept out of the lines above
//   other     delivery, outside processing, packing and other costs entered on the order
// Where something isn't recorded (no coil logged, no time on the clock, no rate set), the
// estimate stands in and the result is Provisional; with no estimate either, the cost is
// missing and flagged, never counted as zero.
const D = require('./denver');

class CostError extends Error {}
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const r4 = (n) => Math.round(Number(n) * 10000) / 10000;
const nz = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const sum = (a, f = (x) => x) => a.reduce((t, x) => t + (Number(f(x)) || 0), 0);
const iso = (d) => (!d ? null : d instanceof Date ? D.local(d).date : String(d).slice(0, 10));
const OVERHEAD = ['maintenance', 'consumables', 'energy', 'overhead'];

async function settings(db) {
  const { rows } = await db.query(`SELECT key, value FROM app_settings WHERE key IN ('cost_method', 'job_overhead_parts', 'packing_cost_per_order',
    'delivery_cost_per_mile', 'alert_scrap_pct', 'alert_labor_over_pct', 'alert_material_over_pct', 'alert_delivery_pct', 'alert_variance_pct',
    'alert_remake_cost', 'min_margin_pct')`);
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    method: s.cost_method === 'replacement' ? 'replacement' : 'inventory',
    overhead: new Set(String(s.job_overhead_parts ?? OVERHEAD.join(',')).split(',').map((x) => x.trim()).filter((x) => OVERHEAD.includes(x))),
    packing: nz(s.packing_cost_per_order), perMile: nz(s.delivery_cost_per_mile),
    targetMargin: s.min_margin_pct === '' ? null : nz(s.min_margin_pct ?? 20),
    alerts: {
      scrapPct: nz(s.alert_scrap_pct), laborOverPct: nz(s.alert_labor_over_pct), materialOverPct: nz(s.alert_material_over_pct),
      deliveryPct: nz(s.alert_delivery_pct), variancePct: nz(s.alert_variance_pct), remakeCost: nz(s.alert_remake_cost),
    },
  };
}

// ---- rates ----------------------------------------------------------------------------------
async function rateTables(db) {
  const { rows: labor } = await db.query('SELECT * FROM labor_rates ORDER BY effective_from DESC, rate_id DESC');
  const { rows: machine } = await db.query('SELECT * FROM machine_rates ORDER BY effective_from DESC, rate_id DESC');
  const { rows: users } = await db.query('SELECT full_name, role FROM users WHERE full_name IS NOT NULL');
  const { rows: centers } = await db.query('SELECT * FROM work_centers');
  return { labor, machine, roleOf: new Map(users.map((u) => [u.full_name.toLowerCase(), u.role])), centers: new Map(centers.map((c) => [c.work_center_id, c])) };
}
const lower = (s) => String(s || '').trim().toLowerCase();
// The most specific labor rate in effect that day: the person, their role, the department, the
// work center, then the shop default.
function laborRate(t, { person = null, centerId = null, on = D.today() }) {
  const day = iso(on) || D.today();
  const live = t.labor.filter((r) => iso(r.effective_from) <= day);
  const center = centerId ? t.centers.get(centerId) : null;
  const role = person ? t.roleOf.get(lower(person)) : null;
  const pick = (f, source) => { const r = live.find(f); return r ? { per_hour: Number(r.per_hour), source } : null; };
  return (person && pick((r) => r.person && lower(r.person) === lower(person), 'their own rate'))
    || (role && pick((r) => r.role && lower(r.role) === lower(role), `the ${role} rate`))
    || (center && center.department && pick((r) => r.department && lower(r.department) === lower(center.department), `the ${center.department} rate`))
    || (centerId && pick((r) => r.work_center_id === centerId, `the ${center ? center.name : 'work center'} rate`))
    || pick((r) => !r.person && !r.role && !r.department && !r.work_center_id, 'the shop rate');
}
function machineRate(t, centerId, on = D.today()) {
  const day = iso(on) || D.today();
  return t.machine.find((r) => r.work_center_id === centerId && iso(r.effective_from) <= day) || null;
}
// Operating cost (direct) and overhead per running hour, and the parts used, without counting a
// part twice. A machine with hourly rates doesn't also use its old cost per foot.
function machineParts(rate, overheadOn) {
  if (!rate) return null;
  const parts = { operating: nz(rate.operating_per_hour) || 0, setup: nz(rate.setup_cost) || 0, overhead: 0, overheadParts: [] };
  for (const [k, col] of [['maintenance', 'maintenance_per_hour'], ['consumables', 'consumables_per_hour'], ['energy', 'energy_per_hour'], ['overhead', 'overhead_per_hour']]) {
    if (overheadOn.has(k) && nz(rate[col])) { parts.overhead += Number(rate[col]); parts.overheadParts.push(k); }
  }
  return parts;
}

// ---- revenue --------------------------------------------------------------------------------
async function revenue(db, orderId) {
  const { rows: [o] } = await db.query(`SELECT o.order_id, o.order_number, o.status::text AS status, t.tax_exempt, t.tax_rate, t.lines_subtotal, t.discount_amount,
      t.delivery_charge, t.setup_charge, t.pre_tax_total, t.tax_amount, t.deposit_amount, o.deposit_invoice_amount
    FROM orders o JOIN v_order_totals t USING (order_id) WHERE o.order_id = $1`, [orderId]);
  if (!o) throw new CostError('Order not found.');
  const { rows: [cr] } = await db.query("SELECT COALESCE(sum(amount), 0) AS a FROM order_costs WHERE order_id = $1 AND kind = 'customer_credit'", [orderId]);
  // Credit memos in QuickBooks numbered for this order (HP-10087-C, ...): their total less tax.
  const { rows: [cm] } = await db.query(`SELECT COALESCE(sum(total), 0) AS a FROM ar_docs WHERE kind = 'credit_memo' AND NOT COALESCE(voided, false)
    AND (doc_number = $1 OR doc_number LIKE $1 || '-%')`, [o.order_number]);
  // tax_rate is stored as a percent (5 = 5%), finding 1.
  const taxFactor = o.tax_exempt ? 1 : 1 + Number(o.tax_rate || 0) / 100;
  const memo = r2(Number(cm.a) / taxFactor);
  const gross = o.status === 'cancelled' ? 0 : Number(o.pre_tax_total);
  return {
    lines: Number(o.lines_subtotal), discount: Number(o.discount_amount || 0), delivery: Number(o.delivery_charge || 0), setup: Number(o.setup_charge || 0),
    credits: r2(Number(cr.a) + memo), credit_memos: memo, tax: Number(o.tax_amount || 0), deposits: Number(o.deposit_amount || 0) + Number(o.deposit_invoice_amount || 0),
    net: r2(gross - (o.status === 'cancelled' ? 0 : Number(cr.a) + memo)), status: o.status, cancelled: o.status === 'cancelled',
    share: Number(o.lines_subtotal) > 0 ? 1 - Number(o.discount_amount || 0) / Number(o.lines_subtotal) : 1, order_number: o.order_number,
  };
}

// ---- estimated material ---------------------------------------------------------------------
async function coilRate(db, method, n) {
  const w = Number(n.width_in);
  if (method === 'replacement') {
    const { rows: [si] } = await db.query(`SELECT unit_cost FROM supplier_items WHERE kind = 'coil' AND active AND uom = 'lf' AND color_id = $1 AND gauge_id = $2
      AND abs(width_in - $3) <= 0.0625 AND unit_cost IS NOT NULL ORDER BY updated_at DESC LIMIT 1`, [n.color_id, n.gauge_id, w]);
    if (si) return { rate: Number(si.unit_cost), source: 'supplier price' };
    const { rows: [pl] } = await db.query(`SELECT l.unit_cost FROM purchase_order_lines l JOIN purchase_orders p USING (po_id) WHERE l.kind = 'coil' AND l.uom = 'lf'
      AND l.color_id = $1 AND l.gauge_id = $2 AND abs(l.width_in - $3) <= 0.0625 AND l.unit_cost IS NOT NULL AND p.status <> 'cancelled'
      ORDER BY p.created_at DESC LIMIT 1`, [n.color_id, n.gauge_id, w]).catch(() => ({ rows: [] }));
    if (pl) return { rate: Number(pl.unit_cost), source: 'last PO price' };
  }
  const { rows: [r] } = await db.query(`
    SELECT sum(initial_lf * cost_per_lf) FILTER (WHERE abs(width_in - $3) <= 0.0625) / NULLIF(sum(initial_lf) FILTER (WHERE abs(width_in - $3) <= 0.0625), 0) AS same,
           sum(initial_lf * cost_per_lf / width_in) / NULLIF(sum(initial_lf), 0) AS per_inch
    FROM coils WHERE color_id = $1 AND gauge_id = $2 AND cost_per_lf IS NOT NULL AND received_on > current_date - 365`, [n.color_id, n.gauge_id, w]);
  const note = method === 'replacement' ? ' (no supplier price: used coil on hand)' : '';
  if (r && r.same !== null) return { rate: Number(r.same), source: `coil cost${note}` };
  if (r && r.per_inch !== null) return { rate: Number(r.per_inch) * w, source: `coil cost per inch of width${note}` };
  return null;
}

async function lineRows(db, orderId) {
  const { rows } = await db.query(`
    SELECT oi.order_item_id, oi.line_no, oi.line_total, oi.billable_qty, oi.pieces, oi.color_id, oi.length_in, oi.per_length_in, oi.width_in, oi.done_at,
      p.product_id, p.name, p.category::text AS category, p.est_unit_cost, p.profile_id, p.gauge_id, g.gauge, col.supplier_id,
      (SELECT f.cost FROM v_flat_sheet_prices f WHERE f.color_id = oi.color_id AND f.gauge = g.gauge) AS flat_cost,
      (SELECT avg(ss.avg_cost) FROM supply_stock ss WHERE ss.product_id = p.product_id AND ss.avg_cost IS NOT NULL) AS stock_cost,
      (SELECT si.unit_cost FROM supplier_items si WHERE si.product_id = p.product_id AND si.active AND si.unit_cost IS NOT NULL ORDER BY si.updated_at DESC LIMIT 1) AS supplier_cost,
      (SELECT wl.work_order_id FROM work_order_lines wl JOIN work_orders w USING (work_order_id) WHERE wl.order_item_id = oi.order_item_id AND w.status <> 'cancelled' LIMIT 1) AS work_order_id
    FROM order_items oi JOIN products p USING (product_id) LEFT JOIN gauges g ON g.gauge_id = p.gauge_id LEFT JOIN colors col ON col.color_id = oi.color_id
    WHERE oi.order_id = $1 AND p.category::text NOT IN ('delivery', 'service') ORDER BY oi.line_no`, [orderId]);
  return rows;
}

async function estMaterial(db, method, l, n, freightPct) {
  const qty = Number(l.billable_qty) || 0;
  if (l.category === 'flat_sheet' && l.flat_cost !== null) return { cost: Number(l.flat_cost) * Number(l.pieces), source: 'flat sheet cost' };
  if (n && n.tracked) {
    const r = await coilRate(db, method, n);
    if (r) return { cost: n.need_lf * r.rate * (1 + freightPct / 100), source: `${n.need_lf} LF (with ${n.waste_pct}% waste) at $${r4(r.rate)}/LF, ${r.source}` };
  }
  if (l.est_unit_cost !== null) return { cost: Number(l.est_unit_cost) * qty, source: 'item cost' };
  if (method === 'replacement' && l.supplier_cost !== null) return { cost: Number(l.supplier_cost) * qty, source: 'supplier price' };
  if (l.stock_cost !== null) return { cost: Number(l.stock_cost) * qty, source: 'average stock cost' };
  if (l.supplier_cost !== null) return { cost: Number(l.supplier_cost) * qty, source: 'supplier price' };
  return null;
}

// Each work center's time for the order: its work orders' estimates, or (a quote) what the
// lines would take there.
async function centerTimes(db, orderId) {
  const S = require('./schedule');
  const { rows: wos } = await db.query(`SELECT w.*, c.operators_needed FROM work_orders w JOIN work_centers c USING (work_center_id)
    WHERE w.order_id = $1 AND w.status <> 'cancelled' ORDER BY w.seq`, [orderId]);
  const out = [];
  if (wos.length) {
    for (const w of wos) {
      let minutes = S.duration(w);
      if (minutes === null && !w.est_at) minutes = (await S.estimate(db, w.work_order_id, { save: false })).minutes;
      const { rows: ls } = await db.query('SELECT order_item_id FROM work_order_lines WHERE work_order_id = $1', [w.work_order_id]);
      out.push({ centerId: w.work_center_id, workOrderId: w.work_order_id, minutes, crew: Number(w.operators_needed) || 1, items: ls.map((x) => Number(x.order_item_id)) });
    }
    return out;
  }
  const centerOf = await require('./work-orders').routes(db);
  const lines = await S.estimateLines(db, { orderId });
  const by = new Map();
  for (const l of lines) {
    const c = centerOf(l);
    if (!c) continue;
    if (!by.has(c)) by.set(c, []);
    by.get(c).push(l);
  }
  for (const [c, ls] of by) {
    const { rows: [center] } = await db.query('SELECT * FROM work_centers WHERE work_center_id = $1', [c]);
    const { rows: speeds } = await db.query('SELECT * FROM work_center_speeds WHERE work_center_id = $1', [c]);
    out.push({ centerId: c, workOrderId: null, minutes: S.estimateFor(center, speeds, ls).minutes, crew: Number(center.operators_needed) || 1, items: ls.map((x) => Number(x.order_item_id)) });
  }
  return out;
}

// Spread a work center's cost over its lines by the coil feet they take (else pieces).
function shares(items, needs, lines) {
  const weight = (id) => {
    const n = needs.get(id);
    if (n && n.base_lf) return Number(n.base_lf);
    const l = lines.find((x) => Number(x.order_item_id) === id);
    return l ? Number(l.pieces) || 1 : 1;
  };
  const total = sum(items, weight);
  return new Map(items.map((id) => [id, total ? weight(id) / total : 1 / items.length]));
}

async function estimate(db, orderId, { method = null } = {}) {
  const s = await settings(db);
  const m = method || s.method;
  const t = await rateTables(db);
  const rev = await revenue(db, orderId);
  const { rows: [fs] } = await db.query("SELECT value FROM app_settings WHERE key = 'freight_pct'");
  const freightPct = fs && fs.value !== '' ? Number(fs.value) || 0 : 0;
  const needs = new Map((await require('./reservations').lineNeeds(db, orderId)).map((n) => [n.order_item_id, n]));
  const rows = await lineRows(db, orderId);
  const missing = [];
  const lines = [];
  for (const l of rows) {
    const id = Number(l.order_item_id);
    const mat = await estMaterial(db, m, l, needs.get(id), freightPct);
    if (!mat) missing.push(`Line ${l.line_no} (${l.name}): no cost for the material`);
    lines.push({ order_item_id: id, line_no: l.line_no, name: l.name, category: l.category, revenue: r2(Number(l.line_total) * rev.share),
      material: mat ? r2(mat.cost) : null, material_source: mat ? mat.source : null, labor: 0, machine: 0, overhead: 0, hours: 0 });
  }
  const centers = await centerTimes(db, orderId);
  let labor = 0; let machine = 0; let overhead = 0; let hours = 0;
  for (const c of centers) {
    const center = t.centers.get(c.centerId);
    if (c.minutes === null) { missing.push(`${center.name}: no time estimate (speeds not set)`); continue; }
    const h = c.minutes / 60;
    const lr = laborRate(t, { centerId: c.centerId });
    const mp = machineParts(machineRate(t, c.centerId), s.overhead);
    if (!lr) missing.push(`${center.name}: no labor rate`);
    const cl = lr ? h * c.crew * lr.per_hour : 0;
    let cm = 0; let co = 0;
    if (mp) { cm = h * mp.operating + mp.setup; co = h * mp.overhead; } else if (center.cost_per_lf !== null && center.cost_per_lf !== undefined) {
      cm = sum(c.items, (id) => (needs.get(id) ? needs.get(id).need_lf : 0)) * Number(center.cost_per_lf);   // the old cost per foot
    } else missing.push(`${center.name}: no machine rate`);
    const sh = shares(c.items, needs, rows);
    for (const l of lines.filter((x) => sh.has(x.order_item_id))) {
      const f = sh.get(l.order_item_id);
      l.labor += cl * f; l.machine += cm * f; l.overhead += co * f; l.hours += h * f;
    }
    labor += cl; machine += cm; overhead += co; hours += h;
  }
  // Order-level costs.
  const { rows: [o] } = await db.query('SELECT fulfillment::text AS fulfillment, delivery_miles FROM orders WHERE order_id = $1', [orderId]);
  let packing = 0;
  if (s.packing !== null) packing = s.packing; else missing.push('Packing materials cost per order not set');
  let delivery = 0;
  if (['delivery', 'run_on_site'].includes(o.fulfillment)) {
    if (s.perMile !== null && o.delivery_miles !== null) delivery = Number(o.delivery_miles) * 2 * s.perMile;
    else missing.push(s.perMile === null ? 'Delivery cost per mile not set' : 'Delivery miles not worked out');
  }
  const material = sum(lines, (l) => l.material);
  for (const l of lines) for (const k of ['labor', 'machine', 'overhead', 'hours']) l[k] = r2(l[k]);
  return finish({
    kind: 'estimate', method: m, revenue: rev, lines, missing,
    costs: { material: r2(material), labor: r2(labor), machine: r2(machine), packaging: r2(packing), delivery: r2(delivery), outside: 0, rework: 0, overhead: r2(overhead) },
    hours: r2(hours),
  });
}

function finish(x) {
  const c = x.costs;
  const direct = r2(c.material + c.labor + c.machine + c.packaging + c.delivery + c.outside + c.rework);
  const total = r2(direct + c.overhead);
  const net = x.revenue.net;
  const gp = r2(net - total);
  return {
    ...x, direct, total, gross_profit: gp, margin_pct: net > 0 ? Math.round((gp / net) * 1000) / 10 : null,
    contribution: r2(net - direct), contribution_pct: net > 0 ? Math.round(((net - direct) / net) * 1000) / 10 : null,
    complete: x.missing.length === 0,
  };
}

// ---- actual ---------------------------------------------------------------------------------
// Time intervals (ms) merged so overlaps count once.
function merge(iv) {
  const a = iv.filter((x) => x[1] > x[0]).sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const x of a) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]); else out.push([x[0], x[1]]);
  }
  return out;
}
function intersect(a, b) {
  const out = [];
  for (const x of a) for (const y of b) { const s = Math.max(x[0], y[0]); const e = Math.min(x[1], y[1]); if (e > s) out.push([s, e]); }
  return merge(out);
}
const msOf = (iv) => sum(iv, (x) => x[1] - x[0]);

// Each person's working intervals on one work order: as the operator on the clock (running or
// down), or as a helper while it was running or down.
async function peopleOn(db, workOrderId, now = Date.now()) {
  const { rows: times } = await db.query("SELECT * FROM work_order_time WHERE work_order_id = $1 AND kind IN ('run', 'down')", [workOrderId]);
  const { rows: crew } = await db.query('SELECT * FROM work_order_crew WHERE work_order_id = $1', [workOrderId]);
  const span = (r, a, b) => [new Date(r[a]).getTime(), r[b] ? new Date(r[b]).getTime() : now];
  const working = merge(times.map((t) => span(t, 'started_at', 'ended_at')));
  const by = new Map();
  const add = (p, iv) => { const k = String(p || '').trim(); if (!k) return; by.set(k, [...(by.get(k) || []), ...iv]); };
  for (const t of times) add(t.operator, [span(t, 'started_at', 'ended_at')]);
  for (const c of crew) add(c.person, intersect([span(c, 'joined_at', 'left_at')], working));
  for (const [k, v] of by) by.set(k, merge(v));
  return { working, run: merge(times.filter((t) => t.kind === 'run').map((t) => span(t, 'started_at', 'ended_at'))), people: by };
}

// The part of a person's time that they were also on other work orders is split between them.
async function splitTime(db, person, iv, workOrderId, now) {
  if (!iv.length) return 0;
  const from = new Date(iv[0][0]);
  const to = new Date(iv[iv.length - 1][1]);
  const { rows: others } = await db.query(`SELECT DISTINCT work_order_id FROM (
      SELECT work_order_id FROM work_order_time WHERE lower(operator) = lower($1) AND started_at < $3 AND COALESCE(ended_at, now()) > $2 AND kind IN ('run', 'down')
      UNION SELECT work_order_id FROM work_order_crew WHERE lower(person) = lower($1) AND joined_at < $3 AND COALESCE(left_at, now()) > $2) x
    WHERE work_order_id <> $4`, [person, from, to, workOrderId]);
  if (!others.length) return msOf(iv);
  const theirs = [];
  for (const o of others) {
    const p = await peopleOn(db, o.work_order_id, now);
    const mine = [...p.people.entries()].find(([k]) => lower(k) === lower(person));
    if (mine) theirs.push(mine[1]);
  }
  // Sweep: each stretch counts 1 / (number of work orders the person was on during it).
  const cuts = new Set();
  for (const x of [iv, ...theirs].flat()) { cuts.add(x[0]); cuts.add(x[1]); }
  const pts = [...cuts].sort((a, b) => a - b);
  let ms = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]; const b = pts[i + 1];
    const inMine = iv.some((x) => x[0] <= a && x[1] >= b);
    if (!inMine) continue;
    const n = 1 + theirs.filter((t) => t.some((x) => x[0] <= a && x[1] >= b)).length;
    ms += (b - a) / n;
  }
  return ms;
}

async function actual(db, orderId, { now = Date.now(), est = null } = {}) {
  const s = await settings(db);
  const t = await rateTables(db);
  const rev = await revenue(db, orderId);
  const e = est || await estimate(db, orderId);
  const rows = await lineRows(db, orderId);
  const missing = [];
  const notes = [];
  let provisional = false;
  const lines = rows.map((l) => ({ order_item_id: Number(l.order_item_id), line_no: l.line_no, name: l.name, category: l.category,
    revenue: r2(Number(l.line_total) * rev.share), material: 0, labor: 0, machine: 0, overhead: 0, hours: 0, scrap_cost: 0, recorded: false, estimated: false }));
  const byId = new Map(lines.map((l) => [l.order_item_id, l]));
  const estLine = (id) => e.lines.find((x) => x.order_item_id === id);

  // Coil runs (not remakes): feet used x cost per foot when run.
  const { rows: runs } = await db.query(`SELECT r.*, c.coil_tag, c.width_in AS coil_width FROM production_runs r JOIN coils c USING (coil_id)
    WHERE r.order_item_id IN (SELECT order_item_id FROM order_items WHERE order_id = $1)`, [orderId]);
  const scrap = { lf: 0, sqft: 0, cost: 0, recovery: 0, billable: 0, supplier_claim: 0, recyclable: 0, width_waste_sqft: 0, width_waste_cost: 0 };
  const rework = { material: 0, labor: 0, other: 0 };
  for (const r of runs) {
    const l = byId.get(Number(r.order_item_id));
    const cost = r.unit_cost === null ? null : Number(r.lf_used) * Number(r.unit_cost);
    if (cost === null) missing.push(`Coil ${r.coil_tag} has no cost per foot (run of ${Number(r.lf_used)} LF)`);
    const sc = r.unit_cost === null ? 0 : Number(r.scrap_lf || 0) * Number(r.unit_cost);
    if (r.ncr_id) { rework.material += cost || 0; continue; }
    if (l) { l.material += cost || 0; l.scrap_cost += sc; l.recorded = true; }
    scrap.lf += Number(r.scrap_lf || 0);
    scrap.sqft += (Number(r.scrap_lf || 0) * Number(r.scrap_width_in || r.coil_width || 0)) / 12;
    scrap.cost += sc;
    scrap.recovery += Number(r.scrap_recovery || 0);
    if (r.scrap_class === 'customer_billable') scrap.billable += sc;
    if (r.scrap_class === 'supplier_claim') scrap.supplier_claim += sc;
    if (r.scrap_class === 'recyclable') scrap.recyclable += sc;
    // Trim: what the pieces don't cover across the coil is width waste (inside the feet used).
    const row = rows.find((x) => Number(x.order_item_id) === Number(r.order_item_id));
    if (row && ['trim', 'custom_trim', 'downspout'].includes(row.category) && row.width_in && r.coil_width && r.length_in) {
      const used = (Number(r.lf_used) - Number(r.scrap_lf || 0)) * Number(r.coil_width) / 12;
      const made = (Number(r.pieces) * Number(r.length_in) * Number(row.width_in)) / 144;
      const waste = Math.max(0, used - made);
      scrap.width_waste_sqft += waste;
      if (r.unit_cost !== null) scrap.width_waste_cost += waste * (Number(r.unit_cost) / (Number(r.coil_width) / 12));
    }
  }
  // Pieces from finished stock: what making them cost; leftovers put back from a job cost nothing.
  const { rows: sold } = await db.query(`SELECT x.order_item_id, -x.qty_delta AS qty, fg.is_remnant,
      (SELECT sum(r.lf_used * r.unit_cost) / NULLIF(sum(r.pieces), 0) FROM production_runs r WHERE r.finished_good_id = fg.finished_good_id AND r.unit_cost IS NOT NULL) AS per_piece
    FROM finished_goods_transactions x JOIN finished_goods fg USING (finished_good_id)
    WHERE x.txn_type = 'sell' AND x.order_item_id IN (SELECT order_item_id FROM order_items WHERE order_id = $1)`, [orderId]);
  for (const f of sold) {
    const l = byId.get(Number(f.order_item_id));
    if (!l) continue;
    l.recorded = true;
    if (f.is_remnant) { notes.push(`Line ${l.line_no}: ${Number(f.qty)} leftover pieces from stock at no cost (the job they came from paid for them)`); continue; }
    if (f.per_piece === null) { missing.push(`Line ${l.line_no}: stock pieces with no making cost on record`); continue; }
    l.material += Number(f.qty) * Number(f.per_piece);
  }
  // Supplies used on the order, less returns, matched to the line with that item.
  const { rows: sup } = await db.query(`SELECT ss.product_id, ss.color_id, sum(-t.qty_delta) AS qty, sum(-t.qty_delta * t.unit_cost) AS cost, bool_or(t.unit_cost IS NULL) AS no_cost
    FROM supply_transactions t JOIN supply_stock ss USING (supply_id) WHERE t.order_id = $1 AND t.txn_type IN ('order', 'return') GROUP BY ss.product_id, ss.color_id`, [orderId]);
  let suppliesLoose = 0;
  for (const x of sup) {
    const row = rows.find((l) => l.product_id === x.product_id && (!x.color_id || l.color_id === x.color_id)) || rows.find((l) => l.product_id === x.product_id);
    if (x.no_cost) missing.push(`${row ? row.name : 'A supply'}: used with no cost on record`);
    if (row) { const l = byId.get(Number(row.order_item_id)); l.material += Number(x.cost || 0); l.recorded = true; } else suppliesLoose += Number(x.cost || 0);
  }
  // Nothing recorded for a line: the estimate stands in (Provisional).
  for (const l of lines) {
    if (l.recorded) continue;
    const el = estLine(l.order_item_id);
    if (el && el.material !== null) { l.material = el.material; l.estimated = true; provisional = true; } else missing.push(`Line ${l.line_no} (${l.name}): no material recorded and no estimate`);
  }
  if (lines.some((l) => l.estimated)) notes.push(`Material for line ${lines.filter((l) => l.estimated).map((l) => l.line_no).join(', ')} is the estimate (no coil or stock use recorded)`);

  // Labor and machine from the clock, per work order.
  const needs = new Map((await require('./reservations').lineNeeds(db, orderId)).map((n) => [n.order_item_id, n]));
  const { rows: wos } = await db.query(`SELECT w.*, c.name AS center_name FROM work_orders w JOIN work_centers c USING (work_center_id)
    WHERE w.order_id = $1 AND w.status <> 'cancelled' ORDER BY w.seq`, [orderId]);
  let labor = 0; let machine = 0; let overhead = 0; let hours = 0;
  const people = [];
  for (const w of wos) {
    const { rows: ls } = await db.query('SELECT order_item_id FROM work_order_lines WHERE work_order_id = $1', [w.work_order_id]);
    const items = ls.map((x) => Number(x.order_item_id));
    const sh = shares(items, needs, rows);
    const p = await peopleOn(db, w.work_order_id, now);
    const runH = msOf(p.run) / 3600000;
    const day = p.run.length ? new Date(p.run[0][0]) : (w.actual_start || new Date());
    let cl = 0; let cm = 0; let co = 0; let h = runH;
    if (p.working.length) {
      for (const [person, iv] of p.people) {
        const ms = await splitTime(db, person, iv, w.work_order_id, now);
        const lr = laborRate(t, { person, centerId: w.work_center_id, on: new Date(iv[0][0]) });
        if (!lr) missing.push(`No labor rate for ${person}`);
        const c = lr ? (ms / 3600000) * lr.per_hour : 0;
        cl += c;
        people.push({ person, work_order: `W${w.seq}`, hours: r2(ms / 3600000), cost: r2(c), rate_source: lr ? lr.source : null });
      }
      const mp = machineParts(machineRate(t, w.work_center_id, day), s.overhead);
      if (mp) { cm = runH * mp.operating + (w.actual_start ? mp.setup : 0); co = runH * mp.overhead; } else {
        const center = t.centers.get(w.work_center_id);
        if (center.cost_per_lf !== null && center.cost_per_lf !== undefined) cm = sum(runs.filter((r) => items.includes(Number(r.order_item_id)) && !r.ncr_id), (r) => r.lf_used) * Number(center.cost_per_lf);
        else missing.push(`${w.center_name}: no machine rate`);
      }
    } else if (['in_progress', 'on_hold', 'qc', 'done'].includes(w.status) || rev.status === 'completed' || rev.status === 'invoiced' || rev.status === 'ready') {
      // Made, but nobody used the clock: the estimate stands in.
      const parts = e.lines.filter((x) => sh.has(x.order_item_id));
      cl = sum(parts, (x) => x.labor); cm = sum(parts, (x) => x.machine); co = sum(parts, (x) => x.overhead); h = sum(parts, (x) => x.hours);
      provisional = true;
      notes.push(`${w.center_name}: no time on the clock, estimated time used`);
    } else {
      continue;   // not started: nothing spent yet
    }
    for (const l of lines.filter((x) => sh.has(x.order_item_id))) {
      const f = sh.get(l.order_item_id);
      l.labor += cl * f; l.machine += cm * f; l.overhead += co * f; l.hours += h * f;
    }
    labor += cl; machine += cm; overhead += co; hours += h;
  }
  // Time entered by hand, and costs entered on the order.
  const { rows: hand } = await db.query('SELECT * FROM order_labor WHERE order_id = $1', [orderId]);
  const extra = { packaging: 0, delivery: 0, labor: 0 };
  for (const x of hand) {
    const lr = laborRate(t, { person: x.person, on: x.worked_on });
    if (!lr) missing.push(`No labor rate for ${x.person || 'hand-entered time'}`);
    const c = lr ? (Number(x.minutes) / 60) * lr.per_hour : 0;
    if (x.ncr_id || x.kind === 'rework') rework.labor += c;
    else if (x.kind === 'packaging') extra.packaging += c;
    else if (x.kind === 'delivery') extra.delivery += c;
    else extra.labor += c;
  }
  const { rows: oc } = await db.query("SELECT kind, ncr_id, amount FROM order_costs WHERE order_id = $1 AND kind <> 'customer_credit'", [orderId]);
  const got = (k) => sum(oc.filter((x) => x.kind === k && !x.ncr_id), (x) => x.amount);
  rework.other += sum(oc.filter((x) => x.ncr_id && x.kind !== 'supplier_credit'), (x) => x.amount);
  const supplierCredit = sum(oc.filter((x) => x.kind === 'supplier_credit'), (x) => x.amount);
  const { rows: [o] } = await db.query('SELECT fulfillment::text AS fulfillment, status::text AS status, handed_off_at FROM orders WHERE order_id = $1', [orderId]);
  let delivery = got('delivery') + extra.delivery;
  // Deliveries on dispatch runs: their share of each run (truck, trailer, fuel, driver), freight
  // and unloading. Driver time typed in by hand isn't added on top, so it isn't counted twice.
  const ship = await require('./dispatch').orderDeliveryCost(db, orderId);
  if (ship.count) {
    delivery = got('delivery') + ship.total;
    if (extra.delivery) notes.push('Delivery time entered by hand left out: the truck runs carry the driver time');
    for (const m of ship.missing) if (!missing.includes(m)) missing.push(m);
  } else if (['delivery', 'run_on_site'].includes(o.fulfillment) && !oc.some((x) => x.kind === 'delivery') && !hand.some((x) => x.kind === 'delivery')) {
    delivery = e.costs.delivery; if (e.costs.delivery) { provisional = true; notes.push('Delivery is the estimate (no truck cost entered)'); }
  }
  let packaging = got('packaging') + extra.packaging;
  if (!oc.some((x) => x.kind === 'packaging')) packaging += e.costs.packaging;   // packing materials per order, unless entered
  const material = sum(lines, (l) => l.material) + suppliesLoose - supplierCredit;
  for (const l of lines) for (const k of ['material', 'labor', 'machine', 'overhead', 'hours', 'scrap_cost']) l[k] = r2(l[k]);
  const { rows: ncrs } = await db.query("SELECT count(*)::int AS n FROM nonconformances WHERE order_id = $1 AND status <> 'rejected'", [orderId]);
  // Estimate missing items that the actual depends on come along.
  for (const m of e.missing) if (!missing.includes(m) && /rate|per mile|Packing/.test(m)) missing.push(m);
  const { rows: [fin] } = await db.query('SELECT cost_finalized_at FROM orders WHERE order_id = $1', [orderId]);
  const started = runs.length || wos.some((w) => w.actual_start) || ['in_production', 'ready', 'completed', 'invoiced'].includes(o.status);
  return finish({
    kind: 'actual', method: e.method, revenue: rev, lines, missing: [...new Set(missing)], notes, provisional,
    stage: fin.cost_finalized_at ? 'finalized' : !started ? 'estimated' : 'provisional',
    costs: { material: r2(material), labor: r2(labor + extra.labor), machine: r2(machine), packaging: r2(packaging), delivery: r2(delivery), outside: r2(got('outside') + got('other')),
      rework: r2(rework.material + rework.labor + rework.other), overhead: r2(overhead) },
    scrap: Object.fromEntries(Object.entries(scrap).map(([k, v]) => [k, r2(v)])), supplier_credit: r2(supplierCredit), rework: { ...rework, count: ncrs[0].n },
    people, hours: r2(hours),
  });
}

// ---- snapshots, finalizing, the whole picture -----------------------------------------------
async function snapshot(db, orderId, reason, who = null) {
  const e = await estimate(db, orderId);
  const { rows: [o] } = await db.query('SELECT current_rev FROM orders WHERE order_id = $1', [orderId]);
  await db.query('INSERT INTO order_cost_snapshots (order_id, rev, method, reason, data, taken_by) VALUES ($1, $2, $3, $4, $5, $6)',
    [orderId, o ? o.current_rev : null, e.method, reason, e, who]);
  return e;
}

async function original(db, orderId) {
  const { rows: [s] } = await db.query(`SELECT * FROM order_cost_snapshots WHERE order_id = $1 AND reason IN ('ordered', 'revision')
    ORDER BY taken_at DESC, snapshot_id DESC LIMIT 1`, [orderId]);
  return s || null;
}

async function finalize(db, orderId, who, note) {
  const { rows: [o] } = await db.query('SELECT status::text AS status, cost_finalized_at FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
  if (!o) throw new CostError('Order not found.');
  if (o.cost_finalized_at) throw new CostError('The job cost is already final.');
  if (!['completed', 'invoiced', 'cancelled'].includes(o.status)) throw new CostError('Only a completed (or cancelled) order can be made final.');
  const a = await actual(db, orderId);
  if ((!a.complete || a.provisional) && !String(note || '').trim()) {
    throw new CostError(`Some costs are missing or estimated (${[...a.missing, ...a.notes].slice(0, 3).join('; ')}). Say why it's final anyway.`);
  }
  await db.query('INSERT INTO order_cost_snapshots (order_id, method, reason, data, taken_by) VALUES ($1, $2, \'finalized\', $3, $4)', [orderId, a.method, { ...a, stage: 'finalized' }, who]);
  await db.query('UPDATE orders SET cost_finalized_at = now(), cost_finalized_by = $2, cost_final_note = $3 WHERE order_id = $1', [orderId, who, String(note || '').trim() || null]);
  await refresh(db, orderId);
}

async function reopen(db, orderId, who) {
  await db.query('UPDATE orders SET cost_finalized_at = NULL, cost_finalized_by = NULL, cost_final_note = $2 WHERE order_id = $1', [orderId, `Reopened by ${who}`]);
  await refresh(db, orderId);
}

const VAR_KEYS = ['material', 'labor', 'machine', 'packaging', 'delivery', 'outside', 'rework', 'overhead'];
async function profit(db, orderId) {
  const live = await estimate(db, orderId);
  const snap = await original(db, orderId);
  const est = snap ? snap.data : live;
  const { rows: [fin] } = await db.query("SELECT data FROM order_cost_snapshots WHERE order_id = $1 AND reason = 'finalized' ORDER BY taken_at DESC LIMIT 1", [orderId]);
  const { rows: [o] } = await db.query('SELECT cost_finalized_at FROM orders WHERE order_id = $1', [orderId]);
  const act = o.cost_finalized_at && fin ? fin.data : await actual(db, orderId, { est: live });
  const variance = Object.fromEntries([...VAR_KEYS.map((k) => [k, r2(act.costs[k] - est.costs[k])]), ['total', r2(act.total - est.total)],
    ['revenue', r2(act.revenue.net - est.revenue.net)], ['gross_profit', r2(act.gross_profit - est.gross_profit)]]);
  const s = await settings(db);
  return { estimate: est, estimate_at: snap ? snap.taken_at : null, estimate_rev: snap ? snap.rev : null, live, actual: act, variance, alerts: alertsFor(est, act, s) };
}

function alertsFor(est, act, s) {
  const out = [];
  const a = s.alerts;
  const net = act.revenue.net;
  if (act.stage === 'estimated' && !act.revenue.cancelled) {
    if (est.margin_pct !== null && est.margin_pct < 0) out.push({ kind: 'negative', text: `Estimated margin is negative (${est.margin_pct}%).` });
    else if (est.margin_pct !== null && s.targetMargin !== null && est.margin_pct < s.targetMargin) out.push({ kind: 'below_target', text: `Estimated margin ${est.margin_pct}% is below the ${s.targetMargin}% target.` });
  } else if (act.margin_pct !== null) {
    if (act.margin_pct < 0) out.push({ kind: 'negative', text: `Negative margin (${act.margin_pct}%).` });
    else if (s.targetMargin !== null && act.margin_pct < s.targetMargin) out.push({ kind: 'below_target', text: `Margin ${act.margin_pct}% is below the ${s.targetMargin}% target.` });
  }
  if (!act.complete || !est.complete) out.push({ kind: 'missing', text: 'Some cost information is missing (see the list).' });
  if (act.stage === 'estimated') return out;
  const over = (x, y, pct) => pct !== null && y > 0 && ((x - y) / y) * 100 > pct;
  if (act.scrap && a.scrapPct !== null && act.costs.material > 0 && (act.scrap.cost / act.costs.material) * 100 > a.scrapPct) out.push({ kind: 'scrap', text: `Scrap is ${Math.round((act.scrap.cost / act.costs.material) * 100)}% of material.` });
  if (over(act.costs.labor, est.costs.labor, a.laborOverPct)) out.push({ kind: 'labor', text: `Labor is ${Math.round(((act.costs.labor - est.costs.labor) / est.costs.labor) * 100)}% over the estimate.` });
  if (over(act.costs.material, est.costs.material, a.materialOverPct)) out.push({ kind: 'material', text: `Material is ${Math.round(((act.costs.material - est.costs.material) / est.costs.material) * 100)}% over the estimate.` });
  if (a.deliveryPct !== null && net > 0 && (act.costs.delivery / net) * 100 > a.deliveryPct) out.push({ kind: 'delivery', text: `Delivery cost is ${Math.round((act.costs.delivery / net) * 100)}% of the sale.` });
  if (a.remakeCost !== null && act.costs.rework > a.remakeCost) out.push({ kind: 'remake', text: `Remakes cost $${act.costs.rework.toFixed(2)}.` });
  if (a.variancePct !== null && est.total > 0 && Math.abs(act.total - est.total) / est.total * 100 > a.variancePct) out.push({ kind: 'variance', text: `Actual cost is ${Math.round(((act.total - est.total) / est.total) * 100)}% off the estimate.` });
  return out;
}

// ---- report cache ---------------------------------------------------------------------------
// Bumped when what the cache holds changes; older rows are worked out again by refreshStale.
const CACHE_VERSION = 2;
async function refresh(db, orderId) {
  const p = await profit(db, orderId);
  const a = p.actual;
  const rows = await lineRows(db, orderId);
  const { rows: wcs } = await db.query(`SELECT wl.order_item_id, w.work_center_id, c.department FROM work_order_lines wl JOIN work_orders w USING (work_order_id)
    JOIN work_centers c USING (work_center_id) WHERE w.order_id = $1 AND w.status <> 'cancelled'`, [orderId]);
  const wcOf = new Map(wcs.map((x) => [Number(x.order_item_id), x]));
  // Order-level costs and revenue (delivery, setup fee, credits, packing, outside, rework) are
  // spread over the lines by their revenue, so line rows add up to the order.
  const lineRev = sum(a.lines, (l) => l.revenue);
  const orderRev = a.revenue.net - lineRev;
  const lineCost = (l) => l.material + l.labor + l.machine + l.overhead;
  const orderCost = a.total - sum(a.lines, lineCost);
  await db.query('DELETE FROM profit_cache_lines WHERE order_id = $1', [orderId]);
  for (const l of a.lines) {
    const f = lineRev > 0 ? l.revenue / lineRev : 1 / a.lines.length;
    const row = rows.find((x) => Number(x.order_item_id) === l.order_item_id) || {};
    const el = p.estimate.lines.find((x) => x.order_item_id === l.order_item_id);
    const estCost = el && el.material !== null ? el.material + el.labor + el.machine + el.overhead + (p.estimate.total - sum(p.estimate.lines, (x) => (x.material || 0) + x.labor + x.machine + x.overhead)) * f : null;
    const wc = wcOf.get(l.order_item_id) || {};
    await db.query(`INSERT INTO profit_cache_lines (order_id, order_item_id, product_id, category, profile_id, gauge_id, color_id, supplier_id, work_center_id, department,
        revenue, est_cost, material, labor, machine, overhead, other, cost, scrap_cost, remake_cost, hours, missing)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
    [orderId, l.order_item_id, row.product_id, row.category, row.profile_id, row.gauge_id, row.color_id, row.supplier_id, wc.work_center_id || null, wc.department || null,
      r2(l.revenue + orderRev * f), estCost === null ? null : r2(estCost), l.material, l.labor, l.machine, l.overhead, r2(orderCost * f), r2(lineCost(l) + orderCost * f),
      l.scrap_cost, r2(a.costs.rework * f), l.hours, !a.complete]);
  }
  await db.query(`INSERT INTO profit_cache (order_id, computed_at, stage, data) VALUES ($1, now(), $2, $3)
    ON CONFLICT (order_id) DO UPDATE SET computed_at = now(), stage = EXCLUDED.stage, data = EXCLUDED.data`,
  // Profit only counts where the costs are complete (finding 2): an incomplete job's profit is
  // left out of totals (gp, margin, costed_revenue null) instead of counting missing costs as $0.
  // gp_known = sales less the costs that ARE known; a negative one is a loss whatever is missing.
  [orderId, a.stage, { revenue: a.revenue.net, total: a.total, gp: a.complete ? a.gross_profit : null, margin: a.complete ? a.margin_pct : null,
    costed_revenue: a.complete ? a.revenue.net : null, gp_known: a.gross_profit,
    est_total: p.estimate.total, est_gp: p.estimate.complete ? p.estimate.gross_profit : null, est_costed_revenue: p.estimate.complete ? p.estimate.revenue.net : null,
    est_complete: p.estimate.complete, v: CACHE_VERSION,
    est_revenue: p.estimate.revenue.net, scrap: a.scrap ? a.scrap.cost : 0, rework: a.costs.rework, hours: a.hours, material: a.costs.material,
    alerts: p.alerts, complete: a.complete, provisional: Boolean(a.provisional) }]);
  return p;
}

// ---- remakes --------------------------------------------------------------------------------
async function openNcr(db, { orderId, orderItemId = null, workOrderId = null, cause, department = null, description, remake = true, pieces = null, billable = false, who }) {
  if (!String(description || '').trim()) throw new CostError('Say what went wrong.');
  const { rows: [r] } = await db.query('SELECT code FROM scrap_reasons WHERE code = $1', [cause]);
  if (!r) throw new CostError('Pick the cause.');
  const { rows: [n] } = await db.query('SELECT COALESCE(max(ncr_no), 0) + 1 AS n FROM nonconformances WHERE order_id = $1', [orderId]);
  const { rows: [x] } = await db.query(`INSERT INTO nonconformances (ncr_no, order_id, order_item_id, work_order_id, cause_code, department, description, remake, pieces, billable, opened_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
  [n.n, orderId, orderItemId, workOrderId, cause, department, String(description).trim(), remake, pieces, billable, who]);
  await db.query('INSERT INTO ncr_events (ncr_id, action, detail, performed_by) VALUES ($1, \'opened\', $2, $3)', [x.ncr_id, x.description, who]);
  return x;
}

async function ncrCost(db, ncrId) {
  const t = await rateTables(db);
  const { rows: runs } = await db.query('SELECT COALESCE(sum(lf_used * unit_cost), 0) AS m, bool_or(unit_cost IS NULL) AS gap FROM production_runs WHERE ncr_id = $1', [ncrId]);
  const { rows: hand } = await db.query('SELECT * FROM order_labor WHERE ncr_id = $1', [ncrId]);
  const { rows: [oc] } = await db.query("SELECT COALESCE(sum(amount), 0) AS a FROM order_costs WHERE ncr_id = $1 AND kind <> 'supplier_credit'", [ncrId]);
  let labor = 0; let gap = Boolean(runs[0].gap);
  for (const h of hand) { const lr = laborRate(t, { person: h.person, on: h.worked_on }); if (!lr) gap = true; else labor += (Number(h.minutes) / 60) * lr.per_hour; }
  return { material: r2(runs[0].m), labor: r2(labor), other: r2(oc.a), minutes: sum(hand, (h) => h.minutes), total: r2(Number(runs[0].m) + labor + Number(oc.a)), missing: gap };
}

async function ncrStep(db, ncrId, step, { who, responsibility = null, resolution = null, note = null }) {
  const { rows: [x] } = await db.query('SELECT * FROM nonconformances WHERE ncr_id = $1 FOR UPDATE', [ncrId]);
  if (!x) throw new CostError('Not found.');
  if (step === 'approve') {
    if (x.status !== 'open') throw new CostError('It isn\'t waiting for review.');
    await db.query("UPDATE nonconformances SET status = 'approved', approved_by = $2, approved_at = now(), responsibility = $3 WHERE ncr_id = $1",
      [ncrId, who, String(responsibility || '').trim() || null]);
  } else if (step === 'reject') {
    if (!['open', 'approved'].includes(x.status)) throw new CostError('It\'s closed.');
    if (!String(note || '').trim()) throw new CostError('Say why.');
    await db.query("UPDATE nonconformances SET status = 'rejected', resolution = $2, resolved_by = $3, resolved_at = now() WHERE ncr_id = $1", [ncrId, note.trim(), who]);
  } else if (step === 'resolve') {
    if (x.status !== 'approved') throw new CostError('A manager reviews it first.');
    if (!String(resolution || '').trim()) throw new CostError('Say how it was resolved.');
    await db.query("UPDATE nonconformances SET status = 'resolved', resolution = $2, resolved_by = $3, resolved_at = now() WHERE ncr_id = $1", [ncrId, resolution.trim(), who]);
  } else throw new CostError('Unknown step.');
  await db.query('INSERT INTO ncr_events (ncr_id, action, detail, performed_by) VALUES ($1, $2, $3, $4)', [ncrId, step, responsibility || resolution || note || null, who]);
}

module.exports = {
  CostError, settings, rateTables, laborRate, machineRate, machineParts, revenue, estimate, actual, snapshot, original, finalize, reopen, profit, refresh,
  openNcr, ncrCost, ncrStep, merge, intersect, peopleOn, VAR_KEYS, alertsFor, CACHE_VERSION,
};
