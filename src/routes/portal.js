// Customer portal (/portal): customers sign in with their own login to see their
// quotes and orders, and approve or decline quotes. Approved quotes still need the
// shop's own approval (a Manager or Admin confirms them on the order page).
//
// Customer logins are separate from staff accounts: their own table, cookie and
// sessions, and every page here only ever loads the signed-in customer's orders.
// A Manager or Admin turns the portal on per customer and invites logins from the
// customer's page (src/routes/customers.js).
const crypto = require('crypto');
const { fulfillLabel, atJob } = require('../fulfillment');
const { query, tx } = require('../db');
const Revisions = require('../revisions');
const ChangeOrders = require('../change-orders');
const TrimPrice = require('../../public/trim-price');
const CustomerTypes = require('../customer-types');
const { hashPassword, checkPassword, passwordProblem } = require('../auth');
const { html, layout, menuButton, money, num, date, STATUS_LABEL } = require('../html');
const express = require('express');
const {
  loadOrder, customerSheet, loadCatalog, saveOrder, dbMessage, UserError, jsonForScript,
  ATTACH_TYPES, ATTACH_MAX, fileSize, isImage,
} = require('./orders');
const { INVITE_DAYS, DECLINE_REASONS, SHOP_HOURS, SHOP_ADDRESS, SHOP_MAP } = require('./portal-shared');
const mail = require('../mail');
const MaterialOrders = require('../material-orders');
const proof = require('../proof');
const notices = require('../notices');
const Waiting = require('../waiting');
const { hpcmOk } = Waiting;

const router = require('../async-router')();

const COOKIE = 'hpcm_portal';
const SESSION_DAYS = 30;
const SHOP_PHONE = '(307) 331-6449';

// ---- sessions ------------------------------------------------------------------
const cookieValue = (req) => {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
};
function setCookie(req, res, value, maxAgeSec) {
  const parts = [`${COOKIE}=${encodeURIComponent(value)}`, 'Path=/portal', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (req.secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}
async function startSession(req, res, login) {
  const id = crypto.randomBytes(32).toString('base64url');
  await query(`INSERT INTO customer_sessions (session_id, login_id, expires_at)
    VALUES ($1, $2, now() + make_interval(days => $3))`, [id, login.login_id, SESSION_DAYS]);
  await query('UPDATE customer_logins SET last_login_at = now() WHERE login_id = $1', [login.login_id]);
  setCookie(req, res, id, SESSION_DAYS * 86400);
}

// The signed-in customer login, only while it's active and the customer's portal is on.
const LOGIN_COLS = `l.login_id, l.customer_id, l.full_name, l.email, l.phone, l.can_approve, l.sees_all, l.role,
  c.display_name AS customer_name, c.portal_line_prices, c.portal_totals`;
async function loadLogin(req) {
  const id = cookieValue(req);
  if (!id) return null;
  const { rows: [l] } = await query(`
    UPDATE customer_sessions s SET last_seen_at = now(), expires_at = now() + make_interval(days => $2)
    FROM customer_logins l JOIN customers c USING (customer_id)
    WHERE s.session_id = $1 AND l.login_id = s.login_id AND s.expires_at > now()
      AND l.active AND c.portal_enabled AND c.active
    RETURNING ${LOGIN_COLS}`, [id, SESSION_DAYS]);
  return l || null;
}

const signedIn = async (req, res, next) => {
  try {
    req.login = await loadLogin(req);
    if (req.login) return next();
    if (req.method === 'GET') return res.redirect(`/portal/login?next=${encodeURIComponent(req.originalUrl)}`);
    res.status(401).send('Your sign-in has expired. Sign in again.');
  } catch (err) { next(err); }
};

// Slow down password guessing: 8 wrong tries for an email locks it for 15 minutes.
const throttle = require('../throttle');

const safeNext = (n) => (typeof n === 'string' && /^\/portal(\/|$)/.test(n) ? n : '/portal');
const isEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });

// Roles inside a customer (Tyler 2026-11-12). Admin: everything, and their team's logins.
// Manager: all quotes and orders, accepts quotes and places orders. Sales: writes quotes
// (sent to HPCM to check) and sees only their own.
const ROLE_LABEL = { admin: 'Admin', manager: 'Manager', sales: 'Sales' };
const ROLE_HELP = {
  admin: 'Sees all quotes and orders, places orders, and manages your team\'s logins',
  manager: 'Sees all quotes and orders, accepts quotes and places orders',
  sales: 'Writes quotes (we check them) and sees only their own',
};
const expiredQuote = (o) => o.status === 'quote' && String(o.valid_until) < today();

// ---- page shell ------------------------------------------------------------------
function page(login, { title, body, scripts }) {
  return layout({
    title,
    bare: true,
    app: 'portal',
    scripts,
    body: html`
    <header class="topbar portal-bar">
      <a class="brand" href="/portal"><img src="/logo.svg" alt="High Plains Custom Metal"></a>
      ${login ? menuButton : ''}
      ${login ? html`<nav><a href="/portal">${login.sees_all ? 'Quotes & orders' : 'My quotes & orders'}</a>${
        login.role === 'admin' ? html`<a href="/portal/team">Team</a>` : ''}<a href="/portal/account">My account</a></nav>
      <div class="who"><span>${login.full_name} (${ROLE_LABEL[login.role] || 'Sales'}) · ${login.customer_name}</span>
        <form method="post" action="/portal/logout" class="inline"><button class="linkish">Sign out</button></form></div>` : ''}
    </header>
    <div class="portal">${body}</div>
    <footer class="portal-foot muted small">High Plains Custom Metal · <a href="${SHOP_MAP}" target="_blank" rel="noopener">${SHOP_ADDRESS}</a> ·
      <a href="tel:+13073316449">${SHOP_PHONE}</a> · Open ${SHOP_HOURS}</footer>`,
  });
}

// ---- sign in -----------------------------------------------------------------------
function loginPage({ next, email = '', error, notice }) {
  return page(null, {
    title: 'Customer sign in',
    body: html`
    <div class="login-box">
      <h1>Customer sign in</h1>
      ${notice ? html`<div class="notice">${notice}</div>` : ''}
      ${error ? html`<div class="alert">${error}</div>` : ''}
      <form method="post" action="/portal/login" class="stack">
        <input type="hidden" name="next" value="${next}">
        <label>Email<input name="email" type="email" value="${email}" required autocomplete="username" autocapitalize="none"></label>
        <label>Password<input name="password" type="password" required autocomplete="current-password"></label>
        <button class="btn primary">Sign in</button>
      </form>
      <p class="muted small">${mail.configured() ? html`<a href="/portal/forgot">Forgot your password?</a> ` : 'Forgot your password? '}
        Don't have a login yet? Call us at ${SHOP_PHONE} and we'll send you a link to set one.</p>
    </div>`,
  });
}

router.get('/portal/login', async (req, res) => {
  if (await loadLogin(req)) return res.redirect(safeNext(req.query.next));
  res.send(loginPage({ next: safeNext(req.query.next), notice: req.query.out ? 'You\'re signed out.' : null }));
});

router.post('/portal/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const next = safeNext(req.body.next);
  const again = (error) => res.status(401).send(loginPage({ next, email, error }));
  if (throttle.blocked('portal', req, email)) return again('Too many tries. Wait 15 minutes, or call us for a new link.');
  const { rows: [l] } = await query(`
    SELECT l.*, c.portal_enabled FROM customer_logins l JOIN customers c USING (customer_id)
    WHERE lower(l.email) = $1 AND l.active AND c.active`, [email]);
  if (!l || !l.password_hash || !(await checkPassword(req.body.password, l.password_hash))) {
    throttle.miss('portal', req, email);
    return again('That email and password don\'t match.');
  }
  throttle.clear('portal', email);
  if (!l.portal_enabled) return again(`Your online account is turned off right now. Call us at ${SHOP_PHONE}.`);
  await startSession(req, res, l);
  res.redirect(next);
});

router.post('/portal/logout', async (req, res) => {
  const id = cookieValue(req);
  if (id) await query('DELETE FROM customer_sessions WHERE session_id = $1', [id]);
  setCookie(req, res, '', 0);
  res.redirect('/portal/login?out=1');
});

// ---- forgot password: email a link (only once email sending is set up) ------------
const forgotPage = (sent, email = '') => page(null, {
  title: 'Forgot password',
  body: html`<div class="login-box"><h1>Forgot your password?</h1>
    ${sent ? html`<div class="notice">If ${email} has a login with us, we've emailed it a link to set a new password.
      Check your inbox (and spam folder).</div><p><a href="/portal/login">Back to sign in</a></p>`
    : html`<p>Enter the email you sign in with and we'll email you a link to set a new password.</p>
    <form method="post" action="/portal/forgot" class="stack">
      <label>Email<input name="email" type="email" required autocomplete="username" autocapitalize="none"></label>
      <button class="btn primary">Email me a link</button></form>
    <p class="muted small">Or call us at ${SHOP_PHONE}.</p>`}</div>`,
});
router.get('/portal/forgot', (req, res) => res.send(forgotPage(false)));
router.post('/portal/forgot', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  // Same answer whether or not the email has a login, so this can't be used to find logins.
  const tooMany = throttle.blocked('portal-forgot', req, email);
  throttle.miss('portal-forgot', req, email);
  if (mail.configured() && isEmail(email) && !tooMany) {
    const token = crypto.randomBytes(24).toString('base64url');
    const { rows: [l] } = await query(`
      UPDATE customer_logins l SET invite_token = $2, invite_expires_at = now() + make_interval(days => $3)
      FROM customers c WHERE c.customer_id = l.customer_id AND lower(l.email) = $1 AND l.active AND c.portal_enabled AND c.active
      RETURNING l.full_name, l.email`, [email, token, INVITE_DAYS]);
    if (l) await notices.passwordLink(l, `${req.protocol}://${req.get('host')}/portal/set-password/${token}`, { reset: true });
  }
  res.send(forgotPage(true, email));
});

// ---- invite / reset link: set your own password ---------------------------------
async function inviteLogin(token) {
  if (!token || token.length < 20) return null;
  const { rows: [l] } = await query(`
    SELECT l.*, c.display_name AS customer_name FROM customer_logins l JOIN customers c USING (customer_id)
    WHERE l.invite_token = $1 AND l.invite_expires_at > now() AND l.active AND c.portal_enabled AND c.active`, [token]);
  return l || null;
}

function setPasswordPage(l, token, error) {
  return page(null, {
    title: 'Set your password',
    body: html`
    <div class="login-box">
      <h1>Welcome${l.password_hash ? ' back' : ''}</h1>
      <p>Set a password for <strong>${l.email}</strong> to see ${l.customer_name}'s quotes and orders with High Plains Custom Metal.</p>
      ${error ? html`<div class="alert">${error}</div>` : ''}
      <form method="post" action="/portal/set-password/${token}" class="stack">
        <label>Your name<input name="full_name" value="${l.full_name}" required autocomplete="name"></label>
        <label>Password<input name="password" type="password" required autocomplete="new-password" minlength="8"></label>
        <label>Password again<input name="password2" type="password" required autocomplete="new-password"></label>
        <button class="btn primary">Save and sign in</button>
      </form>
    </div>`,
  });
}

// Says why a set-password link doesn't work, so the shop knows what to fix.
async function deadLink(token) {
  const { rows: [l] } = token && token.length >= 20 ? await query(`
    SELECT l.active, l.invite_expires_at > now() AS current, c.portal_enabled, c.active AS customer_active
    FROM customer_logins l JOIN customers c USING (customer_id) WHERE l.invite_token = $1`, [token]) : { rows: [] };
  let why;
  if (!l) {
    why = html`This link was already used, or a newer link was made after it (only the newest one works).
      If you've set your password, <a href="/portal/login">sign in</a>. Otherwise call us at ${SHOP_PHONE} for a new link.`;
  } else if (!l.portal_enabled || !l.customer_active || !l.active) {
    why = html`Your online account isn't turned on yet. Call us at ${SHOP_PHONE} and we'll turn it on; then this same link will work.`;
  } else {
    why = html`Links to set a password last ${INVITE_DAYS} days. Call us at ${SHOP_PHONE} and we'll send a new one.`;
  }
  return page(null, {
    title: 'Link not working',
    body: html`<div class="login-box"><h1>This link isn't working</h1><p>${why}</p></div>`,
  });
}

router.get('/portal/set-password/:token', async (req, res) => {
  const l = await inviteLogin(req.params.token);
  if (!l) return res.status(404).send(await deadLink(req.params.token));
  res.send(setPasswordPage(l, req.params.token));
});

router.post('/portal/set-password/:token', async (req, res) => {
  const l = await inviteLogin(req.params.token);
  if (!l) return res.status(404).send(await deadLink(req.params.token));
  const b = req.body;
  const name = String(b.full_name || '').trim();
  const problem = !name ? 'Enter your name.' : passwordProblem(b.password)
    || (b.password !== b.password2 ? 'The two passwords don\'t match.' : null);
  if (problem) return res.status(400).send(setPasswordPage({ ...l, full_name: name || l.full_name }, req.params.token, problem));
  await query(`UPDATE customer_logins SET full_name = $2, password_hash = $3, invite_token = NULL, invite_expires_at = NULL
    WHERE login_id = $1`, [l.login_id, name, await hashPassword(b.password)]);
  // A new password signs out anywhere else this login was signed in.
  await query('DELETE FROM customer_sessions WHERE login_id = $1', [l.login_id]);
  await startSession(req, res, l);
  res.redirect('/portal');
});

// ---- home: their quotes and orders ---------------------------------------------------
// A login sees the customer's quotes and orders: all of them, or only its own (Tyler 2026-11-12).
// $1 is the customer; the login's own id goes in as a number.
const visible = (l) => `o.customer_id = $1 AND NOT o.portal_hidden${
  l.sees_all ? '' : ` AND o.customer_login_id = ${Number(l.login_id)}`}`;

// Where an order is, as steps the customer can follow.
function steps(o) {
  if (o.status === 'cancelled') return html`<p class="muted">This ${o.ordered_on ? 'order' : 'quote'} was cancelled.</p>`;
  const s = o.status;
  const after = (list) => list.includes(s);
  const pickup = atJob(o.fulfillment) ? 'Delivered' : 'Picked up';
  const ordered = after(['confirmed', 'in_production', 'ready', 'completed', 'invoiced']);
  const ours = ordered || hpcmOk(o);
  const yours = ordered || o.customer_decision === 'approved';
  const list = [
    [o.from_portal ? 'Sent to us' : 'Quoted', true],
    [ours ? 'Checked by us' : 'We check it', ours],
    [yours ? 'You accepted' : 'Your answer', yours],
    [ordered ? 'Ordered' : 'Place order', ordered],
    ['In production', after(['in_production', 'ready', 'completed', 'invoiced'])],
    [atJob(o.fulfillment) ? 'Ready to deliver' : 'Ready for pickup', after(['ready', 'completed', 'invoiced'])],
    [pickup, after(['completed', 'invoiced'])],
  ];
  const current = list.findIndex(([, done]) => !done);
  return html`<ol class="steps">${list.map(([label, done], i) => html`
    <li class="${done ? 'done' : i === current ? 'current' : ''}">${label}</li>`)}</ol>`;
}

const customerStatus = (o) => {
  if (o.status === 'quote') {
    if (o.customer_decision === 'declined') return 'Declined';
    if (o.valid_until < today()) return 'Expired';
    if (!hpcmOk(o)) return 'Sent to us to check';
    if (o.customer_decision === 'approved') return 'Checked, ready when you are';
    return 'Waiting on your answer';
  }
  if (o.status === 'invoiced') return o.invoice_paid_at ? 'Completed, paid' : 'Completed';
  if (o.status === 'confirmed') return 'Ordered';
  if (o.status === 'ready') return atJob(o.fulfillment) ? 'Ready to deliver' : 'Ready for pickup';
  return STATUS_LABEL[o.status];
};

router.get('/portal', signedIn, async (req, res) => {
  const l = req.login;
  const { rows } = await query(`
    SELECT o.order_id, o.order_number, o.job_name, o.po_number, o.status, o.need_by, o.ordered_on, o.fulfillment, o.invoice_paid_at,
           o.customer_decision, o.from_portal, o.hpcm_confirmed_at, t.grand_total,
           COALESCE(o.quote_expires_on, (o.created_at AT TIME ZONE 'America/Denver')::date + 30) AS valid_until,
           (o.created_at AT TIME ZONE 'America/Denver')::date AS quoted_on
    FROM orders o JOIN v_order_totals t USING (order_id)
    WHERE ${visible(l)}
    ORDER BY o.order_id DESC`, [l.customer_id]);
  const open = (o) => o.status === 'quote' && o.valid_until >= today() && o.customer_decision !== 'declined';
  const groups = [
    ['Checked by us: quotes, not ordered yet', rows.filter((o) => open(o) && hpcmOk(o) && o.customer_decision === 'approved')],
    ['Quotes waiting on your answer', rows.filter((o) => open(o) && hpcmOk(o) && !o.customer_decision)],
    ['Sent to us to check', rows.filter((o) => open(o) && !hpcmOk(o))],
    ['In the works', rows.filter((o) => ['confirmed', 'in_production', 'ready'].includes(o.status))],
    ['Past orders', rows.filter((o) => ['completed', 'invoiced'].includes(o.status))],
    ['Closed quotes', rows.filter((o) => (o.status === 'quote' && !open(o)) || o.status === 'cancelled')],
  ];
  const table = (list) => html`<table class="list">
    <thead><tr><th>Number</th><th>Job</th><th>PO</th><th>Status</th><th>Date</th><th>Need by</th>
      ${l.portal_totals ? html`<th class="num">Total</th>` : ''}</tr></thead>
    <tbody>${list.map((o) => html`<tr>
      <td><a href="/portal/orders/${o.order_id}">${o.order_number}</a></td><td>${o.job_name}</td><td>${o.po_number}</td>
      <td><span class="badge badge-${o.status}">${customerStatus(o)}</span></td>
      <td>${date(o.ordered_on || o.quoted_on)}</td><td>${date(o.need_by)}</td>
      ${l.portal_totals ? html`<td class="num">${money(o.grand_total)}</td>` : ''}</tr>`)}</tbody></table>`;
  res.send(page(l, {
    title: 'My quotes & orders',
    body: html`
    <div class="page-head"><h1>${l.customer_name}${l.sees_all ? '' : html` <span class="muted small">· your quotes and orders</span>`}</h1>
      <div class="actions"><a class="btn primary" href="/portal/quotes/new">+ Start a quote</a></div></div>
    ${req.query.deleted ? html`<div class="notice">The quote is cancelled and deleted from your list.</div>` : ''}
    ${l.role === 'sales' ? html`<p class="muted small">Quotes you write are good for 14 days and go to us to check.
      A checked quote is still only a quote: nothing is ordered until a manager or admin on your team places the order.</p>` : ''}
    ${rows.length ? '' : html`<p class="muted">Nothing here yet. Start a quote, or quotes we write for you will show up here.</p>`}
    ${groups.filter(([, list]) => list.length).map(([title, list]) => html`<h2>${title}</h2>${table(list)}`)}`,
  }));
});

// Where and when they get it: pickup at the shop, or delivery to the job.
function handoffBox(o) {
  if (['quote', 'cancelled'].includes(o.status)) return '';
  const when = (t) => new Date(t).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' });
  if (o.handed_off_at) {
    return html`<div class="card handoff-info no-print"><strong>${o.handoff_method === 'delivery' ? 'Delivered' : 'Picked up'}</strong>
      ${when(o.handed_off_at)}${o.received_by ? `, received by ${o.received_by}` : ''}.</div>`;
  }
  const ready = o.status === 'ready';
  return html`<div class="card handoff-info no-print">${atJob(o.fulfillment)
    ? html`<strong>${ready ? 'Ready to deliver.' : 'Delivery'}</strong> To ${o.job_address_text || 'the job address on file'}${
      o.need_by ? html`, needed by ${date(o.need_by)}` : ''}. ${ready ? 'We\'ll call to set up a time.' : ''}`
    : html`<strong>${ready ? 'Ready for pickup.' : 'Pickup'}</strong> At our shop, <a href="${SHOP_MAP}" target="_blank" rel="noopener">${SHOP_ADDRESS}</a>,
      ${SHOP_HOURS}.${o.need_by && !ready ? html` We're aiming to have it ready by ${date(o.need_by)}.` : ''}`}
    Questions? Call ${SHOP_PHONE}.</div>`;
}

// ---- one quote or order -----------------------------------------------------------------
async function customerOrder(l, id) {
  const { rows: [ok] } = await query(`SELECT 1 FROM orders o WHERE o.order_id = $2 AND ${visible(l)}`, [l.customer_id, Number(id) || 0]);
  return ok ? loadOrder(Number(id)) : null;
}

router.get('/portal/orders/:id(\\d+)', signedIn, async (req, res) => {
  const l = req.login;
  const o = await customerOrder(l, req.params.id);
  if (!o) return res.status(404).send(page(l, { title: 'Not found', body: html`<h1>Not found</h1><p><a href="/portal">Back</a></p>` }));
  const isQuote = o.status === 'quote';
  const expired = isQuote && o.valid_until < today();
  const decided = o.customer_decision && isQuote && html`<div class="${o.customer_decision === 'approved' ? 'notice' : 'alert'}">
    ${o.customer_decision === 'approved' ? (o.from_portal ? 'Sent' : 'Accepted') : 'Declined'} by ${o.customer_decided_by}
    ${new Date(o.customer_decided_at).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' })}${
    o.customer_decline_reason ? ` (${DECLINE_REASONS[o.customer_decline_reason]})` : ''}${
    o.customer_decision_note ? html`<br><span class="muted">${o.customer_decision_note}</span>` : ''}
    </div>`;
  // A change to their order waiting for approval (Tyler 2026-12-22).
  const co = isQuote ? null : await ChangeOrders.openFor(o.order_id);
  const coBox = co ? ChangeOrders.portalBox(o, co, await ChangeOrders.linesOf(co.change_order_id),
    { canAnswer: l.can_approve, prices: l.portal_line_prices || l.portal_totals }) : '';
  const placedBox = o.placed_in_portal && !isQuote && o.status !== 'cancelled'
    ? html`<div class="notice no-print">Ordered by ${o.approved_by}${o.ordered_on ? ` on ${date(o.ordered_on)}` : ''}.</div>` : '';
  let answer = '';
  if (isQuote && o.customer_decision !== 'declined' && expired) {
    answer = html`<div class="alert">This quote expired on ${date(o.valid_until)}. Call us at ${SHOP_PHONE} and we'll update it.</div>`;
  } else if (isQuote && !hpcmOk(o)) {
    answer = html`<div class="notice no-print">We have this quote and will check it. You'll get an email when we do.
      It stays a quote until a manager or admin on your team places the order.</div>`;
  } else if (isQuote && o.customer_decision === 'approved') {
    answer = l.can_approve ? placeForm(o, req.query.need_by)
      : html`<div class="notice no-print">Checked by us. This is still a quote: nothing is ordered until a manager or admin at ${l.customer_name} places the order.</div>`;
  } else if (isQuote && !o.customer_decision) {
    if (!l.can_approve) {
      answer = html`<p class="muted">A manager or admin at ${l.customer_name} needs to answer this quote.</p>`;
    } else {
      answer = html`
      <div class="portal-answer no-print">
        <form method="post" action="/portal/orders/${o.order_id}/decision" class="card form-grid">
          <h2 class="span2">Accept this quote</h2>
          <p class="span2 muted small">Accepting doesn't order it yet. You'll place the order (and set the Need by date) next.</p>
          <label class="check span2 confirm-check"><input type="checkbox" name="checked" value="1" required>
            I checked the lengths, quantities and colors. Everything is cut exactly as listed.</label>
          <label>PO # (optional)<input name="po_number" value="${o.po_number || ''}"></label>
          <label class="span2">Note to us (optional)<textarea name="note" rows="2"></textarea></label>
          <div class="span2 actions"><button class="btn primary" name="decision" value="approved">Accept quote</button></div>
        </form>
        <details class="card"><summary>Decline or ask for changes</summary>
          <form method="post" action="/portal/orders/${o.order_id}/decision" class="form-grid">
            <label>Why<select name="reason" required><option value="">Pick one…</option>
              ${Object.entries(DECLINE_REASONS).map(([v, label]) => html`<option value="${v}">${label}</option>`)}</select></label>
            <label class="span2">What should we change? (optional)<textarea name="note" rows="2"></textarea></label>
            <div class="span2 actions"><button class="btn" name="decision" value="declined">Send</button></div>
          </form>
        </details>
      </div>`;
    }
  }
  res.send(page(l, {
    title: `${isQuote ? 'Quote' : 'Order'} ${o.order_number}`,
    body: html`
    <div class="page-head no-print">
      <h1>${isQuote ? 'Quote' : 'Order'} ${o.order_number}</h1>
      <div class="actions"><a class="btn" href="/portal">Back</a>
        ${canEdit(l, o) ? html`<a class="btn ${hpcmOk(o) ? '' : 'primary'}" href="/portal/orders/${o.order_id}/edit">Edit quote</a>` : ''}
        ${o.status !== 'quote' ? html`<a class="btn" href="/portal/orders/${o.order_id}/again">Order again</a>` : ''}
        <button class="btn" onclick="window.print()">Print or save as PDF</button></div>
    </div>
    ${req.query.error ? html`<div class="alert no-print">${req.query.error}</div>` : ''}
    ${req.query.placed ? html`<div class="notice no-print">Your order is placed. We'll start on it and let you know when it's ready.</div>` : ''}
    <div class="no-print">${steps(o)}</div>
    ${MaterialOrders.portalSection(o, await MaterialOrders.list(o.order_id))}
    ${handoffBox(o)}
    ${coBox}
    ${placedBox}
    ${decided || ''}
    ${req.query.cancelled ? html`<div class="notice no-print">The quote is cancelled. We've let the office know.</div>` : ''}
    ${canCancel(l, o) ? html`<details class="card no-print cancel-quote"><summary>Cancel or delete this quote</summary>
      <form method="post" action="/portal/orders/${o.order_id}/cancel" class="form-grid"
        onsubmit="return confirm(this.querySelector('[name=delete]:checked') ? 'Cancel this quote and delete it from your list?' : 'Cancel this quote?')">
        <label class="span2">Why? (optional)<input name="reason" maxlength="500" placeholder="e.g. job was postponed"></label>
        <label class="check span2"><input type="checkbox" name="delete" value="1"> Also delete it from my list</label>
        <div class="span2 actions"><button class="btn danger">Cancel quote</button>
          <span class="muted small">Approved orders already in the shop can't be cancelled here; call us at ${SHOP_PHONE}.</span></div>
      </form></details>` : ''}
    ${o.status === 'cancelled' ? html`<form method="post" action="/portal/orders/${o.order_id}/cancel" class="no-print"
        onsubmit="return confirm('Delete this cancelled quote from your list?')">
      <input type="hidden" name="delete" value="1"><button class="btn small">Delete from my list</button></form>` : ''}
    ${customerSheet(o, { linePrices: l.portal_line_prices, totals: l.portal_totals,
    fileUrl: (a) => `/portal/orders/${o.order_id}/files/${a.attachment_id}`, fileOk: (a) => a.from_customer })}
    ${answer}
    ${photosSection(o)}
    ${filesSection(o)}`,
    scripts: ['/attachments.js', '/vendor/pdfjs/pdf.min.js', '/line-pdfs.js'],
  }));
});

// The customer OKs or declines a change to their order (Tyler 2026-12-22).
router.post('/portal/orders/:id(\\d+)/changes/:co(\\d+)', signedIn, async (req, res) => {
  const l = req.login;
  const id = Number(req.params.id);
  const back = (error) => res.redirect(`/portal/orders/${id}${error ? `?error=${encodeURIComponent(error)}` : ''}#co`);
  if (!l.can_approve) return back('Only a manager or admin on your team can OK changes.');
  const o = await customerOrder(l, id);
  if (!o) return res.status(404).send('Not found');
  const b = req.body;
  const note = String(b.note || '').trim().slice(0, 500);
  try {
    if (b.answer === 'ok') {
      if (b.checked !== '1') return back('Tick the box to say you checked the changes.');
      await ChangeOrders.customerOk(id, Number(req.params.co), { by: `${l.full_name} (${l.email})`, method: 'portal', note, recordedBy: l.full_name });
    } else {
      await ChangeOrders.customerDeclined(id, Number(req.params.co), { by: `${l.full_name} (${l.email})`, note });
    }
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    return back(err.message);
  }
  notices.changeOrderAnswered(Number(req.params.co));
  back();
});

router.post('/portal/orders/:id(\\d+)/decision', signedIn, async (req, res) => {
  const l = req.login;
  const id = Number(req.params.id);
  const back = (error) => res.redirect(`/portal/orders/${id}${error ? `?error=${encodeURIComponent(error)}` : ''}`);
  if (!l.can_approve) return back('Only a manager or admin on your team can accept or decline quotes.');
  const b = req.body;
  const decision = b.decision === 'approved' ? 'approved' : b.decision === 'declined' ? 'declined' : null;
  if (!decision) return back('Pick approve or decline.');
  if (decision === 'approved' && b.checked !== '1') return back('Tick the box to say you checked the lengths, quantities and colors.');
  const reason = decision === 'declined' ? (DECLINE_REASONS[b.reason] ? b.reason : null) : null;
  if (decision === 'declined' && !reason) return back('Pick why you\'re declining.');
  const note = String(b.note || '').trim().slice(0, 2000) || null;
  const po = String(b.po_number || '').trim().slice(0, 100) || null;
  const { rowCount } = await query(`
    UPDATE orders o SET customer_decision = $3, customer_decided_at = now(), customer_decided_by = $4,
           customer_decision_note = $5, customer_decline_reason = $6,
           po_number = CASE WHEN $3 = 'approved' THEN COALESCE($7, po_number) ELSE po_number END
    WHERE o.order_id = $2 AND ${visible(l)} AND o.status = 'quote' AND o.customer_decision IS NULL
      AND (NOT o.from_portal OR o.hpcm_confirmed_at IS NOT NULL)
      AND COALESCE(o.quote_expires_on, (o.created_at AT TIME ZONE 'America/Denver')::date + 30) >= (now() AT TIME ZONE 'America/Denver')::date`,
  [l.customer_id, id, decision, `${l.full_name} (${l.email})`, note, reason, po]);
  if (!rowCount) return back('This quote can\'t be answered anymore. Call us if something needs to change.');
  notices.quoteAnswered(id);
  back();
});

// ---- placing the order (Tyler 2026-11-12) ---------------------------------------------
// A quote confirmed by both the customer and HPCM is complete but not ordered. A manager
// or admin places the order, and sets the Need by date then.
function placeForm(o, needBy) {
  const base = `Please allow at least ${Waiting.RUSH_DAYS} business days. Orders placed less than ${Waiting.RUSH_DAYS} business days before the Need by date can't be guaranteed without our approval; call ${SHOP_PHONE} for a rush.`;
  return html`
  <form method="post" action="/portal/orders/${o.order_id}/place" class="card form-grid portal-answer no-print" id="place-order">
    <h2 class="span2">Place the order</h2>
    <p class="span2"><strong>This is still a quote.</strong> We checked it, so it's fine to use for your own estimate. Place the order only when your job is ready to go ahead: placing it tells our shop to buy the metal and make it${o.customer_decided_by ? html` <span class="muted small">(accepted by ${o.customer_decided_by})</span>` : ''}.</p>
    <label>Need it by *<input type="date" name="need_by" min="${today()}" value="${needBy || o.need_by || ''}" required></label>
    <label>PO # (optional)<input name="po_number" value="${o.po_number || ''}"></label>
    <p class="span2 small need-by-note" data-base="${base}" data-days="${Waiting.RUSH_DAYS}">${base}</p>
    <label class="check span2 confirm-check"><input type="checkbox" name="checked" value="1" required>
      I checked the lengths, quantities and colors. Everything is cut exactly as listed.</label>
    <label class="span2">Note to us (optional)<textarea name="note" rows="2"></textarea></label>
    <div class="span2 actions"><button class="btn primary">Place order</button></div>
    <script>(() => {
      const f = document.getElementById('place-order'), note = f.querySelector('.need-by-note');
      const sync = () => {
        const v = f.need_by.value; let n = Infinity;
        if (v) { const d = new Date(); d.setHours(12, 0, 0, 0); const end = new Date(v + 'T12:00:00'); n = 0;
          while (d < end) { d.setDate(d.getDate() + 1); if (d.getDay() !== 0 && d.getDay() !== 6) n += 1; } }
        const rush = n < Number(note.dataset.days);
        note.classList.toggle('rush', rush);
        note.textContent = (rush ? "\u26a0 That's " + n + " business day" + (n === 1 ? "" : "s") + " away. " : "") + note.dataset.base;
      };
      f.need_by.addEventListener('change', sync); sync();
    })();</script>
  </form>`;
}

router.post('/portal/orders/:id(\\d+)/place', signedIn, async (req, res) => {
  const l = req.login;
  const id = Number(req.params.id);
  const b = req.body;
  const needBy = /^\d{4}-\d{2}-\d{2}$/.test(b.need_by || '') ? b.need_by : null;
  const back = (error) => res.redirect(`/portal/orders/${id}?${error ? `error=${encodeURIComponent(error)}${needBy ? `&need_by=${needBy}` : ''}` : 'placed=1'}#place-order`);
  if (!l.can_approve) return back('Only a manager or admin on your team can place orders.');
  if (!needBy || needBy < today()) return back('Pick the date you need it by.');
  if (b.checked !== '1') return back('Tick the box to say you checked the lengths, quantities and colors.');
  const o = await customerOrder(l, id);
  if (!o) return res.status(404).send('Not found');
  if (o.status !== 'quote' || expiredQuote(o) || !hpcmOk(o) || o.customer_decision !== 'approved') {
    return back('This quote isn\'t ready to order. Check where it is above, or call us.');
  }
  const noRib = [...new Set(o.sections.flatMap((sec) => sec.items).filter((i) => i.has_rib && !i.rib).map((i) => i.product_name))];
  if (noRib.length) {
    return back(`Pick Flat, Bead rib or Striations on ${noRib.join(', ')}. ${canEdit(l, o) ? 'Edit the quote to add it (it comes back to us to check), or call' : 'Call'} us at ${SHOP_PHONE}.`);
  }
  const noPitch = [...new Set(o.sections.flatMap((sec) => sec.items).filter((i) => i.needs_pitch > 0 && !i.pitch).map((i) => i.product_name))];
  if (noPitch.length) {
    return back(`The roof pitch is missing on ${noPitch.join(', ')}. ${canEdit(l, o) ? 'Edit the quote to add it (it comes back to us to check), or call' : 'Call'} us at ${SHOP_PHONE}.`);
  }
  // Made-to-fit items (chimney caps) need their size and a drawing on the line (Tyler 2026-11-19).
  const noDims = [...new Set(o.sections.flatMap((sec) => sec.items).filter((i) => i.needs_dims && (!i.dims || !i.has_drawing)).map((i) => i.product_name))];
  const noDrawing = [...new Set(o.sections.flatMap((sec) => sec.items).filter((i) => i.needs_drawing && !i.has_drawing).map((i) => i.product_name))];
  if (noDrawing.length) {
    return back(`${noDrawing.join(', ')} needs a drawing uploaded to its line. ${canEdit(l, o) ? 'Edit the quote to add it (it comes back to us to check), or call' : 'Call'} us at ${SHOP_PHONE}.`);
  }
  if (noDims.length) {
    return back(`${noDims.join(', ')} needs its size (top and side height) and a drawing uploaded to its line. ${canEdit(l, o) ? 'Edit the quote to add them (it comes back to us to check), or call' : 'Call'} us at ${SHOP_PHONE}.`);
  }
  const who = `${l.full_name} (${l.email})`;
  const note = String(b.note || '').trim().slice(0, 2000) || null;
  const po = String(b.po_number || '').trim().slice(0, 100) || null;
  const Controls = require('../controls');
  await Controls.freshen(id);
  let placed = false;
  try {
    await tx(async (db) => {
      // Credit hold, credit limit and margin (Tyler 2026-12-22), with the customer locked.
      await Controls.gate(db, id, 'order');
      const { rowCount } = await db.query(`
        UPDATE orders o SET status = 'confirmed', need_by = $3, ordered_on = (now() AT TIME ZONE 'America/Denver')::date,
               approved_by = $4, updated_by = $4, placed_in_portal = true, staff_seen_at = NULL,
               po_number = COALESCE($5, po_number), customer_decision_note = COALESCE($6, customer_decision_note)
        WHERE o.order_id = $2 AND ${visible(l)} AND o.status = 'quote' AND o.customer_decision = 'approved'`,
      [l.customer_id, id, needBy, who, po, note]);
      if (!rowCount) return;
      // Rev 1: the frozen copy of what they ordered (Tyler 2026-12-22).
      await Revisions.approvalRevision(db, id, who);
      await require('../reservations').sync(db, id, who, 'Reserved when ordered');
      await require('../work-orders').sync(db, id, who);
      placed = true;
    });
  } catch (err) {
    if (!(err instanceof Controls.ControlsError)) throw err;
    // The office sees it on Waiting on you, with what needs looking at; the customer isn't told the details.
    await query(`UPDATE orders SET staff_seen_at = NULL, internal_notes = concat_ws(E'\n', internal_notes, $2::text) WHERE order_id = $1`,
      [id, `${new Date().toLocaleDateString('en-US', { timeZone: 'America/Denver' })}: ${who} tried to place this order, held for review: ${err.message}`]);
    return back(`We need to look at this order before it goes ahead. We've let our office know; call us at ${SHOP_PHONE} if you need it sooner.`);
  }
  if (!placed) return back('This quote changed while you were looking at it. Check it and try again.');
  notices.orderPlaced(id);
  back();
});

router.get('/portal/delivery-charge', signedIn, async (req, res) => res.json(await require('../delivery').quote(String(req.query.address || ''))));

// ---- cancelling a quote (Tyler 2026-11-12) --------------------------------------------
// Whoever wrote the quote, or a login that can approve quotes, can cancel it while it's still
// a quote. It stays in the CRM as Cancelled; "Delete" also takes it off their list.
// Orders already confirmed for the shop can't be cancelled here: they call.
const canCancel = (l, o) => o.status === 'quote' && (l.can_approve || o.customer_login_id === l.login_id);

router.post('/portal/orders/:id(\\d+)/cancel', signedIn, async (req, res) => {
  const l = req.login;
  const o = await customerOrder(l, req.params.id);
  if (!o) return res.status(404).send('Not found');
  const del = req.body.delete === '1';
  const back = (q) => res.redirect(`/portal/orders/${o.order_id}${q ? `?${q}` : ''}`);
  if (o.status === 'cancelled' && del) {
    // Already cancelled: just take it off their list.
    await query('UPDATE orders SET portal_hidden = true WHERE order_id = $1', [o.order_id]);
    return res.redirect('/portal?deleted=1');
  }
  if (!canCancel(l, o)) return back(`error=${encodeURIComponent(`This can't be cancelled here anymore. Call us at ${SHOP_PHONE}.`)}`);
  const reason = String(req.body.reason || '').trim().slice(0, 500) || null;
  const who = `${l.full_name} (customer)`;
  const { rowCount } = await query(`UPDATE orders SET status = 'cancelled', updated_by = $2, portal_hidden = $3,
      customer_decision_note = COALESCE($4, customer_decision_note)
    WHERE order_id = $1 AND status = 'quote'`, [o.order_id, who, del, reason ? `Cancelled: ${reason}` : null]);
  if (!rowCount) return back(`error=${encodeURIComponent('This quote changed while you were looking at it. Check it and try again.')}`);
  notices.quoteCancelled(o.order_id, `${l.full_name} (${l.email})`, reason);
  return del ? res.redirect('/portal?deleted=1') : back('cancelled=1');
});

// ---- team: a customer's Admin manages its own logins (Tyler 2026-11-12) ---------------
const adminOnly = (req, res, next) => (req.login.role === 'admin' ? next() : res.redirect('/portal'));
const teamBack = (res, q) => res.redirect(`/portal/team${q ? `?${q}` : ''}`);
const roleSelect = (name, value, extra = '') => html`<select name="${name}" ${extra}>${Object.entries(ROLE_LABEL).map(([v, label]) =>
  html`<option value="${v}" ${v === value ? 'selected' : ''}>${label}</option>`)}</select>`;

// A fresh set-password link for one of this customer's logins, emailed when email is set up.
// Returns the link when it couldn't be emailed, so the admin can send it themselves.
async function sendLink(req, l, loginId) {
  const token = crypto.randomBytes(24).toString('base64url');
  const { rows: [t] } = await query(`UPDATE customer_logins SET invite_token = $3, invite_expires_at = now() + make_interval(days => $4)
    WHERE login_id = $2 AND customer_id = $1 AND active RETURNING full_name, email, password_hash`, [l.customer_id, loginId, token, INVITE_DAYS]);
  if (!t) return { error: 'That login is turned off. Turn it on first.' };
  const url = `${req.protocol}://${req.get('host')}/portal/set-password/${token}`;
  const sent = mail.configured() && await notices.passwordLink(t, url, { reset: Boolean(t.password_hash) }).catch(() => false);
  return sent ? { emailed: t.email } : { url, email: t.email };
}

router.get('/portal/team', signedIn, adminOnly, async (req, res) => {
  const l = req.login;
  const { rows: team } = await query(`SELECT login_id, full_name, email, role, active, last_login_at, password_hash IS NOT NULL AS has_password
    FROM customer_logins WHERE customer_id = $1 ORDER BY active DESC, CASE role WHEN 'admin' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, full_name`, [l.customer_id]);
  res.send(page(l, {
    title: 'Team',
    body: html`
    <h1>Team</h1>
    <p class="muted">Who at ${l.customer_name} can sign in, and what each can do.</p>
    <ul class="muted small">${Object.entries(ROLE_LABEL).map(([v, label]) => html`<li><strong>${label}:</strong> ${ROLE_HELP[v]}.</li>`)}</ul>
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    ${req.query.saved ? html`<div class="notice">Saved.</div>` : ''}
    ${req.query.emailed ? html`<div class="notice">Emailed a sign-in link to ${req.query.emailed}.</div>` : ''}
    ${req.query.link ? html`<div class="notice">We couldn't email it, so send this link to ${req.query.to || 'them'} yourself (it works for ${INVITE_DAYS} days):
      <input readonly value="${req.query.link}" onclick="this.select()" style="width:100%"></div>` : ''}
    <table class="list team">
      <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Last signed in</th><th></th></tr></thead>
      <tbody>${team.map((t) => {
    const me = t.login_id === l.login_id;
    return html`<tr class="${t.active ? '' : 'muted'}">
        <td>${t.full_name}${me ? ' (you)' : ''}${t.active ? '' : ' (turned off)'}${t.has_password ? '' : html` <span class="muted small">· hasn't set a password yet</span>`}</td>
        <td>${t.email}</td>
        <td>${me ? ROLE_LABEL[t.role] : html`<form method="post" action="/portal/team/${t.login_id}/role" class="inline" onchange="this.submit()">
          ${roleSelect('role', t.role, `aria-label="${t.full_name}'s role"`)}<noscript><button class="btn small">Save</button></noscript></form>`}</td>
        <td>${t.last_login_at ? date(t.last_login_at) : ''}</td>
        <td class="num">${me ? '' : html`
          ${t.active ? html`<form method="post" action="/portal/team/${t.login_id}/link" class="inline">
            <button class="btn small">${t.has_password ? 'Send password reset' : 'Send invite again'}</button></form>` : ''}
          <form method="post" action="/portal/team/${t.login_id}/active" class="inline"
            ${t.active ? html`onsubmit="return confirm('Turn off this login? They won\'t be able to sign in.')"` : ''}>
            <input type="hidden" name="active" value="${t.active ? '0' : '1'}">
            <button class="btn small">${t.active ? 'Turn off' : 'Turn on'}</button></form>`}</td></tr>`;
  })}</tbody></table>
    <h2>Add someone</h2>
    <form method="post" action="/portal/team" class="card form-grid" style="max-width:640px">
      <label>Name<input name="full_name" required autocomplete="off"></label>
      <label>Email<input name="email" type="email" required autocomplete="off"></label>
      <label class="span2">Role${roleSelect('role', 'sales')}</label>
      <div class="span2 actions"><button class="btn primary">Add and send invite</button>
        <span class="muted small">They get an email with a link to set their own password.</span></div>
    </form>`,
  }));
});

router.post('/portal/team', signedIn, adminOnly, async (req, res) => {
  const l = req.login;
  const name = String(req.body.full_name || '').trim().slice(0, 200);
  const email = String(req.body.email || '').trim().toLowerCase();
  const role = ROLE_LABEL[req.body.role] ? req.body.role : 'sales';
  if (!name || !isEmail(email)) return teamBack(res, `error=${encodeURIComponent('Enter a name and an email address.')}`);
  let added;
  try {
    // A new Sales login's Ready emails go to the customer's Ready person, when one is picked.
    ({ rows: [added] } = await query(`INSERT INTO customer_logins (customer_id, full_name, email, role, created_by, ready_emails)
      VALUES ($1, $2, $3, $4, $5,
        NOT ($4 = 'sales' AND EXISTS (SELECT 1 FROM customers WHERE customer_id = $1 AND ready_login_id IS NOT NULL)))
      RETURNING login_id`, [l.customer_id, name, email, role, `${l.full_name} (customer)`]));
  } catch (err) {
    if (err.code === '23505') return teamBack(res, `error=${encodeURIComponent('That email already has a login. Call us if it should move to your team.')}`);
    throw err;
  }
  const r = await sendLink(req, l, added.login_id);
  teamBack(res, r.emailed ? `emailed=${encodeURIComponent(r.emailed)}` : `link=${encodeURIComponent(r.url)}&to=${encodeURIComponent(email)}`);
});

router.post('/portal/team/:lid(\\d+)/role', signedIn, adminOnly, async (req, res) => {
  const l = req.login;
  const role = ROLE_LABEL[req.body.role] ? req.body.role : null;
  if (!role) return teamBack(res, `error=${encodeURIComponent('Pick a role.')}`);
  // Your own role is left alone, so there's always an Admin.
  if (Number(req.params.lid) === l.login_id) return teamBack(res, `error=${encodeURIComponent('You can\'t change your own role. Ask another Admin, or call us.')}`);
  await query('UPDATE customer_logins SET role = $3 WHERE login_id = $2 AND customer_id = $1', [l.customer_id, req.params.lid, role]);
  teamBack(res, 'saved=1');
});

router.post('/portal/team/:lid(\\d+)/active', signedIn, adminOnly, async (req, res) => {
  const l = req.login;
  if (Number(req.params.lid) === l.login_id) return teamBack(res, `error=${encodeURIComponent('You can\'t turn off your own login.')}`);
  const active = req.body.active === '1';
  await query('UPDATE customer_logins SET active = $3 WHERE login_id = $2 AND customer_id = $1', [l.customer_id, req.params.lid, active]);
  if (!active) {
    await query(`DELETE FROM customer_sessions s USING customer_logins x
      WHERE s.login_id = x.login_id AND x.login_id = $2 AND x.customer_id = $1`, [l.customer_id, req.params.lid]);
  }
  teamBack(res, 'saved=1');
});

router.post('/portal/team/:lid(\\d+)/link', signedIn, adminOnly, async (req, res) => {
  const r = await sendLink(req, req.login, Number(req.params.lid));
  if (r.error) return teamBack(res, `error=${encodeURIComponent(r.error)}`);
  teamBack(res, r.emailed ? `emailed=${encodeURIComponent(r.emailed)}` : `link=${encodeURIComponent(r.url)}&to=${encodeURIComponent(r.email)}`);
});

// ---- my account ---------------------------------------------------------------------
router.get('/portal/account', signedIn, async (req, res) => {
  const l = req.login;
  res.send(page(l, {
    title: 'My account',
    body: html`
    <h1>My account</h1>
    ${req.query.saved ? html`<div class="notice">Saved.</div>` : ''}
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    <form method="post" action="/portal/account" class="card form-grid" style="max-width:560px">
      <label class="span2">Your name<input name="full_name" value="${l.full_name}" required autocomplete="name"></label>
      <label>Email (you sign in with this)<input name="email" type="email" value="${l.email}" required autocomplete="username"></label>
      <label>Phone<input name="phone" type="tel" value="${l.phone || ''}" autocomplete="tel"></label>
      <label class="span2">New password <span class="muted small">(leave blank to keep it)</span>
        <input name="password" type="password" autocomplete="new-password"></label>
      <label class="span2">Current password <span class="muted small">(needed to save changes)</span>
        <input name="current" type="password" required autocomplete="current-password"></label>
      <div class="span2 actions"><button class="btn primary">Save</button></div>
    </form>
    <p class="muted small">Need help with your login? Call us at ${SHOP_PHONE}.</p>`,
  }));
});

router.post('/portal/account', signedIn, async (req, res) => {
  const l = req.login;
  const b = req.body;
  const back = (error) => res.redirect(`/portal/account?${error ? `error=${encodeURIComponent(error)}` : 'saved=1'}`);
  const { rows: [cur] } = await query('SELECT password_hash FROM customer_logins WHERE login_id = $1', [l.login_id]);
  if (!(await checkPassword(b.current, cur.password_hash))) return back('Your current password isn\'t right.');
  const name = String(b.full_name || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  if (!name || !isEmail(email)) return back('Enter your name and email address.');
  if (b.password) {
    const problem = passwordProblem(b.password);
    if (problem) return back(problem);
  }
  try {
    await query(`UPDATE customer_logins SET full_name = $2, email = $3, phone = $4,
      password_hash = COALESCE($5, password_hash) WHERE login_id = $1`,
    [l.login_id, name, email, String(b.phone || '').trim() || null, b.password ? await hashPassword(b.password) : null]);
  } catch (err) {
    if (err.code === '23505') return back('Another login already uses that email.');
    throw err;
  }
  if (b.password) {
    await query('DELETE FROM customer_sessions WHERE login_id = $1 AND session_id <> $2', [l.login_id, cookieValue(req)]);
  }
  back();
});

// ---- quotes the customer writes ------------------------------------------------------
// A quote written in the portal can be changed until it's ordered (by whoever wrote it, or a
// manager or admin). A change sends it back to us to confirm again (Tyler 2026-11-12).
const canEdit = (l, o) => o.from_portal && o.status === 'quote' && !expiredQuote(o)
  && (l.sees_all || o.customer_login_id === l.login_id);

// Products a customer can pick: anything with a list price (not services or "pricing varies").
async function portalCatalog(l) {
  const catalog = await loadCatalog();
  catalog.products = catalog.products.filter((p) => p.price !== null && p.category !== 'service');
  if (!l.portal_line_prices) {
    for (const p of catalog.products) p.price = 0;
    for (const r of catalog.screw_rules) r.price = 0;
  }
  // Their own customer only, without the list of its logins.
  catalog.customers = catalog.customers.filter((c) => c.id === l.customer_id).map(({ logins, ...c }) => c);
  return catalog;
}

function formPage(l, { title, order, catalog, action }) {
  return page(l, {
    title,
    body: html`
    <h1>${title}</h1>
    ${order.order_id && hpcmOk(order) ? html`<div class="notice">We already checked this quote. If you change it and Save, it comes back to us to check again before it can be ordered.</div>` : ''}
    <div id="order-form" class="order-form"><p class="muted">Loading…</p></div>
    <script>window.ORDER_FORM = ${jsonForScript({
    order, ...catalog, portal: { prices: l.portal_line_prices, totals: l.portal_totals, action } })};</script>`,
    scripts: ['/combo.js', '/screws.js', '/trim-price.js', '/order-form.js', '/vendor/pdfjs/pdf.min.js', '/line-pdfs.js'],
  });
}

const blankQuote = (l, catalog) => {
  const c = catalog.customers[0] || {};
  return {
    order_id: null, customer_id: l.customer_id, fulfillment: c.default_fulfillment || 'pickup',
    tax_rate: catalog.default_tax_rate, tax_exempt: Boolean(c.tax_exempt), auto_screws: true, framing: 'wood', closures: 'standard',
    contact_phone: l.phone || c.phone || null, contact_email: l.email,
    sections: [{ area: 'roof', items: [] }, { area: 'wall', items: [] }, { area: 'trim', items: [] }],
  };
};

router.get('/portal/quotes/new', signedIn, async (req, res) => {
  const catalog = await portalCatalog(req.login);
  res.send(formPage(req.login, { title: 'New quote', order: blankQuote(req.login, catalog), catalog, action: '/portal/quotes' }));
});

// "Order again": a new quote with the same lines at today's prices.
router.get('/portal/orders/:id(\\d+)/again', signedIn, async (req, res) => {
  const l = req.login;
  const o = await customerOrder(l, req.params.id);
  if (!o) return res.redirect('/portal');
  const catalog = await portalCatalog(l);
  const known = new Set(catalog.products.map((p) => p.id));
  const order = {
    ...blankQuote(l, catalog), job_name: o.job_name, job_address_text: o.job_address_text, fulfillment: o.fulfillment,
    auto_screws: o.auto_screws, framing: o.framing, screw_length: o.screw_length, trim_screws_for: o.trim_screws_for,
    closures: o.closures === 'none' ? 'standard' : o.closures,
    sections: o.sections.filter((sec) => !sec.is_auto).map((sec) => ({
      area: sec.area, label: sec.label,
      items: sec.items.filter((i) => known.has(i.product_id)).map((i) => ({
        product_id: i.product_id, color_id: i.color_id, pieces: i.pieces, length_in: i.length_in, width_in: i.width_in,
        description: i.description, screw_option: i.screw_option, unit_price: '',
      })),
    })),
  };
  // Prices fill in from the price list as the form loads each line.
  for (const sec of order.sections) {
    for (const i of sec.items) {
      const p = catalog.products.find((x) => x.id === i.product_id);
      const c = catalog.colors.find((x) => x.id === i.color_id);
      const cust = catalog.customers[0];
      const pct = cust ? CustomerTypes.pctFor({ base: Number(cust.premium) || 0, agreements: cust.agreements || [] }, p || {}) : 0;
      i.unit_price = CustomerTypes.withPremium(TrimPrice.piecePrice(p, i.width_in, c ? c.upcharge : 0), pct).toFixed(2);
    }
  }
  res.send(formPage(l, { title: `New quote (from ${o.order_number})`, order, catalog, action: '/portal/quotes' }));
});

router.get('/portal/orders/:id(\\d+)/edit', signedIn, async (req, res) => {
  const l = req.login;
  const o = await customerOrder(l, req.params.id);
  if (!o || !canEdit(l, o)) return res.redirect(`/portal/orders/${req.params.id}`);
  o.tax_exempt = o.tax_exempt_effective;
  o.customer_note = o.internal_notes ? o.internal_notes.replace(/^Customer note: /, '') : '';
  res.send(formPage(l, { title: `Edit quote ${o.order_number}`, order: o, catalog: await portalCatalog(l), action: `/portal/orders/${o.order_id}/save` }));
});

// Saving: only the customer's own job details and lines. Prices always come from the
// price list here (a line we already priced keeps our price); charges, discounts and
// tax are ours to set.
async function savePortalQuote(l, existing, body, keys = null) {
  const { rows: prices } = await query(`
    SELECT p.product_id, p.name, p.category, p.active, cp.unit_price, p.pricing_unit AS unit, p.girth_in AS girth,
           p.flat_extra_in AS flat_extra, p.price_per_flat_in AS rate, g.gauge, pp.coil_extra_in AS coil_extra
    FROM products p LEFT JOIN v_current_prices cp USING (product_id) LEFT JOIN gauges g USING (gauge_id)
    LEFT JOIN panel_profiles pp USING (profile_id)`);
  const { rows: flats } = await query('SELECT color_id, gauge, price FROM v_flat_sheet_prices');
  const flatOf = new Map(flats.map((f) => [`${f.color_id}:${f.gauge}`, Number(f.price)]));
  const priceOf = new Map(prices.map((p) => [p.product_id, p]));
  const { rows: colors } = await query('SELECT color_id, upcharge_pct FROM v_colors');
  const upOf = new Map(colors.map((c) => [c.color_id, Number(c.upcharge_pct) || 0]));
  const pricing = await CustomerTypes.pricingFor(l.customer_id);
  const kept = new Map((existing ? existing.sections.flatMap((sec) => sec.items) : []).map((i) => [i.order_item_id, i]));
  const sections = (Array.isArray(body.sections) ? body.sections : []).map((sec) => ({
    ...sec,
    items: (Array.isArray(sec.items) ? sec.items : []).map((it) => {
      const p = priceOf.get(Number(it.product_id));
      if (p && (!p.active || p.category === 'service' || p.unit_price === null)) {
        throw new UserError(`${p.name} needs a price from us. Leave it out and put it in the notes, or call ${SHOP_PHONE}.`);
      }
      const before = kept.get(Number(it.order_item_id));
      const same = before && before.product_id === Number(it.product_id) && (before.color_id || null) === (Number(it.color_id) || null)
        // Trim priced by its width keeps our price only at the same width.
        && (!p || (p.unit !== 'each' && !(Number(p.coil_extra) > 0)) || Number(before.width_in || 0) === Number(it.width_in || 0));
      // A flat sheet's price comes from its color and gauge (finish included), not a premium.
      const flat = p && p.category === 'flat_sheet' ? flatOf.get(`${Number(it.color_id)}:${p.gauge}`) : undefined;
      const pct = p ? CustomerTypes.pctFor(pricing, p) : 0;
      const list = !p ? null : flat !== undefined ? CustomerTypes.withPremium(flat, pct)
        : CustomerTypes.withPremium(TrimPrice.piecePrice({ ...p, price: p.unit_price }, it.width_in, upOf.get(Number(it.color_id))), pct);
      return { ...it, order_item_id: before ? before.order_item_id : null, unit_price: same ? before.unit_price : list };
    }),
  }));
  const note = String(body.customer_note || '').trim().slice(0, 2000);
  const header = {
    customer_id: l.customer_id,
    // A quote a login writes is theirs; one being edited keeps whose it was.
    customer_login_id: existing ? existing.customer_login_id : l.login_id,
    job_name: body.job_name, po_number: body.po_number, job_address_text: body.job_address_text,
    // Their sales rep: as typed, else whoever wrote the quote (Tyler 2026-11-20).
    sales_rep: String(body.sales_rep || '').trim() || (existing && existing.sales_rep) || l.full_name,
    contact_phone: body.contact_phone, contact_email: body.contact_email, fulfillment: body.fulfillment,
    // The Need by date is set when the order is placed (Tyler 2026-11-12).
    need_by: existing ? existing.need_by : null,
    auto_screws: body.auto_screws, framing: body.framing, screw_length: body.screw_length, trim_screws_for: body.trim_screws_for,
    closures: body.closures, accessories_checked: body.accessories_checked,
    // Changed closure counts are ours to set.
    closure_qty: existing ? existing.closure_qty : null,
    // Ours, kept as they are.
    delivery_charge: existing ? existing.delivery_charge : 0,
    setup_charge: existing ? existing.setup_charge : null,
    discount_amount: existing ? existing.discount_amount : 0,
    discount_pct: existing ? existing.discount_pct : null,
    deposit_amount: existing ? existing.deposit_amount : 0,
    tax_rate: existing ? existing.tax_rate : (await query("SELECT value FROM app_settings WHERE key = 'sales_tax_rate'")).rows[0]?.value || 0,
    tax_exempt: existing ? existing.tax_exempt : null,
    customer_memo: existing ? existing.customer_memo : null,
    internal_notes: note ? `Customer note: ${note}` : null,
    sections,
  };
  const id = await saveOrder(existing ? existing.order_id : null, header, {
    who: `${l.full_name} (customer)`, keys, autoDelivery: true,
    // Sent (again) to HPCM to confirm.
    extra: { from_portal: true, staff_seen_at: null, hpcm_confirmed_at: null, hpcm_confirmed_by: null },
  });
  // Sending it is the customer's yes; we confirm it next.
  await query(`UPDATE orders SET customer_decision = 'approved', customer_decided_at = now(), customer_decided_by = $2,
      customer_decline_reason = NULL WHERE order_id = $1`, [id, `${l.full_name} (${l.email})`]);
  return id;
}

const saveRoute = (getExisting) => [signedIn, express.json({ limit: '1mb' }), async (req, res) => {
  const l = req.login;
  try {
    const existing = await getExisting(req);
    if (existing === false) return res.status(400).json({ ok: false, error: 'This quote can\'t be changed anymore. Call us if something needs to change.' });
    const keys = {};
    const id = await savePortalQuote(l, existing, req.body || {}, keys);
    notices.quoteCreated(id, { changed: Boolean(existing) });
    res.json({ ok: true, redirect: `/portal/orders/${id}`, order_id: id, keys });
  } catch (err) {
    const msg = dbMessage(err);
    if (!msg) throw err;
    res.status(400).json({ ok: false, error: msg });
  }
}];
router.post('/portal/quotes', ...saveRoute(async () => null));
router.post('/portal/orders/:id(\\d+)/save', ...saveRoute(async (req) => {
  const o = await customerOrder(req.login, req.params.id);
  return o && canEdit(req.login, o) ? o : false;
}));

// ---- length check photos: a tape measure on each line, taken before it's ready ----------
function photosSection(o) {
  if (!o.photos.length) return '';
  const lines = o.sections.flatMap((sec) => sec.items).filter((i) => i.photos.length);
  const packed = o.photos.filter((a) => !a.order_item_id);
  return html`
  <section id="photos" class="photos">
    <h2>Photos of your order</h2>
    <p class="muted small">We photograph each line with a tape measure before it's ready, so you can see the lengths match.</p>
    <table class="list photo-lines">
      <thead><tr><th>Pieces</th><th>Photos</th></tr></thead>
      <tbody>${lines.map((i) => html`<tr>
        <td>${num(i.pieces)}${i.length_display ? html` × <strong>${i.length_display}</strong>` : ''} ${i.product_name}${
          i.customer_color ? html`<div class="muted small">${i.customer_color}</div>` : ''}</td>
        <td>${proof.photoCell({ orderId: o.order_id, lineId: i.order_item_id, photos: i.photos, canAdd: false, base: `/portal/orders/${o.order_id}/files` })}</td>
      </tr>`)}
      ${packed.length ? html`<tr><td><strong>Packed &amp; loaded</strong></td>
        <td>${proof.photoCell({ orderId: o.order_id, lineId: 'pack', photos: packed, canAdd: false, base: `/portal/orders/${o.order_id}/files` })}</td></tr>` : ''}</tbody>
    </table>
  </section>`;
}

// ---- drawings the customer adds, and the photos we take (part 3) ------------------------
const OPEN_FOR_FILES = ['quote', 'confirmed', 'in_production'];
function filesSection(o) {
  const mine = [...o.attachments, ...(o.pending_files || [])].filter((a) => a.from_customer);
  const canAdd = OPEN_FOR_FILES.includes(o.status);
  if (!mine.length && !canAdd) return '';
  const items = o.sections.flatMap((sec) => sec.items).filter((i) => !i.is_auto);
  return html`
  <section id="drawings" class="drawings no-print">
    <h2>Your drawings &amp; files</h2>
    ${mine.length ? '' : html`<p class="muted">Add a drawing for custom trim or anything else we should see: a PDF, or a photo of a sketch.</p>`}
    ${mine.map((a) => {
    const url = `/portal/orders/${o.order_id}/files/${a.attachment_id}`;
    return html`<div class="drawing" id="drawing-${a.attachment_id}">
      <div class="drawing-head"><strong>${a.order_item_id ? `Line ${a.line_no}: ${a.product_name}` : 'Whole order'}</strong>
        ${a.pending ? html`<span class="badge badge-quote">Sent after ordering: we'll add it to your order with a change</span>` : ''}
        <span class="muted small">${a.filename} · ${fileSize(a.byte_size)}</span>${a.note ? html`<span>${a.note}</span>` : ''}
        <span class="actions"><a class="btn small" href="${url}" target="_blank" rel="noopener">Open</a></span></div>
      ${isImage(a) ? html`<a href="${url}" target="_blank" rel="noopener"><img src="${url}" alt="${a.filename}"></a>` : ''}</div>`;
  })}
    ${canAdd ? html`<form class="card attach-form" data-action="/portal/orders/${o.order_id}/files">
      <label>File (PDF, PNG or JPG)<input type="file" name="file" accept="application/pdf,image/png,image/jpeg,image/gif,image/webp" required></label>
      <label>For<select name="line"><option value="">Whole order</option>
        ${items.map((i) => html`<option value="${i.order_item_id}">Line ${i.line_no}: ${num(i.pieces)} × ${i.length_display || 'each'} ${i.product_name}</option>`)}
      </select></label>
      <label>Note<input name="note" placeholder="optional"></label>
      <button class="btn primary">Add file</button><span class="attach-status muted small"></span>
    </form>` : ''}
  </section>`;
}

router.post('/portal/orders/:id(\\d+)/files', signedIn, express.raw({ type: () => true, limit: ATTACH_MAX }), async (req, res) => {
  const l = req.login;
  const o = await customerOrder(l, req.params.id);
  if (!o) return res.status(404).json({ error: 'Not found' });
  if (!OPEN_FOR_FILES.includes(o.status)) return res.status(400).json({ error: 'This order is past the point of adding drawings. Call us.' });
  const type = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ATTACH_TYPES[type]) return res.status(400).json({ error: 'Add a PDF or a picture (PNG or JPG).' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'The file is empty.' });
  let filename = 'drawing';
  try { filename = decodeURIComponent(req.get('x-filename') || '') || filename; } catch { /* keep default */ }
  const lineId = req.query.line ? Number(req.query.line) : null;
  if (lineId && !o.sections.some((sec) => sec.items.some((i) => i.order_item_id === lineId))) {
    return res.status(400).json({ error: 'That line isn\'t on this order.' });
  }
  // After it's ordered, a new file waits for the office to put it in a change order (Tyler 2026-12-22).
  const { rows: [a] } = await query(`
    INSERT INTO order_attachments (order_id, order_item_id, filename, content_type, byte_size, data, note, uploaded_by, from_customer, pending)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9) RETURNING attachment_id`,
  [o.order_id, lineId, filename.slice(0, 200), type, req.body.length, req.body, String(req.query.note || '').trim().slice(0, 500) || null, l.full_name,
    o.status !== 'quote']);
  res.json({ ok: true, attachment_id: a.attachment_id });
});

router.get('/portal/orders/:id(\\d+)/files/:aid(\\d+)', signedIn, async (req, res) => {
  const o = await customerOrder(req.login, req.params.id);
  if (!o) return res.status(404).send('Not found');
  const { rows: [a] } = await query(`SELECT filename, content_type, data FROM order_attachments
    WHERE attachment_id = $1 AND order_id = $2 AND (from_customer OR is_proof)`, [req.params.aid, o.order_id]);
  if (!a) return res.status(404).send('Not found');
  res.set({
    'Content-Type': a.content_type,
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=86400',
  });
  res.send(a.data);
});

router.use('/portal', (req, res) => res.status(404).send('Page not found'));

module.exports = router;
