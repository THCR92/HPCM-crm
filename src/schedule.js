// Production capacity and scheduling (Tyler 2026-12-23, Priority 7).
//
// Work orders get a time estimate from their work center's speeds, then go on the calendar as
// blocks inside the center's working hours (or the shop's), skipping holidays, maintenance and
// breakdowns, and never on top of another job on the same physical machine (centers that share a
// machine group, like the SSQ2 at the shop and in the trailer, are one machine).
//
// A block is tentative while something isn't ready (material, payment, a change order, drawings)
// and firm once everything is. Starting a work order is the release to production: it goes
// through the same checks (releaseChecks) wherever it's started from.
//
// Earliest completion works the same placement out without saving anything (quotes never hold
// time). Requested (need by), estimated, promised and actual dates are kept apart; the promised
// date only changes when a person changes it.
const D = require('./denver');

class ScheduleError extends Error {}

const DAY = 86400000;
const r1 = (n) => Math.round(Number(n) * 10) / 10;
const nn = (v) => (v === null || v === undefined ? null : Number(v));
const minutesBetween = (a, b) => (new Date(b) - new Date(a)) / 60000;

async function setting(db, key, dflt = '') {
  const { rows: [s] } = await db.query('SELECT value FROM app_settings WHERE key = $1', [key]);
  return s ? s.value : dflt;
}

// ---- the machine's time --------------------------------------------------------------------
async function groupOf(db, centerId, { lock = false } = {}) {
  const { rows } = await db.query(`SELECT * FROM work_centers WHERE machine_group = (SELECT machine_group FROM work_centers WHERE work_center_id = $1)
    ORDER BY work_center_id ${lock ? 'FOR UPDATE' : ''}`, [centerId]);
  if (!rows.length) throw new ScheduleError('That work center isn\'t set up.');
  return rows;
}

async function hoursFor(db, centerId) {
  const { rows: own } = await db.query('SELECT weekday, starts, ends FROM work_hours WHERE work_center_id = $1 ORDER BY weekday, starts', [centerId]);
  const rows = own.length ? own : (await db.query('SELECT weekday, starts, ends FROM work_hours WHERE work_center_id IS NULL ORDER BY weekday, starts')).rows;
  const by = new Map();
  for (const h of rows) {
    if (!by.has(h.weekday)) by.set(h.weekday, []);
    by.get(h.weekday).push({ starts: String(h.starts).slice(0, 5), ends: String(h.ends).slice(0, 5) });
  }
  return { by, own: own.length > 0 };
}

async function holidaySet(db, from, to) {
  const { rows } = await db.query('SELECT day FROM shop_holidays WHERE day BETWEEN $1 AND $2', [from, to]);
  return new Set(rows.map((r) => (r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day).slice(0, 10))));
}

async function downtimeFor(db, centerIds, from, to) {
  const { rows } = await db.query(`SELECT * FROM work_center_downtime WHERE work_center_id = ANY($1)
    AND starts_at < $3 AND COALESCE(ends_at, 'infinity') > $2 ORDER BY starts_at`, [centerIds, from, to]);
  return rows.map((d) => ({ start: new Date(d.starts_at), end: d.ends_at ? new Date(d.ends_at) : new Date(8.64e15), d }));
}

// Working windows for a center from `from` for `days` shop days, less holidays and downtime.
async function windows(db, centerId, from, days = 60) {
  const ids = (await groupOf(db, centerId)).map((c) => c.work_center_id);
  const { by } = await hoursFor(db, centerId);
  const first = D.local(from).date;
  const last = D.addDays(first, days);
  const hol = await holidaySet(db, first, last);
  const down = await downtimeFor(db, ids, D.at(first), D.at(last));
  const out = [];
  for (let day = first; day <= last; day = D.addDays(day, 1)) {
    if (hol.has(day)) continue;
    for (const h of by.get(D.weekday(day)) || []) {
      let segs = [{ start: D.at(day, h.starts), end: D.at(day, h.ends) }];
      for (const x of down) {
        segs = segs.flatMap((s) => (x.end <= s.start || x.start >= s.end ? [s]
          : [...(x.start > s.start ? [{ start: s.start, end: x.start }] : []), ...(x.end < s.end ? [{ start: x.end, end: s.end }] : [])]));
      }
      for (const s of segs) if (s.end > from) out.push({ start: s.start < from ? new Date(from) : s.start, end: s.end });
    }
  }
  return out;
}

async function busyFor(db, centerId, from, to, exceptWorkOrders = []) {
  const ids = (await groupOf(db, centerId)).map((c) => c.work_center_id);
  const { rows } = await db.query(`SELECT b.*, w.seq, o.order_number FROM schedule_blocks b JOIN work_orders w USING (work_order_id) JOIN orders o USING (order_id)
    WHERE b.work_center_id = ANY($1) AND b.ends_at > $2 AND b.starts_at < $3 AND NOT (b.work_order_id = ANY($4)) ORDER BY b.starts_at`,
  [ids, from, to, exceptWorkOrders]);
  return rows.map((b) => ({ start: new Date(b.starts_at), end: new Date(b.ends_at), b }));
}

// Fill `minutes` of working time from `start`, going around other jobs (first free time).
// skipBusy false: it has to start right then and run without another job in the way.
function fit(wins, busy, start, minutes, { skipBusy = true } = {}) {
  const t0 = new Date(start);
  const b = busy.slice().sort((x, y) => x.start - y.start);
  let left = minutes;
  const segs = [];
  for (const w of wins) {
    if (left <= 0.01) break;
    const s0 = w.start > t0 ? w.start : t0;
    if (s0 >= w.end) continue;
    let pieces = [{ start: s0, end: w.end }];
    for (const x of b) {
      pieces = pieces.flatMap((p) => (x.end <= p.start || x.start >= p.end ? [p]
        : [...(x.start > p.start ? [{ start: p.start, end: x.start }] : []), ...(x.end < p.end ? [{ start: x.end, end: p.end }] : [])]));
    }
    for (const p of pieces) {
      if (left <= 0.01) break;
      const take = Math.min(left, minutesBetween(p.start, p.end));
      if (take <= 0.01) continue;
      const e = new Date(p.start.getTime() + take * 60000);
      const prev = segs[segs.length - 1];
      if (prev && prev.end.getTime() === p.start.getTime()) prev.end = e; else segs.push({ start: p.start, end: e });
      left -= take;
    }
  }
  if (left > 0.01) return { short: left, segs };
  if (!skipBusy) {
    const first = segs[0].start;
    const last = segs[segs.length - 1].end;
    const hit = b.find((x) => x.end > t0 && x.start < last && (x.start <= first || x.start < last));
    if (hit && (hit.start < last && hit.end > t0)) return { conflict: hit };
  }
  return { segs };
}

// ---- estimates -------------------------------------------------------------------------------
const CENTER_FIELDS = [
  ['setup_min', 'setup'], ['tooling_change_min', 'tooling change'], ['coil_change_min', 'coil change'], ['color_change_min', 'color change'],
  ['cleanup_min', 'cleanup'], ['handling_min_per_line', 'handling a line'], ['qc_min', 'QC'], ['pack_min', 'packing'],
  ['downtime_pct', 'expected downtime %'], ['efficiency_pct', 'efficiency %'],
];

// Lines of a work order (or, for a quote, the lines that would go to a center) with what the
// estimate needs: footage, pieces, bends, coil.
async function estimateLines(db, { workOrderId = null, orderId = null, centerId = null }) {
  const { rows } = await db.query(`
    SELECT oi.order_item_id, oi.line_no, oi.pieces, COALESCE(oi.length_in, oi.per_length_in, p.standard_length_in) AS length_in, oi.color_id,
      p.product_id, p.category, p.profile_id, p.name AS product_name, p.gauge_id, tt.bend_count,
      COALESCE(p.coil_width_in, pp.coil_width_in) AS coil_width
    FROM order_items oi JOIN products p USING (product_id) LEFT JOIN panel_profiles pp ON pp.profile_id = p.profile_id
      LEFT JOIN trim_types tt ON tt.trim_type_id = p.trim_type_id
    WHERE ${workOrderId ? 'oi.order_item_id IN (SELECT order_item_id FROM work_order_lines WHERE work_order_id = $1)' : 'oi.order_id = $1'}
    ORDER BY oi.line_no`, [workOrderId || orderId]);
  const needs = new Map();
  const oid = orderId || (rows.length ? (await db.query('SELECT order_id FROM order_items WHERE order_item_id = $1', [rows[0].order_item_id])).rows[0].order_id : null);
  if (oid) for (const n of await require('./reservations').lineNeeds(db, oid)) needs.set(n.order_item_id, n);
  let use = rows;
  if (!workOrderId && centerId) {
    const centerOf = await require('./work-orders').routes(db);
    use = rows.filter((l) => centerOf(l) === centerId);
  }
  return use.map((l) => {
    const n = needs.get(Number(l.order_item_id));
    const lf = l.length_in ? (Number(l.pieces) * Number(l.length_in)) / 12 : 0;
    return { ...l, pieces: Number(l.pieces), lf: r1(lf), coil_lf: n ? n.base_lf : 0, coil_key: n && n.tracked ? `${n.color_id}|${n.gauge_id}|${n.width_in}` : null,
      width_in: n ? n.width_in : nn(l.coil_width), gauge_id: n ? n.gauge_id : l.gauge_id, bends: nn(l.bend_count) };
  });
}

function speedFor(speeds, l) {
  return speeds.find((s) => s.product_id === l.product_id)
    || speeds.find((s) => !s.product_id && s.profile_id && s.profile_id === l.profile_id)
    || speeds.find((s) => !s.product_id && !s.profile_id && s.category && s.category === l.category)
    || speeds.find((s) => !s.product_id && !s.profile_id && !s.category) || null;
}

// Minutes for a set of lines on a center. Returns null minutes when any line has no speed.
function estimateFor(center, speeds, lines) {
  const parts = [];
  const missing = [];
  const unset = CENTER_FIELDS.filter(([k]) => center[k] === null || center[k] === undefined).map(([, label]) => label);
  let run = 0;
  for (const l of lines) {
    const s = speedFor(speeds, l);
    const feet = center.uses_coil ? (l.lf || l.coil_lf) : 0;
    let m = 0;
    let known = false;
    if (s) {
      if (feet > 0 && s.ft_per_min) { m += feet / Number(s.ft_per_min); known = true; }
      if (s.sec_per_piece !== null) { m += (l.pieces * Number(s.sec_per_piece)) / 60; known = true; }
      if (s.sec_per_bend !== null) {
        if (l.bends) m += (l.pieces * l.bends * Number(s.sec_per_bend)) / 60;
        else if (['trim', 'custom_trim'].includes(l.category)) missing.push({ line_no: l.line_no, why: 'bend count not known' });
      }
      if (s.min_per_line !== null) { m += Number(s.min_per_line); known = true; }
      if (feet > 0 && !s.ft_per_min && s.sec_per_piece === null && s.min_per_line === null) known = false;
    }
    if (!known) missing.push({ line_no: l.line_no, why: `no speed set for ${l.product_name}` });
    parts.push({ line_no: l.line_no, minutes: r1(m), feet: r1(feet), pieces: l.pieces, speed_id: s ? s.speed_id : null });
    run += m;
  }
  const count = (key) => new Set(lines.map(key).filter(Boolean)).size;
  const coils = count((l) => l.coil_key);
  const colors = count((l) => l.color_id);
  const tools = count((l) => l.profile_id || l.product_id);
  const v = (k) => Number(center[k] || 0);
  const fixed = {
    setup: v('setup_min'), coil_changes: Math.max(0, coils - 1) * v('coil_change_min'), color_changes: Math.max(0, colors - 1) * v('color_change_min'),
    tooling_changes: Math.max(0, tools - 1) * v('tooling_change_min'), handling: lines.length * v('handling_min_per_line'),
    qc: v('qc_min'), packing: v('pack_min'), cleanup: v('cleanup_min'),
  };
  const base = run + Object.values(fixed).reduce((a, b) => a + b, 0);
  const withDown = base * (1 + v('downtime_pct') / 100);
  const eff = center.efficiency_pct ? Number(center.efficiency_pct) / 100 : 1;
  const total = withDown / eff;
  return {
    minutes: missing.length || !lines.length ? null : r1(total), run: r1(run), fixed, parts, missing, unset,
    counts: { coils, colors, tools, lines: lines.length }, downtime_pct: v('downtime_pct'), efficiency_pct: center.efficiency_pct ? Number(center.efficiency_pct) : 100,
  };
}

async function estimate(db, workOrderId, { save = true } = {}) {
  const { rows: [w] } = await db.query('SELECT * FROM work_orders WHERE work_order_id = $1', [workOrderId]);
  if (!w) throw new ScheduleError('Work order not found.');
  const { rows: [center] } = await db.query('SELECT * FROM work_centers WHERE work_center_id = $1', [w.work_center_id]);
  const { rows: speeds } = await db.query('SELECT * FROM work_center_speeds WHERE work_center_id = $1', [w.work_center_id]);
  const e = estimateFor(center, speeds, await estimateLines(db, { workOrderId }));
  if (save) {
    await db.query('UPDATE work_orders SET est_minutes = $2, est_detail = $3, est_at = now() WHERE work_order_id = $1', [workOrderId, e.minutes, e]);
  }
  return e;
}
const duration = (w) => (w.manual_minutes !== null && w.manual_minutes !== undefined ? Number(w.manual_minutes) : w.est_minutes !== null && w.est_minutes !== undefined ? Number(w.est_minutes) : null);

// ---- what has to be ready (the release checks) ------------------------------------------------
// Everything that stands between a work order and the shop starting it: blocking ones stop it
// starting (and keep its schedule tentative); the rest are shown.
async function releaseChecks(db, workOrderId) {
  const WorkOrders = require('./work-orders');
  const Controls = require('./controls');
  const w = await WorkOrders.load(db, workOrderId);
  const out = [];
  const add = (kind, label, blocking = true, extra = {}) => out.push({ kind, label, blocking, ...extra });
  if (!['confirmed', 'in_production', 'ready'].includes(w.order_status)) add('order', w.order_status === 'quote' ? 'Still a quote' : `Order is ${w.order_status}`);
  const { rows: [co] } = await db.query("SELECT co_no FROM change_orders WHERE order_id = $1 AND status = 'open' LIMIT 1", [w.order_id]);
  if (co) add('change_order', `Change order CO-${co.co_no} waiting for approval`);
  if (w.status === 'on_hold') add('hold', `On hold: ${w.hold_reason}`);
  const found = await Controls.problems(db, w.order_id, 'produce');
  const ok = await Controls.approvedKinds(db, w.order_id);
  for (const p of found.filter((x) => !ok.has(x.kind))) add(p.kind === 'deposit' ? 'payment' : 'credit', p.message);
  const missing = await WorkOrders.missingSpecs(db, workOrderId);
  if (missing.length) add('drawings', `Line ${missing.map((m) => m.line_no).join(', ')} needs its drawing or size`);
  const blockShort = (await setting(db, 'schedule_block_short_material')) === 'on';
  const { rows: [m] } = await db.query(`SELECT COALESCE(sum(n.short_lf), 0) AS short, COALESCE(sum(n.incoming_lf), 0) AS incoming,
      (SELECT max(i.expected_on) FROM coil_reservations r JOIN coil_incoming i USING (incoming_id)
        WHERE r.status = 'active' AND r.order_item_id IN (SELECT order_item_id FROM work_order_lines WHERE work_order_id = $1)) AS expected
    FROM coil_line_needs n WHERE n.order_item_id IN (SELECT order_item_id FROM work_order_lines WHERE work_order_id = $1)`, [workOrderId]);
  const exp = m.expected ? (m.expected instanceof Date ? m.expected.toISOString().slice(0, 10) : String(m.expected).slice(0, 10)) : null;
  if (Number(m.incoming) > 0) add('material', `Waiting for coil on the way (${r1(m.incoming)} LF${exp ? `, expected ${exp}` : ''})`, blockShort, { material_on: exp });
  if (Number(m.short) > 0) add('material', `Short ${r1(m.short)} LF of coil, none on order`, blockShort);
  const { rows: [down] } = await db.query(`SELECT d.reason FROM work_center_downtime d JOIN work_centers c USING (work_center_id)
    WHERE c.machine_group = (SELECT machine_group FROM work_centers WHERE work_center_id = $1) AND d.starts_at <= now() AND COALESCE(d.ends_at, 'infinity') > now()
    LIMIT 1`, [w.work_center_id]);
  if (down) add('machine', `Machine down: ${down.reason}`);
  if (duration(w) === null) add('estimate', 'No time estimate (speeds not set): type in how long it takes', false);
  if (w.status === 'qc') add('qc', 'Waiting for QC', false);
  return out;
}

async function assertReleasable(db, workOrderId) {
  const stops = (await releaseChecks(db, workOrderId)).filter((x) => x.blocking && x.kind !== 'hold');
  if (stops.length) throw new ScheduleError(`It can't start yet: ${stops.map((x) => x.label).join('; ')}.`);
}

// ---- putting work on the calendar ------------------------------------------------------------
// Fit warnings: the work center's limits against the lines (gauges, widths, lengths).
async function fitWarnings(db, centerId, workOrderId) {
  const { rows: [c] } = await db.query('SELECT * FROM work_centers WHERE work_center_id = $1', [centerId]);
  const lines = await estimateLines(db, { workOrderId });
  const out = [];
  for (const l of lines) {
    if (c.gauge_ids && c.gauge_ids.length && l.gauge_id && !c.gauge_ids.includes(l.gauge_id)) out.push(`Line ${l.line_no}: ${c.name} isn't set up for that gauge.`);
    if (l.width_in && c.min_width_in && l.width_in < Number(c.min_width_in)) out.push(`Line ${l.line_no}: coil narrower than ${c.name} takes.`);
    if (l.width_in && c.max_width_in && l.width_in > Number(c.max_width_in)) out.push(`Line ${l.line_no}: coil wider than ${c.name} takes.`);
    if (l.length_in && c.min_length_in && Number(l.length_in) < Number(c.min_length_in)) out.push(`Line ${l.line_no}: shorter than ${c.name}'s shortest length.`);
    if (l.length_in && c.max_length_in && Number(l.length_in) > Number(c.max_length_in)) out.push(`Line ${l.line_no}: longer than ${c.name}'s longest length.`);
  }
  return out;
}

async function lockWo(db, workOrderId, version) {
  const { rows: [w] } = await db.query(`SELECT w.*, o.order_number, o.status::text AS order_status FROM work_orders w JOIN orders o USING (order_id)
    WHERE w.work_order_id = $1 FOR UPDATE OF w`, [workOrderId]);
  if (!w) throw new ScheduleError('Work order not found.');
  if (version !== undefined && version !== null && version !== '' && Number(version) !== w.schedule_version) {
    throw new ScheduleError('Someone else changed this work order\'s schedule just now. Look again and try once more.');
  }
  return w;
}

async function event(db, workOrderId, action, detail, who) {
  await require('./work-orders').event(db, workOrderId, action, detail, who);
}

// Schedule a work order. mode 'at': start at that time (another job in the way is a conflict);
// mode 'first': the first free time from then on. canFirm: the person may make it firm and move
// firm work.
async function schedule(db, workOrderId, { centerId = null, date = null, time = null, mode = 'first', firm = false, operator = null, version, who, canFirm = false, now = new Date() }) {
  const w = await lockWo(db, workOrderId, version);
  if (!['planned', 'in_progress', 'on_hold'].includes(w.status)) throw new ScheduleError(`It's ${w.status.replace('_', ' ')}, so it can't be scheduled.`);
  const target = Number(centerId) || w.work_center_id;
  const group = await groupOf(db, target, { lock: true });   // one machine: one change at a time
  if (target !== w.work_center_id && !group.some((g) => g.work_center_id === w.work_center_id)) {
    throw new ScheduleError('That\'s a different machine. Move the lines to that work center from the work order first.');
  }
  const { rows: old } = await db.query('SELECT * FROM schedule_blocks WHERE work_order_id = $1', [workOrderId]);
  if (old.some((b) => b.firm) && !canFirm) throw new ScheduleError('It\'s firm on the schedule: only a manager can move it.');
  if (!w.est_at && w.manual_minutes === null) w.est_minutes = (await estimate(db, workOrderId)).minutes;
  const minutes = duration(w);
  if (minutes === null) throw new ScheduleError('There\'s no time estimate (speeds not set). Type in how long it takes first.');
  // Time already worked counts: only what's left goes on the calendar.
  const { rows: [done] } = await db.query(`SELECT COALESCE(sum(extract(epoch FROM (COALESCE(ended_at, now()) - started_at)) / 60), 0) AS m
    FROM work_order_time WHERE work_order_id = $1 AND kind = 'run'`, [workOrderId]);
  const left = Math.max(15, minutes - Number(done.m));
  const startAt = date ? D.at(date, time || '00:00') : now;
  const from = startAt < now ? now : startAt;
  const wins = await windows(db, target, from, 120);
  const busy = await busyFor(db, target, from, new Date(from.getTime() + 130 * DAY), [workOrderId]);
  const r = fit(wins, busy, from, left, { skipBusy: mode !== 'at' || !time });
  if (r.conflict) throw new ScheduleError(`${r.conflict.b.order_number}-W${r.conflict.b.seq} is on the machine then. Pick another time, or use the first free time.`);
  if (r.short) throw new ScheduleError('There isn\'t enough working time in the next four months. Check the hours and holidays.');
  let makeFirm = Boolean(firm);
  const checks = await releaseChecks(db, workOrderId);
  const stops = checks.filter((x) => x.blocking);
  if (makeFirm && !canFirm) throw new ScheduleError('Only a manager can make it firm.');
  if (makeFirm && stops.length) makeFirm = false;
  await db.query('DELETE FROM schedule_blocks WHERE work_order_id = $1', [workOrderId]);
  for (const s of r.segs) {
    await db.query(`INSERT INTO schedule_blocks (work_order_id, work_center_id, starts_at, ends_at, firm, operator, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`, [workOrderId, target, s.start, s.end, makeFirm, operator || w.operator || null, who]);
  }
  await db.query(`UPDATE work_orders SET schedule_version = schedule_version + 1, planned_start = $2, planned_finish = $3,
    operator = COALESCE($4, operator) WHERE work_order_id = $1`,
  [workOrderId, D.local(r.segs[0].start).date, D.local(r.segs[r.segs.length - 1].end).date, operator || null]);
  const where = `${D.local(r.segs[0].start).date} ${D.local(r.segs[0].start).time} to ${D.local(r.segs[r.segs.length - 1].end).date} ${D.local(r.segs[r.segs.length - 1].end).time}`;
  await event(db, workOrderId, 'scheduled', `${makeFirm ? 'Firm' : 'Tentative'}: ${where}${firm && !makeFirm ? ` (kept tentative: ${stops.map((x) => x.label).join('; ')})` : ''}`, who);
  return { segs: r.segs, firm: makeFirm, stops, warnings: await fitWarnings(db, target, workOrderId) };
}

async function unschedule(db, workOrderId, { who, version, canFirm = false, why = null }) {
  await lockWo(db, workOrderId, version);
  const { rows: old } = await db.query('SELECT * FROM schedule_blocks WHERE work_order_id = $1', [workOrderId]);
  if (!old.length) return;
  if (old.some((b) => b.firm) && !canFirm) throw new ScheduleError('It\'s firm on the schedule: only a manager can take it off.');
  await db.query('DELETE FROM schedule_blocks WHERE work_order_id = $1', [workOrderId]);
  await db.query('UPDATE work_orders SET schedule_version = schedule_version + 1, planned_start = NULL, planned_finish = NULL WHERE work_order_id = $1', [workOrderId]);
  await event(db, workOrderId, 'unscheduled', why, who);
}

async function makeFirm(db, workOrderId, { who, version }) {
  await lockWo(db, workOrderId, version);
  const stops = (await releaseChecks(db, workOrderId)).filter((x) => x.blocking);
  if (stops.length) throw new ScheduleError(`It stays tentative until: ${stops.map((x) => x.label).join('; ')}.`);
  const { rowCount } = await db.query('UPDATE schedule_blocks SET firm = true WHERE work_order_id = $1', [workOrderId]);
  if (!rowCount) throw new ScheduleError('It isn\'t on the schedule.');
  await db.query('UPDATE work_orders SET schedule_version = schedule_version + 1 WHERE work_order_id = $1', [workOrderId]);
  await event(db, workOrderId, 'firm', null, who);
}

// When a work order closes or its order is cancelled: what's still ahead comes off the calendar.
async function clearFuture(db, workOrderId, who, why) {
  const { rowCount } = await db.query('DELETE FROM schedule_blocks WHERE work_order_id = $1 AND starts_at >= now()', [workOrderId]);
  await db.query('UPDATE schedule_blocks SET ends_at = GREATEST(starts_at + interval \'1 minute\', now()) WHERE work_order_id = $1 AND ends_at > now()', [workOrderId]);
  if (rowCount) await event(db, workOrderId, 'unscheduled', why, who);
}

// ---- time at the machine ---------------------------------------------------------------------
async function openTime(db, workOrderId) {
  const { rows: [t] } = await db.query('SELECT * FROM work_order_time WHERE work_order_id = $1 AND ended_at IS NULL FOR UPDATE', [workOrderId]);
  return t || null;
}
async function closeTime(db, workOrderId, at = new Date()) {
  await db.query('UPDATE work_order_time SET ended_at = GREATEST(started_at, $2) WHERE work_order_id = $1 AND ended_at IS NULL', [workOrderId, at]);
}
async function newTime(db, workOrderId, kind, operator, { reason = null, note = null } = {}) {
  await closeTime(db, workOrderId);
  await db.query('INSERT INTO work_order_time (work_order_id, kind, operator, reason_code, note) VALUES ($1, $2, $3, $4, $5)',
    [workOrderId, kind, operator || null, reason, note]);
}
async function workedMinutes(db, workOrderId) {
  const { rows: [m] } = await db.query(`SELECT COALESCE(sum(extract(epoch FROM (COALESCE(ended_at, now()) - started_at)) / 60) FILTER (WHERE kind = 'run'), 0) AS run,
      COALESCE(sum(extract(epoch FROM (COALESCE(ended_at, now()) - started_at)) / 60) FILTER (WHERE kind = 'down'), 0) AS down,
      COALESCE(sum(extract(epoch FROM (COALESCE(ended_at, now()) - started_at)) / 60) FILTER (WHERE kind = 'paused'), 0) AS paused
    FROM work_order_time WHERE work_order_id = $1`, [workOrderId]);
  return { run: r1(m.run), down: r1(m.down), paused: r1(m.paused) };
}

// Start / pause / resume / down / operator change / finish, from the work order or the shop.
async function clock(db, workOrderId, action, { who, operator = null, reason = null, note = null }) {
  const WorkOrders = require('./work-orders');
  const w = await WorkOrders.load(db, workOrderId, true);
  const open = await openTime(db, workOrderId);
  const op = operator || (open && open.operator) || w.operator || who;
  if (action === 'start') {
    if (w.status === 'planned') return WorkOrders.start(db, workOrderId, who, { operator: op });
    if (w.status !== 'in_progress') throw new ScheduleError(`It's ${WorkOrders.STATUS_LABEL[w.status].toLowerCase()}.`);
    if (open && open.kind === 'run') throw new ScheduleError('It\'s already running.');
    await newTime(db, workOrderId, 'run', op);
    await event(db, workOrderId, 'resumed', null, who);
  } else if (action === 'pause') {
    if (!open || open.kind !== 'run') throw new ScheduleError('It isn\'t running.');
    await newTime(db, workOrderId, 'paused', op, { note });
    await event(db, workOrderId, 'paused', note, who);
  } else if (action === 'down') {
    const { rows: [r] } = await db.query('SELECT label FROM downtime_reasons WHERE code = $1', [reason]);
    if (!r) throw new ScheduleError('Pick why it\'s down.');
    if (w.status !== 'in_progress') throw new ScheduleError('Only a job that\'s running can be down.');
    await newTime(db, workOrderId, 'down', op, { reason, note });
    await event(db, workOrderId, 'down', `${r.label}${note ? `: ${note}` : ''}`, who);
  } else if (action === 'operator') {
    const name = String(operator || '').trim();
    if (!name) throw new ScheduleError('Enter who\'s running it now.');
    await db.query('UPDATE work_orders SET operator = $2 WHERE work_order_id = $1', [workOrderId, name]);
    if (open) await newTime(db, workOrderId, open.kind, name, { reason: open.reason_code, note: open.note });
    await event(db, workOrderId, 'operator', `Now ${name}`, who);
  } else if (action === 'helper_on') {
    const name = String(operator || '').trim();
    if (!name) throw new ScheduleError('Enter who\'s helping.');
    const { rows: [on] } = await db.query('SELECT 1 FROM work_order_crew WHERE work_order_id = $1 AND lower(person) = lower($2) AND left_at IS NULL', [workOrderId, name]);
    if (on) throw new ScheduleError(`${name} is already on it.`);
    await db.query('INSERT INTO work_order_crew (work_order_id, person, added_by) VALUES ($1, $2, $3)', [workOrderId, name, who]);
    await event(db, workOrderId, 'crew', `${name} joined`, who);
  } else if (action === 'helper_off') {
    const name = String(operator || '').trim();
    const { rowCount } = await db.query('UPDATE work_order_crew SET left_at = now() WHERE work_order_id = $1 AND lower(person) = lower($2) AND left_at IS NULL', [workOrderId, name]);
    if (!rowCount) throw new ScheduleError(`${name || 'They'} isn't on it.`);
    await event(db, workOrderId, 'crew', `${name} left`, who);
  } else if (action === 'finish') {
    return WorkOrders.finish(db, workOrderId, who, note);
  } else {
    throw new ScheduleError('Unknown action.');
  }
  return null;
}

// Called by WorkOrders when it starts, holds, finishes or closes.
async function onStart(db, workOrderId, operator) { await newTime(db, workOrderId, 'run', operator); }
async function onStop(db, workOrderId) {
  await closeTime(db, workOrderId);
  const { rows: [w] } = await db.query('SELECT status FROM work_orders WHERE work_order_id = $1', [workOrderId]);
  if (w && !['in_progress', 'on_hold'].includes(w.status)) await db.query('UPDATE work_order_crew SET left_at = now() WHERE work_order_id = $1 AND left_at IS NULL', [workOrderId]);
  const m = await workedMinutes(db, workOrderId);
  await db.query('UPDATE work_orders SET actual_minutes = $2 WHERE work_order_id = $1', [workOrderId, m.run || null]);
}

// ---- earliest completion ---------------------------------------------------------------------
// When the order could be finished: each work center's work goes in the first free time after
// its material is here, then QC/packing (in the estimate) and the buffer days. Nothing is saved
// on the calendar. Already scheduled work counts where it is.
async function materialDate(db, orderId, centerLines, todayStr) {
  let latest = todayStr;
  const notes = [];
  const { rows: needs } = await db.query('SELECT * FROM coil_line_needs WHERE order_id = $1', [orderId]);
  const byItem = new Map(needs.map((n) => [Number(n.order_item_id), n]));
  for (const l of centerLines) {
    if (!l.coil_key) continue;
    const n = byItem.get(Number(l.order_item_id));
    if (n && Number(n.short_lf) === 0 && Number(n.incoming_lf) === 0) continue;        // reserved on coil here
    if (n && Number(n.incoming_lf) > 0) {
      const { rows: [i] } = await db.query(`SELECT max(i.expected_on) AS d FROM coil_reservations r JOIN coil_incoming i USING (incoming_id)
        WHERE r.order_item_id = $1 AND r.status = 'active'`, [l.order_item_id]);
      const d = i && i.d ? (i.d instanceof Date ? i.d.toISOString().slice(0, 10) : String(i.d).slice(0, 10)) : null;
      if (d && d > latest) latest = d;
      notes.push(`Line ${l.line_no}: coil on the way${d ? `, expected ${d}` : ''}`);
      if (!n.short_lf || Number(n.short_lf) === 0) continue;
    }
    // Not reserved (a quote) or short: free coil here, then free coil on the way, then buying it.
    const [color, gauge, width] = l.coil_key.split('|').map(Number);
    const need = n ? Number(n.short_lf) : l.coil_lf;
    const { rows: [free] } = await db.query(`SELECT COALESCE(sum(a.available_lf), 0) AS lf FROM v_coil_availability a JOIN coils c USING (coil_id)
      WHERE c.color_id = $1 AND c.gauge_id = $2 AND abs(c.width_in - $3) <= 0.0625`, [color, gauge, width]);
    if (!n && Number(free.lf) >= need) continue;
    const { rows: [inc] } = await db.query(`SELECT min(i.expected_on) AS d FROM coil_incoming i WHERE i.status = 'open' AND i.color_id = $1 AND i.gauge_id = $2
      AND abs(i.width_in - $3) <= 0.0625 AND i.lf - COALESCE((SELECT sum(r.lf - r.consumed_lf) FROM coil_reservations r WHERE r.incoming_id = i.incoming_id AND r.status = 'active'), 0) >= $4`,
    [color, gauge, width, need]);
    if (inc && inc.d) {
      const d = inc.d instanceof Date ? inc.d.toISOString().slice(0, 10) : String(inc.d).slice(0, 10);
      if (d > latest) latest = d;
      notes.push(`Line ${l.line_no}: would use coil on the way, expected ${d}`);
      continue;
    }
    const { rows: [s] } = await db.query('SELECT COALESCE(s.lead_time_days, 14) AS lead, s.lead_time_days IS NULL AS guessed FROM colors c LEFT JOIN suppliers s USING (supplier_id) WHERE c.color_id = $1', [color]);
    const lead = s ? Number(s.lead) : 14;
    const d = D.addDays(todayStr, lead);
    if (d > latest) latest = d;
    notes.push(`Line ${l.line_no}: coil has to be ordered (${lead} days${s && s.guessed ? ', supplier lead time not set, 14 assumed' : ''})`);
  }
  return { date: latest, notes };
}

async function addWorkingDays(db, centerId, date, n) {
  if (!n) return date;
  const { by } = await hoursFor(db, centerId);
  const hol = await holidaySet(db, date, D.addDays(date, n * 3 + 30));
  let d = date;
  let left = n;
  while (left > 0) {
    d = D.addDays(d, 1);
    if (!hol.has(d) && (by.get(D.weekday(d)) || []).length) left -= 1;
  }
  return d;
}

async function earliest(db, orderId, { now = new Date(), save = false, who = null } = {}) {
  const { rows: [o] } = await db.query('SELECT order_id, status::text AS status, need_by, promised_on FROM orders WHERE order_id = $1', [orderId]);
  if (!o) throw new ScheduleError('Order not found.');
  const todayStr = D.local(now).date;
  const buffer = Number(await setting(db, 'schedule_buffer_days', '1')) || 0;
  const { rows: wos } = await db.query(`SELECT w.*, c.name AS center_name FROM work_orders w JOIN work_centers c USING (work_center_id)
    WHERE w.order_id = $1 AND w.status <> 'cancelled' ORDER BY w.seq`, [orderId]);
  const groups = [];
  if (wos.length) {
    for (const w of wos) groups.push({ centerId: w.work_center_id, name: w.center_name, wo: w, lines: await estimateLines(db, { workOrderId: w.work_order_id }) });
  } else {
    const centerOf = await require('./work-orders').routes(db);
    const lines = await estimateLines(db, { orderId });
    const { rows: centers } = await db.query('SELECT * FROM work_centers');
    const by = new Map();
    for (const l of lines) {
      const c = centerOf(l);
      if (!c) continue;
      if (!by.has(c)) by.set(c, []);
      by.get(c).push(l);
    }
    for (const [c, ls] of by) groups.push({ centerId: c, name: centers.find((x) => x.work_center_id === c).name, wo: null, lines: ls });
  }
  const parts = [];
  const unknown = [];
  let end = null;
  const simulated = new Map();   // this order's own work queued on one machine, one after another
  for (const g of groups) {
    const done = g.wo && ['qc', 'done'].includes(g.wo.status);
    if (done) { parts.push({ center: g.name, done: true }); continue; }
    const { rows: blocks } = g.wo ? await db.query('SELECT * FROM schedule_blocks WHERE work_order_id = $1 ORDER BY ends_at DESC', [g.wo.work_order_id]) : { rows: [] };
    if (blocks.length) {
      const e = new Date(blocks[0].ends_at);
      parts.push({ center: g.name, scheduled: true, end: e, firm: blocks.every((b) => b.firm) });
      if (!end || e > end) end = e;
      continue;
    }
    let minutes = g.wo ? duration(g.wo) : null;
    if (!g.wo || minutes === null) {
      const { rows: [center] } = await db.query('SELECT * FROM work_centers WHERE work_center_id = $1', [g.centerId]);
      const { rows: speeds } = await db.query('SELECT * FROM work_center_speeds WHERE work_center_id = $1', [g.centerId]);
      minutes = g.wo && g.wo.manual_minutes !== null ? Number(g.wo.manual_minutes) : estimateFor(center, speeds, g.lines).minutes;
    }
    if (minutes === null) { unknown.push(g.name); parts.push({ center: g.name, unknown: true }); continue; }
    const mat = await materialDate(db, orderId, g.lines, todayStr);
    const from = new Date(Math.max(now.getTime(), D.at(mat.date, '00:00').getTime()));
    const wins = await windows(db, g.centerId, from, 180);
    const group = (await groupOf(db, g.centerId))[0].machine_group;
    const busy = [...await busyFor(db, g.centerId, from, new Date(from.getTime() + 190 * DAY), g.wo ? [g.wo.work_order_id] : []), ...(simulated.get(group) || [])];
    const r = fit(wins, busy, from, minutes);
    if (r.short) { unknown.push(`${g.name} (no working time)`); continue; }
    const e = r.segs[r.segs.length - 1].end;
    simulated.set(group, [...(simulated.get(group) || []), ...r.segs.map((s) => ({ ...s, b: { order_number: 'this order', seq: '' } }))]);
    parts.push({ center: g.name, minutes, start: r.segs[0].start, end: e, material: mat });
    if (!end || e > end) end = e;
  }
  let date = null;
  if (end && !unknown.length) {
    date = await addWorkingDays(db, groups[0].centerId, D.local(end).date, buffer);
  }
  const need = o.need_by ? (o.need_by instanceof Date ? o.need_by.toISOString().slice(0, 10) : String(o.need_by).slice(0, 10)) : null;
  const result = {
    date, buffer, parts, unknown, requested: need,
    late: Boolean(date && need && date > need), promised: o.promised_on,
  };
  if (save) {
    await db.query('UPDATE orders SET est_complete_on = $2, est_complete_at = now(), est_complete_detail = $3 WHERE order_id = $1',
      [orderId, date, { ...result, parts: parts.map((p) => ({ ...p, start: p.start && p.start.toISOString(), end: p.end && p.end.toISOString() })), by: who }]);
  }
  return result;
}

// The date told to the customer: only a person sets it, and every change is logged.
async function promise(db, orderId, dateStr, note, who) {
  if (dateStr && !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) throw new ScheduleError('Pick a date.');
  const { rows: [o] } = await db.query('SELECT promised_on FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
  if (!o) throw new ScheduleError('Order not found.');
  const was = o.promised_on ? (o.promised_on instanceof Date ? o.promised_on.toISOString().slice(0, 10) : String(o.promised_on).slice(0, 10)) : null;
  if (was && dateStr !== was && !String(note || '').trim()) throw new ScheduleError('Say why the promised date is changing (it was told to the customer).');
  await db.query('UPDATE orders SET promised_on = $2, promised_by = $3, promised_at = now(), promised_note = $4 WHERE order_id = $1',
    [orderId, dateStr || null, who, String(note || '').trim() || null]);
  await db.query('INSERT INTO order_promise_log (order_id, was, now_on, note, changed_by) VALUES ($1, $2, $3, $4, $5)',
    [orderId, was, dateStr || null, String(note || '').trim() || null, who]);
}

// ---- sequencing suggestions -----------------------------------------------------------------
// Jobs not yet firm on the same machine that use the same coil (or profile), due within a week
// of each other: run them back to back. Suggestions only; a manager applies them.
async function suggestions(db, { days = 7 } = {}) {
  const { rows } = await db.query(`
    SELECT w.work_order_id, w.seq, w.work_center_id, w.priority, w.manual_minutes, w.est_minutes, w.schedule_version, o.order_id, o.order_number, o.need_by,
      COALESCE(o.promised_on, o.need_by) AS due, cu.display_name AS customer, c.name AS center_name, c.machine_group,
      (SELECT min(b.starts_at) FROM schedule_blocks b WHERE b.work_order_id = w.work_order_id) AS starts_at,
      (SELECT bool_or(b.firm) FROM schedule_blocks b WHERE b.work_order_id = w.work_order_id) AS firm,
      (SELECT string_agg(DISTINCT n.color_id || '|' || n.gauge_id || '|' || n.width_in, ',') FROM coil_line_needs n
        WHERE n.order_item_id IN (SELECT order_item_id FROM work_order_lines WHERE work_order_id = w.work_order_id)) AS coils,
      (SELECT string_agg(DISTINCT col.label || ' ' || g.gauge || ' ga', ', ') FROM coil_line_needs n JOIN v_colors col ON col.color_id = n.color_id JOIN gauges g ON g.gauge_id = n.gauge_id
        WHERE n.order_item_id IN (SELECT order_item_id FROM work_order_lines WHERE work_order_id = w.work_order_id)) AS coil_label
    FROM work_orders w JOIN orders o USING (order_id) JOIN customers cu USING (customer_id) JOIN work_centers c USING (work_center_id)
    WHERE w.status = 'planned' AND o.status IN ('confirmed', 'in_production')
    ORDER BY c.machine_group, COALESCE(o.promised_on, o.need_by) NULLS LAST, w.priority DESC`);
  const groups = new Map();
  for (const r of rows) {
    if (r.firm || !r.coils) continue;
    const k = `${r.machine_group}#${r.coils}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const out = [];
  const iso = (d) => (d ? (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10)) : null);
  for (const [k, list] of groups) {
    if (list.length < 2) continue;
    // Only jobs due close together: a far-off job isn't pulled forward ahead of nearer ones.
    const first = iso(list[0].due);
    const batch = list.filter((r) => !first || !r.due || iso(r.due) <= D.addDays(first, days));
    if (batch.length < 2) continue;
    const scheduledApart = batch.filter((r) => r.starts_at).length;
    out.push({
      key: k, center: batch[0].center_name, centerId: batch[0].work_center_id, coil: batch[0].coil_label, jobs: batch,
      saves: batch.length - 1, why: `${batch.length} jobs on the same coil${scheduledApart ? ` (${scheduledApart} already on the calendar apart)` : ''}: ${batch.length - 1} fewer coil change${batch.length === 2 ? '' : 's'}`,
    });
  }
  return out;
}

// Put a batch back to back from the earliest of its times (or now), most urgent first.
async function applyBatch(db, workOrderIds, { who, now = new Date() }) {
  const { rows } = await db.query(`SELECT w.work_order_id, w.schedule_version, COALESCE(o.promised_on, o.need_by) AS due, w.priority,
      (SELECT min(b.starts_at) FROM schedule_blocks b WHERE b.work_order_id = w.work_order_id) AS starts_at
    FROM work_orders w JOIN orders o USING (order_id) WHERE w.work_order_id = ANY($1)
    ORDER BY COALESCE(o.promised_on, o.need_by) NULLS LAST, w.priority DESC, w.work_order_id`, [workOrderIds]);
  if (rows.length < 2) throw new ScheduleError('Pick at least two jobs.');
  const startTimes = rows.map((r) => r.starts_at).filter(Boolean).map((d) => new Date(d));
  let from = startTimes.length ? new Date(Math.max(now.getTime(), Math.min(...startTimes))) : now;
  for (const r of rows) await unschedule(db, r.work_order_id, { who, canFirm: true, why: 'Batched with the same coil' });
  const out = [];
  for (const r of rows) {
    const loc = D.local(from);
    const s = await schedule(db, r.work_order_id, { date: loc.date, time: loc.time, mode: 'first', who, canFirm: true, now });
    from = s.segs[s.segs.length - 1].end;
    out.push(s);
  }
  return out;
}

// ---- downtime and rescheduling ---------------------------------------------------------------
async function addDowntime(db, { centerId, kind, startsAt, endsAt, reason, category, who }) {
  if (!['maintenance', 'breakdown', 'unavailable'].includes(kind)) throw new ScheduleError('Pick the kind of downtime.');
  if (!String(reason || '').trim()) throw new ScheduleError('Say what it is.');
  if (!startsAt) throw new ScheduleError('Enter when it starts.');
  if (!endsAt && kind !== 'breakdown') throw new ScheduleError('Enter when it ends.');
  if (endsAt && endsAt <= startsAt) throw new ScheduleError('It has to end after it starts.');
  const { rows: [d] } = await db.query(`INSERT INTO work_center_downtime (work_center_id, kind, category, starts_at, ends_at, reason, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, [centerId, kind, category || null, startsAt, endsAt || null, String(reason).trim().slice(0, 500), who]);
  return d;
}

async function endDowntime(db, downtimeId, who, at = new Date()) {
  const { rowCount } = await db.query(`UPDATE work_center_downtime SET ends_at = GREATEST(starts_at + interval '1 minute', $2), ended_by = $3
    WHERE downtime_id = $1 AND ends_at IS NULL`, [downtimeId, at, who]);
  if (!rowCount) throw new ScheduleError('It has already ended.');
}

// Work on the calendar that the downtime lands on (an open breakdown: the next working day).
async function affected(db, downtimeId) {
  const { rows: [d] } = await db.query('SELECT * FROM work_center_downtime WHERE downtime_id = $1', [downtimeId]);
  if (!d) throw new ScheduleError('Not found.');
  const ids = (await groupOf(db, d.work_center_id)).map((c) => c.work_center_id);
  const end = d.ends_at || new Date(new Date(d.starts_at).getTime() + DAY);
  const { rows } = await db.query(`SELECT DISTINCT ON (w.work_order_id) w.work_order_id, w.seq, w.schedule_version, o.order_number, o.order_id, cu.display_name AS customer,
      (SELECT min(starts_at) FROM schedule_blocks x WHERE x.work_order_id = w.work_order_id) AS starts_at
    FROM schedule_blocks b JOIN work_orders w USING (work_order_id) JOIN orders o USING (order_id) JOIN customers cu USING (customer_id)
    WHERE b.work_center_id = ANY($1) AND b.ends_at > $2 AND b.starts_at < $3 ORDER BY w.work_order_id`, [ids, d.starts_at, end]);
  return { downtime: d, end, jobs: rows.sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at)) };
}

// Where the affected jobs would go: same order as before, from the downtime's end (or now, for a
// breakdown still going on: the plan assumes it's fixed by the next working day).
async function proposePlan(db, downtimeId, { now = new Date() } = {}) {
  const a = await affected(db, downtimeId);
  const ids = a.jobs.map((j) => j.work_order_id);
  const centerId = a.downtime.work_center_id;
  let from = new Date(Math.max(now.getTime(), new Date(a.end).getTime()));
  const wins = await windows(db, centerId, from, 180);
  const busy = await busyFor(db, centerId, from, new Date(from.getTime() + 190 * DAY), ids);
  const plan = [];
  for (const j of a.jobs) {
    const { rows: [w] } = await db.query('SELECT * FROM work_orders WHERE work_order_id = $1', [j.work_order_id]);
    const { rows: [left] } = await db.query(`SELECT COALESCE(sum(extract(epoch FROM (COALESCE(ended_at, now()) - started_at)) / 60), 0) AS m
      FROM work_order_time WHERE work_order_id = $1 AND kind = 'run'`, [j.work_order_id]);
    const minutes = Math.max(15, (duration(w) || 60) - Number(left.m));
    const r = fit(wins, busy, from, minutes);
    if (r.short) { plan.push({ ...j, error: 'No working time left in the next six months' }); continue; }
    plan.push({ ...j, new_start: r.segs[0].start, new_end: r.segs[r.segs.length - 1].end });
    busy.push(...r.segs.map((s) => ({ ...s, b: { order_number: j.order_number, seq: j.seq } })));
    from = r.segs[r.segs.length - 1].end;
  }
  return { ...a, plan };
}

async function applyPlan(db, downtimeId, { who, now = new Date() }) {
  const p = await proposePlan(db, downtimeId, { now });
  for (const j of p.plan) await unschedule(db, j.work_order_id, { who, canFirm: true, why: `Moved for ${p.downtime.kind}: ${p.downtime.reason}` });
  const done = [];
  for (const j of p.plan.filter((x) => x.new_start)) {
    const loc = D.local(j.new_start);
    done.push(await schedule(db, j.work_order_id, { date: loc.date, time: loc.time, mode: 'first', who, canFirm: true, now }));
  }
  return done;
}

// ---- capacity -------------------------------------------------------------------------------
// For each center and shop day in the range: working minutes, scheduled minutes.
async function capacity(db, fromDate, days) {
  const { rows: centers } = await db.query('SELECT * FROM work_centers WHERE active ORDER BY sort_order, name');
  const from = D.at(fromDate);
  const to = D.at(D.addDays(fromDate, days));
  const out = [];
  for (const c of centers) {
    const wins = await windows(db, c.work_center_id, from, days);
    const { rows: blocks } = await db.query('SELECT * FROM schedule_blocks WHERE work_center_id = $1 AND ends_at > $2 AND starts_at < $3', [c.work_center_id, from, to]);
    const perDay = new Map();
    for (const w of wins) {
      const d = D.local(w.start).date;
      const x = perDay.get(d) || { available: 0, scheduled: 0 };
      x.available += minutesBetween(w.start, w.end);
      perDay.set(d, x);
    }
    for (const b of blocks) {
      const d = D.local(b.starts_at).date;
      const x = perDay.get(d) || { available: 0, scheduled: 0 };
      x.scheduled += minutesBetween(b.starts_at, b.ends_at);
      perDay.set(d, x);
    }
    const total = { available: 0, scheduled: 0 };
    for (const v of perDay.values()) { total.available += v.available; total.scheduled += v.scheduled; }
    out.push({ center: c, perDay, total, overloaded: total.scheduled > total.available + 1 });
  }
  return out;
}

module.exports = {
  ScheduleError, CENTER_FIELDS, windows, fit, busyFor, groupOf, hoursFor, estimate, estimateFor, estimateLines, duration, releaseChecks, assertReleasable,
  fitWarnings, schedule, unschedule, makeFirm, clearFuture, clock, onStart, onStop, workedMinutes, earliest, promise, suggestions, applyBatch,
  addDowntime, endDowntime, affected, proposePlan, applyPlan, capacity, setting, addWorkingDays,
};
