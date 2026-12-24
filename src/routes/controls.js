// Credit and margin screens (Tyler 2026-12-22): the order page section, approving exceptions,
// a customer's credit terms and pricing agreements, and the margin settings.
const { query, tx } = require('../db');
const { html, layout } = require('../html');
const { need, can, userName } = require('../auth');
const Controls = require('../controls');
const Suggest = require('../credit-suggest');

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
  const { rows: [openCo] } = await query("SELECT change_order_id, co_no, total_before, total_after FROM change_orders WHERE order_id = $1 AND status = 'open' LIMIT 1", [o.order_id]);
  const showCosts = est && (est.lines.length > 0);
  const sug = await Suggest.settings();
  const lien = ['delivery', 'run_on_site'].includes(o.fulfillment) && (o.job_address_id || o.job_address_text)
    && sug.lienOver !== null && Number(o.grand_total) >= sug.lienOver && !['quote', 'cancelled'].includes(o.status);
  return html`
  <section class="no-print card" id="controls">
    <h2>Credit and margin</h2>
    ${blocking.length ? html`<div class="alert">${stage === 'order' ? 'Before this can be ordered:' : 'Before work starts or it goes out:'}
      <ul>${blocking.map((p) => html`<li>${p.message}</li>`)}</ul></div>` : ''}
    ${creditLines(cr)}
    ${lien ? (o.lien_notice_on ? html`<p class="small">Lien notice sent ${o.lien_notice_on} (${o.lien_notice_by}).</p>`
    : html`<div class="alert">Job over ${money(sug.lienOver)} going to a job site: send the customer and owner a notice of your right to a lien
      (preliminary notice) so the material is protected if the contractor doesn't pay.
      <form method="post" action="/orders/${o.order_id}/lien-notice" class="inline"><button class="btn small">Lien notice sent</button></form></div>`) : ''}
    ${dep ? html`<p>Deposit before work starts: <strong>${dep.pct}%</strong> (${money(dep.required)}). Paid ${money(dep.paid)}${
      dep.short > 0.004 ? html`, <span class="warn-text">${money(dep.short)} still to pay</span>` : ' ✓'}.</p>`
    : custDep && custDep.deposit_required_pct !== null && o.status === 'quote'
      ? html`<p>This customer pays a <strong>${Number(custDep.deposit_required_pct)}%</strong> deposit before work starts.</p>` : ''}
    ${showCosts ? html`
    <details ${est.problems.length ? 'open' : ''}><summary>Estimated manufacturing margin: <strong>${est.margin_pct === null ? 'no costs yet' : `${est.margin_pct}%`}</strong>
      ${est.min_margin !== null ? html`<span class="muted small">(minimum ${est.min_margin}%)</span>` : ''}
      ${est.uncosted.length ? html`<span class="muted small">· ${est.uncosted.length} line${est.uncosted.length === 1 ? '' : 's'} with no cost</span>` : ''}</summary>
      <p class="muted small">Only Admins and people with "See estimated costs and margins" see this. This is the job cost estimate:
        coil footage (with the waste allowance) at its cost plus freight, labor, machine, overhead, packing and delivery.
        Lines with no material cost are left out of the margin, not counted as $0.
        Selling margin (line sales less material only): ${est.selling_margin_pct === null ? '—' : `${est.selling_margin_pct}%`}.</p>
      ${est.missing && est.missing.length ? html`<p class="alert warn small">Costs missing, so the margin is too high: ${est.missing.slice(0, 6).join('; ')}${est.missing.length > 6 ? ` and ${est.missing.length - 6} more` : ''}.</p>` : ''}
      <div class="table-wrap"><table class="list"><thead><tr><th class="num">Line</th><th>Item</th><th class="num">Sells for</th><th class="num">Material</th>
        <th class="num">Labor, machine, overhead</th><th class="num">Margin</th><th>Cost from</th></tr></thead><tbody>
        ${est.lines.map((l) => html`<tr><td class="num">${l.line_no}</td><td>${l.name}</td><td class="num">${money(l.revenue)}</td>
          <td class="num">${l.costed ? money(l.material) : html`<span class="warn-text">no cost</span>`}</td>
          <td class="num">${l.costed ? money(l.shop) : ''}</td>
          <td class="num">${l.costed && l.revenue > 0 ? `${Math.round(((l.revenue - l.cost) / l.revenue) * 1000) / 10}%` : ''}</td>
          <td class="small muted">${l.source || ''}</td></tr>`)}
      </tbody></table></div>
      <p>With delivery, setup and packing, the costed part of the order sells for ${money(est.revenue)} and costs about ${money(est.cost)}: ${money(est.revenue - est.cost)} margin.
        ${o.est_costed_at ? html`<span class="muted small">When ordered: ${o.est_margin_pct === null ? 'no costs' : `${Number(o.est_margin_pct)}%`} (${money(o.est_cost)}).</span>` : ''}</p>
      ${est.categories.length > 1 || est.categories.some((c) => c.floor !== null) ? html`<p class="small">${est.categories.map((c) => html`${catLabel(c.category)} ${c.margin_pct}%${
        c.floor !== null ? html` <span class="muted">(min ${c.floor}%)</span>` : ''}`).reduce((a, b) => html`${a} · ${b}`)}</p>` : ''}
    </details>` : ''}
    ${exceptions.length ? html`<h3>Exceptions</h3><ul class="small">${exceptions.map((e) => html`<li>
      <strong>${Controls.KIND_LABEL[e.kind]}</strong> approved by ${e.approved_by}, ${when(e.approved_at)}: “${e.reason}”
      <span class="muted">at ${money(e.order_total)}${e.revoked_at ? `, taken back by ${e.revoked_by}` : e.details && e.details.change_order_total !== undefined && !e.current ? ', for the waiting change order' : !e.current ? ', the total has changed since, so it no longer counts' : ''}</span>
      ${!e.revoked_at && e.current && can('credit') ? html`<form method="post" action="/orders/${o.order_id}/exceptions/${e.exception_id}/revoke" class="inline">
        <button class="btn small link">Take back</button></form>` : ''}</li>`)}</ul>` : ''}
    ${openCo && Number(openCo.total_after) > Number(openCo.total_before) && can('credit') ? html`
    <form method="post" action="/orders/${o.order_id}/exceptions" class="stack">
      <p><strong>Approve an exception for change order CO-${openCo.co_no}</strong> <span class="muted small">(at its new total, ${money(openCo.total_after)}).
        Only needed if approving the change says it's over the credit limit, on hold or under the margin.</span></p>
      ${['credit_limit', 'credit_hold', 'margin'].map((k) => html`<label class="check"><input type="checkbox" name="kind" value="${k}"> ${Controls.KIND_LABEL[k]}</label>`)}
      <input type="hidden" name="change_order_id" value="${openCo.change_order_id}">
      <label>Why<textarea name="reason" rows="2" required maxlength="1000"></textarea></label>
      <button class="btn">Approve exception for CO-${openCo.co_no}</button>
    </form>` : ''}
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
  // For a waiting change order: at the total it will have once approved.
  let atTotal = null;
  if (req.body.change_order_id) {
    const { rows: [co] } = await query("SELECT total_after FROM change_orders WHERE change_order_id = $1 AND order_id = $2 AND status = 'open'", [req.body.change_order_id, id]);
    if (!co) return back('That change order is no longer waiting.', true);
    atTotal = Number(co.total_after);
  }
  await tx(async (db) => { for (const k of kinds) await Controls.approveException(db, id, k, req.body.reason, userName(), { atTotal }); });
  back(atTotal === null ? 'Exception approved. You can change the status now.' : 'Exception approved for the change order. You can approve the change now.');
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
  const [sg] = await Suggest.suggestions({ customerId: c.customer_id });
  const { rows: products } = edit ? await query("SELECT product_id, name FROM products WHERE active AND category::text NOT IN ('delivery', 'service') ORDER BY name") : { rows: [] };
  const { rows: cats } = edit ? await query('SELECT DISTINCT category::text AS c FROM products WHERE active ORDER BY 1') : { rows: [] };
  return html`
  <section class="card" id="credit">
    <h2>Credit</h2>
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    ${creditLines(cr, { showOrder: false })}
    ${c.credit_hold ? html`<p class="warn-text">On credit hold${c.credit_hold_reason ? `: ${c.credit_hold_reason}` : ''} (${c.credit_hold_by || ''}, ${when(c.credit_hold_at)}).
      New orders and work starting need an Admin or Manager to approve an exception.</p>` : ''}
    ${suggestBlock(c, sg, edit)}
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

// The suggested limit with its reasons, and the paperwork the numbers can't show.
function suggestBlock(c, sg, edit) {
  const st = sg && sg.stats;
  return html`<div class="card-inner">
    ${sg ? html`<p><strong>Suggested limit: ${money(sg.suggested)}</strong>
      ${c.credit_limit !== null && Number(c.credit_limit) !== sg.suggested ? html`<span class="muted small">(set: ${money(c.credit_limit)})</span>` : ''}
      ${edit && (c.credit_limit === null || Number(c.credit_limit) !== sg.suggested) ? html`<form method="post" action="/customers/${c.customer_id}/credit-suggested" class="inline">
        <input type="hidden" name="amount" value="${sg.suggested}"><button class="btn small">Use it</button></form>` : ''}</p>
      <ul class="small">${sg.reasons.map((r) => html`<li>${r}</li>`)}</ul>
      ${sg.flags.length ? html`<p class="warn-text small">${sg.flags.join(' · ')}</p>` : ''}
      ${st.months_bought ? html`<p class="muted small">Last 12 months: bought ${money(st.sales_12m)} in ${st.months_bought_12m} months${st.trend !== null ? `, ${st.trend >= 0 ? 'up' : 'down'} ${Math.abs(st.trend)}% lately` : ''}.
        Pays in ${st.avg_days ?? '?'} days (slowest ${st.worst_days ?? '?'}). Late ${st.late_pct}%. Most owed at once ${money(st.peak_owed)}. Owes now ${money(st.owed_now)}.</p>` : ''}
      <p class="muted small">A suggestion from QuickBooks history; it never changes the limit by itself.</p>`
    : html`<p class="muted small">No QuickBooks history for a suggestion yet.</p>`}
    <p class="small">Credit application: ${c.credit_application_on ? `on file (${c.credit_application_on})` : html`<span class="warn-text">none on file</span>`}
      · Personal guarantee: ${c.personal_guarantee ? 'yes' : 'no'}
      ${c.trade_references ? html` · References: ${c.trade_references}` : ''}${c.credit_report_note ? html` · Credit report: ${c.credit_report_note}` : ''}</p>
    ${edit ? html`<details><summary>Credit paperwork</summary>
      <form method="post" action="/customers/${c.customer_id}/credit-paperwork" class="stack">
        <label>Credit application signed on<input name="credit_application_on" type="date" value="${c.credit_application_on || ''}"></label>
        <label class="check"><input type="checkbox" name="personal_guarantee" value="1" ${c.personal_guarantee ? 'checked' : ''}> Personal guarantee signed</label>
        <label>Trade references (who, what they said)<textarea name="trade_references" rows="2" maxlength="1000">${c.trade_references || ''}</textarea></label>
        <label>Credit report (score, date, notes)<input name="credit_report_note" maxlength="300" value="${c.credit_report_note || ''}"></label>
        <button class="btn">Save paperwork</button></form></details>` : ''}
  </div>`;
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

router.post('/customers/:id(\\d+)/credit-paperwork', need('credit'), async (req, res) => {
  const b = req.body;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(b.credit_application_on || '') ? b.credit_application_on : null;
  const t = (v, n) => String(v || '').trim().slice(0, n) || null;
  await query(`UPDATE customers SET credit_application_on = $2, personal_guarantee = $3, trade_references = $4, credit_report_note = $5,
    credit_updated_by = $6, credit_updated_at = now() WHERE customer_id = $1`,
  [req.params.id, d, b.personal_guarantee === '1', t(b.trade_references, 1000), t(b.credit_report_note, 300), userName()]);
  res.redirect(`/customers/${req.params.id}?saved=1#credit`);
});

// Set the limit to the suggestion (worked out again here, so it is what the page showed or newer).
async function useSuggested(id, back) {
  const [sg] = await Suggest.suggestions({ customerId: id });
  if (!sg) return back('No suggestion for this customer.');
  await tx(async (db) => {
    const { rows: [before] } = await db.query('SELECT credit_limit FROM customers WHERE customer_id = $1 FOR UPDATE', [id]);
    await db.query('UPDATE customers SET credit_limit = $2, credit_updated_by = $3, credit_updated_at = now() WHERE customer_id = $1',
      [id, sg.suggested, userName()]);
    await db.query('INSERT INTO customer_credit_log (customer_id, changed_by, before, after, reason) VALUES ($1, $2, $3, $4, $5)',
      [id, userName(), before, { credit_limit: String(sg.suggested.toFixed(2)) }, 'Suggested limit']);
  });
  return back();
}
router.post('/customers/:id(\\d+)/credit-suggested', need('credit'), async (req, res) => {
  const id = Number(req.params.id);
  await useSuggested(id, (msg) => res.redirect(`/customers/${id}?${msg ? `error=${encodeURIComponent(msg)}` : 'saved=1'}#credit`));
});

router.post('/orders/:id(\\d+)/lien-notice', need('status'), async (req, res) => {
  await query(`UPDATE orders SET lien_notice_on = (now() AT TIME ZONE 'America/Denver')::date, lien_notice_by = $2
    WHERE order_id = $1 AND lien_notice_on IS NULL`, [req.params.id, userName()]);
  res.redirect(`/orders/${req.params.id}#controls`);
});

// ---- credit review: every customer's limit beside the suggestion ---------------------------
router.get('/credit', need('credit'), async (req, res) => {
  const all = await Suggest.suggestions();
  const s = await Suggest.settings();
  const { rows: [conn] } = await query('SELECT ar_checked_at FROM qbo_connection LIMIT 1');
  const show = req.query.show || 'differ';
  const differ = (r) => r.customer.credit_limit === null ? r.suggested > 0 : Math.abs(Number(r.customer.credit_limit) - r.suggested) >= 500;
  const rows = all.filter((r) => show === 'all' || (show === 'flags' ? r.flags.length : differ(r) || r.flags.length));
  const tab = (k, label) => html`<a class="btn small ${show === k ? 'primary' : ''}" href="/credit?show=${k}">${label}</a>`;
  res.send(layout({
    title: 'Credit review', active: '/customers',
    body: html`
    <div class="page-head"><h1>Credit review</h1></div>
    ${req.query.note ? html`<div class="notice">${req.query.note}</div>` : ''}
    <p class="muted small">Suggested limits from QuickBooks invoices and payments: what each customer buys in a busy month, how fast they pay,
      how often late, overdue money, credit memos and cancelled orders. A suggestion only; "Use it" sets the limit and records it.
      QuickBooks history last read ${conn && conn.ar_checked_at ? when(conn.ar_checked_at) : 'never'}.</p>
    <form method="post" action="/credit/sync" class="inline"><button class="btn small">Bring in QuickBooks history now</button></form>
    <p>${tab('differ', 'Differs or flagged')} ${tab('flags', 'Flagged')} ${tab('all', 'Everyone')}</p>
    <div class="table-wrap"><table class="list"><thead><tr><th>Customer</th><th class="num">Limit</th><th class="num">Suggested</th>
      <th class="num">Busy month</th><th class="num">Pays in</th><th class="num">Late</th><th class="num">Owes now</th><th>Flags</th><th></th></tr></thead><tbody>
      ${rows.map((r) => html`<tr><td><a href="/customers/${r.customer.customer_id}#credit">${r.customer.display_name}</a>${r.customer.credit_hold ? html` <span class="warn-text small">hold</span>` : ''}</td>
        <td class="num">${r.customer.credit_limit === null ? html`<span class="muted">none</span>` : money(r.customer.credit_limit)}</td>
        <td class="num"><strong>${money(r.suggested)}</strong></td>
        <td class="num">${money(r.stats.busy_month)}</td>
        <td class="num">${r.stats.avg_days === null ? '' : `${r.stats.avg_days} d`}</td>
        <td class="num">${r.stats.late_pct}%</td>
        <td class="num">${money(r.stats.owed_now)}</td>
        <td class="small warn-text">${r.flags.join(' · ')}</td>
        <td>${differ(r) ? html`<form method="post" action="/credit/${r.customer.customer_id}/use" class="inline"><button class="btn small">Use it</button></form>` : ''}</td></tr>`)}
    </tbody></table></div>
    ${rows.length ? '' : html`<p class="muted">Nothing to show here.</p>`}
    <details class="card"><summary><strong>Suggestion settings</strong></summary>
      <form method="post" action="/credit/settings" class="stack">
        <label>Starter limit for new customers ($)<input name="credit_starter_limit" type="number" min="0" step="100" value="${s.starter}"></label>
        <label>Most the CRM will suggest ($)<input name="credit_max_limit" type="number" min="0" step="500" value="${s.max}"></label>
        <label>Most without a credit application ($, blank for no cap)<input name="credit_no_application_cap" type="number" min="0" step="500" value="${s.noApplicationCap ?? ''}"></label>
        <label>Remind to send a lien notice on job site orders over ($, blank for never)<input name="lien_notice_over" type="number" min="0" step="500" value="${s.lienOver ?? ''}"></label>
        <button class="btn">Save</button></form></details>`,
  }));
});

router.post('/credit/:id(\\d+)/use', need('credit'), async (req, res) => {
  await useSuggested(Number(req.params.id), (msg) => res.redirect(`/credit?${msg ? `note=${encodeURIComponent(msg)}` : ''}`));
});

router.post('/credit/settings', need('credit'), async (req, res) => {
  for (const k of ['credit_starter_limit', 'credit_max_limit', 'credit_no_application_cap', 'lien_notice_over']) {
    const n = optNum(req.body[k]);
    const v = n === null && ['credit_no_application_cap', 'lien_notice_over'].includes(k) ? '' : String(n !== null && n >= 0 ? Math.round(n) : 0);
    await query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [k, v]);
  }
  res.redirect('/credit?note=Saved');
});

router.post('/credit/sync', need('credit'), async (req, res) => {
  const qbo = require('../qbo');
  if (!(await qbo.connected())) return res.redirect(`/credit?note=${encodeURIComponent('QuickBooks is not connected.')}`);
  qbo.later(() => qbo.syncArHistory());
  res.redirect(`/credit?note=${encodeURIComponent('Reading QuickBooks history. This can take a minute; reload the page.')}`);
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
