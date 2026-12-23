// QuickBooks Online, both ways.
//
//   CRM -> QuickBooks
//     * customers, whenever one is added or edited here
//     * orders, as invoices, when they're completed (picked up or delivered)
//   QuickBooks -> CRM
//     * customers added or edited in QuickBooks: QuickBooks calls /qbo/webhook,
//       and every few minutes the CRM asks for anything changed since its last
//       check (catches webhooks that never arrived)
//
// Setup (Render > Environment): QBO_CLIENT_ID and QBO_CLIENT_SECRET from the
// Intuit developer app, QBO_ENVIRONMENT = sandbox (test company, the default) or
// production (the real books), and optionally QBO_WEBHOOK_TOKEN (the webhook
// "verifier token"). An Admin then presses Connect on Admin > QuickBooks.
//
// All QuickBooks work runs one job at a time (later()) so token refreshes and
// SyncTokens never race, and a slow or failing QuickBooks never holds up a page.
const crypto = require('crypto');
const { fulfillLabel, atJob } = require('./fulfillment');
const { query } = require('./db');

const OAUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const API_BASE = {
  sandbox: 'https://sandbox-quickbooks.api.intuit.com',
  production: 'https://quickbooks.api.intuit.com',
};
const MINOR_VERSION = 75;
const SCOPE = 'com.intuit.quickbooks.accounting';
const CHECK_EVERY_MS = 10 * 60 * 1000;

// Swapped out by the tests for a pretend QuickBooks.
const io = { fetch: (...args) => globalThis.fetch(...args) };

// Pasted keys often pick up spaces or quotes; Intuit then doesn't know the app.
const env = (k) => String(process.env[k] || '').trim().replace(/^["']|["']$/g, '').trim();
const config = () => ({
  clientId: env('QBO_CLIENT_ID'),
  clientSecret: env('QBO_CLIENT_SECRET'),
  environment: env('QBO_ENVIRONMENT') === 'production' ? 'production' : 'sandbox',
  webhookToken: env('QBO_WEBHOOK_TOKEN'),
});
const configured = () => Boolean(config().clientId && config().clientSecret);

// The address QuickBooks sends people back to. It must match a Redirect URI on
// the Intuit app exactly, so on Render it's always the www address.
function redirectUri(req) {
  if (process.env.QBO_REDIRECT_URI) return process.env.QBO_REDIRECT_URI;
  if (process.env.RENDER) return 'https://www.hpcmcrm.net/qbo/callback';
  return `${req.protocol}://${req.get('host')}/qbo/callback`;
}

class QboError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// ---- tokens (encrypted at rest with a key made from the client secret) ---------
const key = () => crypto.createHash('sha256').update(`hpcm-qbo:${config().clientSecret}`).digest();
function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}
function unseal(sealed) {
  const [iv, tag, data] = String(sealed).split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

async function connection() {
  const { rows: [c] } = await query('SELECT * FROM qbo_connection WHERE id = 1');
  return c || null;
}

async function tokenRequest(params) {
  const off = await require('./outbound').blocked('quickbooks');
  if (off) throw new QboError(off);
  const { clientId, clientSecret } = config();
  const res = await io.fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new QboError(body.error_description || body.error || `QuickBooks sign-in answered ${res.status}`, res.status, body);
  return body;
}

const expiry = (seconds) => new Date(Date.now() + Number(seconds || 3600) * 1000);

async function saveTokens(t, db = { query }) {
  await db.query(`UPDATE qbo_connection SET access_token = $1, access_expires_at = $2,
      refresh_token = $3, refresh_expires_at = $4, last_error = NULL WHERE id = 1`,
  [seal(t.access_token), expiry(t.expires_in), seal(t.refresh_token), expiry(t.x_refresh_token_expires_in || 8640000)]);
}

// A current access token, refreshed when it's about to run out (they last an hour).
// Two servers (or two requests) refreshing at once would each spend the same refresh token,
// and QuickBooks can reject the second. So the refresh holds a lock on the connection row,
// and whoever waited re-reads it: if the other one already refreshed, that token is used.
async function accessToken(conn, force = false) {
  if (!force && new Date(conn.access_expires_at) - Date.now() > 60 * 1000) return unseal(conn.access_token);
  const off = await require('./outbound').blocked('quickbooks');
  if (off) throw new QboError(off);
  try {
    return await require('./db').tx(async (c) => {
      const { rows: [cur] } = await c.query('SELECT * FROM qbo_connection WHERE id = 1 FOR UPDATE');
      if (!cur) throw new QboError('QuickBooks isn\'t connected.');
      const fresh = cur.access_expires_at && new Date(cur.access_expires_at) - Date.now() > 60 * 1000;
      if (fresh && (!force || String(cur.access_token) !== String(conn.access_token))) return unseal(cur.access_token);
      const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: unseal(cur.refresh_token) });
      await saveTokens(t, c);
      return t.access_token;
    });
  } catch (err) {
    if (err.body && err.body.error === 'invalid_grant') {
      await query("UPDATE qbo_connection SET last_error = 'QuickBooks needs to be connected again (the sign-in expired or was removed). An Admin can press Connect on Admin > QuickBooks.' WHERE id = 1");
      require('./alerts').alert('qbo-signin', 'QuickBooks needs to be connected again', [
        'The CRM\'s sign-in to QuickBooks expired or was removed, so invoices and customers aren\'t going to QuickBooks.', '',
        'An Admin can fix it: Admin > QuickBooks > Connect.']);
    }
    throw err;
  }
}

// ---- API calls -----------------------------------------------------------------
// The same request id every time a job asks for the same thing (a uuid made from the job's id).
const stableId = (opId, what) => {
  const h = crypto.createHash('sha1').update(`${opId}:${what}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const faultMessage = (body) => {
  const e = body && body.Fault && body.Fault.Error && body.Fault.Error[0];
  return e ? [e.Message, e.Detail].filter(Boolean).join(': ') : null;
};

// log = { entity, table, id, op } records the call in qbo_sync_log.
async function api(method, path, body, log) {
  const off = await require('./outbound').blocked('quickbooks');
  if (off) throw new QboError(off);
  const conn = await connection();
  if (!conn) throw new QboError('QuickBooks is not connected.');
  // A job's create uses the job's own id, so asking twice (an answer lost on the way back)
  // gets the same invoice from QuickBooks, not a second one.
  const requestId = (log && log.requestId) || crypto.randomUUID();
  let url = `${API_BASE[conn.environment]}/v3/company/${conn.realm_id}/${path}`;
  url += `${url.includes('?') ? '&' : '?'}minorversion=${MINOR_VERSION}`;
  if (method === 'POST') url += `&requestid=${requestId}`;
  let res;
  let json;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await accessToken(attempt ? await connection() : conn, attempt > 0);
    res = await io.fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60 * 1000),
    });
    const text = await res.text();
    try { json = text ? JSON.parse(text) : {}; } catch { json = { text }; }
    if (res.status !== 401) break;
  }
  const error = res.ok && !json.Fault ? null : faultMessage(json) || `QuickBooks answered ${res.status}`;
  // Every change is logged, and so is every failed read (with Intuit's intuit_tid for their support).
  if (error && !log) log = { entity: path.split(/[/?]/)[0], table: 'qbo', op: 'read' };
  if (log) {
    const saved = json && json[log.entity];
    const tid = res.headers && typeof res.headers.get === 'function' ? res.headers.get('intuit_tid') : null;
    await query(`INSERT INTO qbo_sync_log (entity, local_table, local_id, operation, request_id, request_body,
        response_status, response_body, qbo_id, succeeded, error, intuit_tid)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [log.entity, log.table, log.id ?? null, log.op, requestId, body || null, res.status, json,
      saved ? saved.Id : null, !error, error, tid]);
  }
  if (error) throw new QboError(error, res.status, json);
  return json;
}

// QuickBooks' query language quotes text with single quotes, escaped by backslash.
const quote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
async function select(q) {
  const out = await api('GET', `query?query=${encodeURIComponent(q)}`);
  return out.QueryResponse || {};
}

// ---- one job at a time ------------------------------------------------------------
let chain = Promise.resolve();
function later(job) {
  const p = chain.then(job).catch((err) => console.error('QuickBooks:', err.message));
  chain = p;
  return p;
}
const idleChain = () => chain;
// Nothing queued is due and nothing is running (the tests wait on this).
const idle = () => require('./qbo-queue').idle();
const connected = async () => configured() && (await require('./outbound').allowed('quickbooks')) && Boolean(await connection());

// ---- customers: CRM <-> QuickBooks --------------------------------------------------
const cut = (v, n) => (v ? String(v).slice(0, n) : undefined);
const qbName = (s) => String(s).replace(/:/g, '-').trim();

async function customerAddresses(customerId) {
  const { rows } = await query(`SELECT DISTINCT ON (address_type) * FROM customer_addresses
    WHERE customer_id = $1 AND address_type IN ('billing', 'shipping')
    ORDER BY address_type, is_default DESC, address_id`, [customerId]);
  return Object.fromEntries(rows.map((a) => [a.address_type, a]));
}
const toQbAddr = (a) => a && {
  Line1: a.line1, Line2: a.line2 || undefined, City: a.city,
  CountrySubDivisionCode: a.state, PostalCode: a.postal_code, Country: a.country || 'US',
};

function customerBody(c, addr) {
  return {
    DisplayName: cut(qbName(c.display_name), 500),
    CompanyName: cut(c.company_name, 100) || '',
    GivenName: cut(c.first_name, 100) || '',
    FamilyName: cut(c.last_name, 100) || '',
    ...(c.email ? { PrimaryEmailAddr: { Address: cut(c.email, 100) } } : {}),
    ...(c.phone ? { PrimaryPhone: { FreeFormNumber: cut(c.phone, 30) } } : {}),
    ...(c.mobile ? { Mobile: { FreeFormNumber: cut(c.mobile, 30) } } : {}),
    Notes: cut(c.notes, 2000) || '',
    ResaleNum: cut(c.resale_cert_number, 15) || '',
    Taxable: !c.tax_exempt,
    Active: c.active,
    ...(addr.billing ? { BillAddr: toQbAddr(addr.billing) } : {}),
    ...(addr.shipping ? { ShipAddr: toQbAddr(addr.shipping) } : {}),
  };
}

const SUFFIX = ' (Customer)';
// " (Customer)" is only there for QuickBooks (a vendor has the same name).
const crmName = (n) => (String(n).endsWith(SUFFIX) ? String(n).slice(0, -SUFFIX.length) : String(n));
const faultCode = (err) => String(err && err.body && err.body.Fault && err.body.Fault.Error && err.body.Fault.Error[0]
  && err.body.Fault.Error[0].code || '');
// A customer by exact name, active or not (inactive ones only show up when asked for).
async function findCustomer(name) {
  return ((await select(`select * from Customer where DisplayName = ${quote(name)}`)).Customer || [])[0]
    || ((await select(`select * from Customer where DisplayName = ${quote(name)} and Active = false`)).Customer || [])[0]
    || null;
}

// Sends one CRM customer to QuickBooks: updates the linked one, links to one
// with the same name, or creates it. Problems are saved on the customer.
async function pushCustomer(customerId) {
  const { rows: [c] } = await query('SELECT * FROM customers WHERE customer_id = $1', [customerId]);
  if (!c) return null;
  const log = { entity: 'Customer', table: 'customers', id: c.customer_id };
  try {
    const body = customerBody(c, await customerAddresses(c.customer_id));
    let existing = null;
    if (c.qbo_customer_id) {
      existing = (await api('GET', `customer/${c.qbo_customer_id}`).catch(() => null))?.Customer || null;
    }
    if (!existing) existing = await findCustomer(body.DisplayName) || await findCustomer(body.DisplayName + SUFFIX);
    // Keep the " (Customer)" QuickBooks needed when the name belongs to a vendor too.
    if (existing && existing.DisplayName === body.DisplayName + SUFFIX) body.DisplayName = existing.DisplayName;
    // Clear in QuickBooks what was cleared here, or the next sync would bring it back.
    if (existing) {
      if (!c.email && existing.PrimaryEmailAddr) body.PrimaryEmailAddr = { Address: '' };
      if (!c.phone && existing.PrimaryPhone) body.PrimaryPhone = { FreeFormNumber: '' };
      if (!c.mobile && existing.Mobile) body.Mobile = { FreeFormNumber: '' };
    }
    let out;
    if (existing) {
      out = await api('POST', 'customer', { ...body, Id: existing.Id, SyncToken: existing.SyncToken, sparse: true }, { ...log, op: 'update' });
    } else {
      try {
        out = await api('POST', 'customer', body, { ...log, op: 'create' });
      } catch (err) {
        // QuickBooks names are shared by customers, vendors and employees. When a
        // vendor or employee already has the name, the customer gets " (Customer)".
        if (faultCode(err) !== '6240') throw err;
        out = await api('POST', 'customer', { ...body, DisplayName: cut(body.DisplayName, 500 - SUFFIX.length) + SUFFIX }, { ...log, op: 'create' });
      }
    }
    await query(`UPDATE customers SET qbo_customer_id = $1, qbo_sync_token = $2, qbo_synced_at = now(),
        qbo_last_error = NULL WHERE customer_id = $3`, [out.Customer.Id, out.Customer.SyncToken, c.customer_id]);
    return out.Customer.Id;
  } catch (err) {
    await query('UPDATE customers SET qbo_last_error = $1 WHERE customer_id = $2', [err.message, c.customer_id]);
    throw err;
  }
}

const phone = (p) => (p && p.FreeFormNumber) || null;
const blank = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());

// Brings one QuickBooks customer into the CRM: updates the linked customer, links
// to one with the same name, or adds it. Sub-customers (QuickBooks "jobs") are
// left out; the CRM keeps jobs on the order instead.
async function pullCustomer(q) {
  if (q.Job || q.ParentRef) return null;
  const { rows: [linked] } = await query(`SELECT customer_id FROM customers WHERE qbo_customer_id = $1
    UNION ALL (SELECT customer_id FROM customers WHERE lower(display_name) = lower($2) AND qbo_customer_id IS NULL LIMIT 1)
    LIMIT 1`, [q.Id, crmName(q.DisplayName)]);
  if (q.status === 'Deleted' || q.Active === false) {
    if (linked) await query('UPDATE customers SET active = false, qbo_synced_at = now() WHERE customer_id = $1', [linked.customer_id]);
    return linked ? linked.customer_id : null;
  }
  const v = {
    display_name: crmName(q.DisplayName),
    company_name: blank(q.CompanyName),
    first_name: blank(q.GivenName),
    last_name: blank(q.FamilyName),
    email: blank(q.PrimaryEmailAddr && q.PrimaryEmailAddr.Address),
    phone: blank(phone(q.PrimaryPhone)),
    mobile: blank(phone(q.Mobile)),
    notes: blank(q.Notes),
    resale_cert_number: blank(q.ResaleNum),
    tax_exempt: q.Taxable === false,
  };
  // Some QuickBooks companies leave Taxable out; then the CRM's setting stands.
  if (linked && typeof q.Taxable !== 'boolean') delete v.tax_exempt;
  const cols = Object.keys(v);
  let id;
  if (linked) {
    id = linked.customer_id;
    await query(`UPDATE customers SET ${cols.map((k, i) => `${k} = $${i + 1}`).join(', ')}, active = true,
        qbo_customer_id = $${cols.length + 1}, qbo_sync_token = $${cols.length + 2}, qbo_synced_at = now(), qbo_last_error = NULL
      WHERE customer_id = $${cols.length + 3}`, [...Object.values(v), q.Id, q.SyncToken, id]);
  } else {
    const { rows: [n] } = await query(`INSERT INTO customers (${cols.join(', ')}, qbo_customer_id, qbo_sync_token, qbo_synced_at, created_from_qbo)
      VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}, $${cols.length + 1}, $${cols.length + 2}, now(), true)
      RETURNING customer_id`, [...Object.values(v), q.Id, q.SyncToken]);
    id = n.customer_id;
  }
  await pullAddress(id, 'billing', q.BillAddr);
  await pullAddress(id, 'shipping', q.ShipAddr);
  return id;
}

// QuickBooks addresses become the customer's default billing or shipping address
// when they have enough to be one (street, city, two-letter state, zip).
async function pullAddress(customerId, type, a) {
  if (!a || !a.Line1 || !a.City || !/^[A-Za-z]{2}$/.test(a.CountrySubDivisionCode || '') || !a.PostalCode) return;
  const vals = [a.Line1, blank(a.Line2), a.City, a.CountrySubDivisionCode.toUpperCase(), a.PostalCode, blank(a.Country) || 'US'];
  const { rowCount } = await query(`UPDATE customer_addresses SET line1 = $3, line2 = $4, city = $5, state = $6,
      postal_code = $7, country = $8
    WHERE customer_id = $1 AND address_type = $2 AND is_default`, [customerId, type, ...vals]);
  if (!rowCount) {
    await query(`INSERT INTO customer_addresses (customer_id, address_type, line1, line2, city, state, postal_code, country, is_default)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)`, [customerId, type, ...vals]);
  }
}

// One bad customer (say, a name another CRM customer already uses) doesn't stop
// the rest; it's written to the QuickBooks activity list instead.
async function pullSafely(q) {
  try {
    return await pullCustomer(q);
  } catch (err) {
    await query(`INSERT INTO qbo_sync_log (entity, local_table, operation, request_id, qbo_id, succeeded, error, response_body)
      VALUES ('Customer', 'customers', 'pull', gen_random_uuid(), $1, false, $2, $3)`,
    [q.Id, `${q.DisplayName}: ${err.code === '23505' ? 'another CRM customer already has that name' : err.message}`, q]);
    return null;
  }
}

// Fetches a customer QuickBooks told us about and brings it in.
async function pullCustomerById(qbId) {
  let q;
  try {
    q = (await api('GET', `customer/${encodeURIComponent(qbId)}`)).Customer;
  } catch (err) {
    if (err.status === 400 || err.status === 404) q = { Id: String(qbId), status: 'Deleted' };
    else throw err;
  }
  return pullSafely(q);
}

// Customers changed in QuickBooks since the last check (QuickBooks keeps 30 days).
async function checkCustomers() {
  const conn = await connection();
  if (!conn) return 0;
  const started = new Date();
  const since = conn.customers_checked_at && Date.now() - new Date(conn.customers_checked_at) < 29 * 86400000
    ? new Date(conn.customers_checked_at) : null;
  let changed = 0;
  if (!since) {
    changed = await importAllCustomers();
  } else {
    const out = await api('GET', `cdc?entities=Customer&changedSince=${encodeURIComponent(since.toISOString())}`);
    for (const r of out.CDCResponse || []) {
      for (const qr of r.QueryResponse || []) {
        for (const q of qr.Customer || []) { await pullSafely(q); changed += 1; }
      }
    }
  }
  await query('UPDATE qbo_connection SET customers_checked_at = $1 WHERE id = 1', [started]);
  return changed;
}

async function importAllCustomers() {
  let n = 0;
  for (let start = 1; ; start += 1000) {
    const page = (await select(`select * from Customer startposition ${start} maxresults 1000`)).Customer || [];
    for (const q of page) { await pullSafely(q); n += 1; }
    if (page.length < 1000) return n;
  }
}

// Both directions at once: everything from QuickBooks, then every CRM customer
// QuickBooks doesn't have yet. Run after connecting and from the Sync button.
async function syncAllCustomers() {
  const pulled = await checkCustomers().catch(async (err) => {
    await query('UPDATE qbo_connection SET last_error = $1 WHERE id = 1', [err.message]);
    throw err;
  });
  const { rows } = await query('SELECT customer_id FROM customers WHERE active AND qbo_customer_id IS NULL ORDER BY customer_id');
  let pushed = 0;
  for (const r of rows) {
    try { await pushCustomer(r.customer_id); pushed += 1; } catch { /* saved on the customer */ }
  }
  return { pulled, pushed };
}

// ---- estimates (QuickBooks -> CRM quotes) ----------------------------------------------
// Tyler, 2026-10-21: an estimate written in QuickBooks becomes a quote here. Lines whose
// QuickBooks item is an each-priced CRM product come in as that product; anything else
// (panels by the foot, items the CRM doesn't have) comes in as "Item from QuickBooks"
// with the item's name, at the estimate's quantity and rate, so the total matches.
// Once someone edits the quote in the CRM, the CRM's version stands; until then,
// changes to the estimate in QuickBooks come through.
const FROM_QB = 'QuickBooks';

// Open estimates come in: Pending, or Accepted by the customer (Tyler 2026-11-09). Closed
// (already invoiced in QuickBooks) and Rejected ones stay out unless brought in by number.
const OPEN_ESTIMATE = ['Pending', 'Accepted'];
async function pullEstimate(e, { force = false } = {}) {
  const { rows: [have] } = await query('SELECT order_id, status, updated_by FROM orders WHERE qbo_estimate_id = $1', [e.Id]);
  if (e.status === 'Deleted') return have ? have.order_id : null;
  if (have && (have.status !== 'quote' || have.updated_by !== FROM_QB)) return have.order_id;
  if (!have && !force && e.TxnStatus && !OPEN_ESTIMATE.includes(e.TxnStatus)) return null;
  const ref = e.CustomerRef && e.CustomerRef.value;
  if (!ref) return null;
  // A sub-customer (job) belongs to its parent customer; its name becomes the job name.
  let customerId = (await query('SELECT customer_id FROM customers WHERE qbo_customer_id = $1', [ref])).rows[0]?.customer_id;
  let jobName = null;
  if (!customerId) {
    const q = (await api('GET', `customer/${encodeURIComponent(ref)}`)).Customer;
    if (q && q.ParentRef) {
      jobName = blank(q.DisplayName);
      customerId = (await query('SELECT customer_id FROM customers WHERE qbo_customer_id = $1', [q.ParentRef.value])).rows[0]?.customer_id
        || await pullCustomerById(q.ParentRef.value);
    } else if (q) customerId = await pullSafely(q);
  }
  if (!customerId) throw new QboError(`Estimate ${e.DocNumber || e.Id}: its customer couldn't be brought into the CRM.`);

  const { rows: products } = await query(`SELECT product_id, name, qbo_item_id, qbo_item_name, pricing_unit::text AS unit, sku
    FROM products WHERE active`);
  const generic = products.find((p) => p.sku === 'QBO-ITEM');
  const each = products.filter((p) => ['each', 'bag', 'roll'].includes(p.unit));
  const lower = (v) => String(v || '').trim().toLowerCase();
  const items = [];
  let delivery = 0;
  let discount = 0;
  // Bundles (group lines) count as the lines inside them.
  const lines = (e.Line || []).flatMap((l) => (l.DetailType === 'GroupLineDetail' ? (l.GroupLineDetail && l.GroupLineDetail.Line) || [] : [l]));
  for (const l of lines) {
    if (l.DetailType === 'DiscountLineDetail') { discount += Number(l.Amount) || 0; continue; }
    if (l.DetailType !== 'SalesItemLineDetail') continue;
    const d = l.SalesItemLineDetail || {};
    const itemId = d.ItemRef && d.ItemRef.value;
    const itemName = d.ItemRef && d.ItemRef.name;
    const amount = Number(l.Amount) || 0;
    if (/deliver/i.test(itemName || '')) { delivery += amount; continue; }
    if (!(amount > 0)) continue;
    const qty = Number(d.Qty) > 0 ? Number(d.Qty) : 1;
    const price = Number(d.Qty) > 0 && d.UnitPrice !== undefined ? Number(d.UnitPrice) : amount;
    const match = each.find((p) => itemId && p.qbo_item_id === String(itemId))
      || each.find((p) => itemName && [lower(p.qbo_item_name), lower(p.name)].includes(lower(itemName)));
    const product = match || generic;
    const desc = [match ? null : itemName, l.Description].filter(Boolean).join(': ');
    items.push({
      product_id: product.product_id, pieces: qty, unit_price: Math.round(price * 10000) / 10000,
      description: desc && desc !== (match && match.name) ? desc.slice(0, 4000) : null, qbo_item_id: itemId ? String(itemId) : null,
    });
  }
  if (!items.length) {
    if (force) throw new QboError(`Estimate ${e.DocNumber || e.Id} has no lines with a price, so there's nothing to quote.`);
    return have ? have.order_id : null;
  }
  const { rows: [c] } = await query('SELECT tax_exempt FROM customers WHERE customer_id = $1', [customerId]);
  const { saveOrder } = require('./routes/orders');
  const tax = (await query("SELECT value FROM app_settings WHERE key = 'sales_tax_rate'")).rows[0];
  const body = {
    customer_id: customerId,
    job_name: jobName,
    contact_email: blank(e.BillEmail && e.BillEmail.Address),
    fulfillment: 'pickup',
    delivery_charge: Math.round(delivery * 100) / 100,
    discount_amount: Math.round(discount * 100) / 100,
    tax_rate: tax ? tax.value : 0,
    tax_exempt: c.tax_exempt || null,
    customer_memo: blank(e.CustomerMemo && e.CustomerMemo.value),
    internal_notes: [`From QuickBooks estimate ${e.DocNumber || e.Id}`, blank(e.PrivateNote)].filter(Boolean).join('\n'),
    auto_screws: false, closures: 'none', accessories_checked: true,
    sections: [{ area: 'other', label: `QuickBooks estimate ${e.DocNumber || ''}`.trim(), items }],
  };
  const orderId = await saveOrder(have ? have.order_id : null, body, { who: FROM_QB, noSetupFee: true, extra: { qbo_estimate_id: String(e.Id) } });
  if (e.ExpirationDate) await query('UPDATE orders SET quote_expires_on = $1 WHERE order_id = $2', [e.ExpirationDate, orderId]);
  return orderId;
}

// One estimate that won't come in doesn't stop the rest; it goes on the QuickBooks activity list.
async function pullEstimateSafely(e) {
  try {
    return await pullEstimate(e);
  } catch (err) {
    await query(`INSERT INTO qbo_sync_log (entity, local_table, operation, request_id, qbo_id, succeeded, error, response_body)
      VALUES ('Estimate', 'orders', 'pull', gen_random_uuid(), $1, false, $2, $3)`,
    [e.Id, `Estimate ${e.DocNumber || e.Id}: ${err.message}`, e]);
    return null;
  }
}

// "Bring in estimate 1114" on Admin > QuickBooks: finds it by its number and brings it in
// whatever its status. Says what happened.
async function pullEstimateByNumber(docNumber) {
  const n = String(docNumber || '').trim();
  if (!n) throw new QboError('Enter the estimate number.');
  const e = ((await select(`select * from Estimate where DocNumber = ${quote(n)}`)).Estimate || [])[0];
  if (!e) throw new QboError(`QuickBooks has no estimate number ${n}.`);
  const { rows: [had] } = await query('SELECT order_id, order_number, status FROM orders WHERE qbo_estimate_id = $1', [e.Id]);
  if (had && had.status !== 'quote') return { order: had, note: `Estimate ${n} is already ${had.order_number} in the CRM, and it's past being a quote, so it was left as it is.` };
  const orderId = await pullEstimate(e, { force: true });
  const { rows: [o] } = await query('SELECT order_id, order_number FROM orders WHERE order_id = $1', [orderId]);
  await query(`INSERT INTO qbo_sync_log (entity, local_table, local_id, operation, request_id, qbo_id, succeeded)
    VALUES ('Estimate', 'orders', $1, 'pull', gen_random_uuid(), $2, true)`, [orderId, e.Id]);
  return { order: o, note: had ? `Estimate ${n} was already ${o.order_number}; it's updated from QuickBooks.` : `Estimate ${n} is now quote ${o.order_number}.` };
}

async function pullEstimateById(qbId) {
  let e;
  try {
    e = (await api('GET', `estimate/${encodeURIComponent(qbId)}`)).Estimate;
  } catch (err) {
    if (err.status === 400 || err.status === 404) e = { Id: String(qbId), status: 'Deleted' };
    else throw err;
  }
  return pullEstimateSafely(e);
}

// Estimates added or changed in QuickBooks since the last check.
async function checkEstimates() {
  const conn = await connection();
  if (!conn) return 0;
  const started = new Date();
  const since = conn.estimates_checked_at && Date.now() - new Date(conn.estimates_checked_at) < 29 * 86400000
    ? new Date(conn.estimates_checked_at) : null;
  let changed = 0;
  if (since) {
    const out = await api('GET', `cdc?entities=Estimate&changedSince=${encodeURIComponent(since.toISOString())}`);
    for (const r of out.CDCResponse || []) {
      for (const qr of r.QueryResponse || []) {
        for (const e of qr.Estimate || []) { await pullEstimateSafely(e); changed += 1; }
      }
    }
  }
  await query('UPDATE qbo_connection SET estimates_checked_at = $1 WHERE id = 1', [started]);
  return changed;
}

// ---- items and invoices ------------------------------------------------------------------
async function incomeAccountId() {
  const conn = await connection();
  if (conn.income_account_id) return conn.income_account_id;
  const accounts = (await select("select * from Account where AccountType = 'Income' and Active = true")).Account || [];
  const pick = accounts.find((a) => /sales of product/i.test(a.Name)) || accounts.find((a) => /sales/i.test(a.Name)) || accounts[0];
  if (!pick) throw new QboError('QuickBooks has no income account to put sales in. Add one in QuickBooks (Chart of accounts).');
  await query('UPDATE qbo_connection SET income_account_id = $1 WHERE id = 1', [pick.Id]);
  return pick.Id;
}

const itemCache = new Map();
// The QuickBooks item for a name, made if QuickBooks doesn't have it.
async function itemFor(name, { type = 'NonInventory', taxable = true, productId = null, sku = null } = {}) {
  const n = cut(qbName(name), 100);
  if (itemCache.has(n)) return itemCache.get(n);
  let item = ((await select(`select * from Item where Name = ${quote(n)}`)).Item || [])[0];
  if (!item) {
    item = (await api('POST', 'item', {
      Name: n, Type: type, Taxable: taxable, Sku: cut(sku, 100),
      IncomeAccountRef: { value: await incomeAccountId() },
    }, { entity: 'Item', table: 'products', id: productId, op: 'create' })).Item;
  }
  itemCache.set(n, item.Id);
  return item.Id;
}

async function productItem(p) {
  if (p.qbo_item_id) return p.qbo_item_id;
  const id = await itemFor(p.qbo_item_name || p.product_name, {
    type: ['service', 'delivery'].includes(p.category) ? 'Service' : 'NonInventory',
    taxable: p.product_taxable, productId: p.product_id, sku: p.sku,
  });
  await query('UPDATE products SET qbo_item_id = $1 WHERE product_id = $2', [id, p.product_id]);
  return id;
}

// Deposits (Tyler 2026-11-24): a "Customer Deposit" item on a "Customer Deposits" liability
// account, so a deposit isn't counted as a sale until the job is invoiced. Made if missing.
const DEPOSIT_ACCOUNT = 'Customer Deposits';
const DEPOSIT_ITEM = 'Customer Deposit';
async function depositItemId() {
  const conn = await connection();
  if (conn.deposit_item_id) return conn.deposit_item_id;
  let item = ((await select(`select * from Item where Name = ${quote(DEPOSIT_ITEM)}`)).Item || [])[0];
  if (!item) {
    let account = ((await select(`select * from Account where Name = ${quote(DEPOSIT_ACCOUNT)}`)).Account || [])[0];
    if (!account) {
      account = (await api('POST', 'account', {
        Name: DEPOSIT_ACCOUNT, AccountType: 'Other Current Liability', AccountSubType: 'OtherCurrentLiabilities',
        Description: 'Deposits customers paid before their order is invoiced (from the CRM)',
      }, { entity: 'Account', table: 'qbo', op: 'create' })).Account;
    }
    item = (await api('POST', 'item', {
      Name: DEPOSIT_ITEM, Type: 'Service', Taxable: false,
      Description: 'Deposit on an order, taken off its invoice when the order is ready',
      IncomeAccountRef: { value: account.Id },
    }, { entity: 'Item', table: 'qbo', op: 'create' })).Item;
  }
  await query('UPDATE qbo_connection SET deposit_item_id = $1 WHERE id = 1', [item.Id]);
  return item.Id;
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const denverDate = (d) => new Date(d || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/Denver' });

// The invoice's "P.O. Number" box is a custom sales form field, named by the company
// (Tyler 2026-11-17). Two kinds exist: the old ones (numbers 1 to 3, listed in the company's
// settings) and QuickBooks' newer custom fields, which the API only shows on transactions read
// with include=enhancedAllCustomFields (Tyler 2026-12-07: the PO still wasn't reaching the box).
// Recent invoices are looked at first, because that's the box the invoice form really shows.
const PO_NAME = /(^|[^a-z])(p\.?\s*o\.?|purchase\s*order)(?![a-z])/i;
const ENHANCED = 'include=enhancedAllCustomFields';
let poCache = null;
let poInfo = { checkedAt: null, field: null, seen: [], error: null, lastSent: null };
async function poField() {
  // A found box is remembered for an hour; "not found" only for 5 minutes, so turning one on
  // in QuickBooks takes effect quickly.
  if (poCache && Date.now() - poCache.at < (poCache.field ? 60 : 5) * 60 * 1000) return poCache.field;
  let field = null;
  const seen = new Set();
  try {
    const q = 'select * from Invoice orderby MetaData.LastUpdatedTime desc maxresults 25';
    const out = await api('GET', `query?query=${encodeURIComponent(q)}&${ENHANCED}`);
    for (const inv of out.QueryResponse?.Invoice || []) {
      for (const f of inv.CustomField || []) {
        if (!f.Name || !f.DefinitionId) continue;
        seen.add(f.Name);
        if (!field && PO_NAME.test(f.Name)) {
          field = { DefinitionId: String(f.DefinitionId), Name: f.Name, newStyle: !/^[123]$/.test(String(f.DefinitionId)) };
        }
      }
    }
    if (!field) {
      const prefs = (await api('GET', 'preferences')).Preferences || {};
      const all = (prefs.SalesFormsPrefs?.CustomField || []).flatMap((g) => g.CustomField || []);
      const on = (n) => all.some((f) => f.Name === `SalesFormsPrefs.UseSalesCustomName${n}` && f.BooleanValue);
      for (const f of all) {
        if (/SalesFormsPrefs\.SalesCustomName\d$/.test(f.Name) && f.StringValue && on(f.Name.slice(-1))) seen.add(f.StringValue);
      }
      const hit = all.find((f) => /SalesFormsPrefs\.SalesCustomName\d$/.test(f.Name) && PO_NAME.test(f.StringValue || '')
        && on(f.Name.slice(-1)));
      if (hit) field = { DefinitionId: hit.Name.slice(-1), Name: hit.StringValue, newStyle: false };
    }
  } catch (err) {
    console.error('QuickBooks: couldn\'t read the P.O. Number field:', err.message);
    poInfo = { ...poInfo, checkedAt: new Date(), error: err.message };
    return null; // try again next time
  }
  poCache = { at: Date.now(), field };
  poInfo = { ...poInfo, checkedAt: new Date(), field, seen: [...seen], error: null };
  return field;
}
const poCustomField = (po, value) => ({ CustomField: [{ DefinitionId: po.DefinitionId, Name: po.Name, Type: 'StringType', StringValue: cut(value, 31) }] });
const invoicePath = (po) => (po && po.newStyle ? `invoice?${ENHANCED}` : 'invoice');
// After an invoice is saved: did QuickBooks keep the PO? Shown on Admin > QuickBooks.
function notePoResult(po, sent, saved) {
  if (!po || !sent) return;
  const kept = (saved?.CustomField || []).some((f) => String(f.DefinitionId) === po.DefinitionId && f.StringValue === cut(sent, 31));
  poInfo = { ...poInfo, lastSent: { at: new Date(), doc: saved?.DocNumber, kept } };
  if (!kept) console.error(`QuickBooks: invoice ${saved?.DocNumber} came back without the PO in "${po.Name}".`);
}

async function invoiceBody(o) {
  const { rows: lines } = await query(`
    SELECT l.*, oi.line_discount, oi.qbo_item_id AS line_qbo_item_id, p.product_id, p.category, p.qbo_item_name, p.taxable AS product_taxable
    FROM v_order_invoice_lines l
    JOIN order_items oi USING (order_item_id)
    JOIN products p ON p.product_id = oi.product_id
    WHERE l.order_id = $1
    ORDER BY l.section_sort NULLS LAST, l.line_no`, [o.order_id]);
  const exempt = o.tax_exempt_effective;
  const taxCode = (taxable) => ({ value: taxable && !exempt ? 'TAX' : 'NON' });
  const Line = [];
  for (const l of lines) {
    Line.push({
      DetailType: 'SalesItemLineDetail',
      Description: cut(l.qbo_description, 4000),
      // Line discounts go on the discount line, so each line is exactly qty x price.
      Amount: round2(Number(l.qbo_qty) * Number(l.qbo_unit_price)),
      SalesItemLineDetail: {
        // A line from a QuickBooks estimate keeps its QuickBooks item.
        ItemRef: { value: l.line_qbo_item_id || await productItem(l) },
        Qty: Number(l.qbo_qty), UnitPrice: Number(l.qbo_unit_price), TaxCodeRef: taxCode(l.taxable),
      },
    });
  }
  if (Number(o.delivery_charge) > 0) {
    Line.push({
      DetailType: 'SalesItemLineDetail', Description: 'Delivery', Amount: round2(o.delivery_charge),
      SalesItemLineDetail: { ItemRef: { value: await itemFor('Delivery', { type: 'Service', taxable: false }) },
        Qty: 1, UnitPrice: round2(o.delivery_charge), TaxCodeRef: taxCode(false) },
    });
  }
  // Machine setup fee (standing seam, Board & Batten; Tyler 2026-12-01). Not taxed, like delivery.
  if (Number(o.setup_charge) > 0) {
    Line.push({
      DetailType: 'SalesItemLineDetail', Description: 'Machine setup', Amount: round2(o.setup_charge),
      SalesItemLineDetail: { ItemRef: { value: await itemFor('Machine Setup', { type: 'Service', taxable: false }) },
        Qty: 1, UnitPrice: round2(o.setup_charge), TaxCodeRef: taxCode(false) },
    });
  }
  const discount = round2(Number(o.discount_amount) + lines.reduce((s, l) => s + Number(l.line_discount || 0), 0));
  if (discount > 0) Line.push({ DetailType: 'DiscountLineDetail', Amount: discount, DiscountLineDetail: { PercentBased: false } });
  // A deposit invoiced earlier comes off here (after the discount, so it doesn't change it).
  if (o.qbo_deposit_invoice_id && Number(o.deposit_invoice_amount) > 0) {
    const amt = round2(o.deposit_invoice_amount);
    Line.push({
      DetailType: 'SalesItemLineDetail', Description: `Less deposit (invoice ${o.deposit_doc_number})`, Amount: -amt,
      SalesItemLineDetail: { ItemRef: { value: await depositItemId() }, Qty: 1, UnitPrice: -amt, TaxCodeRef: { value: 'NON' } },
    });
  }
  const memo = [o.job_name && `Job: ${o.job_name}`, o.po_number && `PO: ${o.po_number}`, o.customer_memo,
    PAY_NOTE].filter(Boolean).join('\n');
  // The customer's invoice email wins over the order's (Capitol Roofing: invoices@, Tyler 2026-11-20).
  const email = o.invoice_email || o.contact_email || o.customer_email;
  const ship = await shipTo(o);
  const po = o.po_number ? await poField() : null;
  return {
    ...(po ? poCustomField(po, o.po_number) : {}),
    ...(ship ? { ShipAddr: ship } : {}),
    DocNumber: o.order_number,
    // The day the order was confirmed (ordered_on), which is when it's invoiced now.
    TxnDate: o.ordered_on || denverDate(o.completed_at),
    DueDate: dueDate(o),
    CustomerRef: { value: o.qbo_customer_id },
    Line,
    ...(memo ? { CustomerMemo: { value: cut(memo, 1000) } } : {}),
    // Which revision of the order the invoice is (Tyler 2026-12-22).
    PrivateNote: cut([`From the CRM, order ${o.order_number}${o.current_rev ? `, CRM Rev ${o.current_rev}` : ''}`, o.internal_notes].filter(Boolean).join('\n'), 4000),
    ...(email ? { BillEmail: { Address: cut(email, 100) } } : {}),
    ...(Number(o.deposit_amount) > 0 ? { Deposit: round2(o.deposit_amount) } : {}),
    // Invoicing a quote that came from a QuickBooks estimate closes that estimate.
    ...(o.qbo_estimate_id ? { LinkedTxn: [{ TxnId: o.qbo_estimate_id, TxnType: 'Estimate' }] } : {}),
    // The CRM's tax (5% on taxable materials) is what the customer was quoted.
    TxnTaxDetail: { TotalTax: round2(o.tax_amount) },
  };
}

// Due Net 15 from pickup or delivery (Tyler 2026-11-06). Until it goes out, the Need-by date
// (when the customer needs it) stands in for the pickup or delivery day; the invoice is sent
// again when the order is picked up or delivered, with the real day.
const PAY_NOTE = 'Payment is requested at pickup or delivery. Due Net 15 from pickup or delivery.';
const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
function dueDate(o) {
  const out = o.delivered_on || (o.handed_off_at && denverDate(o.handed_off_at))
    || (o.completed_at && denverDate(o.completed_at)) || o.need_by || o.ordered_on || denverDate();
  return addDays(out, 15);
}

// QuickBooks works out sales tax from where the goods go: the shop for pickups,
// the job's saved address for deliveries.
const SHOP_ADDR = { Line1: '805 E Fox Farm Rd Unit B', City: 'Cheyenne', CountrySubDivisionCode: 'WY', PostalCode: '82007', Country: 'US' };
async function shipTo(o) {
  if (!atJob(o.fulfillment)) return SHOP_ADDR;
  if (!o.job_address_id) return null;
  const { rows: [a] } = await query('SELECT * FROM customer_addresses WHERE address_id = $1', [o.job_address_id]);
  return a ? toQbAddr(a) : null;
}

// The invoice number if an invoice is still live in QuickBooks; null once it's
// deleted or voided there. Says it's live when QuickBooks can't be asked.
async function invoiceStillOpen(qboInvoiceId) {
  if (!qboInvoiceId) return null;
  if (!(await connected())) return 'the linked invoice (QuickBooks isn\'t connected, so it can\'t be checked)';
  let inv;
  try {
    inv = (await api('GET', `invoice/${encodeURIComponent(qboInvoiceId)}`)).Invoice;
  } catch (err) {
    if (err.status === 400 || err.status === 404) return null;
    throw err;
  }
  if (!inv || inv.status === 'Deleted') return null;
  const voided = Number(inv.TotalAmt) === 0 && /voided/i.test(inv.PrivateNote || '');
  return voided ? null : inv.DocNumber || 'this order\'s invoice';
}

// Invoiced when Ready (Tyler 2026-11-16; was when ordered); sent again when completed.
const INVOICEABLE = ['ready', 'completed', 'invoiced'];
const STILL_SENT = ['confirmed', 'in_production'];

// Sends a confirmed order to QuickBooks as an invoice (or updates the one it
// already has). Once the order is completed, with the real QuickBooks company it
// then reads Invoiced and is locked; with the test company it stays Completed.
async function pushInvoice(orderId, op = {}) {
  const { rows: [o] } = await query(`
    SELECT o.*, c.qbo_customer_id, c.email AS customer_email, c.invoice_email, t.tax_amount, t.tax_exempt AS tax_exempt_effective,
      round(${require('./qbo-queue').EXPECTED_TOTAL}, 2) AS expected_total
    FROM orders o JOIN customers c USING (customer_id) JOIN v_order_totals t USING (order_id)
    WHERE o.order_id = $1`, [orderId]);
  // Invoices start when the order is Ready (Tyler 2026-11-16; was when ordered). One already
  // in QuickBooks still gets the order's changes.
  if (!o || !(INVOICEABLE.includes(o.status) || (o.qbo_invoice_id && STILL_SENT.includes(o.status)))) return null;
  const log = { entity: 'Invoice', table: 'orders', id: o.order_id };
  try {
    await query("UPDATE orders SET qbo_sync_status = 'pending' WHERE order_id = $1", [o.order_id]);
    o.qbo_customer_id = await pushCustomer(o.customer_id);
    const body = await invoiceBody(o);
    const po = o.po_number ? await poField() : null;
    let existing = null;
    if (o.qbo_invoice_id) existing = (await api('GET', `invoice/${o.qbo_invoice_id}`).catch(() => null))?.Invoice || null;
    // QuickBooks may already have this order's invoice without the CRM knowing it (an
    // answer lost on the way back, or typed in by hand): find it by number and update it
    // instead of failing on "Duplicate Document Number" (Tyler 2026-11-16, HP-10047/48).
    if (!existing) {
      const [same] = (await select(`select * from Invoice where DocNumber = ${quote(o.order_number)}`)).Invoice || [];
      if (same && String(same.CustomerRef?.value) !== String(o.qbo_customer_id)) {
        throw new QboError(`QuickBooks already has an invoice numbered ${o.order_number} for ${same.CustomerRef?.name || 'another customer'}. `
          + 'Press "Use a new number" to give this order the next free number, or change that invoice in QuickBooks and press Send again.');
      }
      existing = same || null;
      // The number can also be on a credit memo or a receipt (HP-10087 was a credit memo,
      // Tyler 2026-12-17): QuickBooks won't let an invoice share it.
      const other = !existing && await otherDocWithNumber(o.order_number);
      if (other) {
        throw new QboError(`QuickBooks already has a ${other.label} numbered ${o.order_number}${other.customer ? ` for ${other.customer}` : ''}. `
          + 'Press "Use a new number" to give this order the next free number.');
      }
    }
    // Already paid (or part paid) and the order now comes to less than was paid: QuickBooks
    // would have to give money back, which only a person can decide. The invoice stays as is.
    if (existing) {
      const paid = round2(Number(existing.TotalAmt) - Number(existing.Balance) - Number(existing.Deposit || 0));
      if (paid > 0 && Number(o.expected_total) + Number(body.Deposit || 0) < paid - 0.05) {
        throw new QboError(`The customer has already paid ${money(paid)} on invoice ${existing.DocNumber}, more than the order's new total `
          + `(${money(o.expected_total)}). The invoice was left as it was: give them a credit memo or refund in QuickBooks for the difference.`);
      }
    }
    const out = existing
      ? await api('POST', invoicePath(po), { ...body, Id: existing.Id, SyncToken: existing.SyncToken, sparse: true }, { ...log, op: 'update' })
      : await api('POST', invoicePath(po), body, { ...log, op: 'create', requestId: op.opId ? stableId(op.opId, 'inv') : null });
    notePoResult(po, o.po_number, out.Invoice);
    const conn = await connection();
    await query(`UPDATE orders SET qbo_invoice_id = $1, qbo_doc_number = $2, qbo_sync_token = $3,
        qbo_invoiced_at = CASE WHEN qbo_invoice_id IS NOT DISTINCT FROM $1 THEN COALESCE(qbo_invoiced_at, now()) ELSE now() END,
        qbo_sync_status = 'synced', qbo_synced_at = now(), qbo_last_error = NULL,
        invoice_balance = $6::numeric, invoice_paid_at = CASE WHEN $6::numeric <= 0 THEN COALESCE(invoice_paid_at, now()) END,
        status = CASE WHEN $4 AND status = 'completed' THEN 'invoiced'::order_status ELSE status END
      WHERE order_id = $5`,
    [out.Invoice.Id, out.Invoice.DocNumber || o.order_number, out.Invoice.SyncToken, conn.environment === 'production', o.order_id,
      Number.isFinite(Number(out.Invoice.Balance)) ? Number(out.Invoice.Balance) : null]);
    return out.Invoice.Id;
  } catch (err) {
    // The queue decides: try again later, wait for a connection, or stop and alert the Admins.
    await query("UPDATE orders SET qbo_sync_status = 'error', qbo_last_error = $1 WHERE order_id = $2", [err.message, o.order_id]);
    throw err;
  }
}

// Voids a cancelled order's invoice (an Admin presses it on the check page). Not when any
// of it is paid: that needs a refund or credit, which a person does in QuickBooks.
async function voidInvoice(orderId) {
  const { rows: [o] } = await query('SELECT order_id, status, qbo_invoice_id, qbo_doc_number FROM orders WHERE order_id = $1', [orderId]);
  if (!o || !o.qbo_invoice_id) return 'No invoice to void';
  if (o.status !== 'cancelled') throw new QboError('Only a cancelled order\'s invoice is voided from here.');
  const inv = (await api('GET', `invoice/${encodeURIComponent(o.qbo_invoice_id)}`)).Invoice;
  if (Number(inv.TotalAmt) - Number(inv.Balance) > 0.004) {
    throw new QboError(`Invoice ${inv.DocNumber} has payments on it, so it wasn't voided. Refund or credit the customer in QuickBooks.`);
  }
  await api('POST', 'invoice?operation=void', { Id: inv.Id, SyncToken: inv.SyncToken },
    { entity: 'Invoice', table: 'orders', id: o.order_id, op: 'void' });
  await query("UPDATE orders SET qbo_sync_status = 'voided', qbo_last_error = NULL, invoice_balance = 0 WHERE order_id = $1", [orderId]);
  return `Voided ${inv.DocNumber}`;
}

// Customers' open balances in QuickBooks (with their jobs), for credit limits (Tyler 2026-12-22).
async function refreshBalances(customerIds) {
  const { rows } = await query('SELECT customer_id, qbo_customer_id FROM customers WHERE customer_id = ANY($1) AND qbo_customer_id IS NOT NULL', [customerIds]);
  let n = 0;
  for (let i = 0; i < rows.length; i += 30) {
    const batch = rows.slice(i, i + 30);
    const ids = batch.map((r) => quote(r.qbo_customer_id)).join(', ');
    const found = (await select(`select Id, Balance, BalanceWithJobs from Customer where Id in (${ids}) maxresults 30`)).Customer || [];
    for (const c of found) {
      const r = batch.find((x) => String(x.qbo_customer_id) === String(c.Id));
      const bal = Number(c.BalanceWithJobs ?? c.Balance);
      if (!r || !Number.isFinite(bal)) continue;
      await query('UPDATE customers SET qbo_balance = $1, qbo_balance_at = now() WHERE customer_id = $2', [bal, r.customer_id]);
      n += 1;
    }
  }
  return n;
}
async function refreshCreditBalances() {
  const { rows } = await query(`SELECT customer_id FROM customers WHERE active AND qbo_customer_id IS NOT NULL
    AND (credit_limit IS NOT NULL OR credit_hold) ORDER BY qbo_balance_at NULLS FIRST LIMIT 300`);
  if (rows.length) await refreshBalances(rows.map((r) => r.customer_id));
}

// ---- payment history, for suggested credit limits (Tyler 2026-12-22) ----------------------
// Every row of a query, 1000 at a time.
async function selectAll(entity, q) {
  const out = [];
  for (let start = 1; start < 200000; start += 1000) {
    const rows = (await select(`${q} startposition ${start} maxresults 1000`))[entity] || [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}
// Invoices, payments, credit memos and refunds: the last two years the first time, then
// whatever changed since the last read (about daily, or from the Credit review page).
async function syncArHistory({ full = false } = {}) {
  const conn = await connection();
  if (!conn) throw new QboError('QuickBooks is not connected.');
  const started = new Date();
  const from = new Date(Date.now() - 2 * 365 * 86400000).toISOString().slice(0, 10);
  const since = !full && conn.ar_checked_at ? new Date(new Date(conn.ar_checked_at) - 3600000).toISOString() : null;
  const where = since ? `MetaData.LastUpdatedTime >= '${since}'` : `TxnDate >= '${from}'`;
  // QuickBooks customer -> CRM customer; a job (sub-customer) counts as its parent.
  const { rows: crm } = await query('SELECT customer_id, qbo_customer_id FROM customers WHERE qbo_customer_id IS NOT NULL');
  const byQbo = new Map(crm.map((c) => [String(c.qbo_customer_id), c.customer_id]));
  const jobs = await selectAll('Customer', 'select Id, ParentRef from Customer where Job = true');
  const parent = new Map(jobs.map((j) => [String(j.Id), j.ParentRef && String(j.ParentRef.value)]));
  const owner = (ref) => {
    let id = ref && String(ref.value);
    for (let i = 0; i < 5 && id && !byQbo.has(id) && parent.get(id); i += 1) id = parent.get(id);
    return id && byQbo.has(id) ? byQbo.get(id) : null;
  };
  const save = (kind, d, extra = {}) => query(`INSERT INTO ar_docs (kind, qbo_id, customer_id, qbo_customer, doc_number, txn_date, due_date, total, balance, voided, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
      ON CONFLICT (kind, qbo_id) DO UPDATE SET customer_id = EXCLUDED.customer_id, qbo_customer = EXCLUDED.qbo_customer,
        doc_number = EXCLUDED.doc_number, txn_date = EXCLUDED.txn_date, due_date = EXCLUDED.due_date, total = EXCLUDED.total,
        balance = EXCLUDED.balance, voided = EXCLUDED.voided, updated_at = now()`,
  [kind, String(d.Id), owner(d.CustomerRef), d.CustomerRef ? String(d.CustomerRef.value) : null, d.DocNumber || null, d.TxnDate,
    d.DueDate || null, Number(d.TotalAmt) || 0, extra.balance ?? null, Boolean(extra.voided)]);
  const invoices = await selectAll('Invoice', `select * from Invoice where ${where}`);
  for (const d of invoices) {
    await save('invoice', d, { balance: Number(d.Balance), voided: Number(d.TotalAmt) === 0 && /voided/i.test(d.PrivateNote || '') });
  }
  for (const [entity, kind] of [['CreditMemo', 'credit_memo'], ['RefundReceipt', 'refund']]) {
    for (const d of await selectAll(entity, `select * from ${entity} where ${where}`)) await save(kind, d);
  }
  const payments = await selectAll('Payment', `select * from Payment where ${where}`);
  for (const p of payments) {
    await query('DELETE FROM ar_payments WHERE payment_id = $1', [String(p.Id)]);
    for (const line of p.Line || []) {
      for (const t of line.LinkedTxn || []) {
        if (t.TxnType !== 'Invoice') continue;
        await query(`INSERT INTO ar_payments (payment_id, qbo_invoice, paid_on, amount) VALUES ($1, $2, $3, $4)
          ON CONFLICT (payment_id, qbo_invoice) DO UPDATE SET paid_on = EXCLUDED.paid_on, amount = ar_payments.amount + EXCLUDED.amount`,
        [String(p.Id), String(t.TxnId), p.TxnDate, Number(line.Amount) || 0]);
      }
    }
  }
  // Paid on: the last payment, once nothing is owed.
  await query(`UPDATE ar_docs d SET paid_on = CASE WHEN d.balance <= 0 AND NOT d.voided
      THEN (SELECT max(p.paid_on) FROM ar_payments p WHERE p.qbo_invoice = d.qbo_id) END
    WHERE d.kind = 'invoice'`);
  await query('UPDATE qbo_connection SET ar_checked_at = $1 WHERE id = 1', [started]);
  return { invoices: invoices.length, payments: payments.length };
}

// Invoices by a query (the check page compares them with the CRM).
async function selectInvoices(q) {
  return (await select(q)).Invoice || [];
}

// The deposit invoice (Tyler 2026-11-24): its own invoice, HP-n-D, for pct% of the order's
// total with tax, due on receipt. It can be changed until any of it is paid.
// Or a set dollar amount instead of a percent (Tyler 2026-12-04): pct is then null.
async function pushDeposit(orderId, pct, dollars = null, op = {}) {
  const { rows: [o] } = await query(`
    SELECT o.*, c.qbo_customer_id, c.email AS customer_email, c.invoice_email, t.grand_total
    FROM orders o JOIN customers c USING (customer_id) JOIN v_order_totals t USING (order_id)
    WHERE o.order_id = $1`, [orderId]);
  if (!o) return null;
  const fail = async (msg) => {
    await query('UPDATE orders SET deposit_error = $1 WHERE order_id = $2', [msg, o.order_id]);
    throw new QboError(msg);
  };
  if (o.status === 'cancelled') return fail('This order is cancelled.');
  if (o.qbo_invoice_id) return fail(`The full invoice ${o.qbo_doc_number} is already in QuickBooks, so a deposit invoice isn't needed.`);
  let amount;
  if (dollars !== null && dollars !== undefined) {
    pct = null;
    amount = round2(Number(dollars));
    if (!(amount > 0)) return fail('Enter the deposit amount.');
    if (amount > round2(Number(o.grand_total))) return fail(`The deposit can't be more than the order total (${money(o.grand_total)}).`);
  } else {
    pct = Number(pct || o.deposit_pct || 50);
    if (!(pct > 0 && pct <= 100)) return fail('The deposit percent must be between 1 and 100.');
    amount = round2(Number(o.grand_total) * pct / 100);
    if (!(amount > 0)) return fail('The order has no total yet.');
  }
  const log = { entity: 'Invoice', table: 'orders', id: o.order_id };
  try {
    let existing = null;
    if (o.qbo_deposit_invoice_id) existing = (await api('GET', `invoice/${o.qbo_deposit_invoice_id}`).catch(() => null))?.Invoice || null;
    if (existing && Number(existing.Balance) < Number(existing.TotalAmt)) {
      return fail(`Deposit invoice ${existing.DocNumber} is already paid (or part paid), so it can't be changed.`);
    }
    o.qbo_customer_id = await pushCustomer(o.customer_id);
    const docNumber = `${o.order_number}-D`;
    if (!existing) {
      const [same] = (await select(`select * from Invoice where DocNumber = ${quote(docNumber)}`)).Invoice || [];
      if (same && String(same.CustomerRef?.value) !== String(o.qbo_customer_id)) {
        return fail(`QuickBooks already has an invoice numbered ${docNumber} for ${same.CustomerRef?.name || 'another customer'}.`);
      }
      existing = same || null;
    }
    const email = o.invoice_email || o.contact_email || o.customer_email;
    const ship = await shipTo(o);
    const po = o.po_number ? await poField() : null;
    const what = `${pct === null ? `${money(amount)}` : `${num2(pct)}%`} deposit on order ${o.order_number}${o.job_name ? `, ${o.job_name}` : ''}`;
    const body = {
      ...(po ? poCustomField(po, o.po_number) : {}),
      ...(ship ? { ShipAddr: ship } : {}),
      DocNumber: docNumber,
      TxnDate: denverDate(),
      DueDate: denverDate(),
      CustomerRef: { value: o.qbo_customer_id },
      Line: [{
        DetailType: 'SalesItemLineDetail', Description: cut(what, 4000), Amount: amount,
        SalesItemLineDetail: { ItemRef: { value: await depositItemId() }, Qty: 1, UnitPrice: amount, TaxCodeRef: { value: 'NON' } },
      }],
      CustomerMemo: { value: cut([o.job_name && `Job: ${o.job_name}`, o.po_number && `PO: ${o.po_number}`,
        `Deposit to start order ${o.order_number}. The rest is invoiced when your order is ready, with this deposit taken off.`]
        .filter(Boolean).join('\n'), 1000) },
      PrivateNote: `Deposit from the CRM for order ${o.order_number}`,
      ...(email ? { BillEmail: { Address: cut(email, 100) } } : {}),
    };
    const out = existing
      ? await api('POST', invoicePath(po), { ...body, Id: existing.Id, SyncToken: existing.SyncToken, sparse: true }, { ...log, op: 'update' })
      : await api('POST', invoicePath(po), body, { ...log, op: 'create', requestId: op.opId ? stableId(op.opId, 'dep') : null });
    notePoResult(po, o.po_number, out.Invoice);
    await query(`UPDATE orders SET deposit_pct = $1, deposit_invoice_amount = $2, qbo_deposit_invoice_id = $3, deposit_doc_number = $4,
        deposit_invoiced_at = now(), deposit_balance = $5, deposit_paid_at = NULL, deposit_error = NULL WHERE order_id = $6`,
    [pct, amount, out.Invoice.Id, out.Invoice.DocNumber || docNumber, out.Invoice.Balance ?? amount, o.order_id]);
    return out.Invoice.Id;
  } catch (err) {
    if (err instanceof QboError && !err.status) throw err; // our own message, already saved
    await query('UPDATE orders SET deposit_error = $1 WHERE order_id = $2', [err.message, o.order_id]);
    throw err;
  }
}
const num2 = (n) => String(Math.round(Number(n) * 100) / 100);
const money = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Whether deposit invoices are paid yet (on the regular check, and from the order page).
async function checkDeposits(orderId = null) {
  const { rows } = await query(`SELECT order_id, qbo_deposit_invoice_id FROM orders
    WHERE qbo_deposit_invoice_id IS NOT NULL AND deposit_paid_at IS NULL AND status <> 'cancelled'
      AND ($1::int IS NULL OR order_id = $1) ORDER BY order_id DESC LIMIT 100`, [orderId]);
  for (const r of rows) {
    const inv = (await api('GET', `invoice/${encodeURIComponent(r.qbo_deposit_invoice_id)}`).catch(() => null))?.Invoice;
    if (!inv) continue;
    const bal = Number(inv.Balance);
    if (!Number.isFinite(bal)) continue;
    await query(`UPDATE orders SET deposit_balance = $1::numeric,
        deposit_paid_at = CASE WHEN $1::numeric <= 0 THEN now() END WHERE order_id = $2`, [bal, r.order_id]);
  }
}

// Whether full invoices are paid (Tyler 2026-12-07): the balance of every invoice not yet
// paid, read 30 at a time, on the regular check and when the order page opens. Paid means
// nothing owed; a later edit that raises the total makes it owed again (pushInvoice).
async function checkInvoicesPaid(orderId = null) {
  const { rows } = await query(`SELECT order_id, qbo_invoice_id FROM orders
    WHERE qbo_invoice_id IS NOT NULL AND invoice_paid_at IS NULL AND status <> 'cancelled'
      AND ($1::int IS NULL OR order_id = $1) ORDER BY order_id DESC LIMIT 600`, [orderId]);
  for (let i = 0; i < rows.length; i += 30) {
    const batch = rows.slice(i, i + 30);
    const ids = batch.map((r) => quote(r.qbo_invoice_id)).join(', ');
    const found = (await select(`select Id, Balance from Invoice where Id in (${ids}) maxresults 30`)).Invoice || [];
    for (const inv of found) {
      const r = batch.find((x) => String(x.qbo_invoice_id) === String(inv.Id));
      const bal = Number(inv.Balance);
      if (!r || !Number.isFinite(bal)) continue;
      await query(`UPDATE orders SET invoice_balance = $1::numeric,
          invoice_paid_at = CASE WHEN $1::numeric <= 0 THEN now() END WHERE order_id = $2`, [bal, r.order_id]);
    }
  }
}

// When the order's number is already on another customer's invoice in QuickBooks
// (QuickBooks counts up from the last HP number for invoices typed in there), the order
// takes the next HP number that neither the CRM nor QuickBooks has used (Tyler 2026-11-16).
// Sales forms other than invoices that share QuickBooks' numbering: a credit memo, sales
// receipt or refund receipt with this number blocks an invoice from using it.
const OTHER_DOCS = [['CreditMemo', 'credit memo'], ['SalesReceipt', 'sales receipt'], ['RefundReceipt', 'refund receipt']];
async function otherDocWithNumber(n) {
  for (const [entity, label] of OTHER_DOCS) {
    const [doc] = (await select(`select Id, CustomerRef from ${entity} where DocNumber = ${quote(n)}`))[entity] || [];
    if (doc) return { label, customer: doc.CustomerRef?.name || null };
  }
  return null;
}

async function renumberOrder(orderId) {
  const { rows: [o] } = await query('SELECT order_number, qbo_invoice_id FROM orders WHERE order_id = $1', [orderId]);
  if (!o || o.qbo_invoice_id) return null;
  for (let i = 0; i < 25; i += 1) {
    const { rows: [{ n }] } = await query("SELECT 'HP-' || nextval('order_number_seq') AS n");
    if ((await query('SELECT 1 FROM orders WHERE order_number = $1', [n])).rows.length) continue;
    if (((await select(`select Id from Invoice where DocNumber = ${quote(n)}`)).Invoice || []).length) continue;
    if (await otherDocWithNumber(n)) continue;
    await query(`UPDATE orders SET order_number = $1, internal_notes = concat_ws(E'\n', internal_notes, $2::text)
      WHERE order_id = $3`, [n, `Was ${o.order_number} (that number was already used in QuickBooks).`, orderId]);
    return n;
  }
  throw new QboError('Couldn\'t find an unused invoice number in QuickBooks.');
}

// ---- what routes call ----------------------------------------------------------------
// Each checks for a connection first, so nothing happens until QuickBooks is set up.
const whenConnected = (job) => later(async () => { if (await connected()) return job(); return null; });
const customerChanged = (customerId) => whenConnected(() => pushCustomer(customerId));
// Invoice work goes through the saved queue (src/qbo-queue.js); these add a job and start it.
// Pass db to add the job in the caller's transaction (an order marked Ready).
const queueJob = async (orderId, kind, opts = {}, db = null) => {
  const Queue = require('./qbo-queue');
  if (!configured()) return null; // no QuickBooks on this site (the check catches up once there is)
  if (kind === 'invoice') {
    const { rows: [o] } = await (db || { query }).query('SELECT status, qbo_invoice_id FROM orders WHERE order_id = $1', [orderId]);
    if (!o || !(INVOICEABLE.includes(o.status) || (o.qbo_invoice_id && STILL_SENT.includes(o.status)))) return null;
  }
  const j = await Queue.enqueue(db, orderId, kind, opts);
  if (!db) await Queue.kick();
  return j;
};
const orderCompleted = (orderId, opts = {}) => queueJob(orderId, 'invoice', opts)
  .catch((err) => console.error('QuickBooks queue:', err.message));
const invoiceNeeded = (db, orderId, opts = {}) => queueJob(orderId, 'invoice', opts, db);
const sendDeposit = (orderId, pct, dollars = null, opts = {}) => queueJob(orderId, 'deposit', { ...opts, payload: { pct, dollars } });
const newNumber = (orderId, opts = {}) => queueJob(orderId, 'renumber', opts);
const voidOrderInvoice = (orderId, opts = {}) => queueJob(orderId, 'void', opts);

// ---- connecting -----------------------------------------------------------------------
async function connectUrl(req, userId) {
  const state = crypto.randomBytes(24).toString('base64url');
  await query("DELETE FROM qbo_oauth_states WHERE created_at < now() - interval '1 day'");
  await query('INSERT INTO qbo_oauth_states (state, user_id) VALUES ($1, $2)', [state, userId]);
  const p = new URLSearchParams({
    client_id: config().clientId, response_type: 'code', scope: SCOPE, redirect_uri: redirectUri(req), state,
  });
  return `${OAUTH_URL}?${p}`;
}

// QuickBooks sent the person back with a code: trade it for tokens and save the
// connection. Connecting a different company forgets the old company's ids.
async function finishConnect(req, { code, state, realmId }, by) {
  poCache = null;
  const { rows: [s] } = await query(`DELETE FROM qbo_oauth_states WHERE state = $1
    AND created_at > now() - interval '30 minutes' RETURNING state`, [state || '']);
  if (!s) throw new QboError('That Connect link was old or already used. Press Connect again.');
  if (!code || !realmId) throw new QboError('QuickBooks didn\'t send back a company. Press Connect again.');
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(req) });
  const { rows: [prev] } = await query("SELECT value FROM app_settings WHERE key = 'qbo_realm_id'");
  if (prev && prev.value && prev.value !== String(realmId)) await forgetCompany();
  await query("UPDATE app_settings SET value = $1, updated_at = now() WHERE key = 'qbo_realm_id'", [String(realmId)]);
  await query(`INSERT INTO qbo_connection (id, environment, realm_id, access_token, access_expires_at,
      refresh_token, refresh_expires_at, connected_by)
    VALUES (1, $1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (id) DO UPDATE SET environment = EXCLUDED.environment, realm_id = EXCLUDED.realm_id,
      access_token = EXCLUDED.access_token, access_expires_at = EXCLUDED.access_expires_at,
      refresh_token = EXCLUDED.refresh_token, refresh_expires_at = EXCLUDED.refresh_expires_at,
      connected_by = EXCLUDED.connected_by, connected_at = now(), last_error = NULL,
      income_account_id = CASE WHEN qbo_connection.realm_id = EXCLUDED.realm_id THEN qbo_connection.income_account_id END,
      deposit_item_id = CASE WHEN qbo_connection.realm_id = EXCLUDED.realm_id THEN qbo_connection.deposit_item_id END,
      customers_checked_at = CASE WHEN qbo_connection.realm_id = EXCLUDED.realm_id THEN qbo_connection.customers_checked_at END`,
  [config().environment, String(realmId), seal(t.access_token), expiry(t.expires_in), seal(t.refresh_token),
    expiry(t.x_refresh_token_expires_in || 8640000), by]);
  itemCache.clear();
  const info = await api('GET', `companyinfo/${encodeURIComponent(realmId)}`).catch(() => null);
  if (info && info.CompanyInfo) await query('UPDATE qbo_connection SET company_name = $1 WHERE id = 1', [info.CompanyInfo.CompanyName]);
  // The first customer sync runs on its own; the person doesn't wait for it.
  later(syncAllCustomers);
  // Invoices waiting for the connection go now.
  require('./qbo-queue').connectionBack().catch(() => {});
}

// Ids from another QuickBooks company mean nothing in this one. Orders already
// marked Invoiced keep their invoice number; the rest can be sent again.
async function forgetCompany() {
  await query('UPDATE customers SET qbo_customer_id = NULL, qbo_sync_token = NULL, qbo_synced_at = NULL, qbo_last_error = NULL');
  await query('UPDATE products SET qbo_item_id = NULL');
  await query(`UPDATE orders SET qbo_invoice_id = NULL, qbo_doc_number = NULL, qbo_sync_token = NULL,
      qbo_sync_status = 'not_synced', qbo_synced_at = NULL, qbo_last_error = NULL, invoice_balance = NULL, invoice_paid_at = NULL
    WHERE status <> 'invoiced'`);
  await query(`UPDATE orders SET qbo_deposit_invoice_id = NULL, deposit_doc_number = NULL, deposit_invoice_amount = NULL,
      deposit_invoiced_at = NULL, deposit_balance = NULL, deposit_paid_at = NULL WHERE status <> 'invoiced'`);
  itemCache.clear();
}

async function disconnect() {
  const conn = await connection();
  if (!conn) return;
  try {
    const { clientId, clientSecret } = config();
    await io.fetch(REVOKE_URL, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: unseal(conn.refresh_token) }),
    });
  } catch { /* forgetting the tokens here is what matters */ }
  await query('DELETE FROM qbo_connection WHERE id = 1');
}

// ---- webhooks ----------------------------------------------------------------------------
// QuickBooks signs each webhook with the verifier token. Only ids are taken from
// it; the customer itself is always fetched from QuickBooks.
function verifyWebhook(rawBody, signature) {
  const { webhookToken } = config();
  if (!webhookToken) return true;
  if (!signature) return false;
  const expected = crypto.createHmac('sha256', webhookToken).update(rawBody).digest();
  const got = Buffer.from(String(signature), 'base64');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// Customer ids in a webhook, in either of QuickBooks' formats (the older
// eventNotifications one, or the newer list of events).
function webhookIds(payload, realmId, entity = 'Customer') {
  const ids = new Set();
  for (const n of (payload && payload.eventNotifications) || []) {
    if (String(n.realmId) !== String(realmId)) continue;
    for (const e of (n.dataChangeEvent && n.dataChangeEvent.entities) || []) {
      if (e.name === entity && e.id) ids.add(String(e.id));
    }
  }
  const type = new RegExp(`^qbo\\.${entity.toLowerCase()}\\.`, 'i');
  for (const e of Array.isArray(payload) ? payload : []) {
    if (String(e.intuitaccountid) !== String(realmId)) continue;
    if (type.test(e.type || '') && e.intuitentityid) ids.add(String(e.intuitentityid));
  }
  return [...ids];
}

async function handleWebhook(rawBody, signature) {
  if (!verifyWebhook(rawBody, signature)) return false;
  const conn = await connection();
  if (!conn) return true;
  let payload;
  try { payload = JSON.parse(rawBody.toString('utf8')); } catch { return true; }
  for (const id of webhookIds(payload, conn.realm_id)) later(() => pullCustomerById(id));
  for (const id of webhookIds(payload, conn.realm_id, 'Estimate')) later(() => pullEstimateById(id));
  return true;
}

// The catch-up check, every few minutes while the app runs. It also keeps the
// QuickBooks sign-in fresh (it lapses after 100 days without use).
function startChecks() {
  const Queue = require('./qbo-queue');
  Queue.start();
  const tick = () => require('./single').once('qbo-checks', () => whenConnected(async () => {
    await checkCustomers(); await checkEstimates(); await checkDeposits(); await checkInvoicesPaid();
    await Queue.reconcile().catch((err) => console.error('QuickBooks check:', err.message));
    await refreshCreditBalances().catch((err) => console.error('QuickBooks balances:', err.message));
    const c = await connection();
    if (c && (!c.ar_checked_at || Date.now() - new Date(c.ar_checked_at) > 20 * 3600000)) {
      await syncArHistory().catch((err) => console.error('QuickBooks payment history:', err.message));
    }
  })).catch(() => {});
  setTimeout(tick, 30 * 1000).unref();
  setInterval(tick, CHECK_EVERY_MS).unref();
}

module.exports = {
  io, config, configured, redirectUri, connection, connected, later, idle, idleChain,
  productItem, customerChanged, orderCompleted, invoiceNeeded, newNumber, sendDeposit, voidInvoice, voidOrderInvoice, selectInvoices, refreshBalances, refreshCreditBalances, syncArHistory, pushDeposit, checkDeposits, checkInvoicesPaid, renumberOrder, invoiceStillOpen, pushCustomer, pushInvoice, pullCustomer, pullCustomerById,
  checkCustomers, checkEstimates, pullEstimate, pullEstimateById, pullEstimateByNumber, syncAllCustomers, connectUrl, finishConnect, disconnect, handleWebhook, startChecks,
  QboError, API_BASE, accessToken, seal, poField, poStatus: () => poInfo, resetPoField: () => { poCache = null; },
};
