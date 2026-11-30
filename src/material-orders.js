// Material ordered for an order (Tyler 2026-11-30): when, where from and who ordered it.
// Staff add and remove rows on the order page; the customer sees them in the portal.
const { query } = require('./db');
const { html, date } = require('./html');

const SHOWN = ['confirmed', 'in_production', 'ready', 'completed', 'invoiced'];

async function list(orderId) {
  const { rows } = await query(`SELECT * FROM order_material_orders WHERE order_id = $1
    ORDER BY ordered_on, material_order_id`, [orderId]);
  return rows;
}

const row = (m) => html`<strong>${date(m.ordered_on)}</strong> from <strong>${m.supplier}</strong>, ordered by ${m.ordered_by}${
  m.note ? html` <span class="muted">(${m.note})</span>` : ''}`;

// The customer's view: read only, and nothing until something is ordered.
function portalSection(o, rows) {
  if (!rows.length || !SHOWN.includes(o.status)) return '';
  return html`<section class="card material-orders"><h2 style="margin-top:0">Material ordered</h2>
    <ul class="plain">${rows.map((m) => html`<li>${row(m)}</li>`)}</ul></section>`;
}

// The staff view, with a form to add one (and remove a mistake).
function staffSection(o, rows, { canEdit, who, suppliers, staff }) {
  if (!SHOWN.includes(o.status)) return '';
  if (!rows.length && !canEdit) return '';
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
  return html`<section id="material" class="no-print material-orders">
    <h2>Material ordered</h2>
    ${rows.length ? html`<ul class="plain">${rows.map((m) => html`<li>${row(m)}
      ${canEdit ? html`<form method="post" action="/orders/${o.order_id}/material/${m.material_order_id}/delete" class="inline"
        onsubmit="return confirm('Remove this material order?')"><button class="btn small">Remove</button></form>` : ''}</li>`)}</ul>`
    : html`<p class="muted small">Nothing recorded yet.</p>`}
    ${canEdit ? html`<details ${rows.length ? '' : 'open'}><summary class="btn small">+ Material ordered</summary>
      <form method="post" action="/orders/${o.order_id}/material" class="form-grid" style="margin-top:.5rem">
        <label>Date ordered *<input type="date" name="ordered_on" required value="${today}"></label>
        <label>Ordered from *<input name="supplier" required maxlength="200" list="material-suppliers" placeholder="e.g. Coated Metals Group"></label>
        <label>Ordered by *<input name="ordered_by" required maxlength="200" list="material-staff" value="${who}"></label>
        <label>What (optional)<input name="note" maxlength="300" placeholder="e.g. 26 ga Charcoal coil"></label>
        <div class="span2 actions"><button class="btn primary">Save</button>
          <span class="muted small">The customer sees this in their portal.</span></div>
        <datalist id="material-suppliers">${suppliers.map((s) => html`<option value="${s}">`)}</datalist>
        <datalist id="material-staff">${staff.map((s) => html`<option value="${s}">`)}</datalist>
      </form></details>` : ''}
  </section>`;
}

module.exports = { SHOWN, list, portalSection, staffSection };
