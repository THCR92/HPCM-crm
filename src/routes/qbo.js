// Admin > QuickBooks: connect, disconnect, sync customers, see what was sent.
// Plus the "Send to QuickBooks" buttons on customers and orders.
const { query } = require('../db');
const { html, layout } = require('../html');
const { need, userName } = require('../auth');
const qbo = require('../qbo');

const router = require('../async-router')();

const when = (d) => (d ? new Date(d).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' }) : '');
const ENV_LABEL = { sandbox: 'test company (sandbox)', production: 'your real QuickBooks company' };
const back = (res, msg, kind = 'msg') => res.redirect(`/admin/quickbooks?${kind}=${encodeURIComponent(msg)}`);

// What the CRM is sending Intuit, to compare with the Intuit app's Development keys.
// The Client ID isn't secret (it shows in the address bar on Intuit's page); the secret is never shown.
function keyCheck(cfg, req) {
  const id = cfg.clientId;
  return html`<details class="small"><summary>If Intuit says "undefined didn't connect"</summary>
    <p>Intuit doesn't recognize the Client ID. Compare these with <strong>Keys &amp; Credentials → Development</strong> on the Intuit app:</p>
    <ul>
      <li>Client ID in Render: starts <code>${id.slice(0, 6)}</code>, ends <code>${id.slice(-4)}</code>, ${id.length} characters
        (Intuit's are usually about 50).</li>
      <li>Client Secret in Render: ${cfg.clientSecret.length} characters (usually 40).</li>
      <li>Redirect URI on the Intuit app's Development tab must be exactly <code>${qbo.redirectUri(req)}</code></li>
      <li>Use the Development keys, not Production.</li>
    </ul></details>`;
}

// Customers that came in from QuickBooks and have no orders: with the test
// company, these are its made-up sample customers (and any added there while testing).
const TEST_CUSTOMERS = `
  SELECT c.customer_id, c.display_name, c.created_at FROM customers c
  WHERE c.created_from_qbo AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.customer_id)
  ORDER BY lower(c.display_name)`;

async function goLive() {
  const { rows } = await query(TEST_CUSTOMERS);
  return html`
  <div class="card">
    <h2>Switching to your real QuickBooks</h2>
    <ol>
      <li>${rows.length ? html`Remove the test company's customers below.` : 'Test customers: none left to remove.'}</li>
      <li>On the Intuit app, get the <strong>Production</strong> keys (Keys &amp; Credentials, Production switch on). Intuit asks for app
        details first. Use these addresses:
        <ul>
          <li>Host domain: <code>www.hpcmcrm.net</code></li>
          <li>Launch URL and Connect/Reconnect URL: <code>https://www.hpcmcrm.net/admin/quickbooks</code></li>
          <li>Disconnect URL: <code>https://www.hpcmcrm.net/admin/quickbooks</code></li>
          <li>End-user license agreement: <code>https://www.hpcmcrm.net/legal/terms</code></li>
          <li>Privacy policy: <code>https://www.hpcmcrm.net/legal/privacy</code></li>
          <li>Redirect URI on the <strong>Production</strong> tab: <code>https://www.hpcmcrm.net/qbo/callback</code></li>
        </ul></li>
      <li>In Render, replace <code>QBO_CLIENT_ID</code> and <code>QBO_CLIENT_SECRET</code> with the Production keys, and add
        <code>QBO_ENVIRONMENT</code> = <code>production</code>.</li>
      <li>Come back here and press <strong>Connect to QuickBooks</strong>, then pick your real company.</li>
    </ol>
    ${rows.length ? html`
    <form method="post" action="/qbo/test-customers/remove"
      onsubmit="return confirm('Delete the ticked customers from the CRM? They stay in the QuickBooks test company.')">
      <h3>Test customers to remove (${rows.length})</h3>
      <p class="muted small">These came in from the QuickBooks test company and have no quotes or orders. Untick any that are real.</p>
      <div class="check-list">${rows.map((r) => html`<label class="check"><input type="checkbox" name="id" value="${r.customer_id}" checked>
        <a href="/customers/${r.customer_id}">${r.display_name}</a></label>`)}</div>
      <button class="btn">Delete ticked customers</button>
    </form>` : ''}
  </div>`;
}

router.post('/qbo/test-customers/remove', need('admin'), async (req, res) => {
  const conn = await qbo.connection();
  if (!conn || conn.environment !== 'sandbox') return back(res, 'Test customers can only be removed while the test company is connected.', 'error');
  const ids = [].concat(req.body.id || []).map(Number).filter(Number.isInteger);
  const { rowCount } = await query(`DELETE FROM customers WHERE customer_id = ANY($1::int[])
    AND customer_id IN (SELECT customer_id FROM (${TEST_CUSTOMERS}) t)`, [ids]);
  back(res, `Removed ${rowCount} test customer${rowCount === 1 ? '' : 's'} from the CRM.`);
});

router.get('/admin/quickbooks', need('admin'), async (req, res) => {
  const cfg = qbo.config();
  const conn = await qbo.connection();
  const { rows: log } = await query(`
    SELECT l.*, c.display_name, o.order_number, p.name AS product_name
    FROM qbo_sync_log l
    LEFT JOIN customers c ON l.local_table = 'customers' AND c.customer_id = l.local_id
    LEFT JOIN orders o ON l.local_table = 'orders' AND o.order_id = l.local_id
    LEFT JOIN products p ON l.local_table = 'products' AND p.product_id = l.local_id
    ORDER BY l.sync_id DESC LIMIT 25`);
  const { rows: [counts] } = await query(`SELECT
      count(*) FILTER (WHERE active AND qbo_customer_id IS NOT NULL)::int AS linked,
      count(*) FILTER (WHERE active AND qbo_customer_id IS NULL)::int AS unlinked,
      count(*) FILTER (WHERE active AND qbo_last_error IS NOT NULL)::int AS errors
    FROM customers`);
  const { rows: [orders] } = await query(`SELECT
      count(*) FILTER (WHERE qbo_invoice_id IS NOT NULL)::int AS sent,
      count(*) FILTER (WHERE qbo_sync_status = 'error')::int AS errors
    FROM orders`);
  const what = (l) => {
    if (l.local_table === 'customers' && l.local_id) return html`<a href="/customers/${l.local_id}">${l.display_name || `Customer ${l.local_id}`}</a>`;
    if (l.local_table === 'orders' && l.local_id) return html`<a href="/orders/${l.local_id}">${l.order_number || `Order ${l.local_id}`}</a>`;
    if (l.local_table === 'products' && l.local_id) return html`${l.product_name || 'Item'}`;
    return l.entity;
  };
  const OPS = { create: 'Added to QuickBooks', update: 'Updated in QuickBooks', pull: 'Brought in from QuickBooks', read: 'Read from QuickBooks' };

  let status;
  if (!qbo.configured()) {
    status = html`
    <div class="card">
      <h2>Not set up yet</h2>
      <p>The Intuit app's keys aren't in Render yet. In Render, open the hpcm-crm service, go to
        <strong>Environment</strong>, and add <code>QBO_CLIENT_ID</code> and <code>QBO_CLIENT_SECRET</code>.</p>
      <p>On the Intuit app, the Redirect URI must be <code>${qbo.redirectUri(req)}</code></p>
    </div>`;
  } else if (!conn) {
    status = html`
    <div class="card">
      <h2>Not connected</h2>
      <p>Connecting signs in to QuickBooks once. You'll pick the company there; these keys are for the
        <strong>${ENV_LABEL[cfg.environment]}</strong>.</p>
      <form method="post" action="/qbo/connect"><button class="btn primary big-btn">Connect to QuickBooks</button></form>
      ${keyCheck(cfg, req)}
    </div>`;
  } else {
    status = html`
    <div class="card">
      <h2>Connected to ${conn.company_name || 'QuickBooks'}</h2>
      <p>${conn.environment === 'production' ? 'This is your real QuickBooks company.'
        : 'This is the QuickBooks test company: nothing here touches your real books, and orders stay Completed instead of Invoiced.'}</p>
      <dl class="details">
        <dt>Connected</dt><dd>${when(conn.connected_at)}${conn.connected_by ? ` by ${conn.connected_by}` : ''}</dd>
        <dt>Last check for QuickBooks changes</dt><dd>${when(conn.customers_checked_at) || 'Not yet'}</dd>
        <dt>Last check for estimates</dt><dd>${when(conn.estimates_checked_at) || 'Not yet'}</dd>
        <dt>Customers</dt><dd>${counts.linked} matched with QuickBooks${counts.unlinked ? `, ${counts.unlinked} not yet` : ''}${
          counts.errors ? `, ${counts.errors} with a problem` : ''}</dd>
        <dt>Invoices sent</dt><dd>${orders.sent}${orders.errors ? ` (${orders.errors} with a problem)` : ''}
          · <a href="/admin/quickbooks/invoices">Invoice check</a></dd>
        <dt>Invoice PO box</dt><dd>${poLine()}</dd>
        <dt>Webhook address</dt><dd><code>https://www.hpcmcrm.net/qbo/webhook</code>${cfg.webhookToken ? ' (verifier token set)' : ''}</dd>
      </dl>
      ${conn.last_error ? html`<div class="alert">${conn.last_error}</div>` : ''}
      <div class="actions">
        <form method="post" action="/qbo/sync" class="inline"><button class="btn primary">Sync customers now</button></form>
        <form method="post" action="/qbo/estimate" class="inline">
          <label class="inline-date">Bring in estimate #<input name="number" required style="width:7rem"></label>
          <button class="btn">Bring in</button></form>
        <form method="post" action="/qbo/po-check" class="inline"><button class="btn">Find PO box again</button></form>
        <form method="post" action="/qbo/connect" class="inline"><button class="btn">Connect again</button></form>
        <form method="post" action="/qbo/disconnect" class="inline"
          onsubmit="return confirm('Disconnect QuickBooks? Nothing is deleted in either place.')"><button class="btn">Disconnect</button></form>
      </div>
    </div>`;
  }

  res.send(layout({
    title: 'QuickBooks', active: '/admin',
    body: html`
    <h1>QuickBooks</h1>
    ${req.query.msg ? html`<div class="notice">${req.query.msg}</div>` : ''}
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    ${status}
    ${conn && conn.environment === 'sandbox' ? await goLive() : ''}
    <div class="card">
      <h2>What goes where</h2>
      <ul>
        <li>Customers added or changed here are added or updated in QuickBooks right away.</li>
        <li>Customers added or changed in QuickBooks show up here within a few minutes. QuickBooks sub-customers (jobs) stay in QuickBooks.</li>
        <li>An order becomes a QuickBooks invoice when it's Ready, with the same number (HP-…), due 15 days after pickup or delivery.
          Each line keeps its quantity, length and price; delivery, discount and deposit come along, and so does the CRM's sales tax.</li>
        <li>Open estimates (pending or accepted) written in QuickBooks show up here as quotes within a few minutes. To bring in
          one that didn't (an older one, or one already closed), type its number in "Bring in estimate #" above. Items the CRM sells by the piece come in as
          that item; anything else comes in as "Item from QuickBooks" with its name and price, so the total matches. Once someone
          changes the quote here, later changes to the estimate in QuickBooks are left alone. Invoicing the order closes the estimate.</li>
        <li>Price list items are added to QuickBooks as products the first time they're invoiced.</li>
      </ul>
    </div>
    <h2>Recent activity</h2>
    <table class="list">
      <thead><tr><th>When</th><th>What</th><th>Done</th><th>Result</th></tr></thead>
      <tbody>${log.length ? log.map((l) => html`<tr>
        <td>${when(l.created_at)}</td><td>${what(l)}</td><td>${OPS[l.operation] || l.operation}</td>
        <td>${l.succeeded ? 'OK' : html`<span class="warn-text">${l.error || 'Failed'}</span>${l.intuit_tid ? html` <span class="muted small">(Intuit ref ${l.intuit_tid})</span>` : ''}`}</td></tr>`)
      : html`<tr><td colspan="4" class="empty">Nothing sent yet.</td></tr>`}</tbody>
    </table>`,
  }));
});

router.post('/qbo/connect', need('admin'), async (req, res) => {
  if (!qbo.configured()) return back(res, 'Add the Intuit keys in Render first.', 'error');
  res.redirect(await qbo.connectUrl(req, req.user.user_id));
});

router.get('/qbo/callback', need('admin'), async (req, res) => {
  if (req.query.error) {
    return back(res, req.query.error === 'access_denied' ? 'QuickBooks wasn\'t connected (you pressed Cancel).'
      : `QuickBooks said: ${req.query.error_description || req.query.error}`, 'error');
  }
  try {
    await qbo.finishConnect(req, { code: req.query.code, state: req.query.state, realmId: req.query.realmId }, userName());
  } catch (err) {
    return back(res, err.message, 'error');
  }
  back(res, 'Connected. Customers are being matched up both ways; refresh in a minute to see them.');
});

router.post('/qbo/disconnect', need('admin'), async (req, res) => {
  await qbo.disconnect();
  back(res, 'QuickBooks is disconnected. Nothing was deleted in either place.');
});

router.post('/qbo/estimate', need('admin'), async (req, res) => {
  if (!(await qbo.connected())) return back(res, 'QuickBooks isn\'t connected.', 'error');
  try {
    const { order, note } = await qbo.pullEstimateByNumber(req.body.number);
    return res.redirect(`/orders/${order.order_id}?note=${encodeURIComponent(note)}`);
  } catch (err) {
    return back(res, err.message, 'error');
  }
});

// Where the order's PO goes on the invoice (Tyler 2026-12-07), so a missing box can be seen here.
function poLine() {
  const st = qbo.poStatus();
  if (st.error) return html`Couldn't check: ${st.error}`;
  if (!st.checkedAt) return 'Not checked yet (checked when the next invoice with a PO is sent, or press "Find PO box again")';
  const sent = st.lastSent ? html` Last invoice with a PO (${st.lastSent.doc}): ${st.lastSent.kept ? 'QuickBooks kept it' : 'QuickBooks did NOT keep it'}.` : '';
  if (st.field) return html`Filled in "${st.field.Name}" (${st.field.newStyle ? 'QuickBooks custom field' : `old-style custom field ${st.field.DefinitionId}`}).${sent}`;
  return html`Not found. QuickBooks needs an invoice custom field named "PO Number" turned on for invoices.${
    st.seen.length ? html` Fields QuickBooks showed: ${st.seen.join(', ')}.` : ' QuickBooks showed no custom fields.'} The PO still goes in the invoice message.`;
}

router.post('/qbo/po-check', need('admin'), async (req, res) => {
  if (!(await qbo.connected())) return back(res, 'QuickBooks isn\'t connected.', 'error');
  qbo.resetPoField();
  const f = await qbo.poField();
  back(res, f ? `Found the PO box: "${f.Name}".` : 'Didn\'t find a PO box on QuickBooks invoices. See "Invoice PO box" below.', f ? undefined : 'error');
});

router.post('/qbo/sync', need('admin'), async (req, res) => {
  if (!(await qbo.connected())) return back(res, 'QuickBooks isn\'t connected.', 'error');
  qbo.later(qbo.syncAllCustomers);
  back(res, 'Syncing customers both ways. Refresh in a minute to see the results below.');
});

// Retry buttons on a customer or an order with a problem (or sent before connecting).
router.post('/customers/:id(\\d+)/qbo', need('customers'), async (req, res) => {
  await qbo.customerChanged(Number(req.params.id));
  res.redirect(`/customers/${req.params.id}`);
});

router.post('/orders/:id(\\d+)/qbo', need('approve', 'status'), async (req, res) => {
  await qbo.orderCompleted(Number(req.params.id), { reason: 'Send again pressed', by: userName() });
  res.redirect(req.body.back === 'check' ? '/admin/quickbooks/invoices' : `/orders/${req.params.id}`);
});

// A cancelled order's invoice, voided in QuickBooks (Admin, nothing paid on it).
router.post('/orders/:id(\\d+)/qbo-void', need('admin'), async (req, res) => {
  await qbo.voidOrderInvoice(Number(req.params.id), { reason: 'Void pressed', by: userName() });
  res.redirect(req.body.back === 'check' ? '/admin/quickbooks/invoices' : `/orders/${req.params.id}`);
});

// ---- Invoice check (Tyler 2026-12-22): missing, waiting, failed and mismatched invoices ----
const money = (n) => (n === null || n === undefined ? '' : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const KIND = { invoice: 'Invoice', deposit: 'Deposit invoice', renumber: 'New number + invoice', void: 'Void invoice' };

router.get('/admin/quickbooks/invoices', need('admin'), async (req, res) => {
  const orderLink = (r) => html`<a href="/orders/${r.order_id}">${r.order_number}</a>`;
  const sendBtn = (r, label = 'Send again') => html`<form method="post" action="/orders/${r.order_id}/qbo" class="inline">
    <input type="hidden" name="back" value="check"><button class="btn small">${label}</button></form>`;
  const { rows: failed } = await query(`
    SELECT DISTINCT ON (o.order_id) o.order_id, o.order_number, c.display_name, j.kind, j.last_error, j.finished_at, j.attempts,
      o.qbo_last_error, o.status
    FROM orders o JOIN customers c USING (customer_id)
    LEFT JOIN qbo_jobs j ON j.order_id = o.order_id AND j.status = 'failed'
      AND NOT EXISTS (SELECT 1 FROM qbo_jobs k WHERE k.order_id = j.order_id AND k.kind = j.kind AND k.job_id > j.job_id
        AND k.status IN ('done', 'pending', 'running', 'skipped'))
    WHERE (j.job_id IS NOT NULL OR (o.qbo_sync_status = 'error' AND o.status <> 'quote'))
      AND NOT EXISTS (SELECT 1 FROM qbo_jobs p WHERE p.order_id = o.order_id AND p.status IN ('pending', 'running'))
    ORDER BY o.order_id DESC, j.job_id DESC LIMIT 200`);
  const { rows: pending } = await query(`
    SELECT j.*, o.order_number, c.display_name FROM qbo_jobs j JOIN orders o USING (order_id) JOIN customers c USING (customer_id)
    WHERE j.status IN ('pending', 'running') ORDER BY j.run_after, j.job_id LIMIT 200`);
  const { rows: missing } = await query(`
    SELECT o.order_id, o.order_number, c.display_name, o.status, COALESCE(o.ready_at, o.completed_at) AS since, t.grand_total
    FROM orders o JOIN customers c USING (customer_id) JOIN v_order_totals t USING (order_id)
    WHERE o.status IN ('ready', 'completed') AND o.qbo_invoice_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM qbo_jobs j WHERE j.order_id = o.order_id AND j.status IN ('pending', 'running', 'failed'))
      AND o.qbo_sync_status <> 'error'
    ORDER BY since DESC NULLS LAST LIMIT 200`);
  const { rows: mismatched } = await query(`
    SELECT k.*, o.order_number, o.status, o.qbo_doc_number, c.display_name FROM qbo_invoice_checks k
    JOIN orders o USING (order_id) JOIN customers c USING (customer_id)
    WHERE k.problem IS NOT NULL ORDER BY k.order_id DESC LIMIT 200`);
  const { rows: [last] } = await query('SELECT max(checked_at) AS at, count(*)::int AS n FROM qbo_invoice_checks');
  const { rows: recent } = await query(`
    SELECT j.*, o.order_number FROM qbo_jobs j JOIN orders o USING (order_id)
    WHERE j.status IN ('done', 'cancelled', 'skipped') ORDER BY j.finished_at DESC NULLS LAST LIMIT 25`);
  const waitingConn = pending.some((j) => j.waiting);
  const table = (heads, rows) => html`<div class="table-wrap"><table><thead><tr>${heads.map((h) => html`<th>${h}</th>`)}</tr></thead>
    <tbody>${rows}</tbody></table></div>`;
  const none = (txt) => html`<p class="muted">${txt}</p>`;
  const msg = req.query.msg ? html`<div class="notice">${req.query.msg}</div>` : '';
  res.send(layout({
    title: 'Invoice check',
    active: '/admin',
    body: html`
    <h1>Invoice check</h1>
    <p class="muted"><a href="/admin/quickbooks">← QuickBooks</a> · Every invoice the CRM sends waits in a saved line until
      QuickBooks takes it, and the CRM compares its invoices with QuickBooks about once an hour.
      Last compared: ${last.at ? when(last.at) : 'not yet'}.</p>
    ${msg}
    <form method="post" action="/admin/quickbooks/invoices/check" class="inline"><button class="btn">Compare with QuickBooks now</button></form>
    ${waitingConn ? html`<div class="alert">Invoices are waiting because QuickBooks needs to be connected again.
      <a href="/admin/quickbooks">Connect on the QuickBooks page</a> and they'll go automatically.</div>` : ''}

    <div class="card"><h2>Failed (${failed.length})</h2>
    <p class="muted small">QuickBooks refused these, or they ran out of tries. Fix what it says, then press Send again.</p>
    ${failed.length ? table(['Order', 'Customer', 'What', 'QuickBooks said', 'When', ''], failed.map((r) => html`<tr>
      <td>${orderLink(r)}</td><td>${r.display_name}</td><td>${KIND[r.kind] || 'Invoice'}</td>
      <td class="warn-text">${r.last_error || r.qbo_last_error}</td><td>${when(r.finished_at)}</td>
      <td>${r.kind === 'deposit' ? html`<a href="/orders/${r.order_id}#deposit">Open</a>` : sendBtn(r)}</td></tr>`)) : none('None.')}</div>

    <div class="card"><h2>Waiting to send (${pending.length})</h2>
    <p class="muted small">These go on their own. One that QuickBooks didn't answer is tried again after 1, 5 and 15 minutes, then hourly and longer.</p>
    ${pending.length ? table(['Order', 'Customer', 'What', 'Why', 'Tries', 'Next try', 'Last problem'], pending.map((j) => html`<tr>
      <td>${orderLink(j)}</td><td>${j.display_name}</td><td>${KIND[j.kind]}</td><td>${j.reason || ''}${j.created_by ? html` <span class="muted">(${j.created_by})</span>` : ''}</td>
      <td>${j.attempts} of ${j.max_attempts}</td><td>${j.status === 'running' ? 'Sending now' : j.waiting ? 'When QuickBooks is connected' : when(j.run_after)}</td>
      <td class="small">${j.last_error || ''}</td></tr>`)) : none('Nothing waiting.')}</div>

    <div class="card"><h2>Missing (${missing.length})</h2>
    <p class="muted small">Ready or completed, but no invoice in QuickBooks and nothing waiting. Orders Ready since this check started
      are sent automatically; older ones (some from before QuickBooks was connected) are only listed here.</p>
    ${missing.length ? table(['Order', 'Customer', 'Status', 'Ready since', 'Total', ''], missing.map((r) => html`<tr>
      <td>${orderLink(r)}</td><td>${r.display_name}</td><td>${r.status}</td><td>${when(r.since)}</td><td>${money(r.grand_total)}</td>
      <td>${sendBtn(r, 'Send to QuickBooks')}</td></tr>`)) : none('None.')}</div>

    <div class="card"><h2>Don't match QuickBooks (${mismatched.length})</h2>
    <p class="muted small">Totals with tax, less any deposit invoice. QuickBooks figures tax itself, so a few cents' difference isn't listed.</p>
    ${mismatched.length ? table(['Order', 'Customer', 'Invoice', 'Here', 'QuickBooks', 'Owed', 'Problem', ''], mismatched.map((r) => html`<tr>
      <td>${orderLink(r)}</td><td>${r.display_name}</td><td>${r.qbo_doc || r.qbo_doc_number || ''}</td><td>${money(r.crm_total)}</td>
      <td>${money(r.qbo_total)}</td><td>${money(r.qbo_balance)}</td><td class="warn-text">${r.problem}</td>
      <td>${r.status === 'cancelled' && /still open/.test(r.problem)
        ? html`<form method="post" action="/orders/${r.order_id}/qbo-void" class="inline"
            onsubmit="return confirm('Void invoice ${r.qbo_doc || r.qbo_doc_number} in QuickBooks? This can\'t be undone.')">
            <input type="hidden" name="back" value="check"><button class="btn small">Void it</button></form>`
        : r.status !== 'cancelled' && /^Total/.test(r.problem) ? sendBtn(r) : ''}</td></tr>`)) : none(last.n ? 'Everything matches.' : 'Not compared yet.')}</div>

    <div class="card"><h2>Recently done</h2>
    ${recent.length ? table(['Order', 'What', 'Result', 'When'], recent.map((j) => html`<tr>
      <td>${orderLink(j)}</td><td>${KIND[j.kind]}</td><td>${j.status === 'done' ? j.result : `${j.status}: ${j.result || ''}`}</td><td>${when(j.finished_at)}</td></tr>`))
      : none('Nothing yet.')}</div>`,
  }));
});

router.post('/admin/quickbooks/invoices/check', need('admin'), async (req, res) => {
  const Queue = require('../qbo-queue');
  let note;
  if (!(await qbo.connected())) note = 'QuickBooks isn\'t connected, so nothing could be compared.';
  else {
    try {
      const out = await qbo.later(() => Queue.reconcile({ force: true }));
      note = out ? `Compared ${out.checked} invoice${out.checked === 1 ? '' : 's'}: ${out.problems} don't match${out.queued ? `, ${out.queued} missing one${out.queued === 1 ? '' : 's'} queued` : ''}.`
        : 'Compared.';
    } catch (err) {
      note = `QuickBooks couldn't be read: ${err.message}`;
    }
  }
  res.redirect(`/admin/quickbooks/invoices?msg=${encodeURIComponent(note)}`);
});

// A deposit invoice for part of the order, before the full invoice (Tyler 2026-11-24).
router.post('/orders/:id(\\d+)/qbo-deposit', need('approve', 'status'), async (req, res) => {
  // A percent of the total, or a set dollar amount (Tyler 2026-12-04).
  if (req.body.deposit_kind === 'amount') {
    await qbo.sendDeposit(Number(req.params.id), null, Number(req.body.deposit_value) || 0);
  } else {
    const pct = Number(req.body.deposit_value ?? req.body.deposit_pct);
    await qbo.sendDeposit(Number(req.params.id), pct > 0 && pct <= 100 ? pct : 50);
  }
  res.redirect(`/orders/${req.params.id}#deposit`);
});

// The order's number is on another customer's invoice in QuickBooks: take a new one.
router.post('/orders/:id(\\d+)/qbo-renumber', need('approve', 'status'), async (req, res) => {
  await qbo.newNumber(Number(req.params.id));
  res.redirect(`/orders/${req.params.id}`);
});

module.exports = router;
