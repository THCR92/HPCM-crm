// Admin dashboard: one place for users, prices and tax, products, colors and suppliers.
const { query, tx } = require('../db');
const GaugeFamily = require('../gauge-family');
const { html, layout, money, num } = require('../html');
const { need, can } = require('../auth');
const mail = require('../mail');

const router = require('../async-router')();

const CATEGORIES = {
  panel: 'Panel', custom_trim: 'Custom trim', trim: 'Trim / specialty cut', flat_sheet: 'Flat sheet',
  downspout: 'Gutter supplies (downspouts, elbows, gutter coil)', boot: 'Boot', jack: 'Jack', fastener: 'Screws / fasteners',
  accessory: 'Accessory', service: 'Service', delivery: 'Delivery',
};
const UNITS = { sqft: 'per sq ft', lf: 'per linear foot', each: 'each', bag: 'per bag', roll: 'per roll' };

router.get('/admin', need('admin'), async (req, res) => {
  const { rows: [c] } = await query(`SELECT
    (SELECT count(*) FROM users WHERE active)::int AS users,
    (SELECT count(*) FROM products WHERE active)::int AS products,
    (SELECT count(*) FROM colors WHERE active)::int AS colors,
    (SELECT count(*) FROM suppliers)::int AS suppliers,
    (SELECT value FROM app_settings WHERE key = 'sales_tax_rate') AS tax,
    (SELECT value = '1' FROM app_settings WHERE key = 'require_length_photos') AS photos,
    pg_database_size(current_database())::bigint AS db_bytes,
    (SELECT COALESCE(sum(byte_size), 0) FROM order_attachments)::bigint AS file_bytes,
    (SELECT count(*) FROM order_attachments)::int AS files,
    (SELECT count(*) FROM orders WHERE ordered_on >= current_date - 30)::int AS orders_30`);
  const mb = (b) => `${num(Number(b) / 1024 / 1024, 0)} MB`;
  const card = (href, title, text) => html`<a class="card admin-card" href="${href}"><h2>${title}</h2><p>${text}</p></a>`;
  // QuickBooks or email set up here but switched off for this server: say so (Phase 10.6).
  const Outbound = require('../outbound');
  const offs = [];
  if (require('../qbo').configured()) { const b = await Outbound.blocked('quickbooks', { query }); if (b) offs.push(b); }
  if (mail.configured()) { const b = await Outbound.blocked('email', { query }); if (b) offs.push(b); }
  res.send(layout({
    title: 'Admin', active: '/admin',
    body: html`
    <h1>Admin</h1>
    ${offs.map((b) => html`<p class="alert">${b} <a href="/admin/outbound">Outside services</a></p>`)}
    <div class="admin-grid">
      ${card('/users', 'Users and access', `${c.users} people can sign in. Add people, reset passwords, set what each can do.`)}
      ${card('/products', 'Prices and sales tax', `Change prices and flat widths. Sales tax for new quotes: ${num(c.tax, 3)}%.`)}
      ${card('/admin/products', 'Products', `${c.products} products. Add new ones, rename, change units, or remove.`)}
      ${card('/colors', 'Colors and finishes', `${c.colors} colors. Add colors, premiums and finishes.`)}
      ${card('/admin/screws', 'Screws and clips', 'Which screws and clips go with each panel and framing, and how many.')}
      ${card('/admin/outbound', 'Outside services', 'What this server may contact: QuickBooks, email, maps.')}
      ${card('/admin/data-review', 'Data review', 'Read-only list of older records the December 2026 corrections may affect.')}
      ${card('/admin/quickbooks', 'QuickBooks', 'Connect QuickBooks. Customers sync both ways; orders become invoices when Ready.')}
      ${card('/admin/email', 'Email', mail.configured() ? 'Email is set up. Send a test and see what the CRM has sent.'
    : 'Not set up yet. Customers get links you copy by hand.')}
      ${card('/cost-setup', 'Cost setup', 'Labor rates (wages), machine rates, overhead and profit alerts for job costing.')}
      ${card('/admin/suppliers', 'Suppliers', `${c.suppliers} suppliers. Edit contact details or remove.`)}
    </div>
    <p class="card muted small" style="margin-top:1rem">Storage: the database is using <strong>${mb(c.db_bytes)}</strong>,
      of which ${c.files} photos and files are ${mb(c.file_bytes)}. ${c.orders_30} orders placed in the last 30 days.
      Check your database's disk size in Render; when this gets near it, the CRM can't save.</p>
    <form method="post" action="/admin/settings/photos" class="card form-row" style="margin-top:1rem">
      <label class="check"><input type="checkbox" name="on" value="1" ${c.photos ? 'checked' : ''}>
        Require a length check photo of every line before an order is Ready or Completed</label>
      <button class="btn">Save</button>
    </form>`,
  }));
});

router.post('/admin/settings/photos', need('admin'), async (req, res) => {
  await query(`INSERT INTO app_settings (key, value) VALUES ('require_length_photos', $1)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [req.body.on === '1' ? '1' : '0']);
  res.redirect('/admin');
});

// ---------------------------------------------------------------------------
// Email: is it set up, send a test, and what went out lately
// ---------------------------------------------------------------------------
// Outside services (Phase 10.6): what this server may contact, and which deployment owns the database.
router.get('/admin/outbound', need('admin'), async (req, res) => {
  const Outbound = require('../outbound');
  const s = await Outbound.status({ query });
  const { rows: [by] } = await query("SELECT value FROM app_settings WHERE key = 'outbound_claimed_by'");
  res.send(layout({ title: 'Outside services', active: '/admin', body: html`
    <p><a href="/admin">← Admin</a></p><h1>Outside services</h1>
    ${req.query.notice ? html`<p class="notice">${req.query.notice}</p>` : ''}${req.query.error ? html`<p class="alert">${req.query.error}</p>` : ''}
    <p>This server is <strong>${s.instance || '(no name set)'}</strong>. This database belongs to <strong>${s.claim || '(nobody yet)'}</strong>${by ? html` (claimed by ${by.value})` : ''}.</p>
    <table class="list"><thead><tr><th>Service</th><th>State</th></tr></thead><tbody>
      ${s.channels.map((c) => html`<tr><td>${c.label}</td><td>${c.blocked ? html`<span class="warn-text">Off: ${c.blocked}</span>` : html`<span class="good">On</span>`}</td></tr>`)}
    </tbody></table>
    <p class="small muted">Set on the host (Render): HPCM_OUTBOUND (quickbooks, email, maps) and HPCM_INSTANCE (live or test). See docs/CONFIGURATION.md.</p>
    ${s.instance && s.claim && s.claim !== s.instance ? html`<div class="card"><h2>Use this database on this site</h2>
      <p>This database came from <strong>${s.claim}</strong> (a copy or a restore). Only claim it if this site is now the real one, for example after restoring the live database. Then QuickBooks and email work from here, and stop from "${s.claim}".</p>
      <form method="post" action="/admin/outbound/claim"><label class="check"><input type="checkbox" name="sure" value="1" required> This site is now the real CRM for this database</label>
        <button class="btn primary">Claim this database</button></form></div>` : ''}` }));
});
// Historical data review (Phase 10.8): read-only list of records the corrections may affect.
router.get('/admin/data-review', need('admin'), async (req, res) => {
  const checks = await require('../data-review').run(require('../db').pool);
  if (req.query.csv) {
    const cell = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const lines = [['check', 'management review', 'record', 'original', 'proposed', 'reason', 'impact', 'unit'].join(',')];
    for (const c of checks) for (const r of c.rows) lines.push([c.title, c.review ? 'yes' : 'no', r.record, r.original, r.proposed, r.reason, r.impact, r.unit].map(cell).join(','));
    res.set('Content-Type', 'text/csv').set('Content-Disposition', 'attachment; filename="data-review.csv"');
    return res.send(lines.join('\n'));
  }
  res.send(layout({ title: 'Data review', active: '/admin', body: html`
    <p><a href="/admin">← Admin</a></p><h1>Data review</h1>
    <p>Existing records the December 2026 corrections may affect. <strong>Read only:</strong> this page changes nothing, here or in QuickBooks.
      "Management review" means someone has to decide; nothing is fixed automatically. <a href="?csv=1">Download spreadsheet</a></p>
    ${checks.map((c) => html`<section class="card"><h2>${c.title} <span class="muted small">${c.rows.length} ${c.review ? '· management review' : ''}</span></h2>
      ${c.error ? html`<p class="alert">Couldn't run: ${c.error}</p>` : !c.rows.length ? html`<p class="muted">None.</p>` : html`
      <table class="list"><thead><tr><th>Record</th><th>Recorded</th><th>Proposed</th><th>Why</th><th class="num">Impact</th></tr></thead><tbody>
        ${c.rows.slice(0, 200).map((r) => html`<tr><td>${r.record}</td><td>${r.original}</td><td>${r.proposed}</td><td class="small">${r.reason}</td>
          <td class="num">${r.impact == null ? '' : r.unit === 'money' ? money(r.impact) : `${num(r.impact)} ${r.unit || ''}`}</td></tr>`)}
      </tbody></table>${c.rows.length > 200 ? html`<p class="muted small">First 200 shown; the spreadsheet has all ${c.rows.length}.</p>` : ''}`}</section>`)}` }));
});
router.post('/admin/outbound/claim', need('admin'), async (req, res) => {
  if (req.body.sure !== '1') return res.redirect('/admin/outbound?error=Tick the box first.');
  try { await require('../outbound').takeOver({ query }, require('../auth').userName()); } catch (err) { return res.redirect(`/admin/outbound?error=${encodeURIComponent(err.message)}`); }
  res.redirect('/admin/outbound?notice=This database now belongs to this site.');
});

router.get('/admin/email', need('admin'), async (req, res) => {
  const { rows } = await query(`SELECT sent_at, to_address, subject, ok, error FROM email_log ORDER BY sent_at DESC LIMIT 25`);
  const when = (t) => new Date(t).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' });
  const domain = mail.ownDomain();
  const sendAs = await mail.sendAsOn();
  res.send(layout({
    title: 'Email', active: '/admin',
    body: html`
    <h1>Email</h1>
    ${req.query.sent ? html`<div class="notice">Test email sent to ${req.query.sent}. Check that inbox (and its spam folder).</div>` : ''}
    ${req.query.saved ? html`<div class="notice">Saved.</div>` : ''}
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    <div class="card">
    ${mail.configured() ? html`
      <p>Email is set up. The CRM sends from <strong>${process.env.MAIL_FROM || process.env.SMTP_USER}</strong>.</p>
      <form method="post" action="/admin/email/test" class="row">
        <label>Send a test email to<input name="to" type="email" required value="${req.user.email}"></label>
        <button class="btn primary">Send test</button>
        ${domain ? html`<button class="btn" name="as_me" value="1">Send test from me</button>` : ''}
      </form>`
    : html`<p>Email isn't set up yet. In Render, open the hpcm-crm web service, then Environment, and add
      <strong>SMTP_USER</strong> (the sending address) and <strong>SMTP_PASS</strong> (the 16-letter App Password, no spaces).
      Save, wait a few minutes for the site to restart, then come back here.</p>`}
    </div>
    ${mail.configured() && domain ? html`<div class="card">
      <h2 style="margin-top:0">Quote emails from the person who sends them</h2>
      <p>When this is on, a quote or order emailed from the customer copy page goes out <strong>from the
        email of whoever presses Send</strong> (only addresses ending in <strong>@${domain}</strong>). Automatic
        emails (Ready, portal invites, alerts) still come from ${process.env.SMTP_USER}. If Google refuses,
        the quote still goes, from ${process.env.SMTP_USER} with replies to the sender, and the log below says why.</p>
      <p class="muted small">Needs Google's SMTP relay turned on first: Google Admin &gt; Apps &gt; Google Workspace &gt;
        Gmail &gt; Routing &gt; SMTP relay service &gt; Configure. Allowed senders: Only addresses in my domains;
        tick Only accept mail from the specified IP addresses OFF; tick Require SMTP Authentication ON;
        tick Require TLS encryption ON. Save, wait a few minutes, then turn this on and use Send test from me.</p>
      <form method="post" action="/admin/email/send-as" class="row">
        <label class="check"><input type="checkbox" name="on" value="1" ${sendAs ? 'checked' : ''}>
          Send quote emails from the person who sends them</label>
        <button class="btn">Save</button>
      </form>
    </div>` : ''}
    <h2>Recently sent</h2>
    <table class="list">
      <thead><tr><th>When</th><th>To</th><th>Subject</th><th>Result</th></tr></thead>
      <tbody>${rows.length ? rows.map((r) => html`<tr><td>${when(r.sent_at)}</td><td>${r.to_address}</td><td>${r.subject}</td>
        <td>${r.ok ? 'Sent' : html`<span class="missing-text">Failed</span><div class="muted small">${r.error}</div>`}</td></tr>`)
      : html`<tr><td colspan="4" class="empty">Nothing sent yet.</td></tr>`}</tbody>
    </table>`,
  }));
});

router.post('/admin/email/test', need('admin'), async (req, res) => {
  const to = String(req.body.to || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.redirect('/admin/email?error=' + encodeURIComponent('Enter an email address.'));
  if (!mail.configured()) return res.redirect('/admin/email?error=' + encodeURIComponent('Email isn\'t set up yet.'));
  const asMe = req.body.as_me === '1';
  if (asMe && !(await mail.sendsAs(req.user.email))) {
    return res.redirect('/admin/email?error=' + encodeURIComponent(`To send from yourself, your CRM email (${req.user.email}) must end in @${mail.ownDomain()} and "Send quote emails from the person who sends them" must be on.`));
  }
  const ok = await mail.send({ to, subject: 'Test email from the HPCM CRM', kind: 'test',
    ...(asMe ? { asUser: { name: req.user.full_name, email: req.user.email } } : {}),
    text: `This is a test from the HPCM CRM, sent by ${req.user.full_name}. If you can read this, email is working.` });
  const { rows: [last] } = await query("SELECT error FROM email_log WHERE kind = 'test' ORDER BY sent_at DESC LIMIT 1");
  if (ok && asMe && last && last.error) return res.redirect('/admin/email?error=' + encodeURIComponent(`The test went, but not from you: ${last.error}`));
  if (ok) return res.redirect('/admin/email?sent=' + encodeURIComponent(to));
  res.redirect('/admin/email?error=' + encodeURIComponent(`The test didn't send: ${last ? last.error : 'unknown problem'}`));
});

router.post('/admin/email/send-as', need('admin'), async (req, res) => {
  await query(`INSERT INTO app_settings (key, value) VALUES ('send_as_user', $1)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [req.body.on === '1' ? 'true' : 'false']);
  res.redirect('/admin/email?saved=1');
});

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------
router.get('/admin/products', need('catalog'), async (req, res) => {
  const { rows } = await query(`
    SELECT p.product_id, p.sku, p.name, p.category, p.pricing_unit, p.active, cp.unit_price,
           EXISTS (SELECT 1 FROM order_items oi WHERE oi.product_id = p.product_id) AS used
    FROM products p LEFT JOIN v_current_prices cp USING (product_id)
    ORDER BY p.active DESC, array_position(enum_range(NULL::product_category), p.category), p.name`);
  res.send(layout({
    title: 'Products', active: '/admin',
    body: html`
    <div class="page-head"><h1>Products</h1>
      <div class="actions"><a class="btn primary" href="/admin/products/new">+ Add product</a></div></div>
    ${req.query.saved ? html`<div class="notice">Saved.</div>` : ''}
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    <p class="muted">Removing a product that's already on orders hides it from new quotes instead, so old
      orders keep it.</p>
    <table class="list">
      <thead><tr><th>Product</th><th>Type</th><th>Priced</th><th class="num">Price</th><th></th></tr></thead>
      <tbody>${rows.map((p) => html`<tr class="${p.active ? '' : 'inactive'}">
        <td>${p.name}${p.active ? '' : html` <span class="muted small">(hidden)</span>`}<div class="muted small">${p.sku}</div></td>
        <td>${CATEGORIES[p.category] || p.category}</td><td>${UNITS[p.pricing_unit]}</td>
        <td class="num">${money(p.unit_price)}</td>
        <td class="num"><a class="btn small" href="/admin/products/${p.product_id}">Edit</a></td></tr>`)}</tbody>
    </table>`,
  }));
});

// Where to go after saving: back to the Price list when the form was opened from there.
const backTo = (b) => (b && b.back === 'products' ? '/products?saved=1' : '/admin/products?saved=1');

// The other gauges of this item (Tyler 2026-12-02): add one, or hide one from new quotes.
async function gaugesCard(p) {
  if (!p.product_id || !GaugeFamily.METAL.includes(p.category)) return '';
  const { rows: all } = await query(`SELECT p.product_id, p.name, p.category, p.active, p.price_per_flat_in, cp.unit_price,
      (SELECT g.gauge FROM gauges g WHERE g.gauge_id = p.gauge_id) AS gauge
    FROM products p LEFT JOIN v_current_prices cp USING (product_id) WHERE p.category = $1`, [p.category]);
  const key = GaugeFamily.familyKey(p);
  const fam = all.filter((r) => GaugeFamily.familyKey(r) === key)
    .sort((a, b) => (GaugeFamily.gaugeOf(b) || 0) - (GaugeFamily.gaugeOf(a) || 0));
  const have = fam.map(GaugeFamily.gaugeOf);
  const { rows: gauges } = await query('SELECT gauge FROM gauges ORDER BY gauge DESC');
  const open = gauges.map((g) => g.gauge).filter((g) => !have.includes(g));
  const rate = Number(p.price_per_flat_in) > 0;
  return html`
    <div class="card" style="max-width:760px">
      <h2>Gauges of ${GaugeFamily.familyName(p)}</h2>
      <p class="muted small">Quotes show this as one item with a Gauge box. Each gauge has its own price on the Price list.</p>
      <table class="list"><tbody>${fam.map((r) => html`<tr class="${r.active ? '' : 'inactive'}">
        <td><strong>${GaugeFamily.gaugeOf(r) || '?'} ga</strong> <span class="muted small">${r.name}</span></td>
        <td class="num">${Number(r.price_per_flat_in) > 0 ? `${money(r.price_per_flat_in)} per flat inch` : r.unit_price !== null ? money(r.unit_price) : '—'}</td>
        <td>${r.active ? 'On quotes' : 'Hidden'}</td>
        <td>${r.product_id === p.product_id ? html`<span class="muted small">this one</span>` : html`<a href="/admin/products/${r.product_id}">edit</a>`}</td>
        <td><form method="post" action="/admin/products/${p.product_id}/gauges/${r.product_id}" class="inline">
          <input type="hidden" name="active" value="${r.active ? '0' : '1'}">
          <button class="btn small">${r.active ? 'Hide from quotes' : 'Show on quotes'}</button></form></td></tr>`)}
      </tbody></table>
      ${open.length ? html`<form method="post" action="/admin/products/${p.product_id}/gauges" class="form-row">
        <label>Add gauge<select name="gauge">${open.map((g) => html`<option value="${g}">${g} ga</option>`)}</select></label>
        <label>${rate ? 'Price per inch of flat width ($)' : 'Price ($)'}<input name="price" type="number" step="0.0001" min="0"
          placeholder="${rate ? 'e.g. 4.40' : 'blank = enter it on each quote'}" ${rate ? 'required' : ''}></label>
        <button class="btn">Add gauge</button></form>` : ''}
    </div>`;
}

async function productForm(res, p, error, back) {
  const { rows: profiles } = await query('SELECT profile_id, name FROM panel_profiles ORDER BY name');
  const gaugeCard = await gaugesCard(p);
  const { rows: gauges } = await query('SELECT gauge_id, gauge FROM gauges ORDER BY gauge');
  const isNew = !p.product_id;
  const opt = (v, cur, label) => html`<option value="${v}" ${String(v) === String(cur ?? '') ? 'selected' : ''}>${label}</option>`;
  res.status(error ? 400 : 200).send(layout({
    title: isNew ? 'Add product' : p.name, active: '/admin',
    body: html`
    <h1>${isNew ? 'Add product' : `Edit ${p.name}`}</h1>
    ${error ? html`<div class="alert">${error}</div>` : ''}
    ${p.copied_from ? html`<p class="muted">Starting from ${p.copied_from}'s settings. Change the name and anything else that differs.
      Panels on the same profile get the same screws and closures.</p>` : ''}
    <form method="post" action="${isNew ? '/admin/products' : `/admin/products/${p.product_id}`}" class="card form-grid" style="max-width:760px">
      ${back === 'products' ? html`<input type="hidden" name="back" value="products">` : ''}
      <label class="span2">Name *<input name="name" value="${p.name}" required></label>
      <label>Type *<select name="category">${Object.entries(CATEGORIES).map(([k, v]) => opt(k, p.category || 'trim', v))}</select></label>
      <label>Priced *<select name="pricing_unit">${Object.entries(UNITS).map(([k, v]) => opt(k, p.pricing_unit || 'each', v))}</select></label>
      <label>Panel profile (panels only)<select name="profile_id"><option value="">None</option>
        ${profiles.map((r) => opt(r.profile_id, p.profile_id, r.name))}</select></label>
      <label>Gauge<select name="gauge_id"><option value="">None</option>
        ${gauges.map((g) => opt(g.gauge_id, p.gauge_id, `${g.gauge} ga`))}</select></label>
      <label>Price is for a piece this long (ft)<input name="standard_ft" type="number" step="0.01" min="0"
        value="${p.standard_length_in ? num(p.standard_length_in / 12, 3) : ''}" placeholder="e.g. 10 for trim"></label>
      <label>Longest piece we can make (ft)<input name="max_ft" type="number" step="0.01" min="0"
        value="${p.max_length_in ? num(p.max_length_in / 12, 3) : ''}"></label>
      <label>Flat width (inches of coil)<input name="girth_in" type="number" step="0.125" min="0" value="${p.girth_in ?? ''}"></label>
      <label>Trim: price per inch of flat width ($)<input name="price_per_flat_in" type="number" step="0.01" min="0"
        value="${p.price_per_flat_in ?? ''}" placeholder="${isNew ? '26 ga trim: 3.40 if blank' : 'blank = list price per piece'}"></label>
      ${can('costs') ? html`<label>Estimated cost per ${p.pricing_unit === 'sqft' ? 'sq ft' : p.pricing_unit === 'lf' ? 'linear foot' : 'piece'}, landed ($)
        <input name="est_unit_cost" type="number" step="0.0001" min="0" value="${p.est_unit_cost ?? ''}"
          placeholder="for margins; coil items use coil cost"></label>` : ''}
      <label>Roof pitch on each line<select name="needs_pitch">
        ${[[0, 'Not needed'], [1, 'Needs the roof pitch (e.g. 4:12)'], [2, 'Needs two pitches (e.g. 4:12 to 1:12)']]
    .map(([v, l]) => opt(v, p.needs_pitch || 0, l))}</select></label>
      <label>SKU<input name="sku" value="${p.sku}" placeholder="made from the name if blank"></label>
      ${isNew ? html`<label>Price<input name="unit_price" type="number" step="0.01" min="0" value="${p.unit_price ?? ''}" placeholder="leave blank to enter it on each quote"></label>` : ''}
      <label class="check"><input type="checkbox" name="is_cut_to_length" value="1" ${p.is_cut_to_length ? 'checked' : ''}> Every line needs a length</label>
      <label class="check"><input type="checkbox" name="no_color" value="1" ${p.no_color ? 'checked' : ''}> No color (this item doesn't come in colors)</label>
      <label class="check"><input type="checkbox" name="needs_dims" value="1" ${p.needs_dims ? 'checked' : ''}> Made to fit: each line needs the size (top and side height) and a drawing</label>
      <label class="check"><input type="checkbox" name="needs_drawing" value="1" ${p.needs_drawing ? 'checked' : ''}> Each line needs a drawing uploaded before it's ordered</label>
      <label>Coil base metal <span class="muted small">(blank = any; only coil on this metal is reserved)</span><input name="substrate" value="${p.substrate || ''}" list="substrates" placeholder="any">
        <datalist id="substrates"><option value="Galvalume"><option value="Galvanized"><option value="Aluminum"><option value="Copper"></datalist></label>
      <label class="check"><input type="checkbox" name="taxable" value="1" ${p.taxable !== false ? 'checked' : ''}> Taxable</label>
      <label class="check"><input type="checkbox" name="track_stock" value="1" ${p.track_stock ? 'checked' : ''}> Count on hand (Supplies page)</label>
      <label class="check"><input type="checkbox" name="stock_by_color" value="1" ${p.stock_by_color ? 'checked' : ''}> Count each color separately</label>
      <label class="check"><input type="checkbox" name="is_rental" value="1" ${p.is_rental ? 'checked' : ''}> Tool rental (quantity on a quote = days)</label>
      <span></span>
      ${isNew ? '' : html`<label class="check"><input type="checkbox" name="active" value="1" ${p.active ? 'checked' : ''}> Show on new quotes</label>`}
      <div class="span2 actions"><button class="btn primary">${isNew ? 'Add product' : 'Save'}</button>
        <a class="btn" href="${back === 'products' ? '/products' : '/admin/products'}">Cancel</a></div>
    </form>
    ${gaugeCard}
    ${isNew ? '' : html`<p class="muted">Change the price on the <a href="/products">Price list</a> page so the price history is kept.
      Screws for this product: <a href="/admin/screws?for=${p.category === 'panel' && p.profile_id ? `p:${p.profile_id}` : `i:${p.product_id}`}">screw rules</a>.</p>
    <form method="post" action="/admin/products/${p.product_id}/remove"
      onsubmit="return confirm('Remove this product?')"><button class="btn danger">Remove product</button></form>`}`,
  }));
}

const optNum = (v, mult = 1) => (v === undefined || String(v).trim() === '' ? null : Number(v) * mult);
const productFromBody = (b) => ({
  name: String(b.name || '').trim(),
  sku: String(b.sku || '').trim(),
  category: CATEGORIES[b.category] ? b.category : 'trim',
  pricing_unit: UNITS[b.pricing_unit] ? b.pricing_unit : 'each',
  profile_id: optNum(b.profile_id),
  gauge_id: optNum(b.gauge_id),
  standard_length_in: optNum(b.standard_ft, 12),
  max_length_in: optNum(b.max_ft, 12),
  girth_in: optNum(b.girth_in),
  // Trim priced by the inch of flat width, per piece (26 ga $3.40, 24 ga parapet $4.40).
  price_per_flat_in: optNum(b.price_per_flat_in) || null,
  needs_pitch: [1, 2].includes(Number(b.needs_pitch)) ? Number(b.needs_pitch) : 0,
  is_cut_to_length: b.is_cut_to_length === '1',
  no_color: b.no_color === '1',
  needs_dims: b.needs_dims === '1',
  needs_drawing: b.needs_drawing === '1',
  substrate: String(b.substrate || '').trim().slice(0, 40) || null,
  taxable: b.taxable === '1',
  active: b.active === '1',
  track_stock: b.track_stock === '1',
  stock_by_color: b.track_stock === '1' && b.stock_by_color === '1',
  is_rental: b.is_rental === '1',
});
const makeSku = (name) => name.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

function productProblem(p) {
  if (!p.name) return 'Enter a name.';
  if (p.category === 'panel' && (!p.profile_id || !p.gauge_id)) return 'A panel needs a profile and a gauge.';
  // Custom trim is priced like the other trim: per 10' piece at a rate per flat inch (Tyler 2026-11-13).
  if (p.category === 'custom_trim' && (p.pricing_unit !== 'each' || !p.price_per_flat_in)) return 'Custom trim is priced per piece, with a price per inch of flat width.';
  if (p.price_per_flat_in !== null && !['trim', 'custom_trim', 'downspout'].includes(p.category)) return 'Only trim and gutter supplies are priced per inch of flat width.';
  for (const k of ['standard_length_in', 'max_length_in', 'girth_in']) {
    if (p[k] !== null && !(p[k] > 0)) return 'Lengths and widths must be more than zero.';
  }
  return null;
}
const dbProblem = (err) => (err.code === '23505' ? 'Another product already uses that SKU.'
  : err.code === '23514' ? 'Those settings don\'t fit together (a panel needs a profile and gauge; custom trim is per sq ft).' : null);

const COLS = ['name', 'sku', 'category', 'pricing_unit', 'profile_id', 'gauge_id', 'standard_length_in',
  'max_length_in', 'girth_in', 'price_per_flat_in', 'is_cut_to_length', 'taxable', 'track_stock', 'stock_by_color', 'is_rental', 'needs_pitch', 'no_color', 'needs_dims', 'needs_drawing', 'substrate'];

router.get('/admin/products/new', need('catalog'), async (req, res) => {
  // "Copy" on the Price list: a new product that starts with another one's settings and price.
  const { rows: [from] } = req.query.from ? await query(`SELECT p.*, cp.unit_price FROM products p
    LEFT JOIN v_current_prices cp USING (product_id) WHERE p.product_id = $1`, [Number(req.query.from) || 0]) : { rows: [] };
  const p = from ? { ...from, product_id: null, sku: '', copied_from: from.name } : { taxable: true };
  productForm(res, p, null, req.query.back);
});

router.post('/admin/products', need('catalog'), async (req, res) => {
  const p = productFromBody(req.body);
  p.sku ||= makeSku(p.name);
  const problem = productProblem(p);
  if (problem) return productForm(res, p, problem, req.body.back);
  const price = optNum(req.body.unit_price);
  try {
    await tx(async (db) => {
      const { rows: [r] } = await db.query(`INSERT INTO products (${COLS.join(', ')}, price_varies)
        VALUES (${COLS.map((_, i) => `$${i + 1}`).join(', ')}, $${COLS.length + 1}) RETURNING product_id`,
      [...COLS.map((c) => p[c]), price === null]);
      // All 26 ga trim (and trim with no gauge) is priced per flat inch at the shop's rate (Tyler 2026-10-21).
      await db.query(`UPDATE products n SET price_per_flat_in = (SELECT max(price_per_flat_in) FROM products WHERE category = 'trim'
          AND (gauge_id IS NULL OR gauge_id = (SELECT gauge_id FROM gauges WHERE gauge = 26)))
        WHERE n.product_id = $1 AND n.category = 'trim' AND n.price_per_flat_in IS NULL
          AND (n.gauge_id IS NULL OR n.gauge_id = (SELECT gauge_id FROM gauges WHERE gauge = 26))`, [r.product_id]);
      if (price !== null) {
        await db.query(`INSERT INTO product_prices (product_id, unit_price, effective_from, source)
          VALUES ($1, $2, current_date, 'Added in CRM')`, [r.product_id, price]);
      }
    });
  } catch (err) {
    const msg = dbProblem(err);
    if (!msg) throw err;
    return productForm(res, p, msg, req.body.back);
  }
  res.redirect(backTo(req.body));
});

router.get('/admin/products/:id(\\d+)', need('catalog'), async (req, res) => {
  const { rows: [p] } = await query('SELECT * FROM products WHERE product_id = $1', [req.params.id]);
  if (!p) return res.status(404).send('Product not found');
  productForm(res, p, null, req.query.back);
});

router.post('/admin/products/:id(\\d+)', need('catalog'), async (req, res) => {
  const p = { ...productFromBody(req.body), product_id: Number(req.params.id) };
  p.sku ||= makeSku(p.name);
  const problem = productProblem(p);
  if (problem) return productForm(res, p, problem, req.body.back);
  try {
    await query(`UPDATE products SET ${COLS.map((c, i) => `${c} = $${i + 1}`).join(', ')}, active = $${COLS.length + 1}
      WHERE product_id = $${COLS.length + 2}`, [...COLS.map((c) => p[c]), p.active, p.product_id]);
    // Estimated cost, for margins (Tyler 2026-12-22): only people who see costs set it.
    const cost = optNum(req.body.est_unit_cost);
    if (can('costs') && (cost === null || cost >= 0)) await query('UPDATE products SET est_unit_cost = $2 WHERE product_id = $1', [p.product_id, cost]);
  } catch (err) {
    const msg = dbProblem(err);
    if (!msg) throw err;
    return productForm(res, p, msg, req.body.back);
  }
  res.redirect(backTo(req.body));
});

// Add a gauge: a copy of this item in that gauge, with its own price (Tyler 2026-12-02).
router.post('/admin/products/:id(\\d+)/gauges', need('catalog'), async (req, res) => {
  const { rows: [p] } = await query(`SELECT p.*, cp.unit_price FROM products p LEFT JOIN v_current_prices cp USING (product_id)
    WHERE p.product_id = $1`, [req.params.id]);
  if (!p) return res.status(404).send('Product not found');
  const { rows: [g] } = await query('SELECT gauge_id, gauge FROM gauges WHERE gauge = $1', [Number(req.body.gauge) || 0]);
  if (!g) return res.status(400).send('Pick a gauge');
  const price = optNum(req.body.price);
  if (price !== null && !(price >= 0)) return res.status(400).send('Enter a valid price');
  const rate = Number(p.price_per_flat_in) > 0;
  if (rate && !(price > 0)) return res.status(400).send('Enter the price per inch of flat width');
  const name = `${GaugeFamily.familyName(p)} ${g.gauge} GA`;
  let sku = `${p.sku.replace(/-?\d{2}(GA)?$/i, '')}-${g.gauge}`;
  if ((await query('SELECT 1 FROM products WHERE sku = $1', [sku])).rows.length) sku = `${sku}-${Date.now() % 100000}`;
  const copy = ['category', 'pricing_unit', 'profile_id', 'trim_type_id', 'is_cut_to_length', 'standard_length_in', 'pack_size',
    'taxable', 'income_account', 'girth_in', 'max_length_in', 'flat_extra_in', 'track_stock', 'stock_by_color', 'is_rental',
    'bundle_size', 'needs_pitch', 'no_color', 'needs_dims', 'needs_drawing', 'substrate'];
  // List price: the per-piece price at the same flat width when priced by the inch.
  const list = rate ? (p.unit_price !== null ? Math.round((Number(p.unit_price) / Number(p.price_per_flat_in)) * price * 100) / 100 : null) : price;
  await tx(async (db) => {
    const { rows: [r] } = await db.query(`INSERT INTO products (sku, name, qbo_item_name, gauge_id, price_per_flat_in, price_varies, ${copy.join(', ')})
      SELECT $2, $3, $3, $4, $5, $6, ${copy.join(', ')} FROM products WHERE product_id = $1 RETURNING product_id`,
    [p.product_id, sku, name, g.gauge_id, rate ? price : null, list === null]);
    if (list !== null) {
      await db.query(`INSERT INTO product_prices (product_id, unit_price, effective_from, source)
        VALUES ($1, $2, current_date, 'Gauge added in CRM')`, [r.product_id, list]);
    }
    // The item it was copied from had no gauge (e.g. plain trim, which is 26 ga): it is the 26 ga one now.
    if (!p.gauge_id && GaugeFamily.gaugeOf(p) === 26 && !GaugeFamily.GA_RE.test(p.name)) {
      await db.query(`UPDATE products SET name = name || ' 26 GA', qbo_item_name = COALESCE(qbo_item_name, name),
        gauge_id = (SELECT gauge_id FROM gauges WHERE gauge = 26) WHERE product_id = $1`, [p.product_id]);
    }
  });
  res.redirect(`/admin/products/${p.product_id}`);
});

// Hide a gauge from new quotes, or show it again.
router.post('/admin/products/:id(\\d+)/gauges/:pid(\\d+)', need('catalog'), async (req, res) => {
  await query('UPDATE products SET active = $2 WHERE product_id = $1', [req.params.pid, req.body.active === '1']);
  res.redirect(`/admin/products/${req.params.id}`);
});

// Delete if no order or stock uses it; otherwise hide it from new quotes.
router.post('/admin/products/:id(\\d+)/remove', need('catalog'), async (req, res) => {
  try {
    await query('DELETE FROM products WHERE product_id = $1', [req.params.id]);
    res.redirect('/admin/products?saved=1');
  } catch (err) {
    if (err.code !== '23503') throw err;
    await query('UPDATE products SET active = false WHERE product_id = $1', [req.params.id]);
    res.redirect(`/admin/products?error=${encodeURIComponent('That product is on existing orders or stock, so it was hidden from new quotes instead.')}`);
  }
});

// ---------------------------------------------------------------------------
// Screw rules: which screw quotes get for each kind of panel and framing
// ---------------------------------------------------------------------------
const FRAMING = { any: 'Any framing', wood: 'Wood framing', steel: 'Steel framing' };
const SYSTEM = { any: 'Any panels', through_fastened: 'Through-fastener panels', concealed: 'Standing seam' };
const PER = [['square', 'square (100 sq ft)'], ['each', 'piece (each)'],
  ...[6, 9, 12, 18, 24, 36, 48].map((n) => [String(n), `every ${n % 12 ? `${n}"` : `${n / 12}'`}`])];

router.get('/admin/screws', need('screws'), async (req, res) => {
  const [kind, forId] = String(req.query.for || '').split(':');
  const only = ['p', 'i'].includes(kind) && Number(forId) ? { kind, id: Number(forId) } : null;
  const { rows: rules } = await query(`
    SELECT r.*, pp.name AS profile_name, ip.name AS item_name, ip.category AS item_category,
           p.name AS product_name, p.pricing_unit, p.pack_size, cp.unit_price
    FROM screw_rules r
    LEFT JOIN panel_profiles pp ON pp.profile_id = r.profile_id
    LEFT JOIN products ip ON ip.product_id = r.item_product_id
    LEFT JOIN products p ON p.product_id = r.product_id
    LEFT JOIN v_current_prices cp ON cp.product_id = r.product_id
    WHERE ($1::text IS NULL OR ($1 = 'p' AND r.profile_id = $2) OR ($1 = 'i' AND r.item_product_id = $2))
    ORDER BY r.profile_id IS NULL, pp.name, ip.name, r.framing, r.panel_system, r.sort_order, r.screw_rule_id`,
  [only ? only.kind : null, only ? only.id : null]);
  const { rows: profiles } = await query('SELECT profile_id, name FROM panel_profiles WHERE active ORDER BY name');
  const { rows: items } = await query(`SELECT product_id, name FROM products
    WHERE active AND category NOT IN ('panel', 'fastener', 'service', 'delivery')
    ORDER BY array_position(enum_range(NULL::product_category), category), name`);
  const { rows: parts } = await query(`SELECT product_id, name FROM products
    WHERE category IN ('fastener', 'accessory') AND active ORDER BY category DESC, name`);
  const opt = (v, cur, label) => html`<option value="${v}" ${String(v) === String(cur ?? '') ? 'selected' : ''}>${label}</option>`;
  const forOf = (r) => (r.profile_id ? `p:${r.profile_id}` : r.item_product_id ? `i:${r.item_product_id}` : '');
  const perOf = (r) => (r.basis === 'spacing' ? String(Number(r.spacing_in)) : r.basis || 'square');
  const fields = (r = {}) => html`
      <label>For<select name="for" required>
        <optgroup label="Panels">${profiles.map((p) => opt(`p:${p.profile_id}`, forOf(r), p.name))}</optgroup>
        <optgroup label="Trim and accessories">${items.map((p) => opt(`i:${p.product_id}`, forOf(r), p.name))}</optgroup>
      </select></label>
      <label>Framing<select name="framing">${Object.entries(FRAMING).map(([k, v]) => opt(k, r.framing || 'any', v))}</select></label>
      <label>With<select name="panel_system">${Object.entries(SYSTEM).map(([k, v]) => opt(k, r.panel_system || 'any', v))}</select></label>
      <label>Screw or clip<select name="product_id">
        <option value="" ${r.product_id || !r.item_product_id ? '' : 'selected'}>Same screw as the panels</option>
        ${parts.map((p) => opt(p.product_id, r.product_id, p.name))}</select></label>
      <label>How many<input name="qty" type="number" step="0.01" min="0.01" value="${r.qty ?? ''}" required style="width:5rem"></label>
      <label>Per<select name="per">${PER.map(([k, v]) => opt(k, perOf(r), v))}</select></label>
      <label>Choice name<input name="choice" value="${r.length_label || r.option_label}" placeholder='none' style="width:7rem"></label>
      <label>Per bag<input name="pack_size" type="number" step="1" min="1" value="${r.pack_size ?? ''}" placeholder="each" style="width:5rem"></label>
      <label class="check"><input type="checkbox" name="color_match" value="1" ${r.color_match !== false ? 'checked' : ''}> Match color</label>
      <label class="check"><input type="checkbox" name="is_default" value="1" ${r.is_default ? 'checked' : ''}> Usual choice</label>`;
  const groups = new Map();
  for (const r of rules) {
    const name = r.profile_name || r.item_name;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(r);
  }
  const noRules = only ? [] : profiles.filter((p) => !rules.some((r) => r.profile_id === p.profile_id)).map((p) => p.name);
  const back = only ? `?for=${only.kind}:${only.id}` : '';
  res.send(layout({
    title: 'Screws', active: '/admin',
    body: html`
    <div class="page-head"><h1>Screws and clips${only && groups.size ? `: ${[...groups.keys()][0]}` : ''}</h1>
      ${only ? html`<div class="actions"><a class="btn" href="/admin/screws">All rules</a></div>` : ''}</div>
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    ${req.query.saved ? html`<div class="notice">Saved.</div>` : ''}
    <details class="card"><summary>How these rules work</summary>
      <ul class="muted">
        <li>New quotes add screws and clips from their panels, trim and accessories using these rules.
          Each piece is rounded up (a 10' piece with screws every 18" gets 7 spots), then totals round up to whole bags.</li>
        <li><strong>Panels:</strong> "Framing" picks wood or steel; a <strong>choice name</strong> (like 1.5") makes it one of the
          lengths the quote can pick, and "Usual choice" is the one picked unless someone changes it.
          A choice name starting with "every" (like every 6") is picked on each panel line instead.</li>
        <li><strong>Trim and accessories:</strong> "With" says which panels the rule goes with; the quote picks which screws its trim
          gets. "Same screw as the panels" follows the quote's framing and length. A <strong>choice name</strong> (like every 18")
          puts a choice on the quote line.</li>
        <li>Screws match the color of the line they're for. Trim screws are their own lines.</li>
      </ul></details>
    ${noRules.length ? html`<div class="alert">No rules yet for ${noRules.join(', ')}: those panels get no screws.</div>` : ''}
    ${[...groups].map(([name, list]) => html`
    <h2>${name}</h2>
    ${list.map((r) => html`
    <form method="post" action="/admin/screws/${r.screw_rule_id}${back}" class="card form-row">
      ${fields(r)}
      <span class="muted small">${!r.product_id ? '' : r.unit_price === null ? html`<span class="missing-text">No price</span>`
    : `${money(r.unit_price)}${r.pricing_unit === 'bag' ? '/bag' : ' each'}`}</span>
      <button class="btn">Save</button>
      <button class="btn danger" name="remove" value="1" onclick="return confirm('Remove this rule?')">Remove</button>
    </form>`)}`)}
    ${only && !groups.size ? html`<p class="muted">No screw rules for this product yet.</p>` : ''}
    <h2>Add a rule</h2>
    <form method="post" action="/admin/screws${back}" class="card form-row">${fields(only ? {
    profile_id: only.kind === 'p' ? only.id : null, item_product_id: only.kind === 'i' ? only.id : null,
    panel_system: only.kind === 'i' ? 'through_fastened' : 'any', basis: only.kind === 'i' ? 'spacing' : 'square', spacing_in: 24,
  } : {})}<button class="btn primary">Add</button></form>
    <p class="muted">A screw or clip that isn't listed? An Admin can add it as a product first (Admin &gt; Products).</p>`,
  }));
});

async function saveScrewRule(id, b) {
  const [kind, forId] = String(b.for || '').split(':');
  const per = String(b.per || 'square');
  const choice = String(b.choice || '').trim() || null;
  const isPanel = kind === 'p';
  const r = {
    profile_id: isPanel ? Number(forId) : null,
    item_product_id: kind === 'i' ? Number(forId) : null,
    framing: FRAMING[b.framing] ? b.framing : 'any',
    panel_system: !isPanel && SYSTEM[b.panel_system] ? b.panel_system : 'any',
    // A panel choice named "every ..." is picked on each line (Board & Batten every 6");
    // other panel choices are screw lengths the quote picks.
    length_label: isPanel && !/^every\b/i.test(choice || '') ? choice : null,
    option_label: isPanel && !/^every\b/i.test(choice || '') ? null : choice,
    product_id: Number(b.product_id) || null,
    basis: per === 'square' || per === 'each' ? per : 'spacing',
    qty: Number(b.qty),
    spacing_in: per === 'square' || per === 'each' ? null : Number(per),
    color_match: b.color_match === '1',
    is_default: b.is_default === '1' && Boolean(choice),
    pack: String(b.pack_size || '').trim() === '' ? null : Math.round(Number(b.pack_size)),
  };
  if (!(r.profile_id || r.item_product_id) || !(r.qty > 0)) return 'Pick what the rule is for and enter how many.';
  if (isPanel && !r.product_id) return 'Panel rules need a screw or clip picked.';
  if (isPanel && r.basis === 'each') return 'Panel rules count per square or along the panel, not per piece.';
  if (!isPanel && r.basis === 'square') return 'Trim and accessory rules count along each piece or per piece, not per square.';
  if (r.pack !== null && !(r.pack > 0)) return 'Per bag must be a whole number.';
  const cols = ['profile_id', 'item_product_id', 'framing', 'panel_system', 'length_label', 'option_label', 'product_id',
    'basis', 'qty', 'spacing_in', 'color_match', 'is_default'];
  try {
    await tx(async (db) => {
      const { rows: [row] } = id
        ? await db.query(`UPDATE screw_rules SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}
            WHERE screw_rule_id = $1 RETURNING screw_rule_id`, [id, ...cols.map((c) => r[c])])
        : await db.query(`INSERT INTO screw_rules (${cols.join(', ')}, sort_order)
            VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}, (SELECT COALESCE(max(sort_order), 0) + 1 FROM screw_rules))
            RETURNING screw_rule_id`, cols.map((c) => r[c]));
      // One usual choice per panel (and framing) or product (and panels).
      if (r.is_default) {
        await db.query(`UPDATE screw_rules SET is_default = false
          WHERE screw_rule_id <> $1 AND COALESCE(profile_id, 0) = COALESCE($2, 0) AND COALESCE(item_product_id, 0) = COALESCE($3, 0)
            AND framing = $4 AND panel_system = $5`,
        [row.screw_rule_id, r.profile_id, r.item_product_id, r.framing, r.panel_system]);
      }
      if (r.pack && r.product_id) await db.query('UPDATE products SET pack_size = $2 WHERE product_id = $1', [r.product_id, r.pack]);
    });
  } catch (err) {
    if (err.code === '23505') return 'That rule is already there.';
    throw err;
  }
  return null;
}

const screwsBack = (req, err) => {
  const params = new URLSearchParams();
  if (req.query.for) params.set('for', req.query.for);
  params.set(err ? 'error' : 'saved', err || '1');
  return `/admin/screws?${params}`;
};

router.post('/admin/screws', need('screws'), async (req, res) => {
  res.redirect(screwsBack(req, await saveScrewRule(null, req.body)));
});

router.post('/admin/screws/:id(\\d+)', need('screws'), async (req, res) => {
  if (req.body.remove === '1') {
    await query('DELETE FROM screw_rules WHERE screw_rule_id = $1', [req.params.id]);
    return res.redirect(screwsBack(req));
  }
  res.redirect(screwsBack(req, await saveScrewRule(Number(req.params.id), req.body)));
});

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------
router.get('/admin/suppliers', need('catalog'), async (req, res) => {
  const { rows } = await query(`SELECT s.*, (SELECT count(*) FROM colors c WHERE c.supplier_id = s.supplier_id)::int AS colors
    FROM suppliers s ORDER BY s.name`);
  res.send(layout({
    title: 'Suppliers', active: '/admin',
    body: html`
    <h1>Suppliers</h1>
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    <p class="muted">Add new suppliers on the <a href="/colors">Colors</a> page. A supplier with colors can't be
      removed; untick "Show on the lists" instead. A supplier off the lists isn't offered for new colors, and its colors aren't offered on quotes.</p>
    ${rows.map((s) => html`
    <form method="post" action="/admin/suppliers/${s.supplier_id}" class="card form-row">
      <label>Name<input name="name" value="${s.name}" required></label>
      <label>Phone<input name="phone" value="${s.phone}" type="tel"></label>
      <label>Email<input name="email" value="${s.email}" type="email"></label>
      <label class="check"><input type="checkbox" name="active" value="1" ${s.active ? 'checked' : ''}> Show on the lists</label>
      <span class="muted small">${s.colors} colors</span>
      <button class="btn">Save</button>
      ${s.colors ? '' : html`<button class="btn danger" name="remove" value="1"
        onclick="return confirm('Remove this supplier?')">Remove</button>`}
    </form>`)}`,
  }));
});

router.post('/admin/suppliers/:id(\\d+)', need('catalog'), async (req, res) => {
  const b = req.body;
  const back = (msg) => res.redirect(`/admin/suppliers${msg ? `?error=${encodeURIComponent(msg)}` : ''}`);
  try {
    if (b.remove === '1') {
      await query('DELETE FROM suppliers WHERE supplier_id = $1', [req.params.id]);
    } else {
      await query('UPDATE suppliers SET name = $2, phone = $3, email = $4, active = $5 WHERE supplier_id = $1',
        [req.params.id, String(b.name || '').trim(), String(b.phone || '').trim() || null, String(b.email || '').trim() || null,
          b.active === '1']);
    }
  } catch (err) {
    if (err.code === '23503') return back('That supplier still has colors or coils, so it can\'t be removed.');
    if (err.code === '23505') return back('Another supplier already has that name.');
    throw err;
  }
  back();
});

module.exports = router;
