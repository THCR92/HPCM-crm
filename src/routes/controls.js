// Credit and margin screens (Tyler 2026-12-22): the order page section, approving exceptions,
// a customer's credit terms and pricing agreements, and the margin settings.
const { query, tx } = require('../db');
const { html } = require('../html');
const { need, can, userName } = require('../auth');
const Controls = require('../controls');

const router = require('../async-router')();
const money = (n) => (n === null || n === undefined ? '' : `${Number(n) < 0 ? '−' : ''}$${Math.abs(Number(n)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const when = (d) => (d ? new Date(d).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' }) : '');
const CATEGORY_LABEL = { panel: 'Panels', trim: 'Trim', custom_trim: 'Custom trim', downspout: 'Gutter supplies', flat_sheet: 'Flat sheets',
  accessory: 'Accessories', fastener: 'Screws and fasteners', boot: 'Boots', jack: 'Jacks', closure: 'Closures' };
const catLabel = (c) => CATEGORY_LABEL[c] || String(c).replace(/_/g, ' ');

// The credit position, as a few lines (for the order and customer pages).
function creditLines(cr, { showOrder = true } = {}) {
  if (!cr) return '';
  const bal = cr.balance === null ? html`<span class="warn-text">not read from QuickBooks yet</span>`
    : html`${money(cr.balance)} <span class="muted small">(read ${when(cr.balance_at)}${cr.stale ? html`, <span class="warn-text">out of date</span>` : ''})</span>`;
  return html`<dl class="details">
    <dt>Credit limit</dt><dd>${cr.limit === null ? html`<span class="muted">None set (not checked)</span>` : money(cr.limit)}${cr.hold ? html` <strong class="warn-text">On credit hold</strong>` : ''}</dd>
    <dt>Owed in QuickBooks</dt><dd>${bal}</dd>
    <dt>Taken, not invoiced</dt><dd>${money(cr.commitments)}${cr.open.length ? html` <span class="muted small">(${cr.open.map((o) => o.order_number).join(', ')})</span>` : ''}</dd>
    ${showOrder ? html`<dt>This order</dt><dd>${money(cr.proposed)}</dd>` : ''}
    ${cr.limit !== null ? html`<dt>Available</dt><dd>${money(cr.available)}${showOrder && cr.over ? html` <strong class="warn-text">This order is over it</strong>` : ''}</dd>` : ''}
  </dl>`;
}

// On the order page: credit, deposit, margin (with the 'costs' permission), what would stop it
// going ahead, and exceptions approved.
async function orderSection(o) {
  if (!can('prices')) return '';
  const db = { query };
  const cr = await Controls.credit(db, o.customer_id, { orderId: o.order_id });
  const dep = await Controls.deposit(db, o.order_id);
  const est = can('costs') ? await Controls.estimate(db, o.order_id) : null;
  const stage = o.status === 'quote' ? 'order' : ['confirmed', 'in_production', 'ready'].includes(o.status) ? 'produce' : null;
  const found = stage ? await Controls.problems(db, o.order_id, stage) : [];
  const ok = await Controls.approvedKinds(db, o.order_id);
  const { rows: exceptions } = await query(`SELECT e.*, abs(e.order_total - t.grand_total) < 0.01 AS current
    FROM order_exceptions e JOIN v_order_totals t USING (order_id) WHERE e.order_id = $1 ORDER BY e.exception_id`, [o.order_id]);
  const custDep = dep ? null : (await query('SELECT deposit_required_pct FROM customers WHERE customer_id = $1', [o.customer_id])).rows[0];
  const blocking = found.filter((p) => !ok.has(p.kind));
  const showCosts = est && (est.lines.length > 0);
  return html`
  <section class="no-print card" id="controls">
    <h2>Credit and margin</h2>
    ${blocking.length ? html`<div class="alert">${stage === 'order' ? 'Before this can be ordered:' : 'Before work starts or it goes out:'}
      <ul>${blocking.map((p) => html`<li>${p.message}</li>`)}</ul></div>` : ''}
    ${creditLines(cr)}
    ${dep ? html`<p>Deposit before work starts: <strong>${dep.pct}%</strong> (${money(dep.required)}). Paid ${money(dep.paid)}${
      dep.short > 0.004 ? html`, <span class="warn-text">${money(dep.short)} still to pay</span>` : ' ✓'}.</p>`
    : custDep && custDep.deposit_required_pct !== null && o.status === 'quote'
      ? html`<p>This customer pays a <strong>${Number(custDep.deposit_required_pct)}%</strong> deposit before work starts.</p>` : ''}
    ${showCosts ? html`
    <details ${est.problems.length ? 'open' : ''}><summary>Estimated cost and margin: <strong>${est.margin_pct === null ? 'no costs yet' : `${est.margin_pct}%`}</strong>
      ${est.min_margin !== null ? html`<span class="muted small">(minimum ${est.min_margin}%)</span>` : ''}
      ${est.uncosted.length ? html`<span class="muted small">· ${est.uncosted.length} line${est.uncosted.length === 1 ? '' : 's'} with no cost</span>` : ''}</summary>
      <p class="muted small">Only Admins and people with "See estimated costs and margins" see this. Coil lines use the coil footage
        (with the waste allowance) at what that coil cost, plus freight, plus the machine's cost per foot. The margin counts lines
        that have a cost.</p>
      <div class="table-wrap"><table class="list"><thead><tr><th class="num">Line</th><th>Item</th><th class="num">Sells for</th><th class="num">Material</th>
        <th class="num">Shop</th><th class="num">Margin</th><th>Cost from</th></tr></thead><tbody>
        ${est.lines.map((l) => html`<tr><td class="num">${l.line_no}</td><td>${l.name}</td><td class="num">${money(l.revenue)}</td>
          <td class="num">${l.costed ? money(l.material) : html`<span class="warn-text">no cost</span>`}</td>
          <td class="num">${l.costed ? money(l.shop) : ''}${l.shop_missing ? html` <span class="muted small" title="No cost per foot set on its work center">?</span>` : ''}</td>
          <td class="num">${l.costed && l.revenue > 0 ? `${Math.round(((l.revenue - l.cost) / l.revenue) * 1000) / 10}%` : ''}</td>
          <td class="small muted">${l.source || ''}</td></tr>`)}
      </tbody></table></div>
      <p>Costed lines sell for ${money(est.revenue)} and cost about ${money(est.cost)}: ${money(est.revenue - est.cost)} margin.
        ${o.est_costed_at ? html`<span class="muted small">When ordered: ${o.est_margin_pct === null ? 'no costs' : `${Number(o.est_margin_pct)}%`} (${money(o.est_cost)}).</span>` : ''}</p>
      ${est.categories.length > 1 || est.categories.some((c) => c.floor !== null) ? html`<p class="small">${est.categories.map((c) => html`${catLabel(c.category)} ${c.margin_pct}%${
        c.floor !== null ? html` <span class="muted">(min ${c.floor}%)</span>` : ''}`).reduce((a, b) => html`${a} · ${b}`)}</p>` : ''}
    </details>` : ''}
    ${exceptions.length ? html`<h3>Exceptions</h3><ul class="small">${exceptions.map((e) => html`<li>
      <strong>${Controls.KIND_LABEL[e.kind]}</strong> approved by ${e.approved_by}, ${when(e.approved_at)}: “${e.reason}”
      <span class="muted">at ${money(e.order_total)}${e.revoked_at ? `, taken back by ${e.revoked_by}` : !e.current ? ', the total has changed since, so it no longer counts' : ''}</span>
      ${!e.revoked_at && e.current && can('credit') ? html`<form method="post" action="/orders/${o.order_id}/exceptions/${e.exception_id}/revoke" class="inline">
        <button class="btn small link">Take back</button></form>` : ''}</li>`)}</ul>` : ''}
    ${blocking.length && can('credit') ? html`
    <form method="post" action="/orders/${o.order_id}/exceptions" class="stack">
      <p><strong>Approve an exception</strong> <span class="muted small">(it counts for this order at today's total; a change needs a new one)</span></p>
      ${blocking.map((p) => html`<label class="check"><input type="checkbox" name="kind" value="${p.kind}" checked> ${Controls.KIND_LABEL[p.kind]}</label>`)}
      <label>Why<textarea name="reason" rows="2" required maxlength="1000" placeholder="e.g. Paid by check today; long-time customer"></textarea></label>
      <button class="btn primary">Approve exception</button>
    </form>` : ''}
  </section>`;
}

router.post('/orders/:id(\\d+)/exceptions', need('credit'), async (req, res) => {
  const id = Number(req.params.id);
  const kinds = [].concat(req.body.kind || []).filter((k) => Controls.KIND_LABEL[k]);
  const back = (msg, err) => res.redirect(`/orders/${id}?${err ? 'status_error' : 'note'}=${encodeURIComponent(msg)}#controls`);
  if (!kinds.length) return back('Tick what to approve.', true);
  if (!String(req.body.reason || '').trim()) return back('Give a reason for the exception.', true);
  await tx(async (db) => { for (const k of kinds) await Controls.approveException(db, id, k, req.body.reason, userName()); });
  back('Exception approved. You can change the status now.');
});

router.post('/orders/:id(\\d+)/exceptions/:eid(\\d+)/revoke', need('credit'), async (req, res) => {
  await query('UPDATE order_exceptions SET revoked_by = $3, revoked_at = now() WHERE exception_id = $1 AND order_id = $2 AND revoked_at IS NULL',
    [req.params.eid, req.params.id, userName()]);
  res.redirect(`/orders/${req.params.id}#controls`);
});

// ---- customer page: credit terms and pricing agreements -------------------------------------
async function customerSection(c, req = { query: {} }) {
  if (!can('prices')) return '';
  const cr = await Controls.credit({ query }, c.customer_id);
  const { rows: deals } = await query(`SELECT a.*, p.name AS product_name,
      (${require('../customer-types').AGREEMENT_ACTIVE}) AS active
    FROM pricing_agreements a LEFT JOIN products p USING (product_id) WHERE a.customer_id = $1 ORDER BY a.agreement_id DESC`, [c.customer_id]);
  const { rows: log } = await query('SELECT * FROM customer_credit_log WHERE customer_id = $1 ORDER BY log_id DESC LIMIT 10', [c.customer_id]);
  const edit = can('credit');
  const { rows: products } = edit ? await query("SELECT product_id, name FROM products WHERE active AND category::text NOT IN ('delivery', 'service') ORDER BY name") : { rows: [] };
  const { rows: cats } = edit ? await query('SELECT DISTINCT category::text AS c FROM products WHERE active ORDER BY 1') : { rows: [] };
  return html`
  <section class="card" id="credit">
    <h2>Credit</h2>
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    ${creditLines(cr, { showOrder: false })}
    ${c.credit_hold ? html`<p class="warn-text">On credit hold${c.credit_hold_reason ? `: ${c.credit_hold_reason}` : ''} (${c.credit_hold_by || ''}, ${when(c.credit_hold_at)}).
      New orders and work starting need an Admin or Manager to approve an exception.</p>` : ''}
    <p>Deposit before work starts: ${c.deposit_required_pct === null ? html`<span class="muted">none</span>` : html`<strong>${Number(c.deposit_required_pct)}%</strong> of each order`}</p>
    ${edit ? html`<details><summary>Change credit terms</summary>
      <form method="post" action="/customers/${c.customer_id}/credit" class="stack">
        <label>Credit limit ($, blank for none)<input name="credit_limit" type="number" step="0.01" min="0" value="${c.credit_limit ?? ''}"></label>
        <label class="check"><input type="checkbox" name="credit_hold" value="1" ${c.credit_hold ? 'checked' : ''}> On credit hold</label>
        <label>Hold reason<input name="credit_hold_reason" value="${c.credit_hold_reason || ''}" maxlength="300"></label>
        <label>Deposit before work starts (% of the order, blank for none)<input name="deposit_required_pct" type="number" step="0.01" min="1" max="100" value="${c.deposit_required_pct ?? ''}"></label>
        <label>Why the change<input name="reason" required maxlength="500"></label>
        <button class="btn">Save credit terms</button>
        <p class="muted small">Orders already taken keep the deposit they were taken with.</p>
      </form></details>` : ''}
    ${log.length ? html`<details class="small"><summary>Credit changes</summary><ul>${log.map((l) => html`<li>${when(l.changed_at)}, ${l.changed_by}: ${
      Object.keys(l.after || {}).filter((k) => JSON.stringify((l.before || {})[k]) !== JSON.stringify(l.after[k]))
        .map((k) => `${k.replace(/_/g, ' ')} ${(l.before || {})[k] ?? 'none'} → ${l.after[k] ?? 'none'}`).join('; ')}${l.reason ? ` (“${l.reason}”)` : ''}</li>`)}</ul></details>` : ''}

    <h3>Pricing agreements</h3>
    <p class="muted small">A percent on list prices for this customer on one item or a whole category, in place of their usual premium.
      New quote lines use it; quotes and orders already written keep their prices.</p>
    ${deals.length ? html`<ul>${deals.map((a) => html`<li class="${a.active ? '' : 'muted'}">
      ${a.product_name || catLabel(a.category)}: <strong>${Number(a.adjust_pct) > 0 ? '+' : ''}${Number(a.adjust_pct)}%</strong>
      from ${a.starts_on}${a.ends_on ? ` to ${a.ends_on}` : ''}${a.ended_at ? `, ended ${when(a.ended_at)}` : ''}${a.note ? ` · ${a.note}` : ''} <span class="muted small">(${a.created_by || ''}${a.ended_by ? `, ended by ${a.ended_by}` : ''})</span>
      ${edit && a.active ? html`<form method="post" action="/customers/${c.customer_id}/agreements/${a.agreement_id}/end" class="inline"><button class="btn small link">End it</button></form>` : ''}
    </li>`)}</ul>` : html`<p class="muted">None.</p>`}
    ${edit ? html`<details><summary>Add an agreement</summary>
      <form method="post" action="/customers/${c.customer_id}/agreements" class="stack">
        <label>Item<select name="product_id"><option value="">(a whole category instead)</option>${products.map((p) => html`<option value="${p.product_id}">${p.name}</option>`)}</select></label>
        <label>Category<select name="category"><option value=""></option>${cats.map((r) => html`<option value="${r.c}">${catLabel(r.c)}</option>`)}</select></label>
        <label>Percent on list price (negative for a discount)<input name="adjust_pct" type="number" step="0.01" min="-99" max="500" required></label>
        <label>Starts<input name="starts_on" type="date"></label>
        <label>Ends (optional)<input name="ends_on" type="date"></label>
        <label>Note<input name="note" maxlength="300"></label>
        <button class="btn">Add agreement</button>
      </form></details>` : ''}
  </section>`;
}

const optNum = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : Number(v));
router.post('/customers/:id(\\d+)/credit', need('credit'), async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body;
  const back = (msg) => res.redirect(`/customers/${id}?${msg ? `error=${encodeURIComponent(msg)}` : 'saved=1'}#credit`);
  const limit = optNum(b.credit_limit);
  const dep = optNum(b.deposit_required_pct);
  if (limit !== null && !(limit >= 0)) return back('The credit limit must be a dollar amount.');
  if (dep !== null && !(dep > 0 && dep <= 100)) return back('The deposit must be between 1 and 100 percent.');
  const reason = String(b.reason || '').trim();
  if (!reason) return back('Say why the credit terms are changing.');
  const hold = b.credit_hold === '1';
  await tx(async (db) => {
    const { rows: [before] } = await db.query(`SELECT credit_limit, credit_hold, credit_hold_reason, deposit_required_pct FROM customers
      WHERE customer_id = $1 FOR UPDATE`, [id]);
    const { rows: [after] } = await db.query(`UPDATE customers SET credit_limit = $2, credit_hold = $3,
        credit_hold_reason = CASE WHEN $3 THEN $4 END,
        credit_hold_by = CASE WHEN $3 AND NOT credit_hold THEN $6 WHEN $3 THEN credit_hold_by END,
        credit_hold_at = CASE WHEN $3 AND NOT credit_hold THEN now() WHEN $3 THEN credit_hold_at END,
        deposit_required_pct = $5, credit_updated_by = $6, credit_updated_at = now()
      WHERE customer_id = $1 RETURNING credit_limit, credit_hold, credit_hold_reason, deposit_required_pct`,
    [id, limit, hold, String(b.credit_hold_reason || '').trim().slice(0, 300) || null, dep, userName()]);
    await db.query('INSERT INTO customer_credit_log (customer_id, changed_by, before, after, reason) VALUES ($1, $2, $3, $4, $5)',
      [id, userName(), before, after, reason.slice(0, 500)]);
  });
  back();
});

router.post('/customers/:id(\\d+)/agreements', need('credit'), async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body;
  const back = (msg) => res.redirect(`/customers/${id}?${msg ? `error=${encodeURIComponent(msg)}` : 'saved=1'}#credit`);
  const productId = optNum(b.product_id);
  const category = productId ? null : String(b.category || '').trim() || null;
  if (!productId && !category) return back('Pick an item or a category for the agreement.');
  const pct = Number(b.adjust_pct);
  if (!(pct > -100 && pct <= 500)) return back('Enter the percent (negative for a discount).');
  const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null);
  if (date(b.ends_on) && date(b.starts_on) && b.ends_on < b.starts_on) return back('The agreement ends before it starts.');
  await query(`INSERT INTO pricing_agreements (customer_id, product_id, category, adjust_pct, starts_on, ends_on, note, created_by)
    VALUES ($1, $2, $3, $4, COALESCE($5::date, (now() AT TIME ZONE 'America/Denver')::date), $6, $7, $8)`,
  [id, productId, category, pct, date(b.starts_on), date(b.ends_on), String(b.note || '').trim().slice(0, 300) || null, userName()]);
  back();
});

router.post('/customers/:id(\\d+)/agreements/:aid(\\d+)/end', need('credit'), async (req, res) => {
  // No longer in force from now on (kept for history).
  await query(`UPDATE pricing_agreements SET ended_at = now(), ended_by = $3
    WHERE agreement_id = $1 AND customer_id = $2 AND ended_at IS NULL`, [req.params.aid, req.params.id, userName()]);
  res.redirect(`/customers/${req.params.id}#credit`);
});

// ---- margin settings (Price list page) -------------------------------------------------------
async function settingsSection() {
  if (!can('costs')) return '';
  const s = await Controls.settings();
  const { rows: cats } = await query(`SELECT DISTINCT p.category::text AS category, r.min_margin_pct FROM products p
    LEFT JOIN category_rules r ON r.category = p.category::text WHERE p.active AND p.category::text NOT IN ('delivery', 'service') ORDER BY 1`);
  const edit = can('credit') || can('catalog');
  return html`
  <details class="card" id="margins"><summary><strong>Costs and minimum margins</strong>
    <span class="muted small">Order minimum ${s.minMargin === null ? 'none' : `${s.minMargin}%`} · freight on coil ${s.freightPct}% · balances older than ${s.staleHours} h are re-read</span></summary>
    <p class="muted small">Only people who can see costs see this. An order below a minimum needs an Admin or Manager to approve an
      exception before it's ordered. Item costs are on each item's page; the shop's cost per foot is on the Work centers page.</p>
    ${edit ? html`<form method="post" action="/settings/margins" class="stack">
      <label>Minimum margin for a whole order (%, blank for none)<input name="min_margin_pct" type="number" step="0.1" min="-100" max="99" value="${s.minMargin ?? ''}"></label>
      <label>Freight and handling added to coil cost (%)<input name="freight_pct" type="number" step="0.1" min="0" max="100" value="${s.freightPct}"></label>
      <label>Read the QuickBooks balance again when older than (hours)<input name="credit_stale_hours" type="number" step="1" min="1" max="720" value="${s.staleHours}"></label>
      <table class="list"><thead><tr><th>Category</th><th>Minimum margin %</th></tr></thead><tbody>
        ${cats.map((c) => html`<tr><td>${catLabel(c.category)}</td><td><input name="floor_${c.category}" type="number" step="0.1" min="-100" max="99"
          value="${c.min_margin_pct ?? ''}" placeholder="none" style="width:6rem"></td></tr>`)}
      </tbody></table>
      <button class="btn">Save</button></form>` : ''}
  </details>`;
}

router.post('/settings/margins', need('costs'), async (req, res) => {
  if (!(can('credit') || can('catalog'))) return res.status(403).send('Not allowed');
  const b = req.body;
  const set = (k, v) => query(`INSERT INTO app_settings (key, value) VALUES ($1, $2)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [k, v]);
  const mm = optNum(b.min_margin_pct);
  await set('min_margin_pct', mm === null || !Number.isFinite(mm) ? '' : String(Math.max(-100, Math.min(99, mm))));
  const fr = optNum(b.freight_pct);
  await set('freight_pct', String(fr !== null && fr >= 0 && fr <= 100 ? fr : 0));
  const st = optNum(b.credit_stale_hours);
  await set('credit_stale_hours', String(st >= 1 && st <= 720 ? Math.round(st) : 24));
  for (const [k, v] of Object.entries(b)) {
    if (!k.startsWith('floor_')) continue;
    const n = optNum(v);
    await query(`INSERT INTO category_rules (category, min_margin_pct, updated_by) VALUES ($1, $2, $3)
      ON CONFLICT (category) DO UPDATE SET min_margin_pct = EXCLUDED.min_margin_pct, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [k.slice(6), n !== null && n >= -100 && n < 100 ? n : null, userName()]);
  }
  res.redirect('/products?saved=margins#margins');
});

module.exports = { router, orderSection, customerSection, settingsSection };
