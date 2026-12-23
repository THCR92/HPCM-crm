// Tiny HTML templating: html`...` escapes every interpolated value unless it
// was produced by html`` itself or wrapped in raw(). Arrays are joined.
class Safe {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}
const raw = (s) => new Safe(String(s));

const escape = (v) => String(v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const render = (v) => {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Safe) return v.s;
  if (Array.isArray(v)) return v.map(render).join('');
  return escape(v);
};

const html = (strings, ...values) =>
  new Safe(strings.reduce((out, s, i) => out + s + (i < values.length ? render(values[i]) : ''), ''));

// ---- formatting ----------------------------------------------------------
const money = (n) => (n === null || n === undefined ? '' :
  Number(n).toLocaleString('en-US', { style: 'currency', currency: 'USD' }));
const num = (n, dp = 2) => (n === null || n === undefined ? '' :
  Number(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: dp }));
const date = (d) => {
  if (!d) return '';
  const s = typeof d === 'string' ? d : d.toISOString();
  const [y, m, day] = s.slice(0, 10).split('-');
  return `${Number(m)}/${Number(day)}/${y}`;
};

const UNIT_LABEL = { sqft: 'sq ft', lf: 'LF', each: 'ea', bag: 'bag', roll: 'roll' };
const STATUS_LABEL = {
  quote: 'Quote', confirmed: 'Ordered', in_production: 'In production', ready: 'Ready',
  completed: 'Completed', invoiced: 'Invoiced', cancelled: 'Cancelled',
};
const AREA_LABEL = { roof: 'Roof', wall: 'Wall', trim: 'Trim', other: 'Other' };

const LOST_REASONS = {
  price: 'Price', competitor: 'Went with someone else', timing: 'Timing or job delayed',
  no_response: 'No response', changed_scope: 'Job changed or cancelled', other: 'Other',
};

// Print button for report and inventory pages, plus a line that only shows on paper
// saying what this is and when it was printed.
const printButton = (countSheet) => html`<button type="button" class="btn" onclick="window.print()">Print</button>${
  countSheet ? html`<a class="btn" href="${countSheet}">Count sheet</a>` : ''}`;
const printedLine = (what) => {
  const { userName } = require('./auth');
  const at = new Date().toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' });
  return html`<p class="print-only printed-line">High Plains Custom Metal · ${what} · printed ${at}${userName() ? ` by ${userName()}` : ''}</p>`;
};

// Delete button that asks the person to type DELETE (checked again on the server).
const deleteButton = (action, what) => html`<form method="post" action="${action}" class="inline"
  data-what="${what}" onsubmit="const v = prompt('This deletes ' + this.dataset.what + ' for good. Type DELETE to confirm.');
    if (v === null || v.trim() !== 'DELETE') { if (v !== null) alert('Not deleted: type DELETE in capitals.'); return false; }
    this.elements.confirm.value = 'DELETE';">
  <input type="hidden" name="confirm"><button class="btn danger">Delete</button></form>`;
const typedDelete = (body) => String((body && body.confirm) || '').trim() === 'DELETE';

// An invoiced order whose QuickBooks invoice is paid reads "Paid" (Tyler 2026-12-07); other
// statuses get a Paid tag beside them (paid at pickup while still Ready, say).
const statusBadge = (s, paidAt = null) => {
  if (paidAt && s === 'invoiced') return html`<span class="badge badge-paid">Paid</span>`;
  return html`<span class="badge badge-${s}">${STATUS_LABEL[s] || s}</span>${paidAt && s !== 'cancelled' ? html` <span class="badge badge-paid">Paid</span>` : ''}`;
};

// ---- page shell ------------------------------------------------------------
// [href, label, who sees it]
const NAV = [
  ['/orders', 'Quotes & orders'],
  ['/customers', 'Customers'],
  ['/products', 'Price list', 'prices'],
  ['/colors', 'Colors'],
  ['/board', 'Shop board'],
  ['/work-orders', 'Work orders'],
  ['/schedule', 'Schedule', 'production|schedule|status'],
  ['/purchasing', 'Purchasing', 'purchasing|receiving|purchase_approve'],
  ['/dispatch', 'Dispatch', 'dispatch|driver'],
  ['/exec', 'Executive', 'executive|bizdev'],
  ['/shop', 'Shop photos', 'production'],
  ['menu', 'Reports'],
  ['/admin', 'Admin', 'admin'],
];
// The Reports dropdown: reports and inventory.
const MENU = [
  ['/reports', 'Reports', 'reports'],
  ['/reports/profit', 'Job profit', 'costs'],
  ['/remakes', 'Remakes', 'costs|production'],
  ['/coils', 'Coils'],
  ['/flat-sheets', 'Flat sheets'],
  ['/stock', 'Finished stock'],
  ['/supplies', 'Supplies'],
  ['/tools', 'Tools'],
];

// On a phone the menu folds behind this button (Tyler 2026-11-16).
const menuButton = raw('<button type="button" class="menu-btn" aria-label="Menu" onclick="this.closest(\'.topbar\').classList.toggle(\'open\')">☰ Menu</button>');

// Returns a plain string, ready for res.send(). `bare` leaves out the menu (sign-in page).
// `app` picks what "Add to Home Screen" opens: the CRM, or the customer portal.
const layout = ({ title, active, body, scripts = [], bare = false, app = 'crm' }) => {
  const { currentUser, can, isAdmin } = require('./auth');
  const user = bare ? null : currentUser();
  const allowed = ([, , perm]) => !perm || (perm === 'admin' ? isAdmin(user) : perm.split('|').some((p) => can(p, user)));
  const shown = NAV.filter(allowed);
  const menu = MENU.filter(allowed);
  const inMenu = menu.some(([href]) => href === active);
  return String(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · HPCM</title>
<link rel="stylesheet" href="/style.css">
<link rel="icon" href="/favicon.svg">
<link rel="manifest" href="${app === 'portal' ? '/portal.webmanifest' : '/manifest.webmanifest'}">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#1d315e">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="${app === 'portal' ? 'HPCM Orders' : 'HPCM'}">
</head>
<body>
${process.env.SITE_LABEL ? html`<div class="site-label">${process.env.SITE_LABEL}: changes here don't affect the real CRM. Real site: <a href="https://www.hpcmcrm.net">hpcmcrm.net</a></div>` : ''}
${user ? html`<header class="topbar">
  <a class="brand" href="/orders"><img src="/logo.svg" alt="High Plains Custom Metal"></a>
  ${can('quotes', user) ? html`<a class="btn quote-btn" href="/orders/new">+ Quote</a>` : ''}
  ${menuButton}
  <nav>${shown.map(([href, label]) => (href === 'menu'
    ? html`<details class="nav-menu"><summary class="${inMenu ? 'active' : ''}">${can('reports', user) ? label : 'Inventory'}</summary>
      <div class="nav-drop">${menu.map(([h, l]) => html`<a href="${h}" class="${active === h ? 'active' : ''}">${l}</a>`)}</div></details>`
    : html`<a href="${href === '/orders' && user.waiting ? '/orders?tab=waiting' : href}" class="${active === href ? 'active' : ''}">${label}${
      href === '/orders' && user.waiting ? html` <span class="nav-badge" title="${user.waiting} customer quote${user.waiting === 1 ? '' : 's'} waiting on you">${user.waiting}</span>` : ''}</a>`))}</nav>
  <form class="scan-box" method="get" action="/scan" role="search"><input name="code" placeholder="Scan or type a code" aria-label="Scan or type a code" autocomplete="off"></form>
  <div class="who"><a href="/account" title="My account">${user.full_name}</a>
    <form method="post" action="/logout" class="inline"><button class="linkish">Sign out</button></form></div>
</header>` : ''}
<main>${body}</main>
${user ? raw(`<script>document.addEventListener('click', (e) => { document.querySelectorAll('details.nav-menu[open]')
  .forEach((d) => { if (!d.contains(e.target)) d.open = false; }); });</script>`) : ''}
${raw(`<script>if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});</script>`)}
${scripts.map((src) => html`<script src="${src}"></script>`)}
</body>
</html>`);
};

module.exports = {
  html, raw, money, num, date, layout, menuButton, statusBadge, deleteButton, typedDelete, printButton, printedLine,
  UNIT_LABEL, STATUS_LABEL, AREA_LABEL, LOST_REASONS,
};
