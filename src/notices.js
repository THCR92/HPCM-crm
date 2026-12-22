// Emails the CRM sends on its own (see src/mail.js for how sending is set up).
const { query } = require('./db');
const { fulfillLabel, atJob } = require('./fulfillment');
const mail = require('./mail');
const { SHOP_HOURS } = require('./routes/portal-shared');

const site = () => (process.env.PUBLIC_URL || 'https://www.hpcmcrm.net').replace(/\/$/, '');

// Customer quote emails go to the shop's inbox only, not to each Admin and Manager as well
// (Tyler 2026-11-19: too many emails; was inbox + managers since 2026-11-12).
const QUOTE_INBOX = process.env.QUOTE_INBOX || 'info@highplainscustommetal.com';
// One quote saved over and over sends one email an hour, not one per Save.
const QUIET_MINUTES = 60;
const sentLately = async (orderId, kind) => (await query(`SELECT 1 FROM email_log WHERE order_id = $1 AND kind = $2 AND ok
  AND sent_at > now() - make_interval(mins => $3) LIMIT 1`, [orderId, kind, QUIET_MINUTES])).rowCount > 0;

// A customer approved or declined a quote in the portal: tell the shop's inbox.
async function quoteAnswered(orderId) {
  const { rows: [o] } = await query(`
    SELECT o.order_number, o.job_name, o.customer_decision, o.customer_decided_by, o.customer_decision_note,
           o.need_by, c.display_name FROM orders o JOIN customers c USING (customer_id) WHERE o.order_id = $1`, [orderId]);
  if (!o || !o.customer_decision) return;
  const verb = o.customer_decision === 'approved' ? 'approved' : 'declined';
  const text = [
    `${o.display_name} ${verb} quote ${o.order_number}${o.job_name ? ` (${o.job_name})` : ''} in the customer portal.`,
    `By: ${o.customer_decided_by}`,
    ...(o.customer_decision_note ? [`Their note: ${o.customer_decision_note}`] : []),
    ...(o.customer_decision === 'approved' ? ['',
      'A manager or admin at the customer places the order from the portal when they are ready (or you can confirm it yourself).'] : []),
    '', `${site()}/orders/${orderId}`,
  ].join('\n');
  await mail.send({ to: QUOTE_INBOX, subject: `Quote ${o.order_number} ${verb} by ${o.display_name}`, text, kind: `quote_${verb}`, orderId });
}

// A customer wrote a quote in the portal.

async function quoteCreated(orderId, { changed = false } = {}) {
  const { rows: [o] } = await query(`
    SELECT o.order_number, o.job_name, o.created_by, o.updated_by, o.internal_notes, c.display_name
    FROM orders o JOIN customers c USING (customer_id) WHERE o.order_id = $1`, [orderId]);
  if (!o || await sentLately(orderId, 'quote_created')) return;
  const text = [
    changed
      ? `${o.display_name} changed quote ${o.order_number}${o.job_name ? ` (${o.job_name})` : ''} in the customer portal (${o.updated_by}).`
      : `${o.display_name} sent quote ${o.order_number}${o.job_name ? ` (${o.job_name})` : ''} from the customer portal (${o.created_by}).`,
    ...(o.internal_notes ? [o.internal_notes] : []),
    '', 'It is priced from the price list. Check it, then press Confirm quote on its page (or edit it and Save).',
    '', `${site()}/orders/${orderId}`,
  ].join('\n');
  const to = QUOTE_INBOX;
  await mail.send({ to, subject: `${changed ? 'Changed' : 'New'} quote ${o.order_number} from ${o.display_name}`, text, kind: 'quote_created', orderId });
}

// HPCM confirmed a quote the customer sent from the portal: tell whoever wrote it.
async function quoteConfirmed(orderId) {
  const { rows: [o] } = await query(`
    SELECT o.order_number, o.job_name, o.po_number, o.customer_decision, l.email, l.full_name, l.role
    FROM orders o JOIN customers c USING (customer_id)
    JOIN customer_logins l ON l.login_id = o.customer_login_id AND l.active
    WHERE o.order_id = $1 AND c.portal_enabled`, [orderId]);
  if (!o) return;
  const what = `quote ${o.order_number}${o.job_name ? ` (${o.job_name})` : ''}${o.po_number ? `, PO ${o.po_number}` : ''}`;
  const text = [
    `Hello ${o.full_name.split(' ')[0]},`, '',
    o.customer_decision === 'approved'
      ? `We checked your ${what}. It's accurate to use for your estimate. It is still a quote: nothing is ordered until ${o.role === 'sales' ? 'a manager or admin on your team' : 'you or a manager on your team'} places the order in the portal.`
      : `We checked your ${what} and made some changes. Look it over and accept it in the portal.`,
    '', `${site()}/portal/orders/${orderId}`,
  ].join('\n');
  await mail.send({ to: o.email, subject: `Quote ${o.order_number} checked by High Plains Custom Metal`, text, kind: 'quote_confirmed', orderId });
}

// A manager or admin at a customer placed an order from the portal.
async function orderPlaced(orderId) {
  const { rows: [o] } = await query(`
    SELECT o.order_number, o.job_name, o.po_number, o.need_by, o.approved_by, o.customer_decision_note, c.display_name
    FROM orders o JOIN customers c USING (customer_id) WHERE o.order_id = $1`, [orderId]);
  if (!o) return;
  const text = [
    `${o.approved_by} placed order ${o.order_number}${o.job_name ? ` (${o.job_name})` : ''}${o.po_number ? `, PO ${o.po_number}` : ''} for ${o.display_name} in the customer portal.`,
    `Need by: ${o.need_by ? new Date(o.need_by).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) : 'not given'}`,
    ...(o.customer_decision_note ? [`Their note: ${o.customer_decision_note}`] : []),
    '', 'It is now Ordered (approved for the shop).', '', `${site()}/orders/${orderId}`,
  ].join('\n');
  const to = QUOTE_INBOX;
  await mail.send({ to, subject: `Order placed: ${o.order_number}${o.po_number ? `, PO ${o.po_number}` : ''} from ${o.display_name}`, text, kind: 'order_placed', orderId });
}

// A customer cancelled a quote in the portal (Tyler 2026-11-12).
async function quoteCancelled(orderId, who, reason) {
  const { rows: [o] } = await query(`
    SELECT o.order_number, o.job_name, o.po_number, c.display_name
    FROM orders o JOIN customers c USING (customer_id) WHERE o.order_id = $1`, [orderId]);
  if (!o) return;
  const text = [
    `${who} cancelled quote ${o.order_number}${o.job_name ? ` (${o.job_name})` : ''}${o.po_number ? `, PO ${o.po_number}` : ''} for ${o.display_name} in the customer portal.`,
    ...(reason ? ['', `Why: ${reason}`] : []),
    '', `${site()}/orders/${orderId}`,
  ].join('\n');
  const to = QUOTE_INBOX;
  await mail.send({ to, subject: `Quote ${o.order_number} cancelled by ${o.display_name}`, text, kind: 'quote_cancelled', orderId });
}

// An order is packed and ready: tell the customer (their portal login, or the order's email).
async function orderReady(orderId) {
  // Who gets it (Tyler 2026-11-20): the login that put the quote in (or that it's for) when
  // that login has Ready emails ticked; otherwise the customer's Ready person (Capitol
  // Roofing: Taylor), else a login that sees all their orders.
  const { rows: [o] } = await query(`
    SELECT o.order_number, o.job_name, o.po_number, o.fulfillment, o.contact_email, c.email AS customer_email,
           c.portal_enabled, c.ready_login_id, l.email AS login_email, l.full_name AS login_name
    FROM orders o JOIN customers c USING (customer_id)
    LEFT JOIN LATERAL (SELECT l.email, l.full_name FROM customer_logins l
      WHERE l.customer_id = c.customer_id AND l.active AND l.password_hash IS NOT NULL
        AND ((l.login_id = o.customer_login_id AND l.ready_emails) OR l.login_id = c.ready_login_id
          OR (c.ready_login_id IS NULL AND l.sees_all))
      ORDER BY (l.login_id = o.customer_login_id AND l.ready_emails) IS TRUE DESC,
        (l.login_id = c.ready_login_id) IS TRUE DESC, l.login_id LIMIT 1) l ON true
    WHERE o.order_id = $1`, [orderId]);
  if (!o) return;
  // That login, plus the email on the order (or the customer's). A customer with a Ready person
  // picked gets only the login's, so it doesn't reach their invoices inbox or other reps.
  const portal = o.portal_enabled && o.login_email;
  const to = [...new Set([portal ? o.login_email : null, o.ready_login_id && portal ? null : o.contact_email || o.customer_email]
    .filter(Boolean).map((e) => e.trim().toLowerCase()))];
  if (!to.length) return;
  const what = `order ${o.order_number}${o.job_name ? ` (${o.job_name})` : ''}${o.po_number ? `, PO ${o.po_number}` : ''}`;
  const text = [
    `Hello${portal ? ` ${o.login_name.split(' ')[0]}` : ''},`, '',
    atJob(o.fulfillment)
      ? `Your ${what} is ready, and we'll be in touch to set up delivery.`
      : `Your ${what} is ready for pickup at our shop, 805 E Fox Farm Rd Unit B, Cheyenne. We're open ${SHOP_HOURS}.`,
    ...(portal ? ['', `See the order and the photos of each line here: ${site()}/portal/orders/${orderId}`] : []),
  ].join('\n');
  await mail.send({ to, subject: `${o.po_number ? `PO ${o.po_number}: ` : ''}${o.order_number} is ready${atJob(o.fulfillment) ? '' : ' for pickup'}`, text, kind: 'order_ready', orderId });
}

// A link for a customer login to set its password (first invite or a reset).
async function passwordLink(login, url, { reset = false } = {}) {
  const text = reset
    ? [`Hello ${login.full_name.split(' ')[0]},`, '', 'Here is your link to set a new password for your High Plains Custom Metal customer login.',
      'It works once, for 14 days:', '', url, '', "If you didn't ask for this, you can ignore it."].join('\n')
    : [`Hello ${login.full_name.split(' ')[0]},`, '',
      'You can now see your quotes and orders with High Plains Custom Metal online, and approve quotes there.',
      'Open this link to set your password (it works for 14 days):', '', url, '',
      `After that, sign in any time at ${site()}/portal`].join('\n');
  return mail.send({ to: login.email, subject: reset ? 'Reset your High Plains Custom Metal password' : 'Your High Plains Custom Metal customer login', text, kind: reset ? 'password_reset' : 'invite' });
}

// A change to an order needs the customer's OK (Tyler 2026-12-22): tell whoever it's for in
// the portal (or the order's portal login).
async function changeOrderCreated(coId) {
  const { rows: [o] } = await query(`
    SELECT co.order_id, co.co_no, co.reason, co.needs_customer, o.order_number, o.job_name, o.po_number, l.email, l.full_name
    FROM change_orders co JOIN orders o USING (order_id) JOIN customers c USING (customer_id)
    JOIN customer_logins l ON l.login_id = o.customer_login_id AND l.active
    WHERE co.change_order_id = $1 AND c.portal_enabled AND NOT o.portal_hidden`, [coId]);
  if (!o || !o.needs_customer) return;
  const text = [
    `Hello ${o.full_name.split(' ')[0]},`, '',
    `There's a change to your order ${o.order_number}${o.job_name ? ` (${o.job_name})` : ''}${o.po_number ? `, PO ${o.po_number}` : ''}: ${o.reason}`,
    'Please look it over and OK it in the portal. Your order stays as it was until the change is approved.',
    '', `${site()}/portal/orders/${o.order_id}`,
  ].join('\n');
  await mail.send({ to: o.email, subject: `Change to order ${o.order_number}: needs your OK`, text, kind: 'change_order', orderId: o.order_id });
}

// The customer OK'd or declined a change in the portal: tell the shop's inbox.
async function changeOrderAnswered(coId) {
  const { rows: [o] } = await query(`
    SELECT co.order_id, co.co_no, co.customer_ok_by, co.customer_ok_note, co.customer_declined_by, co.customer_decline_note,
           o.order_number, c.display_name
    FROM change_orders co JOIN orders o USING (order_id) JOIN customers c USING (customer_id) WHERE co.change_order_id = $1`, [coId]);
  if (!o) return;
  const ok = Boolean(o.customer_ok_by);
  const text = [
    `${o.display_name} ${ok ? "OK'd" : 'declined'} change order CO-${o.co_no} on ${o.order_number} in the customer portal.`,
    `By: ${ok ? o.customer_ok_by : o.customer_declined_by}`,
    ...((ok ? o.customer_ok_note : o.customer_decline_note) ? [`Their note: ${ok ? o.customer_ok_note : o.customer_decline_note}`] : []),
    '', ok ? 'An Admin or Manager can approve it now (once the shop has signed off, if it needs that).' : 'Withdraw it, or call them.',
    '', `${site()}/orders/${o.order_id}#change-order`,
  ].join('\n');
  await mail.send({ to: QUOTE_INBOX, subject: `Change CO-${o.co_no} on ${o.order_number} ${ok ? "OK'd" : 'declined'} by ${o.display_name}`, text, kind: 'change_order_answered', orderId: o.order_id });
}

// Fire and forget: a failed email never stops the page.
const later = (fn) => (...args) => { fn(...args).catch((err) => console.error('Notice failed:', err.message)); };

module.exports = {
  quoteAnswered: later(quoteAnswered), quoteCreated: later(quoteCreated), quoteCancelled: later(quoteCancelled), orderReady: later(orderReady),
  quoteConfirmed: later(quoteConfirmed), orderPlaced: later(orderPlaced), passwordLink,
  changeOrderCreated: later(changeOrderCreated), changeOrderAnswered: later(changeOrderAnswered),
  now: { quoteAnswered, quoteCreated, quoteCancelled, orderReady, quoteConfirmed, orderPlaced },
};
