// Production schedule screens (Tyler 2026-12-23, Priority 7).
//
// /schedule              calendar (day, week, month) by work center, with the queue of work not on it yet
// /schedule/dashboard    today, late, at risk, capacity, waiting for material / payment / QC / packing
// /schedule/shop         big shop screen (no prices or money)
// /schedule/suggestions  jobs on the same coil that could run back to back
// /schedule/downtime     maintenance, breakdowns, unavailable time, and what it moves
// /schedule/setup        machines, speeds, hours, holidays, buffer
//
// Anyone with production (or schedule) can put work on the calendar as tentative. Only schedule
// (Managers, Admin) moves firm work, makes it firm, applies suggestions and moves work for downtime.
const { query, tx } = require('../db');
const { html, raw, layout, num, date } = require('../html');
const { can, need, userName } = require('../auth');
const S = require('../schedule');
const D = require('../denver');
const WorkOrders = require('../work-orders');

const router = require('../async-router')();
const { ScheduleError } = S;

const canView = () => can('production') || can('schedule') || can('status');
const canPlan = () => can('production') || can('schedule');
const canFirm = () => can('schedule');
const gate = (fn) => (req, res, next) => (fn() ? next() : res.status(403).send(layout({
  title: 'Not allowed', active: '/schedule', body: html`<h1>Not allowed</h1><p>Your account can't do that. Ask an Admin to add it on the Users page.</p>`,
})));

const KNOWN = [ScheduleError, WorkOrders.WorkOrderError, require('../order-status').StatusError];
const known = (err) => KNOWN.some((k) => err instanceof k) || err.code === 'P0001';
const go = (res, url, { error, notice } = {}) => {
  const [path, qs] = url.split('?');
  const q = new URLSearchParams(qs || '');
  if (error) q.set('error', error);
  if (notice) q.set('notice', notice);
  res.redirect(`${path}${q.toString() ? `?${q}` : ''}`);
};
const safeBack = (b, dflt) => (typeof b === 'string' && b.startsWith('/') && !b.startsWith('//') ? b : dflt);
const hours = (m) => (m === null || m === undefined ? '?' : `${num(Math.round((Number(m) / 60) * 10) / 10)} h`);
const hm = (d) => D.local(d).time;
const isoDay = (d) => (!d ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const nice = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', timeZone: 'UTC' });
const notices = (req) => html`${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}${req.query.notice ? html`<div class="notice">${req.query.notice}</div>` : ''}`;
const tabs = (here) => html`<div class="tabs no-print">${[
  ['/schedule', 'Calendar'], ['/schedule/dashboard', 'Dashboard'], ['/schedule/suggestions', 'Batching'], ['/schedule/downtime', 'Downtime'],
  ['/schedule/setup', 'Setup'], ['/schedule/shop', 'Shop screen'],
].map(([h, l]) => html`<a class="${here === h ? 'active' : ''}" href="${h}">${l}</a>`)}</div>`;

// Estimates are worked out when first needed (and again after a change to the lines or the
// center's speeds), a batch at a time.
async function freshenEstimates(limit = 150) {
  const { rows } = await query(`SELECT work_order_id FROM work_orders w WHERE status IN ('planned', 'in_progress', 'on_hold') AND est_at IS NULL
    ORDER BY work_order_id DESC LIMIT $1`, [limit]);
  for (const r of rows) await tx((db) => S.estimate(db, r.work_order_id));
}

// Readiness of many work orders at once (the same rules as releaseChecks, read in bulk).
async function readiness(ids) {
  const out = new Map();
  if (!ids.length) return out;
  for (const id of ids) {
    try { out.set(id, await S.releaseChecks({ query }, id)); } catch { out.set(id, []); }
  }
  return out;
}
const FLAG_TEXT = { order: 'Not ordered', change_order: 'Change waiting', hold: 'On hold', credit: 'Credit', payment: 'Deposit', drawings: 'Drawing', material: 'Material', machine: 'Machine down', estimate: 'No estimate', qc: 'QC' };
const flags = (checks) => (checks || []).map((c) => html`<span class="sflag ${c.blocking ? 'stop' : 'warn'}" title="${c.label}">${FLAG_TEXT[c.kind] || c.kind}${c.blocking ? '' : ''}</span>`);

// ---- calendar -------------------------------------------------------------------------------
function range(view, day) {
  if (view === 'day') return { from: day, days: 1 };
  if (view === 'month') {
    const first = `${day.slice(0, 8)}01`;
    const start = D.startOfWeek(first);
    const next = D.addDays(first, 32).slice(0, 8) + '01';
    let end = D.startOfWeek(next);
    if (end < next) end = D.addDays(end, 7);
    return { from: start, days: Math.round((Date.parse(end) - Date.parse(start)) / 86400000), month: day.slice(0, 7) };
  }
  return { from: D.startOfWeek(day), days: 7 };
}

router.get('/schedule', gate(canView), async (req, res) => {
  const view = ['day', 'week', 'month'].includes(req.query.view) ? req.query.view : 'week';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : D.today();
  const f = {
    center: Number(req.query.center) || null, dept: String(req.query.dept || ''), operator: String(req.query.operator || '').trim(),
    q: String(req.query.q || '').trim(), material: String(req.query.material || '').trim(), status: String(req.query.status || ''),
  };
  await freshenEstimates();
  const { from, days, month } = range(view, day);
  const fromAt = D.at(from);
  const toAt = D.at(D.addDays(from, days));
  const { rows: allCenters } = await query('SELECT * FROM work_centers WHERE active ORDER BY sort_order, name');
  const centers = allCenters.filter((c) => (!f.center || c.work_center_id === f.center) && (!f.dept || c.department === f.dept));
  const like = `%${f.q}%`;
  const mat = `%${f.material}%`;
  const woFilter = `($1 = '' OR o.order_number ILIKE $2 OR cu.display_name ILIKE $2 OR o.job_name ILIKE $2)
    AND ($3 = '' OR w.operator ILIKE $4 OR b_op ILIKE $4)
    AND ($5 = '' OR EXISTS (SELECT 1 FROM work_order_lines wl JOIN order_items oi USING (order_item_id) LEFT JOIN v_colors col ON col.color_id = oi.color_id
      JOIN products p USING (product_id) WHERE wl.work_order_id = w.work_order_id AND (col.label ILIKE $6 OR p.name ILIKE $6)))
    AND ($7 = '' OR w.status = $7)`;
  const fargs = [f.q, like, f.operator, `%${f.operator}%`, f.material, mat, f.status];
  const { rows: blocks } = await query(`SELECT b.*, b.operator AS b_op, w.seq, w.status, w.schedule_version, w.operator AS wo_operator, w.manual_minutes, w.est_minutes, w.priority,
      o.order_id, o.order_number, o.need_by, o.promised_on, cu.display_name AS customer
    FROM schedule_blocks b JOIN work_orders w USING (work_order_id) JOIN orders o USING (order_id) JOIN customers cu USING (customer_id)
    WHERE b.ends_at > $8 AND b.starts_at < $9 AND b.work_center_id = ANY($10) AND ${woFilter.replace('b_op ILIKE', 'b.operator ILIKE')} ORDER BY b.starts_at`,
  [...fargs, fromAt, toAt, centers.map((c) => c.work_center_id)]);
  const { rows: queue } = await query(`SELECT w.*, NULL AS b_op, o.order_number, o.need_by, o.promised_on, cu.display_name AS customer, c.name AS center_name, c.machine_group,
      (SELECT string_agg(DISTINCT col.label, ', ') FROM work_order_lines wl JOIN order_items oi USING (order_item_id) JOIN v_colors col ON col.color_id = oi.color_id
        WHERE wl.work_order_id = w.work_order_id) AS colors
    FROM work_orders w JOIN orders o USING (order_id) JOIN customers cu USING (customer_id) JOIN work_centers c USING (work_center_id)
    WHERE w.status IN ('planned', 'in_progress', 'on_hold') AND o.status IN ('confirmed', 'in_production')
      AND NOT EXISTS (SELECT 1 FROM schedule_blocks b WHERE b.work_order_id = w.work_order_id AND b.ends_at > now())
      AND w.work_center_id = ANY($8) AND ${woFilter.replace('OR b_op ILIKE $4', '')}
    ORDER BY COALESCE(o.promised_on, o.need_by) NULLS LAST, w.priority DESC, w.work_order_id LIMIT 80`, [...fargs, centers.map((c) => c.work_center_id)]);
  const ready = await readiness([...new Set([...blocks.map((b) => b.work_order_id), ...queue.map((q) => q.work_order_id)])]);
  const cap = (await S.capacity({ query }, from, days)).filter((c) => centers.some((x) => x.work_center_id === c.center.work_center_id));
  const { rows: down } = await query(`SELECT d.*, c.name AS center_name FROM work_center_downtime d JOIN work_centers c USING (work_center_id)
    WHERE d.starts_at < $2 AND COALESCE(d.ends_at, 'infinity') > $1 ORDER BY d.starts_at`, [fromAt, toAt]);
  const { rows: hol } = await query('SELECT * FROM shop_holidays WHERE day >= $1 AND day < $2', [from, D.addDays(from, days)]);
  const { rows: staff } = await query('SELECT full_name FROM users WHERE active AND full_name IS NOT NULL ORDER BY full_name');
  const { rows: depts } = await query('SELECT DISTINCT department FROM work_centers WHERE department IS NOT NULL ORDER BY 1');
  const holidays = new Map(hol.map((h) => [isoDay(h.day), h.name]));
  const today = D.today();
  const dayList = [...Array(days)].map((_, i) => D.addDays(from, i));
  const qs = (over) => {
    const p = new URLSearchParams({ view, date: day, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v).map(([k, v]) => [k, String(v)])), ...over });
    for (const [k, v] of [...p]) if (!v) p.delete(k);
    return `/schedule?${p}`;
  };
  const step = view === 'day' ? 1 : view === 'week' ? 7 : 30;
  const here = qs({});
  const due = (b) => isoDay(b.promised_on || b.need_by);
  const late = (b, endAt) => due(b) && D.local(endAt).date > due(b);

  const blockHtml = (b) => {
    const firm = b.firm;
    const ch = ready.get(b.work_order_id) || [];
    const endOf = blocks.filter((x) => x.work_order_id === b.work_order_id).reduce((a, x) => (new Date(x.ends_at) > a ? new Date(x.ends_at) : a), new Date(0));
    const isLate = late(b, endOf) || (due(b) && due(b) < today);
    return html`<div class="sblock ${firm ? 'firm' : 'tent'} ${isLate ? 'late' : ''} ${b.status === 'on_hold' ? 'held' : ''}" draggable="${canPlan() && (!firm || canFirm()) ? 'true' : 'false'}"
        data-wo="${b.work_order_id}" data-version="${b.schedule_version}" tabindex="0">
      <a href="/work-orders/${b.work_order_id}"><strong>${b.order_number}-W${b.seq}</strong></a>
      <span class="slabel">${firm ? 'Firm' : 'Tentative'}</span>${isLate ? html` <span class="slabel late">Late</span>` : ''}
      <div class="small">${b.customer}</div>
      <div class="small muted">${hm(b.starts_at)} to ${hm(b.ends_at)}${b.operator || b.wo_operator ? ` · ${b.operator || b.wo_operator}` : ''}${due(b) ? ` · due ${nice(due(b))}` : ''}</div>
      ${ch.length ? html`<div>${flags(ch)}</div>` : ''}
    </div>`;
  };

  const scheduleForm = (w, groupCenters) => html`<details class="sform no-print"><summary>Schedule…</summary>
    <form method="post" action="/schedule/work-orders/${w.work_order_id}" class="stack">
      <input type="hidden" name="back" value="${here}"><input type="hidden" name="version" value="${w.schedule_version}">
      ${groupCenters.length > 1 ? html`<label>Where<select name="center_id">${groupCenters.map((c) => html`<option value="${c.work_center_id}" ${c.work_center_id === w.work_center_id ? 'selected' : ''}>${c.name}</option>`)}</select></label>` : ''}
      <label>Day<input type="date" name="date" value="${w.planned_start ? isoDay(w.planned_start) : today}"></label>
      <label>Start time (blank = first free time that day)<input type="time" name="time" step="900"></label>
      <label>Operator<input name="operator" value="${w.operator || ''}" list="sched-staff"></label>
      ${canFirm() ? html`<label class="check"><input type="checkbox" name="firm" value="1"> Firm (only if nothing is holding it up)</label>` : ''}
      <button class="btn primary">Put it on the schedule</button>
    </form></details>`;
  const groupOf = (w) => allCenters.filter((c) => c.machine_group === (allCenters.find((x) => x.work_center_id === w.work_center_id) || {}).machine_group);

  const cell = (c, d) => {
    const bs = blocks.filter((b) => b.work_center_id === c.work_center_id && D.local(b.starts_at).date === d);
    const capDay = (cap.find((x) => x.center.work_center_id === c.work_center_id) || { perDay: new Map() }).perDay.get(d) || { available: 0, scheduled: 0 };
    const over = capDay.scheduled > capDay.available + 1;
    const dn = down.filter((x) => x.work_center_id === c.work_center_id && D.local(x.starts_at).date <= d && (!x.ends_at || D.local(x.ends_at).date >= d));
    return html`<td class="scell ${d === today ? 'today' : ''} ${holidays.has(d) ? 'holiday' : ''}" data-center="${c.work_center_id}" data-date="${d}">
      ${holidays.has(d) ? html`<div class="small muted">Closed: ${holidays.get(d)}</div>` : ''}
      ${dn.map((x) => html`<div class="sdown"><span class="slabel">${x.kind === 'breakdown' ? 'Breakdown' : x.kind === 'maintenance' ? 'Maintenance' : 'Unavailable'}</span> ${x.reason}</div>`)}
      ${capDay.available ? html`<div class="scap ${over ? 'over' : ''}"><span style="width:${Math.min(100, Math.round((capDay.scheduled / capDay.available) * 100))}%"></span></div>
        <div class="small ${over ? 'warn-text' : 'muted'}">${hours(capDay.scheduled)} of ${hours(capDay.available)}${over ? ' · Overloaded' : ''}</div>` : ''}
      ${view === 'month' ? (bs.length ? html`<div class="small">${bs.length} job${bs.length === 1 ? '' : 's'}</div>` : '') : bs.map(blockHtml)}
    </td>`;
  };

  res.send(layout({
    title: 'Production schedule', active: '/schedule', scripts: ['/schedule.js'],
    body: html`
    <div class="page-head"><h1>Production schedule</h1>
      <div class="actions no-print"><a class="btn" href="${qs({ date: D.addDays(day, -step) })}">◀ Earlier</a>
        <a class="btn" href="${qs({ date: D.today() })}">Today</a><a class="btn" href="${qs({ date: D.addDays(day, step) })}">Later ▶</a></div></div>
    ${tabs('/schedule')}
    ${notices(req)}
    <form method="get" action="/schedule" class="filters no-print">
      <select name="view">${['day', 'week', 'month'].map((v) => html`<option value="${v}" ${v === view ? 'selected' : ''}>${v[0].toUpperCase() + v.slice(1)}</option>`)}</select>
      <input type="date" name="date" value="${day}">
      <select name="center"><option value="">All machines</option>${allCenters.map((c) => html`<option value="${c.work_center_id}" ${f.center === c.work_center_id ? 'selected' : ''}>${c.name}</option>`)}</select>
      <select name="dept"><option value="">All departments</option>${depts.map((d) => html`<option ${f.dept === d.department ? 'selected' : ''}>${d.department}</option>`)}</select>
      <input name="operator" placeholder="Operator" value="${f.operator}" list="sched-staff">
      <input name="q" placeholder="Order or customer" value="${f.q}">
      <input name="material" placeholder="Color or item" value="${f.material}">
      <select name="status"><option value="">Any status</option>${['planned', 'in_progress', 'on_hold'].map((s) => html`<option value="${s}" ${f.status === s ? 'selected' : ''}>${WorkOrders.STATUS_LABEL[s]}</option>`)}</select>
      <button class="btn">Show</button>
    </form>
    <datalist id="sched-staff">${staff.map((s) => html`<option value="${s.full_name}">`)}</datalist>
    <p class="small muted">${view === 'month' ? `${month}` : `${nice(from)} to ${nice(D.addDays(from, days - 1))}`}. Times are shop time (Mountain).
      <span class="slabel">Firm</span> = ready and locked in (a manager moves it). <span class="slabel tentlabel">Tentative</span> = pencilled in; something may still be holding it up.
      ${canPlan() ? 'Drag a job onto a day to put it in the first free time there, or use Schedule… on it.' : ''}</p>

    <div class="sched-summary">${cap.map((c) => html`<div class="${c.overloaded ? 'over' : ''}"><strong>${c.center.name}</strong>
      <span>${hours(c.total.scheduled)} scheduled of ${hours(c.total.available)}</span>
      <span>${c.total.available ? `${Math.round((c.total.scheduled / c.total.available) * 100)}% used, ${hours(Math.max(0, c.total.available - c.total.scheduled))} free` : 'no working hours'}</span>
      ${c.overloaded ? html`<span class="slabel late">Overloaded</span>` : ''}</div>`)}</div>

    <div class="sched-wrap">
      <div class="sched-table">
      <table class="sched ${view}">
        <thead><tr><th>Machine</th>${dayList.map((d) => html`<th class="${d === today ? 'today' : ''} ${month && d.slice(0, 7) !== month ? 'muted' : ''}">${nice(d)}</th>`)}</tr></thead>
        <tbody>${centers.map((c) => html`<tr><th class="sname">${c.name}<div class="small muted">${c.machine || ''}</div></th>${dayList.map((d) => cell(c, d))}</tr>`)}</tbody>
      </table>
      </div>
      <aside class="squeue">
        <h2>Not on the schedule yet <span class="muted small">(${queue.length}${queue.length === 80 ? '+' : ''})</span></h2>
        <p class="small muted">Most urgent first. A red flag holds up the start; it can still be pencilled in.</p>
        ${queue.length ? queue.map((w) => html`<div class="sblock queue ${due(w) && due(w) < today ? 'late' : ''}" draggable="${canPlan() ? 'true' : 'false'}" data-wo="${w.work_order_id}" data-version="${w.schedule_version}" tabindex="0">
          <a href="/work-orders/${w.work_order_id}"><strong>${w.order_number}-W${w.seq}</strong></a> <span class="small">${w.center_name}</span>
          ${w.status !== 'planned' ? html` <span class="slabel">${WorkOrders.STATUS_LABEL[w.status]}</span>` : ''}
          <div class="small">${w.customer}${w.colors ? ` · ${w.colors}` : ''}</div>
          <div class="small muted">${hours(S.duration(w))}${due(w) ? ` · due ${nice(due(w))}` : ' · no date'}${w.priority ? ` · priority ${w.priority}` : ''}</div>
          <div>${flags(ready.get(w.work_order_id))}</div>
          ${canPlan() ? scheduleForm(w, groupOf(w)) : ''}
        </div>`) : html`<p class="muted">Everything is on the schedule.</p>`}
      </aside>
    </div>
    ${view !== 'month' && blocks.length && canPlan() ? html`<h2 class="no-print">Change a scheduled job</h2>
      <table class="list no-print"><thead><tr><th>Job</th><th>When</th><th>Hours</th><th></th></tr></thead><tbody>
      ${[...new Map(blocks.map((b) => [b.work_order_id, b])).values()].map((b) => html`<tr><td><a href="/work-orders/${b.work_order_id}">${b.order_number}-W${b.seq}</a> · ${b.customer}</td>
        <td>${nice(D.local(b.starts_at).date)} ${hm(b.starts_at)} ${b.firm ? '(firm)' : '(tentative)'}</td><td>${hours(S.duration(b))}</td>
        <td>${!b.firm || canFirm() ? html`${scheduleForm({ ...b, planned_start: D.local(b.starts_at).date }, groupOf(b))}
          <form method="post" action="/schedule/work-orders/${b.work_order_id}/unschedule" class="inline"><input type="hidden" name="back" value="${here}"><input type="hidden" name="version" value="${b.schedule_version}"><button class="btn small">Take off</button></form>` : html`<span class="muted small">Firm: a manager can move it</span>`}
          ${!b.firm && canFirm() ? html`<form method="post" action="/schedule/work-orders/${b.work_order_id}/firm" class="inline"><input type="hidden" name="back" value="${here}"><input type="hidden" name="version" value="${b.schedule_version}"><button class="btn small">Make firm</button></form>` : ''}</td></tr>`)}
      </tbody></table>` : ''}
    <input type="hidden" id="sched-back" value="${here}">`,
  }));
});

// ---- schedule actions -----------------------------------------------------------------------
const schedAct = (fn, { firmOnly = false } = {}) => async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const json = req.is('application/json');
  const backTo = safeBack(b.back, `/work-orders/${id}`);
  if (firmOnly && !canFirm()) {
    if (json) return res.status(403).json({ error: 'Only a manager can do that.' });
    return go(res, backTo, { error: 'Only a manager can do that.' });
  }
  try {
    const r = await tx((db) => fn(db, id, b));
    const notice = r && r.notice;
    if (json) return res.json({ ok: true, notice });
    return go(res, backTo, { notice });
  } catch (err) {
    if (!known(err)) throw err;
    if (json) return res.status(409).json({ error: err.message });
    return go(res, backTo, { error: err.message });
  }
};
const describe = (r) => {
  const s = r.segs[0].start;
  const e = r.segs[r.segs.length - 1].end;
  const bits = [`On the schedule ${nice(D.local(s).date)} ${hm(s)} to ${nice(D.local(e).date)} ${hm(e)}, ${r.firm ? 'firm' : 'tentative'}.`];
  if (r.stops.length) bits.push(`Held up by: ${r.stops.map((x) => x.label).join('; ')}.`);
  if (r.warnings.length) bits.push(r.warnings.join(' '));
  return bits.join(' ');
};

router.post('/schedule/work-orders/:id(\\d+)', gate(canPlan), schedAct(async (db, id, b) => {
  const r = await S.schedule(db, id, {
    centerId: Number(b.center_id) || null, date: /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : null, time: /^\d{2}:\d{2}$/.test(b.time || '') ? b.time : null,
    mode: b.time ? 'at' : 'first', firm: b.firm === '1' || b.firm === true, operator: String(b.operator || '').trim() || null,
    version: b.version, who: userName(), canFirm: canFirm(),
  });
  return { notice: describe(r) };
}));
router.post('/schedule/work-orders/:id(\\d+)/unschedule', gate(canPlan), schedAct(async (db, id, b) => {
  await S.unschedule(db, id, { who: userName(), version: b.version, canFirm: canFirm() });
  return { notice: 'Taken off the schedule.' };
}));
router.post('/schedule/work-orders/:id(\\d+)/firm', gate(canPlan), schedAct(async (db, id, b) => {
  await S.makeFirm(db, id, { who: userName(), version: b.version });
  return { notice: 'Firm on the schedule.' };
}, { firmOnly: true }));
router.post('/schedule/work-orders/:id(\\d+)/time-estimate', gate(canPlan), schedAct(async (db, id, b) => {
  const m = String(b.manual_minutes || '').trim();
  const hrs = String(b.manual_hours || '').trim();
  let minutes = null;
  if (hrs) minutes = Math.round(Number(hrs) * 60);
  else if (m) minutes = Math.round(Number(m));
  if (minutes !== null && !(minutes > 0 && minutes < 100000)) throw new ScheduleError('Enter the hours it takes.');
  const pr = String(b.priority ?? '').trim();
  await db.query('UPDATE work_orders SET manual_minutes = $2, priority = COALESCE($3, priority) WHERE work_order_id = $1', [id, minutes, pr === '' ? null : Math.max(-9, Math.min(9, Number(pr) || 0))]);
  await S.estimate(db, id);
  await WorkOrders.event(db, id, 'estimate', minutes === null ? 'Typed-in time cleared (uses the worked-out estimate)' : `Time set to ${hours(minutes)}`, userName());
  return { notice: 'Saved.' };
}));

// Start / pause / resume / down / operator / finish at the machine.
router.post('/work-orders/:id(\\d+)/time', need('production'), schedAct(async (db, id, b) => {
  const action = String(b.action || '');
  await S.clock(db, id, action, { who: userName(), operator: String(b.operator || '').trim() || null, reason: b.reason || null, note: String(b.note || '').trim() || null });
  return { notice: { start: 'Started.', pause: 'Paused.', down: 'Marked down.', operator: 'Operator changed.', helper_on: 'Helper added.', helper_off: 'Helper left.', finish: 'Finished: waiting for QC.' }[action] || 'Saved.' };
}));

// The Schedule and time card on the work order page.
async function woSection(w) {
  const { rows: blocks } = await query('SELECT * FROM schedule_blocks WHERE work_order_id = $1 ORDER BY starts_at', [w.work_order_id]);
  const { rows: times } = await query(`SELECT t.*, r.label AS reason_label FROM work_order_time t LEFT JOIN downtime_reasons r ON r.code = t.reason_code
    WHERE work_order_id = $1 ORDER BY started_at DESC LIMIT 30`, [w.work_order_id]);
  const { rows: reasons } = await query('SELECT code, label FROM downtime_reasons ORDER BY sort, label');
  const worked = await S.workedMinutes({ query }, w.work_order_id);
  const { rows: crew } = await query('SELECT * FROM work_order_crew WHERE work_order_id = $1 ORDER BY joined_at', [w.work_order_id]);
  const checks = await S.releaseChecks({ query }, w.work_order_id);
  const est = w.est_detail || null;
  const open = times.find((t) => !t.ended_at);
  const back = `/work-orders/${w.work_order_id}`;
  const prod = can('production');
  return html`<section class="card no-print" id="schedule">
    <h2 style="margin-top:0">Schedule and time</h2>
    ${checks.filter((c) => c.blocking).length ? html`<div class="alert">Can't start yet: ${checks.filter((c) => c.blocking).map((c) => c.label).join('; ')}.</div>` : ''}
    <dl class="details">
      <dt>On the schedule</dt><dd>${blocks.length ? html`${blocks.map((b, i) => html`${i ? ', ' : ''}${nice(D.local(b.starts_at).date)} ${hm(b.starts_at)} to ${hm(b.ends_at)}`)}
        <span class="slabel">${blocks.every((b) => b.firm) ? 'Firm' : 'Tentative'}</span>` : html`<span class="muted">Not yet</span>`} · <a href="/schedule?view=week&date=${blocks.length ? D.local(blocks[0].starts_at).date : D.today()}">Open the schedule</a></dd>
      <dt>Estimated time</dt><dd>${w.manual_minutes ? html`<strong>${hours(w.manual_minutes)}</strong> (typed in; worked out: ${hours(w.est_minutes)})` : est && est.minutes !== null ? html`<strong>${hours(w.est_minutes)}</strong>` : html`<span class="warn-text">Can't work it out yet</span>`}
        ${est ? html`<div class="small muted">${est.minutes !== null ? `Running ${hours(est.run)}, setup and changes ${hours(Object.values(est.fixed || {}).reduce((a, x) => a + x, 0))}${est.downtime_pct ? `, +${est.downtime_pct}% downtime` : ''}${est.efficiency_pct !== 100 ? `, at ${est.efficiency_pct}% efficiency` : ''}. ` : ''}${(est.missing || []).map((m) => `Line ${m.line_no}: ${m.why}. `).join('')}${est.unset && est.unset.length ? `Not set for this machine: ${est.unset.join(', ')}.` : ''}</div>` : ''}</dd>
      <dt>Actual time</dt><dd>${worked.run ? `${hours(worked.run)} running` : html`<span class="muted">none logged</span>`}${worked.paused ? ` · ${hours(worked.paused)} paused` : ''}${worked.down ? ` · ${hours(worked.down)} down` : ''}${open ? html` · <strong>${open.kind === 'run' ? 'Running now' : open.kind === 'paused' ? 'Paused now' : 'Down now'}</strong>` : ''}</dd>
      ${crew.length ? html`<dt>Helpers</dt><dd>${crew.map((c, i) => html`${i ? ', ' : ''}${c.person} (${hm(c.joined_at)}${c.left_at ? ` to ${hm(c.left_at)}` : ', on it now'})`)}</dd>` : ''}
      <dt>Priority</dt><dd>${w.priority || 0}</dd>
    </dl>
    ${prod && w.status === 'in_progress' ? html`<div class="form-row wo-actions">
      ${open && open.kind === 'run' ? html`<form method="post" action="${back}/time" class="inline"><input type="hidden" name="back" value="${back}"><button class="btn" name="action" value="pause">Pause</button></form>`
        : html`<form method="post" action="${back}/time" class="inline"><input type="hidden" name="back" value="${back}"><button class="btn primary" name="action" value="start">${open ? 'Resume' : 'Start the clock'}</button></form>`}
      <form method="post" action="${back}/time" class="inline"><input type="hidden" name="back" value="${back}"><input type="hidden" name="action" value="down">
        <select name="reason" required><option value="">Machine down because…</option>${reasons.map((r) => html`<option value="${r.code}">${r.label}</option>`)}</select>
        <input name="note" placeholder="What happened"> <button class="btn">Down</button></form>
      <form method="post" action="${back}/time" class="inline"><input type="hidden" name="back" value="${back}"><input type="hidden" name="action" value="operator">
        <input name="operator" placeholder="Who's running it now" list="wo-staff" required> <button class="btn">Change operator</button></form>
      <form method="post" action="${back}/time" class="inline"><input type="hidden" name="back" value="${back}"><input type="hidden" name="action" value="helper_on">
        <input name="operator" placeholder="Helper's name" list="wo-staff" required> <button class="btn">Add a helper</button></form>
      ${crew.filter((c) => !c.left_at).map((c) => html`<form method="post" action="${back}/time" class="inline"><input type="hidden" name="back" value="${back}"><input type="hidden" name="action" value="helper_off">
        <input type="hidden" name="operator" value="${c.person}"><button class="btn small">${c.person} left</button></form>`)}
    </div>` : ''}
    ${canPlan() && WorkOrders.OPEN.includes(w.status) ? html`<details><summary>Change the time or priority</summary>
      <form method="post" action="/schedule/work-orders/${w.work_order_id}/time-estimate" class="form-row">
        <input type="hidden" name="back" value="${back}">
        <label>Hours it takes (blank = worked out)<input name="manual_hours" inputmode="decimal" value="${w.manual_minutes ? Math.round((w.manual_minutes / 60) * 100) / 100 : ''}"></label>
        <label>Priority (-9 to 9)<input name="priority" type="number" min="-9" max="9" value="${w.priority || 0}"></label>
        <button class="btn">Save</button></form></details>` : ''}
    ${times.length ? html`<details><summary>Time log (${times.length})</summary><table class="list small"><thead><tr><th>What</th><th>From</th><th>To</th><th>Minutes</th><th>Who</th><th>Why</th></tr></thead>
      <tbody>${times.map((t) => html`<tr><td>${t.kind === 'run' ? 'Running' : t.kind === 'paused' ? 'Paused' : 'Down'}</td><td>${nice(D.local(t.started_at).date)} ${hm(t.started_at)}</td>
        <td>${t.ended_at ? `${hm(t.ended_at)}` : 'now'}</td><td>${num(Math.round(((t.ended_at ? new Date(t.ended_at) : new Date()) - new Date(t.started_at)) / 60000))}</td>
        <td>${t.operator || ''}</td><td>${t.reason_label || ''}${t.note ? ` ${t.note}` : ''}</td></tr>`)}</tbody></table></details>` : ''}
  </section>`;
}

// ---- order dates --------------------------------------------------------------------------
async function orderSection(o) {
  if (['cancelled'].includes(o.status)) return '';
  const { rows: [d] } = await query(`SELECT need_by, est_complete_on, est_complete_at, est_complete_detail, promised_on, promised_by, promised_at, promised_note,
    ready_at, completed_at FROM orders WHERE order_id = $1`, [o.order_id]);
  const { rows: log } = await query('SELECT * FROM order_promise_log WHERE order_id = $1 ORDER BY changed_at DESC LIMIT 10', [o.order_id]);
  const det = d.est_complete_detail || {};
  const actual = d.completed_at || d.ready_at;
  const late = d.est_complete_on && d.need_by && isoDay(d.est_complete_on) > isoDay(d.need_by);
  const slip = d.est_complete_on && d.promised_on && isoDay(d.est_complete_on) > isoDay(d.promised_on);
  const canEdit = can('status') || can('schedule') || can('quotes');
  return html`<section class="card no-print" id="dates"><h2 style="margin-top:0">Dates</h2>
    ${late && !actual ? html`<div class="alert">The requested date (${date(d.need_by)}) is unlikely: the earliest it can be done is ${date(d.est_complete_on)}.</div>` : ''}
    ${slip && !actual ? html`<div class="alert">The estimate (${date(d.est_complete_on)}) is now after the date promised to the customer (${date(d.promised_on)}). The promised date stays until someone changes it.</div>` : ''}
    <dl class="details">
      <dt>Requested</dt><dd>${d.need_by ? date(d.need_by) : html`<span class="muted">none</span>`} <span class="muted small">(Need by)</span></dd>
      <dt>Estimated</dt><dd>${d.est_complete_on ? html`<strong>${date(d.est_complete_on)}</strong> <span class="muted small">worked out ${new Date(d.est_complete_at).toLocaleString('en-US', { timeZone: 'America/Denver', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>`
        : det.unknown && det.unknown.length ? html`<span class="warn-text">Can't work it out: no speeds set for ${det.unknown.join(', ')}</span>` : html`<span class="muted">not worked out yet</span>`}
        ${(det.parts || []).length ? html`<div class="small muted">${det.parts.map((p) => (p.done ? `${p.center}: made. ` : p.unknown ? `${p.center}: no time estimate. ` : p.scheduled ? `${p.center}: on the schedule to ${nice(D.local(p.end).date)}${p.firm ? ' (firm)' : ''}. ` : `${p.center}: ${hours(p.minutes)}, could finish ${nice(D.local(p.end).date)}${p.material && p.material.notes.length ? ` (${p.material.notes.join('; ')})` : ''}. `)).join('')}${det.buffer ? `Plus ${det.buffer} day${det.buffer === 1 ? '' : 's'} to spare.` : ''}</div>` : ''}
        ${canEdit && !actual ? html`<form method="post" action="/orders/${o.order_id}/completion" class="inline"><button class="btn small">Work it out now</button></form>` : ''}
        <div class="small muted">Nothing is held on the schedule for a quote.</div></dd>
      <dt>Promised</dt><dd>${d.promised_on ? html`<strong>${date(d.promised_on)}</strong> <span class="muted small">by ${d.promised_by}${d.promised_note ? `: ${d.promised_note}` : ''}</span>` : html`<span class="muted">not promised</span>`}
        ${canEdit && !actual ? html`<details><summary>${d.promised_on ? 'Change the promised date' : 'Promise a date'}</summary>
          <form method="post" action="/orders/${o.order_id}/promise" class="form-row">
            <label>Date<input type="date" name="promised_on" value="${isoDay(d.promised_on) || isoDay(d.est_complete_on) || ''}"></label>
            <label>${d.promised_on ? 'Why it changes (needed)' : 'Note'}<input name="note" ${d.promised_on ? 'required' : ''}></label>
            <button class="btn">Save</button></form></details>` : ''}
        ${log.length > 1 || (log.length && log[0].was) ? html`<div class="small muted">${log.map((l) => `${new Date(l.changed_at).toLocaleDateString('en-US', { timeZone: 'America/Denver' })} ${l.changed_by}: ${l.was ? isoDay(l.was) : 'none'} → ${l.now_on ? isoDay(l.now_on) : 'none'}${l.note ? ` (${l.note})` : ''}`).join(' · ')}</div>` : ''}</dd>
      <dt>Actual</dt><dd>${d.completed_at ? `Completed ${date(d.completed_at)}` : d.ready_at ? `Ready ${date(d.ready_at)}` : html`<span class="muted">not done</span>`}</dd>
    </dl></section>`;
}

router.post('/orders/:id(\\d+)/completion', gate(() => can('status') || can('schedule') || can('quotes')), async (req, res) => {
  const id = Number(req.params.id);
  try {
    await tx((db) => S.earliest(db, id, { save: true, who: userName() }));
    go(res, `/orders/${id}#dates`.replace('#dates', ''), { notice: 'Estimated completion worked out (see Dates).' });
  } catch (err) {
    if (!known(err)) throw err;
    go(res, `/orders/${id}`, { error: err.message });
  }
});
router.post('/orders/:id(\\d+)/promise', gate(() => can('status') || can('schedule') || can('quotes')), async (req, res) => {
  const id = Number(req.params.id);
  try {
    await tx((db) => S.promise(db, id, String(req.body.promised_on || '').trim() || null, req.body.note, userName()));
    go(res, `/orders/${id}`, { notice: 'Promised date saved.' });
  } catch (err) {
    if (!known(err)) throw err;
    go(res, `/orders/${id}`, { error: err.message });
  }
});

// ---- suggestions ----------------------------------------------------------------------------
router.get('/schedule/suggestions', gate(canView), async (req, res) => {
  const list = await S.suggestions({ query });
  res.send(layout({
    title: 'Batching suggestions', active: '/schedule',
    body: html`<div class="page-head"><h1>Batching suggestions</h1></div>${tabs('/schedule/suggestions')}${notices(req)}
    <p class="muted">Jobs on the same machine using the same coil, due within a week of each other. Running them back to back saves coil changes.
      Only jobs that aren't firm are suggested, and nothing moves until a manager presses Apply.</p>
    ${list.length ? list.map((s) => html`<div class="card"><h3 style="margin-top:0">${s.center}: ${s.coil}</h3><p>${s.why}.</p>
      <form method="post" action="/schedule/suggestions/apply">
      <table class="list"><thead><tr><th></th><th>Job</th><th>Customer</th><th>Due</th><th>Hours</th><th>Now</th></tr></thead>
      <tbody>${s.jobs.map((j) => html`<tr><td><input type="checkbox" name="wo" value="${j.work_order_id}" checked aria-label="Include ${j.order_number}-W${j.seq}"></td>
        <td><a href="/work-orders/${j.work_order_id}">${j.order_number}-W${j.seq}</a></td><td>${j.customer}</td><td>${j.due ? date(j.due) : ''}</td>
        <td>${hours(S.duration(j))}</td><td>${j.starts_at ? `${nice(D.local(j.starts_at).date)} ${hm(j.starts_at)}` : html`<span class="muted">not scheduled</span>`}</td></tr>`)}</tbody></table>
      ${canFirm() ? html`<button class="btn primary">Apply: run these back to back</button>` : html`<p class="small muted">A manager can apply this.</p>`}
      </form></div>`) : html`<p class="muted">No batching suggestions right now.</p>`}`,
  }));
});
router.post('/schedule/suggestions/apply', gate(canFirm), async (req, res) => {
  const ids = [].concat(req.body.wo || []).map(Number).filter(Boolean);
  try {
    await tx((db) => S.applyBatch(db, ids, { who: userName() }));
    go(res, '/schedule/suggestions', { notice: `${ids.length} jobs put back to back (tentative unless already ready).` });
  } catch (err) {
    if (!known(err)) throw err;
    go(res, '/schedule/suggestions', { error: err.message });
  }
});

// ---- downtime -------------------------------------------------------------------------------
const toAt = (dateStr, time) => (/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') ? D.at(dateStr, /^\d{2}:\d{2}$/.test(time || '') ? time : '00:00') : null);
router.get('/schedule/downtime', gate(canView), async (req, res) => {
  const { rows: centers } = await query('SELECT * FROM work_centers WHERE active ORDER BY sort_order, name');
  const { rows: list } = await query(`SELECT d.*, c.name AS center_name FROM work_center_downtime d JOIN work_centers c USING (work_center_id)
    WHERE COALESCE(d.ends_at, 'infinity') > now() - interval '60 days' ORDER BY d.starts_at DESC`);
  const { rows: hist } = await query(`SELECT c.name, count(*) FILTER (WHERE d.kind = 'breakdown') AS breakdowns,
      round(sum(extract(epoch FROM (COALESCE(d.ends_at, now()) - d.starts_at)) / 3600) FILTER (WHERE d.kind = 'breakdown'), 1) AS breakdown_h,
      round(sum(extract(epoch FROM (COALESCE(d.ends_at, now()) - d.starts_at)) / 3600) FILTER (WHERE d.kind = 'maintenance'), 1) AS maint_h,
      (SELECT round(sum(extract(epoch FROM (COALESCE(t.ended_at, now()) - t.started_at)) / 3600), 1) FROM work_order_time t JOIN work_orders w USING (work_order_id)
        WHERE w.work_center_id = c.work_center_id AND t.kind = 'down' AND t.started_at > now() - interval '365 days') AS job_down_h
    FROM work_centers c LEFT JOIN work_center_downtime d ON d.work_center_id = c.work_center_id AND d.starts_at > now() - interval '365 days'
    WHERE c.active GROUP BY c.work_center_id, c.name, c.sort_order ORDER BY c.sort_order, c.name`);
  const { rows: reasons } = await query('SELECT code, label FROM downtime_reasons ORDER BY sort, label');
  const { rows: byReason } = await query(`SELECT r.label, count(*) AS n, round(sum(extract(epoch FROM (COALESCE(t.ended_at, now()) - t.started_at)) / 3600), 1) AS h
    FROM work_order_time t JOIN downtime_reasons r ON r.code = t.reason_code WHERE t.kind = 'down' AND t.started_at > now() - interval '365 days' GROUP BY r.label ORDER BY h DESC`);
  res.send(layout({
    title: 'Downtime', active: '/schedule',
    body: html`<div class="page-head"><h1>Downtime and maintenance</h1></div>${tabs('/schedule/downtime')}${notices(req)}
    ${canPlan() ? html`<details class="card" ${list.length ? '' : 'open'}><summary><strong>Add downtime</strong></summary>
      <form method="post" action="/schedule/downtime" class="form-grid" style="margin-top:.8rem">
        <label>Machine<select name="work_center_id" required>${centers.map((c) => html`<option value="${c.work_center_id}">${c.name}</option>`)}</select></label>
        <label>Kind<select name="kind"><option value="maintenance">Planned maintenance</option><option value="breakdown">Breakdown (happening now)</option><option value="unavailable">Unavailable (no operator, trailer out…)</option></select></label>
        <label>Starts<span class="form-row"><input type="date" name="start_date" value="${D.today()}" required><input type="time" name="start_time" value="${D.local(new Date()).time}"></span></label>
        <label>Ends (blank for a breakdown still going on)<span class="form-row"><input type="date" name="end_date"><input type="time" name="end_time"></span></label>
        <label>Category<select name="category"><option value="">-</option>${reasons.map((r) => html`<option value="${r.code}">${r.label}</option>`)}</select></label>
        <label>What it is<input name="reason" required placeholder="e.g. Replace shear blade"></label>
        <div class="span2 actions"><button class="btn primary">Save</button></div>
      </form></details>` : ''}
    <table class="list"><thead><tr><th>Machine</th><th>What</th><th>From</th><th>To</th><th>Jobs it lands on</th><th></th></tr></thead>
      <tbody>${list.length ? await Promise.all(list.map(async (d) => {
    const a = await S.affected({ query }, d.downtime_id);
    return html`<tr><td>${d.center_name}</td><td><span class="slabel">${d.kind === 'breakdown' ? 'Breakdown' : d.kind === 'maintenance' ? 'Maintenance' : 'Unavailable'}</span> ${d.reason}</td>
      <td>${nice(D.local(d.starts_at).date)} ${hm(d.starts_at)}</td><td>${d.ends_at ? `${nice(D.local(d.ends_at).date)} ${hm(d.ends_at)}` : html`<strong class="warn-text">still down</strong>`}</td>
      <td>${a.jobs.length ? html`<a href="/schedule/downtime/${d.downtime_id}">${a.jobs.length} job${a.jobs.length === 1 ? '' : 's'}: see the plan</a>` : html`<span class="muted">none</span>`}</td>
      <td>${!d.ends_at && canPlan() ? html`<form method="post" action="/schedule/downtime/${d.downtime_id}/end" class="inline"><button class="btn small">Fixed: back up now</button></form>` : ''}</td></tr>`;
  })) : html`<tr><td colspan="6" class="muted">No downtime in the last 60 days or coming up.</td></tr>`}</tbody></table>
    <h2>Equipment history (last 12 months)</h2>
    <table class="list"><thead><tr><th>Machine</th><th>Breakdowns</th><th>Breakdown hours</th><th>Maintenance hours</th><th>Down during jobs</th></tr></thead>
      <tbody>${hist.map((h) => html`<tr><td>${h.name}</td><td>${num(h.breakdowns)}</td><td>${num(h.breakdown_h || 0)}</td><td>${num(h.maint_h || 0)}</td><td>${num(h.job_down_h || 0)} h</td></tr>`)}</tbody></table>
    ${byReason.length ? html`<h3>Down during jobs, by reason</h3><table class="list"><tbody>${byReason.map((r) => html`<tr><td>${r.label}</td><td>${num(r.n)} times</td><td>${num(r.h)} h</td></tr>`)}</tbody></table>` : ''}`,
  }));
});
router.post('/schedule/downtime', gate(canPlan), async (req, res) => {
  const b = req.body;
  try {
    const d = await tx((db) => S.addDowntime(db, {
      centerId: Number(b.work_center_id), kind: b.kind, startsAt: toAt(b.start_date, b.start_time), endsAt: toAt(b.end_date, b.end_time || '23:59'),
      reason: b.reason, category: b.category || null, who: userName(),
    }));
    const a = await S.affected({ query }, d.downtime_id);
    if (a.jobs.length) return go(res, `/schedule/downtime/${d.downtime_id}`, { notice: `Saved. It lands on ${a.jobs.length} scheduled job${a.jobs.length === 1 ? '' : 's'}: here's where they could go.` });
    go(res, '/schedule/downtime', { notice: 'Saved. No scheduled jobs are affected.' });
  } catch (err) {
    if (!known(err)) throw err;
    go(res, '/schedule/downtime', { error: err.message });
  }
});
router.post('/schedule/downtime/:id(\\d+)/end', gate(canPlan), async (req, res) => {
  try {
    await tx((db) => S.endDowntime(db, Number(req.params.id), userName()));
    go(res, '/schedule/downtime', { notice: 'Back up.' });
  } catch (err) {
    if (!known(err)) throw err;
    go(res, '/schedule/downtime', { error: err.message });
  }
});
router.get('/schedule/downtime/:id(\\d+)', gate(canView), async (req, res) => {
  let p;
  try { p = await S.proposePlan({ query }, Number(req.params.id)); } catch (err) { if (known(err)) return res.status(404).send('Not found'); throw err; }
  const d = p.downtime;
  res.send(layout({
    title: 'Downtime plan', active: '/schedule',
    body: html`<div class="page-head"><h1>${d.kind === 'breakdown' ? 'Breakdown' : d.kind === 'maintenance' ? 'Maintenance' : 'Unavailable'}: ${d.reason}</h1></div>${tabs('/schedule/downtime')}${notices(req)}
    <p>${nice(D.local(d.starts_at).date)} ${hm(d.starts_at)} to ${d.ends_at ? `${nice(D.local(d.ends_at).date)} ${hm(d.ends_at)}` : 'not fixed yet (the plan assumes it is back up by the next day)'}.</p>
    ${p.plan.length ? html`<h2>Proposed new times</h2><p class="muted small">Same order as before, from when the machine is back. Nothing moves until a manager applies it.</p>
      <table class="list"><thead><tr><th>Job</th><th>Customer</th><th>Was</th><th>Would be</th></tr></thead><tbody>
      ${p.plan.map((j) => html`<tr><td><a href="/work-orders/${j.work_order_id}">${j.order_number}-W${j.seq}</a></td><td>${j.customer}</td>
        <td>${nice(D.local(j.starts_at).date)} ${hm(j.starts_at)}</td><td>${j.error ? html`<span class="warn-text">${j.error}</span>` : `${nice(D.local(j.new_start).date)} ${hm(j.new_start)} to ${nice(D.local(j.new_end).date)} ${hm(j.new_end)}`}</td></tr>`)}
      </tbody></table>
      ${canFirm() ? html`<form method="post" action="/schedule/downtime/${d.downtime_id}/apply"><button class="btn primary">Apply this plan</button></form>` : html`<p class="small muted">A manager can apply this.</p>`}`
    : html`<p class="muted">No scheduled jobs are affected.</p>`}`,
  }));
});
router.post('/schedule/downtime/:id(\\d+)/apply', gate(canFirm), async (req, res) => {
  try {
    const r = await tx((db) => S.applyPlan(db, Number(req.params.id), { who: userName() }));
    go(res, '/schedule', { notice: `${r.length} job${r.length === 1 ? '' : 's'} moved.` });
  } catch (err) {
    if (!known(err)) throw err;
    go(res, `/schedule/downtime/${req.params.id}`, { error: err.message });
  }
});

// ---- dashboard ------------------------------------------------------------------------------
async function dashData() {
  const today = D.today();
  const start = D.at(today);
  const end = D.at(D.addDays(today, 1));
  const { rows: todays } = await query(`SELECT DISTINCT ON (w.work_order_id) w.work_order_id, w.seq, w.status, w.operator, o.order_number, o.need_by, o.promised_on, cu.display_name AS customer,
      c.name AS center_name, b.starts_at, b.ends_at, b.firm
    FROM schedule_blocks b JOIN work_orders w USING (work_order_id) JOIN orders o USING (order_id) JOIN customers cu USING (customer_id) JOIN work_centers c ON c.work_center_id = b.work_center_id
    WHERE b.starts_at < $2 AND b.ends_at > $1 ORDER BY w.work_order_id, b.starts_at`, [start, end]);
  todays.sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));
  const { rows: doneToday } = await query(`SELECT w.work_order_id, w.seq, o.order_number, cu.display_name AS customer, c.name AS center_name, w.actual_finish, w.actual_minutes, w.est_minutes, w.manual_minutes
    FROM work_orders w JOIN orders o USING (order_id) JOIN customers cu USING (customer_id) JOIN work_centers c USING (work_center_id)
    WHERE w.actual_finish >= $1 AND w.actual_finish < $2 ORDER BY w.actual_finish`, [start, end]);
  const { rows: upcoming } = await query(`SELECT DISTINCT ON (w.work_order_id) w.work_order_id, w.seq, o.order_number, cu.display_name AS customer, c.name AS center_name, b.starts_at, b.firm
    FROM schedule_blocks b JOIN work_orders w USING (work_order_id) JOIN orders o USING (order_id) JOIN customers cu USING (customer_id) JOIN work_centers c ON c.work_center_id = b.work_center_id
    WHERE b.starts_at >= $1 AND b.starts_at < $2 ORDER BY w.work_order_id, b.starts_at`, [end, D.at(D.addDays(today, 8))]);
  upcoming.sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));
  // Late: open work past its due date; at risk: scheduled to finish after it's due, or not scheduled and due within 3 days.
  const { rows: open } = await query(`SELECT w.work_order_id, w.seq, w.status, o.order_id, o.order_number, COALESCE(o.promised_on, o.need_by) AS due, cu.display_name AS customer, c.name AS center_name,
      (SELECT max(ends_at) FROM schedule_blocks b WHERE b.work_order_id = w.work_order_id) AS sched_end, w.manual_minutes, w.est_minutes
    FROM work_orders w JOIN orders o USING (order_id) JOIN customers cu USING (customer_id) JOIN work_centers c USING (work_center_id)
    WHERE w.status IN ('planned', 'in_progress', 'on_hold', 'qc') AND o.status IN ('confirmed', 'in_production', 'ready')`);
  const late = open.filter((w) => w.due && isoDay(w.due) < today && w.status !== 'qc');
  const atRisk = open.filter((w) => w.due && isoDay(w.due) >= today && w.status !== 'qc'
    && ((w.sched_end && D.local(w.sched_end).date > isoDay(w.due)) || (!w.sched_end && isoDay(w.due) <= D.addDays(today, 3))));
  const backlogMin = open.filter((w) => w.status !== 'qc').reduce((a, w) => a + (S.duration(w) || 0), 0);
  const unknownEst = open.filter((w) => w.status !== 'qc' && S.duration(w) === null).length;
  const cap = await S.capacity({ query }, D.startOfWeek(today), 14);
  const { rows: waitMat } = await query(`SELECT DISTINCT o.order_id, o.order_number, cu.display_name AS customer FROM coil_line_needs n JOIN orders o USING (order_id) JOIN customers cu USING (customer_id)
    WHERE o.status IN ('confirmed', 'in_production') AND (n.short_lf > 0 OR n.incoming_lf > 0) ORDER BY o.order_number`);
  const Controls = require('../controls');
  const waitPay = [];
  const { rows: actives } = await query(`SELECT o.order_id, o.order_number, cu.display_name AS customer FROM orders o JOIN customers cu USING (customer_id)
    WHERE o.status IN ('confirmed', 'in_production') ORDER BY o.order_number`);
  for (const o of actives) {
    const p = (await Controls.problems({ query }, o.order_id, 'produce')).filter((x) => ['credit_hold', 'deposit'].includes(x.kind));
    const ok = await Controls.approvedKinds({ query }, o.order_id);
    const left = p.filter((x) => !ok.has(x.kind));
    if (left.length) waitPay.push({ ...o, why: left.map((x) => (x.kind === 'deposit' ? 'Deposit' : 'Credit hold')).join(', ') });
  }
  const { rows: waitQc } = await query(`SELECT w.work_order_id, w.seq, o.order_number, cu.display_name AS customer, c.name AS center_name, w.actual_finish
    FROM work_orders w JOIN orders o USING (order_id) JOIN customers cu USING (customer_id) JOIN work_centers c USING (work_center_id) WHERE w.status = 'qc' ORDER BY w.actual_finish`);
  const { rows: waitPack } = await query(`SELECT o.order_id, o.order_number, cu.display_name AS customer, o.need_by FROM orders o JOIN customers cu USING (customer_id)
    WHERE o.status = 'in_production' AND NOT EXISTS (SELECT 1 FROM work_orders w WHERE w.order_id = o.order_id AND w.status IN ('planned', 'in_progress', 'on_hold', 'qc'))
      AND EXISTS (SELECT 1 FROM work_orders w WHERE w.order_id = o.order_id AND w.status = 'done') ORDER BY o.need_by NULLS LAST`);
  const { rows: estAct } = await query(`SELECT c.name, count(*) AS n, round(avg(w.actual_minutes)) AS actual, round(avg(COALESCE(w.manual_minutes, w.est_minutes))) AS est
    FROM work_orders w JOIN work_centers c USING (work_center_id) WHERE w.actual_minutes IS NOT NULL AND COALESCE(w.manual_minutes, w.est_minutes) IS NOT NULL
      AND w.actual_finish > now() - interval '90 days' GROUP BY c.name ORDER BY c.name`);
  return { today, todays, doneToday, upcoming, late, atRisk, backlogMin, unknownEst, cap, waitMat, waitPay, waitQc, waitPack, estAct };
}

router.get('/schedule/dashboard', gate(canView), async (req, res) => {
  await freshenEstimates();
  const d = await dashData();
  const woLink = (w) => html`<a href="/work-orders/${w.work_order_id}">${w.order_number}-W${w.seq}</a>`;
  const box = (title, n, body) => html`<div class="card dash-box"><h2 style="margin-top:0">${title} <span class="muted">(${n})</span></h2>${body}</div>`;
  const list = (rows, fn) => (rows.length ? html`<ul class="plain">${rows.slice(0, 15).map((r) => html`<li>${fn(r)}</li>`)}${rows.length > 15 ? html`<li class="muted">and ${rows.length - 15} more</li>` : ''}</ul>` : html`<p class="muted">None.</p>`);
  res.send(layout({
    title: 'Production dashboard', active: '/schedule',
    body: html`<div class="page-head"><h1>Production dashboard</h1></div>${tabs('/schedule/dashboard')}
    <div class="sched-summary">${d.cap.map((c) => html`<div class="${c.overloaded ? 'over' : ''}"><strong>${c.center.name}</strong>
      <span>This week and next: ${hours(c.total.scheduled)} of ${hours(c.total.available)}</span>
      <span>${c.total.available ? `${Math.round((c.total.scheduled / c.total.available) * 100)}% used · ${hours(Math.max(0, c.total.available - c.total.scheduled))} free` : 'no hours set'}</span>
      ${c.overloaded ? html`<span class="slabel late">Overloaded</span>` : ''}</div>`)}</div>
    <p>Backlog: <strong>${hours(d.backlogMin)}</strong> of open work${d.unknownEst ? html` <span class="warn-text">(plus ${d.unknownEst} jobs with no estimate: set speeds on Setup)</span>` : ''}.</p>
    <div class="dash">
      ${box('Scheduled today', d.todays.length, list(d.todays, (w) => html`${hm(w.starts_at)} ${woLink(w)} ${w.customer} · ${w.center_name} <span class="slabel">${WorkOrders.STATUS_LABEL[w.status]}</span>`))}
      ${box('Finished today', d.doneToday.length, list(d.doneToday, (w) => html`${woLink(w)} ${w.customer} · ${w.center_name}${w.actual_minutes ? ` · ${hours(w.actual_minutes)} actual vs ${hours(w.manual_minutes || w.est_minutes)} est.` : ''}`))}
      ${box('Late', d.late.length, list(d.late, (w) => html`${woLink(w)} ${w.customer} · due ${date(w.due)} · ${w.center_name}`))}
      ${box('At risk', d.atRisk.length, list(d.atRisk, (w) => html`${woLink(w)} ${w.customer} · due ${date(w.due)} · ${w.sched_end ? `scheduled to ${nice(D.local(w.sched_end).date)}` : 'not scheduled'}`))}
      ${box('Coming up (next 7 days)', d.upcoming.length, list(d.upcoming, (w) => html`${nice(D.local(w.starts_at).date)} ${hm(w.starts_at)} ${woLink(w)} ${w.customer} · ${w.center_name}${w.firm ? '' : ' (tentative)'}`))}
      ${box('Waiting for material', d.waitMat.length, list(d.waitMat, (o) => html`<a href="/orders/${o.order_id}">${o.order_number}</a> ${o.customer}`))}
      ${box('Waiting for payment', d.waitPay.length, list(d.waitPay, (o) => html`<a href="/orders/${o.order_id}">${o.order_number}</a> ${o.customer} · ${o.why}`))}
      ${box('Waiting for QC', d.waitQc.length, list(d.waitQc, (w) => html`${woLink(w)} ${w.customer} · ${w.center_name}`))}
      ${box('Made, waiting to be packed', d.waitPack.length, list(d.waitPack, (o) => html`<a href="/orders/${o.order_id}/pack">${o.order_number}</a> ${o.customer}${o.need_by ? ` · need by ${date(o.need_by)}` : ''}`))}
      ${box('Estimated vs actual (90 days)', d.estAct.length, d.estAct.length ? html`<table class="list small"><thead><tr><th>Machine</th><th>Jobs</th><th>Avg est.</th><th>Avg actual</th></tr></thead><tbody>
        ${d.estAct.map((r) => html`<tr><td>${r.name}</td><td>${num(r.n)}</td><td>${hours(r.est)}</td><td>${hours(r.actual)}</td></tr>`)}</tbody></table>` : html`<p class="muted">Nothing timed yet. Times come from Start / Pause / Finished on work orders.</p>`)}
    </div>`,
  }));
});

// ---- shop screen (no money) -----------------------------------------------------------------
router.get('/schedule/shop', gate(canView), async (req, res) => {
  const center = Number(req.query.center) || null;
  const today = D.today();
  const { rows: centers } = await query('SELECT * FROM work_centers WHERE active AND ($1::int IS NULL OR work_center_id = $1) ORDER BY sort_order, name', [center]);
  const { rows: blocks } = await query(`SELECT DISTINCT ON (w.work_order_id) w.work_order_id, w.seq, w.status, w.operator, o.order_number, o.job_name, cu.display_name AS customer,
      b.work_center_id, b.starts_at, b.firm, COALESCE(o.promised_on, o.need_by) AS due,
      (SELECT string_agg(DISTINCT col.label, ', ') FROM work_order_lines wl JOIN order_items oi USING (order_item_id) JOIN v_colors col ON col.color_id = oi.color_id WHERE wl.work_order_id = w.work_order_id) AS colors,
      (SELECT kind FROM work_order_time t WHERE t.work_order_id = w.work_order_id AND t.ended_at IS NULL) AS clock
    FROM schedule_blocks b JOIN work_orders w USING (work_order_id) JOIN orders o USING (order_id) JOIN customers cu USING (customer_id)
    WHERE b.ends_at > $1 AND b.starts_at < $2 AND w.status IN ('planned', 'in_progress', 'on_hold', 'qc') ORDER BY w.work_order_id, b.starts_at`,
  [D.at(today), D.at(D.addDays(today, 3))]);
  const { rows: down } = await query(`SELECT d.*, c.machine_group FROM work_center_downtime d JOIN work_centers c USING (work_center_id) WHERE d.starts_at <= now() AND COALESCE(d.ends_at, 'infinity') > now()`);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Only machines with something on (or down): a TV can't fit every work center.
  const shown = center ? centers : centers.filter((c) => blocks.some((b) => b.work_center_id === c.work_center_id) || down.some((x) => x.work_center_id === c.work_center_id));
  const cols = shown.map((c) => {
    const mine = blocks.filter((b) => b.work_center_id === c.work_center_id).sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));
    const dn = down.find((x) => x.work_center_id === c.work_center_id);
    return `<section class="col"><h2>${esc(c.name)}</h2>${dn ? `<div class="down">DOWN: ${esc(dn.reason)}</div>` : ''}
      ${mine.length ? mine.map((b) => {
    const day = D.local(b.starts_at).date;
    const status = b.status === 'on_hold' ? 'ON HOLD' : b.status === 'qc' ? 'WAITING FOR QC' : b.clock === 'run' ? 'RUNNING' : b.clock === 'paused' ? 'PAUSED' : b.clock === 'down' ? 'DOWN' : b.status === 'in_progress' ? 'STARTED' : b.firm ? 'READY' : 'TENTATIVE';
    const late = b.due && isoDay(b.due) < today;
    return `<div class="job ${b.clock === 'run' ? 'run' : ''} ${late ? 'late' : ''}"><div class="top"><b>${esc(b.order_number)}-W${b.seq}</b><span class="st">${status}</span></div>
          <div>${esc(b.customer)}${b.job_name ? ` · ${esc(b.job_name)}` : ''}</div>
          <div class="muted">${day === today ? 'Today' : esc(nice(day))} ${esc(hm(b.starts_at))}${b.operator ? ` · ${esc(b.operator)}` : ''}${b.colors ? ` · ${esc(b.colors)}` : ''}${late ? ' · LATE' : ''}</div></div>`;
  }).join('') : '<p class="muted">Nothing scheduled.</p>'}</section>`;
  }).join('');
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="120"><title>Shop schedule · HPCM</title><link rel="stylesheet" href="/schedule-tv.css"></head>
<body class="tv"><header><img src="/logo.svg" alt="HPCM" class="logo"><h1>Production schedule</h1><span class="clock">${esc(nice(today))}</span></header>
<main class="cols">${cols || '<p class="muted">Nothing on the schedule for today or the next two days.</p>'}</main></body></html>`);
});

// ---- setup ----------------------------------------------------------------------------------
const numOrNull = (v) => (String(v ?? '').trim() === '' ? null : Number(v));
router.get('/schedule/setup', gate(canView), async (req, res) => {
  const { rows: centers } = await query('SELECT * FROM work_centers ORDER BY active DESC, sort_order, name');
  const { rows: speeds } = await query(`SELECT s.*, p.name AS product_name, pp.name AS profile_name FROM work_center_speeds s
    LEFT JOIN products p USING (product_id) LEFT JOIN panel_profiles pp ON pp.profile_id = s.profile_id ORDER BY s.work_center_id, s.speed_id`);
  const { rows: hrs } = await query('SELECT h.*, c.name AS center_name FROM work_hours h LEFT JOIN work_centers c USING (work_center_id) ORDER BY h.work_center_id NULLS FIRST, h.weekday, h.starts');
  const { rows: hol } = await query("SELECT * FROM shop_holidays WHERE day >= current_date - 30 ORDER BY day");
  const { rows: profiles } = await query('SELECT profile_id, name FROM panel_profiles WHERE active ORDER BY name');
  const { rows: gauges } = await query('SELECT gauge_id, gauge FROM gauges ORDER BY gauge');
  const { rows: cats } = await query("SELECT DISTINCT category FROM products WHERE active ORDER BY 1");
  const { rows: prods } = await query("SELECT product_id, name FROM products WHERE active AND category IN ('panel', 'trim', 'custom_trim', 'downspout', 'flat_sheet') ORDER BY name");
  const { rows: [buf] } = await query("SELECT value FROM app_settings WHERE key = 'schedule_buffer_days'");
  const { rows: [blk] } = await query("SELECT value FROM app_settings WHERE key = 'schedule_block_short_material'");
  const edit = canFirm();
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const unsetList = (c) => {
    const u = S.CENTER_FIELDS.filter(([k]) => c[k] === null || c[k] === undefined).map(([, l]) => l);
    if (!speeds.some((s) => s.work_center_id === c.work_center_id)) u.unshift('speeds');
    if (!hrs.some((h) => h.work_center_id === c.work_center_id) && !hrs.some((h) => h.work_center_id === null)) u.push('working hours');
    return u;
  };
  const f = (c, k, label, step = '1') => html`<label>${label}<input name="${k}" type="number" step="${step}" min="0" value="${c[k] ?? ''}" placeholder="not set" ${edit ? '' : 'disabled'}></label>`;
  res.send(layout({
    title: 'Schedule setup', active: '/schedule',
    body: html`<div class="page-head"><h1>Schedule setup</h1></div>${tabs('/schedule/setup')}${notices(req)}
    <p class="muted">Nothing here is filled in with made-up numbers: blank means <strong>not set</strong>, and work on that machine shows "no estimate" until its speeds are in.
      ${edit ? '' : 'Only a manager can change these.'}</p>
    <div class="card"><h2 style="margin-top:0">Shop-wide</h2>
      <form method="post" action="/schedule/setup/settings" class="form-row">
        <label>Days to spare added to estimated completion<input name="buffer" type="number" min="0" max="30" value="${buf ? buf.value : '1'}" ${edit ? '' : 'disabled'}></label>
        <label class="check"><input type="checkbox" name="block_short" value="on" ${blk && blk.value === 'on' ? 'checked' : ''} ${edit ? '' : 'disabled'}> Don't let a job start while its coil is short or still on the way</label>
        ${edit ? html`<button class="btn">Save</button>` : ''}</form></div>

    ${centers.map((c) => {
    const u = unsetList(c);
    return html`<details class="card" id="center-${c.work_center_id}" ${req.query.center === String(c.work_center_id) ? 'open' : ''}><summary><strong>${c.name}</strong> ${c.active ? '' : html`<span class="muted">(inactive)</span>`}
      ${u.includes('speeds') ? html` <span class="sflag stop">No speeds yet: no estimates</span>` : html` <span class="sflag ok">Speeds set</span>`}
      ${u.filter((x) => x !== 'speeds').length ? html` <span class="small muted">Not set (counted as 0): ${u.filter((x) => x !== 'speeds').join(', ')}</span>` : ''}</summary>
      <form method="post" action="/schedule/setup/centers/${c.work_center_id}" class="form-grid" style="margin-top:.8rem">
        <label>Name<input name="name" value="${c.name}" required ${edit ? '' : 'disabled'}></label>
        <label>Equipment ID<input name="equipment_id" value="${c.equipment_id || ''}" ${edit ? '' : 'disabled'}></label>
        <label>Machine<input name="machine" value="${c.machine || ''}" ${edit ? '' : 'disabled'}></label>
        <label>Tooling<input name="tooling" value="${c.tooling || ''}" ${edit ? '' : 'disabled'}></label>
        <label>Department<input name="department" value="${c.department || ''}" ${edit ? '' : 'disabled'}></label>
        <label>Shares a machine with (same name = one machine)<input name="machine_group" value="${c.machine_group}" required ${edit ? '' : 'disabled'}></label>
        <label>Gauges it runs (none ticked = any)<span class="form-row">${gauges.map((g) => html`<label class="check"><input type="checkbox" name="gauge_ids" value="${g.gauge_id}" ${(c.gauge_ids || []).includes(g.gauge_id) ? 'checked' : ''} ${edit ? '' : 'disabled'}> ${g.gauge}</label>`)}</span></label>
        ${f(c, 'min_width_in', 'Narrowest coil (in)', '0.001')}${f(c, 'max_width_in', 'Widest coil (in)', '0.001')}
        ${f(c, 'min_length_in', 'Shortest piece (in)', '0.01')}${f(c, 'max_length_in', 'Longest piece (in)', '0.01')}
        ${f(c, 'setup_min', 'Setup (min per job)', '0.1')}${f(c, 'tooling_change_min', 'Tooling / profile change (min)', '0.1')}
        ${f(c, 'coil_change_min', 'Coil change (min)', '0.1')}${f(c, 'color_change_min', 'Color change (min)', '0.1')}
        ${f(c, 'cleanup_min', 'Cleanup (min per job)', '0.1')}${f(c, 'handling_min_per_line', 'Handling (min per line)', '0.1')}
        ${f(c, 'qc_min', 'QC check (min per job)', '0.1')}${f(c, 'pack_min', 'Packing (min per job)', '0.1')}
        ${f(c, 'downtime_pct', 'Expected downtime (%)', '0.1')}${f(c, 'efficiency_pct', 'Efficiency (%)', '0.1')}
        ${f(c, 'operators_needed', 'Operators needed', '1')}
        <label class="check"><input type="checkbox" name="on_site" value="1" ${c.on_site ? 'checked' : ''} ${edit ? '' : 'disabled'}> Runs on site (trailer)</label>
        <label class="check"><input type="checkbox" name="active" value="1" ${c.active ? 'checked' : ''} ${edit ? '' : 'disabled'}> Active</label>
        ${edit ? html`<div class="span2 actions"><button class="btn primary">Save ${c.name}</button></div>` : ''}
      </form>
      <h3>Speeds</h3>
      <p class="small muted">The most specific one is used: an item, then a profile, then a kind of item, then "everything else" on this machine.
        Feet per minute is for running footage; seconds per piece and per bend for brakes and cut-offs; minutes per line for anything else.</p>
      <table class="list small"><thead><tr><th>For</th><th>Feet / min</th><th>Sec / piece</th><th>Sec / bend</th><th>Min / line</th><th>Note</th><th></th></tr></thead><tbody>
      ${speeds.filter((s) => s.work_center_id === c.work_center_id).map((s) => html`<tr><td>${s.product_name || s.profile_name || (s.category ? `All ${s.category.replace('_', ' ')}` : 'Everything else')}</td>
        <td>${s.ft_per_min ?? ''}</td><td>${s.sec_per_piece ?? ''}</td><td>${s.sec_per_bend ?? ''}</td><td>${s.min_per_line ?? ''}</td><td>${s.note || ''}</td>
        <td>${edit ? html`<form method="post" action="/schedule/setup/speeds/${s.speed_id}/delete" class="inline"><button class="btn small">Remove</button></form>` : ''}</td></tr>`)}
      </tbody></table>
      ${edit ? html`<form method="post" action="/schedule/setup/speeds" class="form-row">
        <input type="hidden" name="work_center_id" value="${c.work_center_id}">
        <select name="for"><option value="">Everything else on this machine</option>
          <optgroup label="Profile">${profiles.map((p) => html`<option value="profile:${p.profile_id}">${p.name}</option>`)}</optgroup>
          <optgroup label="Kind of item">${cats.map((x) => html`<option value="category:${x.category}">${x.category.replace('_', ' ')}</option>`)}</optgroup>
          <optgroup label="One item">${prods.map((p) => html`<option value="product:${p.product_id}">${p.name}</option>`)}</optgroup></select>
        <input name="ft_per_min" type="number" step="0.01" min="0" placeholder="Feet/min">
        <input name="sec_per_piece" type="number" step="0.1" min="0" placeholder="Sec/piece">
        <input name="sec_per_bend" type="number" step="0.1" min="0" placeholder="Sec/bend">
        <input name="min_per_line" type="number" step="0.1" min="0" placeholder="Min/line">
        <input name="note" placeholder="Note (e.g. timed 12/23)">
        <button class="btn">Add speed</button></form>` : ''}
      <h3>Working hours</h3>
      ${hrs.some((h) => h.work_center_id === c.work_center_id) ? html`<ul class="plain small">${hrs.filter((h) => h.work_center_id === c.work_center_id).map((h) => html`<li>${DAYS[h.weekday]} ${String(h.starts).slice(0, 5)} to ${String(h.ends).slice(0, 5)} ${h.label || ''}
        ${edit ? html`<form method="post" action="/schedule/setup/hours/${h.hours_id}/delete" class="inline"><button class="btn small">Remove</button></form>` : ''}</li>`)}</ul>`
    : html`<p class="small muted">Uses the shop's hours.</p>`}
    </details>`;
  })}

    <div class="card"><h2 style="margin-top:0">Shop hours and shifts</h2>
      <p class="small muted">Used by every machine that has no hours of its own. A machine with two shifts gets two rows a day. Times are shop time (Mountain); daylight saving is handled.</p>
      <ul class="plain">${hrs.filter((h) => h.work_center_id === null).map((h) => html`<li>${DAYS[h.weekday]} ${String(h.starts).slice(0, 5)} to ${String(h.ends).slice(0, 5)} <span class="muted">${h.label || ''}</span>
        ${edit ? html`<form method="post" action="/schedule/setup/hours/${h.hours_id}/delete" class="inline"><button class="btn small">Remove</button></form>` : ''}</li>`)}</ul>
      ${edit ? html`<form method="post" action="/schedule/setup/hours" class="form-row">
        <select name="work_center_id"><option value="">Whole shop</option>${centers.map((c) => html`<option value="${c.work_center_id}">${c.name} only</option>`)}</select>
        <select name="weekday" multiple size="3">${DAYS.map((dd, i) => html`<option value="${i}" ${i >= 1 && i <= 5 ? 'selected' : ''}>${dd}</option>`)}</select>
        <input type="time" name="starts" required value="07:00"><input type="time" name="ends" required value="15:30">
        <input name="label" placeholder="Shift name"><button class="btn">Add hours</button></form>` : ''}</div>

    <div class="card"><h2 style="margin-top:0">Holidays and days closed</h2>
      <ul class="plain">${hol.map((h) => html`<li>${date(h.day)} ${h.name} ${edit ? html`<form method="post" action="/schedule/setup/holidays/delete" class="inline"><input type="hidden" name="day" value="${isoDay(h.day)}"><button class="btn small">Remove</button></form>` : ''}</li>`)}</ul>
      ${edit ? html`<form method="post" action="/schedule/setup/holidays" class="form-row"><input type="date" name="day" required><input name="name" placeholder="Christmas" required><button class="btn">Add</button></form>` : ''}</div>`,
  }));
});

const setupAct = (fn, to = '/schedule/setup') => async (req, res) => {
  try {
    const r = await tx((db) => fn(db, req.body || {}, req));
    go(res, typeof r === 'string' ? r : to, { notice: 'Saved.' });
  } catch (err) {
    if (!known(err) && err.code !== '23505' && err.code !== '23514' && err.code !== '22P02') throw err;
    go(res, to, { error: err.code === '23505' ? 'That is already there.' : err.code ? 'Check the numbers.' : err.message });
  }
};
// After a change to a machine, its open work's estimates are worked out again.
const restimate = (db, centerId) => db.query(`UPDATE work_orders SET est_at = NULL WHERE status IN ('planned', 'in_progress', 'on_hold') ${centerId ? 'AND work_center_id = $1' : ''}`, centerId ? [centerId] : []);

router.post('/schedule/setup/settings', gate(canFirm), setupAct(async (db, b) => {
  const buf = Math.max(0, Math.min(30, Math.round(Number(b.buffer) || 0)));
  await db.query(`INSERT INTO app_settings (key, value) VALUES ('schedule_buffer_days', $1), ('schedule_block_short_material', $2)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [String(buf), b.block_short === 'on' ? 'on' : '']);
}));
router.post('/schedule/setup/centers/:id(\\d+)', gate(canFirm), setupAct(async (db, b, req) => {
  const id = Number(req.params.id);
  const fields = ['min_width_in', 'max_width_in', 'min_length_in', 'max_length_in', 'setup_min', 'tooling_change_min', 'coil_change_min', 'color_change_min',
    'cleanup_min', 'handling_min_per_line', 'qc_min', 'pack_min', 'downtime_pct', 'efficiency_pct', 'operators_needed'];
  const vals = fields.map((k) => numOrNull(b[k]));
  if (vals.some((v) => v !== null && !(v >= 0))) throw new ScheduleError('Numbers can\'t be negative.');
  if (numOrNull(b.efficiency_pct) === 0) throw new ScheduleError('Efficiency can\'t be 0%.');
  const name = String(b.name || '').trim();
  const group = String(b.machine_group || '').trim().toUpperCase();
  if (!name || !group) throw new ScheduleError('A name and a machine are needed.');
  await db.query(`UPDATE work_centers SET name = $2, equipment_id = $3, machine = $4, tooling = $5, department = $6, machine_group = $7,
      gauge_ids = $8, on_site = $9, active = $10, ${fields.map((k, i) => `${k} = $${i + 11}`).join(', ')}, updated_by = $${fields.length + 11}, updated_at = now()
    WHERE work_center_id = $1`,
  [id, name, String(b.equipment_id || '').trim() || null, String(b.machine || '').trim() || null, String(b.tooling || '').trim() || null,
    String(b.department || '').trim() || null, group, [].concat(b.gauge_ids || []).map(Number).filter(Boolean), b.on_site === '1', b.active === '1', ...vals, userName()]);
  await restimate(db, id);
  return `/schedule/setup?center=${id}#center-${id}`;
}));
router.post('/schedule/setup/speeds', gate(canFirm), setupAct(async (db, b) => {
  const [kind, val] = String(b.for || '').split(':');
  const v = ['ft_per_min', 'sec_per_piece', 'sec_per_bend', 'min_per_line'].map((k) => numOrNull(b[k]));
  if (v.every((x) => x === null)) throw new ScheduleError('Enter at least one speed.');
  if (v.some((x) => x !== null && !(x >= 0)) || v[0] === 0) throw new ScheduleError('Check the numbers.');
  const center = Number(b.work_center_id);
  await db.query(`INSERT INTO work_center_speeds (work_center_id, profile_id, product_id, category, ft_per_min, sec_per_piece, sec_per_bend, min_per_line, note)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [center, kind === 'profile' ? Number(val) : null, kind === 'product' ? Number(val) : null,
    kind === 'category' ? val : null, ...v, String(b.note || '').trim() || null]);
  await restimate(db, center);
  return `/schedule/setup?center=${center}#center-${center}`;
}));
router.post('/schedule/setup/speeds/:id(\\d+)/delete', gate(canFirm), setupAct(async (db, b, req) => {
  const { rows: [s] } = await db.query('DELETE FROM work_center_speeds WHERE speed_id = $1 RETURNING work_center_id', [Number(req.params.id)]);
  if (s) await restimate(db, s.work_center_id);
  return s ? `/schedule/setup?center=${s.work_center_id}#center-${s.work_center_id}` : '/schedule/setup';
}));
router.post('/schedule/setup/hours', gate(canFirm), setupAct(async (db, b) => {
  const days = [].concat(b.weekday || []).map(Number).filter((d) => d >= 0 && d <= 6);
  if (!days.length) throw new ScheduleError('Pick the days.');
  if (!/^\d{2}:\d{2}$/.test(b.starts || '') || !/^\d{2}:\d{2}$/.test(b.ends || '') || b.ends <= b.starts) throw new ScheduleError('The end has to be after the start (same day).');
  for (const d of days) {
    await db.query('INSERT INTO work_hours (work_center_id, weekday, starts, ends, label) VALUES ($1, $2, $3, $4, $5)',
      [Number(b.work_center_id) || null, d, b.starts, b.ends, String(b.label || '').trim() || null]);
  }
}));
router.post('/schedule/setup/hours/:id(\\d+)/delete', gate(canFirm), setupAct(async (db, b, req) => {
  await db.query('DELETE FROM work_hours WHERE hours_id = $1', [Number(req.params.id)]);
}));
router.post('/schedule/setup/holidays', gate(canFirm), setupAct(async (db, b) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.day || '') || !String(b.name || '').trim()) throw new ScheduleError('Enter the day and what it is.');
  await db.query('INSERT INTO shop_holidays (day, name) VALUES ($1, $2) ON CONFLICT (day) DO UPDATE SET name = EXCLUDED.name', [b.day, String(b.name).trim()]);
}));
router.post('/schedule/setup/holidays/delete', gate(canFirm), setupAct(async (db, b) => {
  await db.query('DELETE FROM shop_holidays WHERE day = $1', [b.day]);
}));

module.exports = router;
module.exports.woSection = woSection;
module.exports.orderSection = orderSection;
