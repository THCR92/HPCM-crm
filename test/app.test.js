// Integration tests. Run with `npm test` (scripts/test-db.js): a fresh database made for the run.
const guard = require('./guard');
const test = require('node:test');
const assert = require('node:assert');
const app = require('../src/server');
// No map lookups in tests: a fake one, 12 miles for any address with "Far" in it, else 5.
const Delivery = require('../src/delivery');
Delivery.io.getJson = async (url) => {
  if (url.includes('geocoding.geo.census.gov')) {
    return { result: { addressMatches: /Nowhere/i.test(decodeURIComponent(url)) ? [] : [{ coordinates: { x: /Far/i.test(decodeURIComponent(url)) ? -104 : -104.8, y: 41.1 }, matchedAddress: 'TEST' }] } };
  }
  if (url.includes('nominatim')) return [];
  if (url.includes('router.project-osrm.org')) return { code: 'Ok', routes: [{ distance: (/-104,/.test(url) ? 12 : 5) * 1609.344 }] };
  throw new Error('unexpected ' + url);
};
const { query, pool } = require('../src/db');

let base;
let server;
// Every page needs a sign-in: tests run as an Admin unless they pass their own cookie.
const realFetch = global.fetch;
const sessions = {};
async function signIn(role, permissions) {
  const { ROLE_DEFAULTS } = require('../src/auth');
  const { rows: [u] } = await query(`INSERT INTO users (email, full_name, role, permissions, password_hash)
    VALUES ('test-' || gen_random_uuid() || '@example.com', 'Test ' || $1, $1, $2, 'x') RETURNING user_id`,
  [role, permissions || ROLE_DEFAULTS[role]]);
  const sid = `test-${u.user_id}-${Date.now()}`;
  await query("INSERT INTO user_sessions (session_id, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [sid, u.user_id]);
  return `hpcm_session=${sid}`;
}
test.before(async () => {
  await guard.verify(query);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  sessions.admin = await signIn('admin');
  // The photo checks below expect photos to be required (Admin can turn it on; off by default).
  await query(`INSERT INTO app_settings (key, value) VALUES ('require_length_photos', '1')
    ON CONFLICT (key) DO UPDATE SET value = '1'`);
  global.fetch = (url, opts = {}) => {
    const headers = new Headers(opts.headers || {});
    if (String(url).startsWith(base) && !headers.has('cookie') && !opts.anonymous) headers.set('cookie', sessions.admin);
    return realFetch(url, { ...opts, headers });
  };
});
test.after(async () => {
  global.fetch = realFetch;
  server.close();
  await pool.end();
});

const post = (path, body) => fetch(base + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
// Length check photos for every line, so an order can be marked ready or completed.
const addPhotos = (orderId) => query(`INSERT INTO order_attachments (order_id, order_item_id, filename, content_type, byte_size, data, is_proof)
  SELECT order_id, order_item_id, 'tape.jpg', 'image/jpeg', 1, '\\x00', true FROM order_items WHERE order_id = $1`, [orderId]);
// Every bundle checked in Pack & check (completing an order needs it, finding 19).
const packAll = async (orderId) => {
  await require('../src/routes/labels').ensureBundles(orderId);
  await query("UPDATE order_bundles SET packed_at = now(), packed_by = 'test' WHERE packed_at IS NULL AND order_item_id IN (SELECT order_item_id FROM order_items WHERE order_id = $1)", [orderId]);
};
const productId = async (sku) => (await query('SELECT product_id FROM products WHERE sku = $1', [sku])).rows[0].product_id;
// Editing an order (not a quote) makes a change order (Tyler 2026-12-22). For tests about
// something else: save with a reason, sign it off and approve it, as the shop, customer and an Admin.
async function changeOrder(id, body, reason = 'Test change') {
  const out = await (await post(`/orders/${id}`, { ...body, change_reason: reason })).json();
  if (!out.ok || !out.change_order_id) return out;
  await query(`UPDATE change_orders SET production_ack_by = 'Test shop', production_ack_at = now(),
      customer_ok_by = 'Test customer', customer_ok_at = now(), customer_ok_method = 'phone' WHERE change_order_id = $1`, [out.change_order_id]);
  const res = await fetch(`${base}/orders/${id}/change-orders/${out.change_order_id}/approve`, { method: 'POST', redirect: 'manual' });
  const where = decodeURIComponent(res.headers.get('location') || '');
  return { ...out, approved: /Change approved/.test(where), where };
}

test('main pages load', async () => {
  for (const p of ['/orders', '/orders?tab=all', '/orders/new', '/customers', '/customers/new', '/products', '/colors']) {
    const res = await fetch(base + p);
    assert.strictEqual(res.status, 200, p);
  }
});

test('order totals are computed per pricing unit and lines keep their ids on edit', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const snap = await productId('PNL-SL-26');
  const pbr = await productId('PNL-PBR-26');
  const trim = await productId('TRM-CUST-26');
  const order = {
    customer_id: c.customer_id, job_name: 'Test job', delivery_charge: 50,
    sections: [
      { area: 'roof', items: [{ product_id: snap, pieces: 10, length_in: 120, width_in: 18, unit_price: 3.65 }] },
      { area: 'wall', items: [{ product_id: pbr, pieces: 4, length_in: 150, unit_price: 5.65 }] },
      { area: 'trim', items: [{ product_id: trim, pieces: 3, length_in: 126, width_in: 12, unit_price: 40.80 }] },
    ],
  };
  let res = await post('/orders', order);
  let out = await res.json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());

  const lines = async () => (await query(
    'SELECT order_item_id, billable_qty, line_total FROM order_items WHERE order_id = $1 ORDER BY line_no', [id])).rows;
  const first = await lines();
  // 10 x 10' x 18" = 150 sq ft; 4 x 12.5' = 50 LF; custom trim like other trim (Tyler 2026-11-13):
  // 3 x 10.5' = 3.15 ten-foot pieces at 12" x $3.40 = $40.80 each
  assert.deepStrictEqual(first.map((l) => l.billable_qty), [150, 50, 3.15]);
  const { rows: [t] } = await query('SELECT pre_tax_total FROM v_order_totals WHERE order_id = $1', [id]);
  // + the $200 machine setup fee for standing seam (Tyler 2026-12-01).
  assert.strictEqual(t.pre_tax_total, 547.5 + 282.5 + 128.52 + 50 + 200);

  // Edit: change the roof qty, drop the wall line.
  order.sections[0].items[0] = { ...order.sections[0].items[0], order_item_id: first[0].order_item_id, pieces: 12 };
  order.sections[1].items = [];
  order.sections[2].items[0].order_item_id = first[2].order_item_id;
  res = await post(`/orders/${id}`, order);
  out = await res.json();
  assert.ok(out.ok, out.error);
  const second = await lines();
  assert.deepStrictEqual(second.map((l) => l.order_item_id), [first[0].order_item_id, first[2].order_item_id]);
  assert.strictEqual(second[0].billable_qty, 180);
});

test('friendly errors for bad lines', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const snap = await productId('PNL-SL-26');
  const cases = [
    [{ product_id: snap, pieces: 2, unit_price: 3.65 }, /needs a length/],
    [{ product_id: snap, pieces: 2, length_in: 100, width_in: 30, unit_price: 3.65 }, /coverage must be between 12 and 24/],
    [{ product_id: await productId('TRM-GUTTER'), pieces: 2, unit_price: null }, /needs a price/],
  ];
  for (const [item, pattern] of cases) {
    const res = await post('/orders', { customer_id: c.customer_id, sections: [{ area: 'roof', items: [item] }] });
    assert.strictEqual(res.status, 400);
    assert.match((await res.json()).error, pattern);
  }
});

test('status changes: approving needs a due date and sets the order date; completing locks editing', async () => {
  const { rows: [o] } = await query(`
    INSERT INTO orders (customer_id, ordered_on) SELECT customer_id, current_date - 5 FROM customers LIMIT 1
    RETURNING order_id`);
  const setStatus = (body) => fetch(`${base}/orders/${o.order_id}/status`, {
    method: 'POST', body: new URLSearchParams(body), redirect: 'manual',
  });
  let res = await setStatus({ status: 'completed', tick_all: '1' });
  assert.match(res.headers.get('location'), /status_error=.*Need-by/);
  assert.strictEqual((await query('SELECT status FROM orders WHERE order_id = $1', [o.order_id])).rows[0].status, 'quote');
  res = await setStatus({ status: 'completed', tick_all: '1', need_by: '2030-01-15' });
  assert.strictEqual(res.status, 302);
  const { rows: [after] } = await query(`SELECT status, completed_at, need_by, ordered_on = current_date AS today
    FROM orders WHERE order_id = $1`, [o.order_id]);
  assert.strictEqual(after.status, 'completed');
  assert.strictEqual(after.need_by, '2030-01-15');
  assert.ok(after.today);
  assert.ok(after.completed_at);
  const edit = await post(`/orders/${o.order_id}`, { customer_id: 1, sections: [] });
  assert.strictEqual(edit.status, 400);
});

test('a completed or invoiced order can be corrected: one edit with a reason, then locked again', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const pbr = await productId('PNL-PBR-26');
  const order = { customer_id: c.customer_id, job_name: 'Wrong lengths',
    sections: [{ area: 'wall', items: [{ product_id: pbr, pieces: 4, length_in: 150, unit_price: 5.65 }] }] };
  const id = Number((await (await post('/orders', order)).json()).redirect.split('/').pop());
  for (const status of ['invoiced', 'completed']) {
    await query("UPDATE orders SET status = $2, need_by = current_date, completed_at = now() WHERE order_id = $1", [id, status]);
    const [line] = (await query('SELECT order_item_id FROM order_items WHERE order_id = $1', [id])).rows;
    const len = status === 'invoiced' ? 148 : 146;
    const was = order.sections[0].items[0].length_in;
    const fixed = { ...order, sections: [{ area: 'wall', items: [{ ...order.sections[0].items[0], order_item_id: line.order_item_id, length_in: len }] }] };
    // Locked until someone opens it to correct.
    assert.strictEqual((await post(`/orders/${id}`, fixed)).status, 400);
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Correct this order/);
    const noReason = await fetch(`${base}/orders/${id}/correct`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ reason: '' }) });
    assert.match(decodeURIComponent(noReason.headers.get('location')), /Say what was wrong/);
    const open = await fetch(`${base}/orders/${id}/correct`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ reason: 'Panels were 12\' 4"' }) });
    assert.match(open.headers.get('location'), new RegExp(`/orders/${id}/edit$`));
    assert.strictEqual((await fetch(`${base}/orders/${id}/edit`, { redirect: 'manual' })).status, 200);
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Being corrected/);
    // Saving makes a correction change order (Tyler 2026-12-22): the order locks again and
    // keeps its lines until an Admin or Manager approves it. Shorter panels cost less, so no customer OK.
    const out = await (await post(`/orders/${id}`, fixed)).json();
    assert.ok(out.ok, out.error);
    assert.ok(out.change_order_id);
    const { rows: [after] } = await query('SELECT status, correcting FROM orders WHERE order_id = $1', [id]);
    assert.deepStrictEqual([after.status, after.correcting], [status, false]);
    assert.strictEqual((await query('SELECT length_in FROM order_items WHERE order_id = $1', [id])).rows[0].length_in, was);
    const { rows: [co] } = await query('SELECT kind, needs_production, needs_customer, reason FROM change_orders WHERE change_order_id = $1', [out.change_order_id]);
    assert.deepStrictEqual([co.kind, co.needs_production, co.needs_customer, co.reason], ['correction', false, false, 'Panels were 12\' 4"']);
    const ok = await fetch(`${base}/orders/${id}/change-orders/${out.change_order_id}/approve`, { method: 'POST', redirect: 'manual' });
    assert.match(decodeURIComponent(ok.headers.get('location')), /Change approved/);
    assert.strictEqual((await query('SELECT length_in FROM order_items WHERE order_id = $1', [id])).rows[0].length_in, len);
    assert.strictEqual((await query('SELECT correcting FROM orders WHERE order_id = $1', [id])).rows[0].correcting, false);
    // Locked again, with a record of the correction.
    assert.strictEqual((await post(`/orders/${id}`, fixed)).status, 400);
    const { rows: [rec] } = await query('SELECT reason, total_before, total_after FROM order_corrections WHERE order_id = $1 ORDER BY correction_id DESC LIMIT 1', [id]);
    assert.strictEqual(rec.reason, 'Panels were 12\' 4"');
    assert.ok(Number(rec.total_after) < Number(rec.total_before));
    order.sections[0].items[0].length_in = len;
  }
  // Stop without changes: locked again, nothing recorded.
  await fetch(`${base}/orders/${id}/correct`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ reason: 'oops' }) });
  await fetch(`${base}/orders/${id}/correct/cancel`, { method: 'POST', redirect: 'manual' });
  assert.strictEqual((await query('SELECT correcting FROM orders WHERE order_id = $1', [id])).rows[0].correcting, false);
  assert.strictEqual((await query("SELECT count(*)::int AS n FROM order_corrections WHERE order_id = $1 AND reason = 'oops'", [id])).rows[0].n, 0);
});

test('terms and privacy pages open without signing in', async () => {
  for (const p of ['/legal/terms', '/legal/privacy']) {
    const res = await fetch(base + p, { anonymous: true, redirect: 'manual' });
    assert.strictEqual(res.status, 200, p);
  }
});

test('health check answers', async () => {
  const res = await fetch(`${base}/healthz`);
  assert.match(await res.text(), /^ok/);
});

test('colors are per supplier, and textured premiums price the line', async () => {
  const tag = Math.random().toString(36).slice(2, 8);
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  await form('/suppliers', { name: `Sup A ${tag}` });
  await form('/suppliers', { name: `Sup B ${tag}` });
  const { rows: sups } = await query('SELECT supplier_id FROM suppliers WHERE name LIKE $1 ORDER BY name', [`% ${tag}`]);
  const [a, b] = sups.map((s) => s.supplier_id);
  // Same name from two suppliers is allowed; twice from one supplier is not.
  await form('/colors', { supplier_id: a, name: 'Charcoal', finish: 'smooth', upcharge_pct: 0 });
  await form('/colors', { supplier_id: b, name: 'Charcoal', finish: 'smooth', upcharge_pct: 0 });
  const dup = await form('/colors', { supplier_id: a, name: 'Charcoal', finish: 'smooth', upcharge_pct: 0 });
  assert.match(decodeURIComponent(dup.headers.get('location')), /already on the list/);
  await form('/colors', { supplier_id: b, name: 'Crinkle Black', finish: 'textured', upcharge_pct: 12 });
  await form('/colors', { supplier_id: a, name: 'Copper', finish: 'metallic', upcharge_pct: 8 });
  const { rows } = await query(`SELECT color_id, label FROM v_colors WHERE supplier_id IN ($1, $2) ORDER BY label`, [a, b]);
  assert.deepStrictEqual(rows.map((r) => r.label),
    [`Charcoal (Sup A ${tag})`, `Charcoal (Sup B ${tag})`, `Copper (Sup A ${tag}, Metallic)`,
      `Crinkle Black (Sup B ${tag}, Textured)`]);

  // The database applies the premium when a line is priced from the price list (5.65 x 1.12).
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const { rows: [o] } = await query('INSERT INTO orders (customer_id) VALUES ($1) RETURNING order_id', [c.customer_id]);
  const { rows: [line] } = await query(`
    INSERT INTO order_items (order_id, product_id, color_id, pieces, length_in)
    SELECT $1, product_id, $2, 1, 120 FROM products WHERE sku = 'PNL-PBR-26' RETURNING unit_price`,
  [o.order_id, rows[3].color_id]);
  assert.strictEqual(line.unit_price, 6.33);
  const page = await (await fetch(`${base}/orders/new`)).text();
  assert.match(page, /Crinkle Black/);
});

test('one supplier can list the same color in several finishes; new finishes can be added', async () => {
  const tag = Math.random().toString(36).slice(2, 8);
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  await form('/suppliers', { name: `CMG ${tag}` });
  const { rows: [s] } = await query('SELECT supplier_id FROM suppliers WHERE name = $1', [`CMG ${tag}`]);
  await form('/colors', { supplier_id: s.supplier_id, name: 'Charcoal', finish: 'smooth' });
  await form('/colors', { supplier_id: s.supplier_id, name: 'Charcoal', finish: 'pvdf_heat_reflective', upcharge_pct: 10 });
  const dup = await form('/colors', { supplier_id: s.supplier_id, name: 'Charcoal', finish: 'pvdf_heat_reflective' });
  assert.match(decodeURIComponent(dup.headers.get('location')), /already on the list/);
  const { rows } = await query('SELECT label FROM v_colors WHERE supplier_id = $1 ORDER BY finish_sort', [s.supplier_id]);
  assert.deepStrictEqual(rows.map((r) => r.label),
    [`Charcoal (CMG ${tag})`, `Charcoal (CMG ${tag}, PVDF heat-reflective)`]);

  await form('/finishes', { label: `Matte ${tag}` });
  const page = await (await fetch(`${base}/colors`)).text();
  assert.match(page, new RegExp(`Matte ${tag}`));
  assert.match(page, /Premium/);
});

test('colors by gauge: chart colors are loaded, gauges are saved, suppliers can come off the lists', async () => {
  const { loadCatalog } = require('../src/routes/orders');
  // The supplier charts are loaded; Metal Wholesale is off the lists.
  const { rows: [chart] } = await query(`SELECT
      (SELECT count(*) FROM v_colors WHERE supplier_name = 'CoilSpot' AND active)::int AS coilspot,
      (SELECT array_agg(g.gauge ORDER BY g.gauge) FROM colors c JOIN suppliers s USING (supplier_id)
         JOIN color_gauges cg USING (color_id) JOIN gauges g USING (gauge_id)
         WHERE s.name ~* 'sheffield' AND c.name = 'Dark Bronze' AND c.finish = 'smooth') AS bronze,
      (SELECT count(*) FROM colors c JOIN suppliers s USING (supplier_id) WHERE s.name ~* 'metal\s*wholesale' AND c.active)::int AS mw`);
  assert.strictEqual(chart.coilspot, 35);
  assert.deepStrictEqual(chart.bronze.map(Number), [20, 22, 24]); // 20 ga offered in the 22 ga colors (migration 086)
  assert.strictEqual(chart.mw, 0);

  const tag = Math.random().toString(36).slice(2, 8);
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  await form('/suppliers', { name: `Gauge Test ${tag}` });
  const { rows: [s] } = await query('SELECT supplier_id FROM suppliers WHERE name = $1', [`Gauge Test ${tag}`]);
  const g = Object.fromEntries((await query('SELECT gauge, gauge_id FROM gauges')).rows.map((r) => [r.gauge, r.gauge_id]));
  const body = new URLSearchParams({ supplier_id: s.supplier_id, name: 'Only 29', finish: 'smooth' });
  body.append('gauge', g[29]);
  await fetch(`${base}/colors`, { method: 'POST', body, redirect: 'manual' });
  const { rows: [c] } = await query('SELECT color_id FROM colors WHERE supplier_id = $1', [s.supplier_id]);
  let cat = await loadCatalog();
  assert.deepStrictEqual(cat.colors.find((x) => x.id === c.color_id).gauges.map(Number), [29]);
  const page = await (await fetch(`${base}/colors`)).text();
  assert.match(page, /29 ga/);

  // Edit: tick 26 and 29.
  const edit = new URLSearchParams({ supplier_id: s.supplier_id, name: 'Only 29', finish: 'smooth', active: '1' });
  edit.append('gauge', g[26]); edit.append('gauge', g[29]);
  await fetch(`${base}/colors/${c.color_id}`, { method: 'POST', body: edit, redirect: 'manual' });
  cat = await loadCatalog();
  assert.deepStrictEqual(cat.colors.find((x) => x.id === c.color_id).gauges.map(Number), [26, 29]);

  // The supplier comes off the lists: its colors leave the quote form.
  await form(`/admin/suppliers/${s.supplier_id}`, { name: `Gauge Test ${tag}` });
  cat = await loadCatalog();
  assert.ok(!cat.colors.some((x) => x.id === c.color_id));
});

test('cut list: no prices; lines ticked done with date and initials; a changed line is un-ticked', async () => {
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Cut List ' || gen_random_uuid()) RETURNING customer_id");
  const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'roof', items: [
    { product_id: await productId('PNL-SL-26'), pieces: 4, length_in: 120, width_in: 18, unit_price: 3.65, rib: 'flat' }] }] });
  const id = Number((await res.json()).redirect.split('/').pop());
  const sheet = async () => {
    const page = await (await fetch(`${base}/orders/${id}`)).text();
    return page.slice(page.indexOf('<section class="sheet">'), page.indexOf('</section>', page.indexOf('<section class="sheet">')));
  };
  assert.doesNotMatch(await sheet(), /\$|Amount|Subtotal/);
  const { rows: [line] } = await query('SELECT order_item_id FROM order_items WHERE order_id = $1', [id]);
  // A quote's lines can't be ticked.
  await form(`/orders/${id}/lines/${line.order_item_id}/done`, { done: '1' });
  assert.strictEqual((await query('SELECT done_at FROM order_items WHERE order_item_id = $1', [line.order_item_id])).rows[0].done_at, null);
  await form(`/orders/${id}/status`, { status: 'confirmed' });
  await form(`/orders/${id}/lines/${line.order_item_id}/done`, { done: '1' });
  const { rows: [d] } = await query(`SELECT oi.done_at, oi.done_by, o.status FROM order_items oi JOIN orders o USING (order_id)
    WHERE order_item_id = $1`, [line.order_item_id]);
  assert.ok(d.done_at);
  assert.strictEqual(d.done_by, 'TA', 'initials of "Test admin"');
  assert.strictEqual(d.status, 'in_production');
  assert.match(await sheet(), /checked/);
  // Changing the count un-ticks it; the price change alone wouldn't.
  await query('UPDATE order_items SET unit_price = 4 WHERE order_item_id = $1', [line.order_item_id]);
  assert.ok((await query('SELECT done_at FROM order_items WHERE order_item_id = $1', [line.order_item_id])).rows[0].done_at);
  await query('UPDATE order_items SET pieces = 5 WHERE order_item_id = $1', [line.order_item_id]);
  assert.strictEqual((await query('SELECT done_at FROM order_items WHERE order_item_id = $1', [line.order_item_id])).rows[0].done_at, null);
});

test('coils by linear foot: receive, run against an order line, mismatch check, undo, correct, stock', async () => {
  const tag = Math.random().toString(36).slice(2, 8);
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  const errorOf = (res) => new URL(res.headers.get('location'), base).searchParams.get('error');
  const ids = async (sql, params) => (await query(sql, params)).rows[0];

  await form('/suppliers', { name: `Inv ${tag}` });
  const { supplier_id: sup } = await ids('SELECT supplier_id FROM suppliers WHERE name = $1', [`Inv ${tag}`]);
  await form('/colors', { supplier_id: sup, name: 'Slate', finish: 'smooth' });
  await form('/colors', { supplier_id: sup, name: 'Slate', finish: 'textured' });
  const { color_id: slate } = await ids("SELECT color_id FROM colors WHERE supplier_id = $1 AND finish = 'smooth'", [sup]);
  const { color_id: slateTx } = await ids("SELECT color_id FROM colors WHERE supplier_id = $1 AND finish = 'textured'", [sup]);
  const { gauge_id: g26 } = await ids('SELECT gauge_id FROM gauges WHERE gauge = 26');

  let res = await form('/coils', { coil_tag: `C-${tag}`, color_id: slate, gauge_id: g26, width_in: 20.375, initial_lf: 1500 });
  assert.strictEqual(res.status, 302);
  const coil = await ids('SELECT coil_id, supplier_id, current_lf FROM coils WHERE coil_tag = $1', [`C-${tag}`]);
  assert.strictEqual(coil.supplier_id, sup); // supplier comes from the color
  assert.strictEqual(coil.current_lf, 1500);
  res = await form('/coils', { coil_tag: `C-${tag}`, color_id: slate, gauge_id: g26, width_in: 20.375, initial_lf: 10 });
  assert.match(errorOf(res), /already in the system/);

  // Order with a Snap Lock 26 line in Slate (smooth): 10 pcs @ 12'.
  const { customer_id: cust } = await ids(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const { order_id: oid } = await ids("INSERT INTO orders (customer_id, status) VALUES ($1, 'confirmed') RETURNING order_id", [cust]);
  const { order_item_id: item } = await ids(`
    INSERT INTO order_items (order_id, product_id, color_id, pieces, length_in)
    SELECT $1, product_id, $2, 10, 144 FROM products WHERE sku = 'PNL-SL-26' RETURNING order_item_id`, [oid, slate]);

  // A textured-Slate coil doesn't match the smooth-Slate line.
  await form('/coils', { coil_tag: `T-${tag}`, color_id: slateTx, gauge_id: g26, width_in: 20.375, initial_lf: 800 });
  const tx2 = await ids('SELECT coil_id FROM coils WHERE coil_tag = $1', [`T-${tag}`]);
  res = await form(`/orders/${oid}/runs`, { order_item_id: item, coil_id: tx2.coil_id, pieces: 10, ft: '12', inch: '' });
  // Using it anyway takes an Admin or Manager's OK with a reason (Tyler 2026-12-22).
  assert.match(errorOf(res), /give a reason under "OK a coil that doesn't match"/);

  // Matching coil: 10 x 12' = 120 LF + 3 LF scrap.
  res = await form(`/orders/${oid}/runs`, { order_item_id: item, coil_id: coil.coil_id, pieces: 10, ft: '12', inch: '', scrap_lf: 3 });
  assert.strictEqual(errorOf(res), null);
  let c = await ids('SELECT current_lf FROM coils WHERE coil_id = $1', [coil.coil_id]);
  assert.strictEqual(c.current_lf, 1377);
  const o = await ids('SELECT status FROM orders WHERE order_id = $1', [oid]);
  assert.strictEqual(o.status, 'in_production');
  const page = await (await fetch(`${base}/orders/${oid}`)).text();
  assert.match(page, new RegExp(`C-${tag}`));

  // Too much footage is refused with the coil's balance.
  res = await form(`/orders/${oid}/runs`, { order_item_id: item, coil_id: coil.coil_id, pieces: 10, ft: '12', lf_used: 5000 });
  assert.match(errorOf(res), /has only 1377 LF left/);

  // Undo puts it back.
  const run = await ids('SELECT production_run_id FROM production_runs WHERE order_item_id = $1', [item]);
  await form(`/runs/${run.production_run_id}/undo`, { back: `/orders/${oid}`, reason: 'Logged twice' });
  c = await ids('SELECT current_lf FROM coils WHERE coil_id = $1', [coil.coil_id]);
  assert.strictEqual(c.current_lf, 1500);

  // Measured correction, then stock cut from the coil: 4 pcs @ 10' 6" = 42 LF.
  await form(`/coils/${coil.coil_id}/correct`, { actual_lf: 1450 });
  const { product_id: pbr } = await ids("SELECT product_id FROM products WHERE sku = 'PNL-SL-26'");
  res = await form('/stock', { product_id: pbr, color_id: slate, qty: 4, ft: '10', inch: '6', coil_id: coil.coil_id });
  assert.strictEqual(errorOf(res), null);
  c = await ids('SELECT current_lf FROM coils WHERE coil_id = $1', [coil.coil_id]);
  assert.strictEqual(c.current_lf, 1408);
  const fg = await ids('SELECT finished_good_id, qty_on_hand FROM finished_goods WHERE color_id = $1', [slate]);
  assert.strictEqual(fg.qty_on_hand, 4);
  res = await form(`/stock/${fg.finished_good_id}/remove`, { qty: 9, reason: 'sell' });
  assert.match(errorOf(res), /aren't that many/);
  await form(`/stock/${fg.finished_good_id}/remove`, { qty: 3, reason: 'sell' });
  assert.strictEqual((await ids('SELECT qty_on_hand FROM finished_goods WHERE finished_good_id = $1', [fg.finished_good_id])).qty_on_hand, 1);

  // Closing the coil zeroes it out.
  await form(`/coils/${coil.coil_id}/close`, { reason: 'used_up' });
  c = await ids('SELECT current_lf, status FROM coils WHERE coil_id = $1', [coil.coil_id]);
  assert.deepStrictEqual([c.current_lf, c.status], [0, 'depleted']);
  for (const p of ['/coils', '/coils?show=all', `/coils/${coil.coil_id}`, '/stock']) {
    assert.strictEqual((await fetch(base + p)).status, 200, p);
  }
});

test('trim at custom lengths bills in 10\' pieces, up to 20\'; trim footage counts pieces across the coil', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const ridge = await productId('TRM-RIDGE-26');
  const ds = await productId('DS-3X4');
  const order = (items) => ({ customer_id: c.customer_id, sections: [{ area: 'trim', items }] });
  // 6 pcs @ 12' = 7.2 x 10' at $44.20; 3 pcs no length = 3; downspout 4 @ 20' = 8 x 10' at $15.
  let res = await post('/orders', order([
    { product_id: ridge, pieces: 6, length_in: 144, unit_price: 44.20 },
    { product_id: ridge, pieces: 3, unit_price: 44.20 },
    { product_id: ds, pieces: 4, length_in: 240, unit_price: 15 },
  ]));
  const out = await res.json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const { rows } = await query('SELECT billable_qty, line_total FROM order_items WHERE order_id = $1 ORDER BY line_no', [id]);
  assert.deepStrictEqual(rows.map((r) => [r.billable_qty, r.line_total]), [[7.2, 318.24], [3, 132.6], [8, 120]]);
  const { rows: [inv] } = await query('SELECT qbo_description FROM v_order_invoice_lines WHERE order_id = $1 AND line_no = 1', [id]);
  assert.match(inv.qbo_description, /6 pcs @ 12' 0" = 7.2 x 10' 0" lengths/);
  assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /7\.2 × 10&#39;/);

  res = await post('/orders', order([{ product_id: ridge, pieces: 1, length_in: 252, unit_price: 44.20 }]));
  assert.strictEqual(res.status, 400);
  assert.match((await res.json()).error, /at most 20'/);

  // Footage: girth 12" on a 48" coil = 4 across; 10 pcs @ 10' -> 3 strips x 10' = 30 LF.
  const { footage } = require('../src/production');
  assert.strictEqual(footage(10, 120, { girth: 12, coilWidth: 48 }), 30);
  assert.strictEqual(footage(10, 120), 100);
  assert.strictEqual(footage(2, 120, { girth: 60, coilWidth: 48 }), 20);

  const prices = await (await fetch(`${base}/products`)).text();
  assert.match(prices, /Downspout 3&quot;x4&quot;/);
  assert.match(prices, /Short Offset Elbow 3&quot;x4&quot; B style/);
  assert.match(prices, /per 10' piece/);
});

test('shop board shows counts and the next orders by due date', async () => {
  const res = await fetch(base + '/board');
  assert.strictEqual(res.status, 200);
  const page = await res.text();
  assert.match(page, /Quotes out/);
  assert.match(page, /Approved, waiting/);
  assert.match(page, /Next up/);
  assert.match(page, /Coil check/);
  assert.match(page, /Ready and waiting/);
  assert.match(page, /This week:/);
  assert.match(page, /http-equiv="refresh"/);
  const { rows: [c] } = await query(`SELECT count(*) AS n FROM orders WHERE status = 'in_production'`);
  assert.match(page, new RegExp(`<div class="n">${c.n}</div><div class="txt"><div class="label">In production`));
});

test('shop board flags an approved job that needs more coil than is on hand', async () => {
  const { rows: [col] } = await query(`INSERT INTO colors (name, finish) VALUES ('Board Test ' || gen_random_uuid(), 'smooth')
    RETURNING color_id, name`);
  const { rows: [g] } = await query(`SELECT gauge_id FROM products WHERE sku = 'PNL-PBR-26'`);
  await query(`INSERT INTO coils (coil_tag, gauge_id, color_id, width_in, initial_lf, current_lf)
    VALUES ('BT-' || gen_random_uuid(), $1, $2, 48, 100, 100)`, [g.gauge_id, col.color_id]);
  const { rows: [cust] } = await query(`INSERT INTO customers (display_name) VALUES ('Board ' || gen_random_uuid()) RETURNING customer_id`);
  const { rows: [o] } = await query(`INSERT INTO orders (customer_id, status, need_by) VALUES ($1, 'confirmed', DATE '2000-01-01' - (SELECT count(*) FROM orders)::int)
    RETURNING order_id`, [cust.customer_id]);
  // 10 pieces x 20' = 200 ft needed, 100 ft on hand. The due date sorts it ahead of
  // anything earlier test runs left behind.
  await query(`INSERT INTO order_items (order_id, product_id, color_id, pieces, length_in)
    VALUES ($1, $2, $3, 10, 240)`, [o.order_id, await productId('PNL-PBR-26'), col.color_id]);
  const page = await (await fetch(base + '/board')).text();
  assert.match(page, new RegExp(`${col.name}[^<]*<span class="ga">26 ga</span> <b>200 ft</b> <em>short 100 ft</em>`));
});

test('trim widths are flat widths; the piece price follows the width ($3.40 per flat inch for 26 ga)', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const ridge = await productId('TRM-RIDGE-26');
  const gable = await productId('TRM-GBL-2X4');
  const { rows: [p] } = await query('SELECT girth_in, flat_extra_in, price_per_flat_in FROM products WHERE product_id = $1', [ridge]);
  assert.deepStrictEqual(p, { girth_in: 14, flat_extra_in: 1, price_per_flat_in: 3.4 });
  const order = (items) => ({ customer_id: c.customer_id, sections: [{ area: 'trim', items }] });
  // Prices as the form fills them: 25" flat ridge = $85.00 a piece; 14" (standard) = list $44.20.
  const res = await post('/orders', order([
    { product_id: ridge, pieces: 10, width_in: 25, unit_price: 85 },
    { product_id: ridge, pieces: 4, length_in: 144, width_in: 25, unit_price: 85 },
    { product_id: ridge, pieces: 2, width_in: 14, unit_price: 44.20 },
    { product_id: gable, pieces: 3, width_in: 11.5, unit_price: 39.10 },
  ]));
  const out = await res.json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const { rows } = await query(`SELECT width_in, per_width_in, billable_qty, line_total
    FROM order_items WHERE order_id = $1 ORDER BY line_no`, [id]);
  assert.deepStrictEqual(rows.map((r) => [r.width_in, r.per_width_in, r.billable_qty, r.line_total]),
    [[25, null, 10, 850], [25, null, 4.8, 408], [14, null, 2, 88.4], [11.5, null, 3, 117.3]]);
  const page = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(page, /25&quot; flat \(24&quot; finished\)/);
  assert.match(page, /11\.5&quot; flat/);
  // A 25" strip fits once across a 48" coil: 10 pieces x 10' = 100 ft.
  const { footage } = require('../src/production');
  assert.strictEqual(footage(10, 120, { girth: 25, coilWidth: 48 }), 100);

  // The shared piece price the form and the portal use.
  const { piecePrice, standardWidth } = require('../public/trim-price');
  const r26 = { price: 44.20, unit: 'each', girth: 14, flat_extra: 1, rate: 3.4 };
  assert.strictEqual(piecePrice(r26, 14), 47.6); // $3.40 x 14" flat, the standard width too
  assert.strictEqual(piecePrice(r26, 25), 85);
  assert.strictEqual(piecePrice(r26, 25, 10), 93.5); // 10% color premium
  const g26 = { price: 38.25, unit: 'each', girth: null, rate: 3.4 };
  assert.strictEqual(standardWidth(g26), 11.25);
  assert.strictEqual(piecePrice(g26, 11.5), 39.1);
  const r24 = { price: 52, unit: 'each', girth: 14, flat_extra: 1, rate: null }; // 24 ga: list per finished inch
  assert.strictEqual(piecePrice(r24, 25), 100);
});

test('coil needed: linear feet per section and per color, gauge and coil width (Tyler 2026-12-22)', async () => {
  const C = require('../public/coil-need');
  // Board & Batten 13.5" coverage takes 17-1/8" coil; 10 panels x 12' = 120 ft.
  assert.deepStrictEqual(C.lineCoil({ category: 'panel', pieces: 10, length_in: 144, width_in: 13.5, coil_extra: 3.625 }), { width: 17.125, lf: 120 });
  // Through-fastened panel with no coil width set: feet known, width not.
  assert.deepStrictEqual(C.lineCoil({ category: 'panel', pieces: 3, length_in: 120, width_in: 36 }), { width: null, lf: 30 });
  // Trim 11.5" flat: 4 across a 48" coil, so 10 pieces x 10' = 3 lengths = 30 ft.
  assert.deepStrictEqual(C.lineCoil({ category: 'trim', pieces: 10, length_in: 120, width_in: 11.5 }), { width: 48, lf: 30 });
  assert.strictEqual(C.lineCoil({ category: 'accessory', pieces: 3, length_in: 120 }), null);
  // A downspout from its own 10-1/2" strip: 4 x 10' = 40 ft.
  assert.deepStrictEqual(C.lineCoil({ category: 'downspout', pieces: 4, length_in: 120, coil_width: 10.5 }), { width: 10.5, lf: 40 });
  assert.strictEqual(C.inches(17.125), '17-1/8');
  const t = C.totals([
    { category: 'trim', pieces: 10, length_in: 120, width_in: 11.5, color_id: 5 },
    { category: 'trim', pieces: 2, length_in: 120, width_in: 25, gauge: 26, color_id: 5 },
    { category: 'panel', pieces: 10, length_in: 144, width_in: 13.5, coil_extra: 3.625, gauge: 24, color_id: 5 },
  ]);
  assert.deepStrictEqual(t, [{ color_id: 5, gauge: 24, width: 17.125, lf: 120 }, { color_id: 5, gauge: 26, width: 48, lf: 50 }]);

  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const ridge = await productId('TRM-RIDGE-26');
  const { rows: [col] } = await query(`SELECT c.color_id, c.name, s.name AS supplier FROM colors c JOIN suppliers s USING (supplier_id)
    WHERE c.active ORDER BY c.color_id LIMIT 1`);
  const res = await post('/orders', { customer_id: c.customer_id, sections: [{ area: 'trim', items: [
    { product_id: ridge, color_id: col.color_id, pieces: 7, width_in: 14, unit_price: 47.6 }] }] });
  const out = await res.json();
  assert.ok(out.ok, out.error);
  const page = await (await fetch(`${base}${out.redirect}`)).text();
  // No length typed is a standard 10' piece. 14" flat: 3 across 48", 7 pieces = 3 lengths of 10' = 30 ft.
  assert.match(page, /30&#39; of coil/);
  assert.match(page, /Coil needed/);
  // Tuff Rib, sold by the foot, shows its covered sq ft too: 5 x 10' = 50 LF = 150 sq ft.
  const tr = await productId('PNL-TR-26');
  const res2 = await post('/orders', { customer_id: c.customer_id, sections: [{ area: 'roof', items: [
    { product_id: tr, color_id: col.color_id, pieces: 5, length_in: 120, unit_price: 3 }] }] });
  const out2 = await res2.json();
  assert.ok(out2.ok, out2.error);
  assert.match(await (await fetch(`${base}${out2.redirect}`)).text(), /150(\.00)? sq ft · 50(\.00)? LF · 50&#39; of coil/);
  assert.ok(page.includes(`${col.name}`) && page.includes(col.supplier.replace(/&/g, '&amp;')));
  assert.match(page, /48&quot;<\/td>\s*<td class="num">30'/);
});

test('sales tax on taxable materials after discount; exempt customers pay none; customer copy', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name, email) VALUES ('Test ' || gen_random_uuid(), 'buyer@example.com') RETURNING customer_id");
  const ridge = await productId('TRM-RIDGE-26');
  const { rows: [col] } = await query(`INSERT INTO colors (name, supplier_id, finish)
    VALUES ('Tax Test ' || gen_random_uuid(), (SELECT min(supplier_id) FROM suppliers), 'textured') RETURNING color_id, name`);
  const { rows: [sup] } = await query('SELECT name FROM suppliers WHERE supplier_id = (SELECT min(supplier_id) FROM suppliers)');
  // $850.00 + $100 delivery - $16 discount; tax 6% on 850 - 16 = 834 -> $50.04.
  const res = await post('/orders', {
    customer_id: c.customer_id, tax_rate: 6, delivery_charge: 100, discount_amount: 16, job_name: 'Barn',
    sections: [{ area: 'trim', items: [{ product_id: ridge, color_id: col.color_id, pieces: 10, width_in: 25, unit_price: 85 }] }],
  });
  const out = await res.json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const totals = async () => (await query('SELECT pre_tax_total, tax_amount, grand_total FROM v_order_totals WHERE order_id = $1', [id])).rows[0];
  assert.deepStrictEqual(await totals(), { pre_tax_total: 934, tax_amount: 50.04, grand_total: 984.04 });

  const view = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(view, /Quote HP-/);
  assert.match(view, /Quoted \d/);
  assert.match(view, /Sales tax \(6%\)/);

  // Customer copy: price per piece, no billing column, no supplier.
  const copy = await (await fetch(`${base}/orders/${id}/customer`)).text();
  assert.match(copy, /QUOTE/);
  assert.match(copy, /\$85\.00/);
  assert.match(copy, /\$984\.04/);
  assert.match(copy, /25&quot; flat</);
  assert.match(copy, new RegExp(`${col.name} \\(Textured\\)`));
  assert.doesNotMatch(copy, new RegExp(sup.name));
  assert.doesNotMatch(copy, /Billed/);
  // Without email set up: download the PDF and open Gmail filled in.
  assert.match(copy, /https:\/\/mail\.google\.com\/mail\/\?authuser=[^&]+%40[^&]+&amp;view=cm&amp;fs=1&amp;to=buyer%40example\.com&amp;su=Quote\+HP-/);
  assert.match(copy, /good\+for\+two\+weeks/);
  const pdf = await fetch(`${base}/orders/${id}/customer.pdf`);
  assert.strictEqual(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), /%PDF-/);
  // Quotes are good for two weeks from the day they're written.
  const { rows: [exp] } = await query("SELECT quote_expires_on - (created_at AT TIME ZONE 'America/Denver')::date AS days FROM orders WHERE order_id = $1", [id]);
  assert.strictEqual(exp.days, 14);
  // With email set up: the CRM sends it with the PDF attached, replies to whoever sent it.
  const mail = require('../src/mail');
  const sent = [];
  mail.io.forceConfigured = true;
  mail.io.send = async (m) => { sent.push(m); };
  try {
    assert.match(await (await fetch(`${base}/orders/${id}/customer`)).text(), /Send with PDF/);
    const r = await fetch(`${base}/orders/${id}/email`, { method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ to: 'buyer@example.com', cc: 'boss@example.com', subject: 'Your quote', body: 'Here it is.' }) });
    assert.match(r.headers.get('location'), /emailed=buyer/);
    const m = sent.at(-1);
    assert.deepStrictEqual([m.to, m.cc, m.subject, m.text], [['buyer@example.com'], ['boss@example.com'], 'Your quote', 'Here it is.']);
    assert.match(m.replyTo, /@example\.com/);
    assert.match(m.attachments[0].filename, /^HP-.*\.pdf$/);
    assert.match(m.attachments[0].content.subarray(0, 5).toString(), /%PDF-/);
    const bad = await fetch(`${base}/orders/${id}/email`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ to: 'not an email' }) });
    assert.match(decodeURIComponent(bad.headers.get('location')), /isn't an email address/);

    // Sending as the staff member (Admin > Email setting, Google's SMTP relay): from them,
    // on the relay; if the relay refuses, it still goes from the CRM with replies to them.
    process.env.MAIL_FROM = 'HPCM <orders@example.com>';
    const relayed = [];
    mail.io.sendRelay = async (m) => { relayed.push(m); };
    const post = () => fetch(`${base}/orders/${id}/email`, { method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ to: 'buyer@example.com', subject: 'Your quote', body: 'Here it is.' }) });
    await post();
    assert.strictEqual(relayed.length, 0, 'off by default');
    assert.match(await (await fetch(`${base}/admin/email`)).text(), /from the person who sends them/);
    await fetch(`${base}/admin/email/send-as`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ on: '1' }) });
    assert.match(await (await fetch(`${base}/orders/${id}/customer`)).text(), /Goes from your email/);
    const before = sent.length;
    await post();
    assert.strictEqual(relayed.length, 1);
    assert.match(relayed[0].from, /<[^>]+@example\.com>$/);
    assert.strictEqual(relayed[0].replyTo, undefined);
    assert.strictEqual(sent.length, before, 'not also sent from the CRM');
    mail.io.sendRelay = async () => { throw new Error('550 not allowed'); };
    await post();
    assert.strictEqual(sent.length, before + 1);
    assert.match(sent.at(-1).from, /orders@example\.com/);
    assert.match(sent.at(-1).replyTo, /@example\.com/);
    const { rows: [lg] } = await query("SELECT ok, error FROM email_log WHERE kind = 'quote' ORDER BY sent_at DESC, email_id DESC LIMIT 1");
    assert.strictEqual(lg.ok, true);
    assert.match(lg.error, /refused .*550 not allowed/);
  } finally {
    mail.io.forceConfigured = false;
    delete process.env.MAIL_FROM;
    await query("DELETE FROM app_settings WHERE key = 'send_as_user'");
  }

  await query('UPDATE customers SET tax_exempt = true WHERE customer_id = $1', [c.customer_id]);
  await query('UPDATE orders SET tax_exempt = NULL WHERE order_id = $1', [id]);
  assert.deepStrictEqual(await totals(), { pre_tax_total: 934, tax_amount: 0, grand_total: 934 });
});

test('drawings attach to an order line, show on the cut sheet, and stay when the line is removed', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const trim = await productId('TRM-CUST-26');
  const res = await post('/orders', { customer_id: c.customer_id, job_name: 'Drawing job',
    sections: [{ area: 'trim', items: [{ product_id: trim, pieces: 3, length_in: 120, width_in: 12, unit_price: 3.40 }] }] });
  const out = await res.json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const { rows: [line] } = await query('SELECT order_item_id FROM order_items WHERE order_id = $1', [id]);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

  const bad = await fetch(`${base}/orders/${id}/attachments`, {
    method: 'POST', headers: { 'Content-Type': 'image/svg+xml' }, body: '<svg/>' });
  assert.strictEqual(bad.status, 400);

  const up = await fetch(`${base}/orders/${id}/attachments?line=${line.order_item_id}&note=Bend%20A%20first`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Filename': encodeURIComponent('Eave trim.png') }, body: png });
  const { attachment_id: aid } = await up.json();
  assert.ok(aid);

  const page = await (await fetch(`${base}/orders/${id}`)).text();
  // Shown in a row under its line (and printed there).
  assert.match(page, /📎 Drawing below<\/div><\/td>[\s\S]*?<tr class="line-drawing-row">[\s\S]*?alt="Eave trim\.png"/);
  assert.match(page, /Line 1: /);
  // The customer copy shows it under its line too, and its PDF still builds.
  const copy = await (await fetch(`${base}/orders/${id}/customer`)).text();
  assert.match(copy, /<tr class="line-drawing-row">[\s\S]*?alt="Eave trim\.png"/);
  const qpdf = await fetch(`${base}/orders/${id}/customer.pdf`);
  assert.strictEqual(qpdf.status, 200);
  assert.match(Buffer.from(await qpdf.arrayBuffer()).subarray(0, 5).toString(), /%PDF-/);
  assert.match(page, /Bend A first/);
  const file = await fetch(`${base}/orders/${id}/attachments/${aid}`);
  assert.strictEqual(file.headers.get('content-type'), 'image/png');
  assert.deepStrictEqual(Buffer.from(await file.arrayBuffer()), png);

  await query('DELETE FROM order_items WHERE order_id = $1', [id]);
  const { rows: [a] } = await query('SELECT order_id, order_item_id FROM order_attachments WHERE attachment_id = $1', [aid]);
  assert.deepStrictEqual(a, { order_id: id, order_item_id: null });

  await fetch(`${base}/orders/${id}/attachments/${aid}/delete`, { method: 'POST', redirect: 'manual' });
  assert.strictEqual((await query('SELECT 1 FROM order_attachments WHERE attachment_id = $1', [aid])).rowCount, 0);
});

test('sign-in: pages need an account, email + password signs in, wrong password does not', async () => {
  const anon = await fetch(`${base}/orders`, { anonymous: true, redirect: 'manual' });
  assert.strictEqual(anon.status, 302);
  assert.match(anon.headers.get('location'), /^\/login\?next=%2Forders/);
  assert.strictEqual((await fetch(`${base}/healthz`, { anonymous: true })).status, 200);

  const email = `Person-${Date.now()}@Example.com`;
  const form = (o) => new URLSearchParams(o).toString();
  const formPost = (path, o, extra = {}) => fetch(base + path, { method: 'POST', redirect: 'manual', ...extra,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(extra.headers || {}) }, body: form(o) });
  const add = await formPost('/users', { full_name: 'Pat Sales', email, role: 'sales', password: 'longenough1', perm: 'quotes' });
  assert.strictEqual(add.status, 302);
  const { rows: [u] } = await query('SELECT * FROM users WHERE email = lower($1)', [email]);
  assert.deepStrictEqual(u.permissions, ['quotes']);

  const bad = await formPost('/login', { email, password: 'wrong-password' }, { anonymous: true });
  assert.strictEqual(bad.status, 401);
  const good = await formPost('/login', { email: email.toUpperCase(), password: 'longenough1', next: '/customers' }, { anonymous: true });
  assert.strictEqual(good.status, 302);
  assert.strictEqual(good.headers.get('location'), '/customers');
  const cookie = good.headers.get('set-cookie').split(';')[0];
  const page = await (await fetch(`${base}/orders`, { headers: { cookie } })).text();
  assert.match(page, /Pat Sales/);
  assert.doesNotMatch(page, /href="\/admin"/);
  assert.strictEqual((await fetch(`${base}/users`, { headers: { cookie } })).status, 403);

  // Forgot password: an emailed one-time link sets a new password and signs in.
  const mail = require('../src/mail');
  const sent = [];
  mail.io.forceConfigured = true;
  mail.io.send = async (m) => { sent.push(m); };
  try {
    assert.match(await (await fetch(`${base}/login`, { anonymous: true })).text(), /Forgot password\?/);
    const ask = await formPost('/login/forgot', { email }, { anonymous: true });
    assert.match(await ask.text(), /on its way/);
    const link = sent.find((m) => m.to === email.toLowerCase()).text.match(/https?:\/\/\S+\/login\/reset\/\S+/)[0];
    const path = new URL(link).pathname;
    assert.strictEqual((await fetch(base + path, { anonymous: true })).status, 200);
    const short = await formPost(path, { password: 'x', password2: 'x' }, { anonymous: true });
    assert.strictEqual(short.status, 400);
    const reset = await formPost(path, { password: 'brandnew-pass-2', password2: 'brandnew-pass-2' }, { anonymous: true });
    assert.strictEqual(reset.status, 302);
    assert.strictEqual((await fetch(base + path, { anonymous: true })).status, 404, 'a link works once');
    assert.strictEqual((await formPost('/login', { email, password: 'brandnew-pass-2' }, { anonymous: true })).status, 302);
    // An unknown email gets the same answer and no email.
    const n = sent.length;
    assert.match(await (await formPost('/login/forgot', { email: 'nobody@example.com' }, { anonymous: true })).text(), /on its way/);
    assert.strictEqual(sent.length, n);
  } finally {
    mail.io.forceConfigured = false;
  }

  // Turning the account off signs them out.
  await formPost(`/users/${u.user_id}`, { full_name: 'Pat Sales', email, role: 'sales' });
  assert.strictEqual((await fetch(`${base}/orders`, { headers: { cookie }, redirect: 'manual' })).status, 302);
});

test('roles: production sees no prices and only moves orders along the shop steps', async () => {
  const prod = await signIn('production');
  const sales = await signIn('sales');
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01',
    sections: [{ area: 'wall', items: [{ product_id: await productId('PNL-PBR-26'), pieces: 4, length_in: 150, unit_price: 5.65 }] }] });
  const id = Number((await res.json()).redirect.split('/').pop());
  const as = (cookie, path, body) => fetch(base + path, { headers: { cookie }, redirect: 'manual',
    ...(body ? { method: 'POST', headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() } : {}) });
  const status = async () => (await query('SELECT status, approved_by FROM orders WHERE order_id = $1', [id])).rows[0];

  const page = await (await as(prod, `/orders/${id}`)).text();
  assert.doesNotMatch(page, /\$282\.50|Sales tax|Billed/);
  assert.doesNotMatch(page, /Edit quote|Customer quote/);
  for (const p of ['/orders/new', `/orders/${id}/customer`, '/products', '/admin']) {
    assert.strictEqual((await as(prod, p)).status, 403, p);
  }
  assert.strictEqual((await as(prod, '/settings/tax', { sales_tax_rate: '9' })).status, 403);
  assert.doesNotMatch(await (await as(prod, '/board')).text(), /quoted/);

  await as(prod, `/orders/${id}/status`, { status: 'confirmed' });
  assert.strictEqual((await status()).status, 'quote');
  await as(sales, `/orders/${id}/status`, { status: 'confirmed' });
  assert.deepStrictEqual(await status(), { status: 'confirmed', approved_by: 'Test sales' });
  await as(sales, `/orders/${id}/status`, { status: 'cancelled' });
  assert.strictEqual((await status()).status, 'confirmed');
  await as(prod, `/orders/${id}/status`, { status: 'in_production' });
  assert.strictEqual((await status()).status, 'in_production');
  await as(prod, `/orders/${id}/status`, { status: 'quote' });
  assert.strictEqual((await status()).status, 'in_production');
});

test('admin can add a product with a price and remove it', async () => {
  const name = `Test Gable ${Date.now()}`;
  const res = await fetch(`${base}/admin/products`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name, category: 'trim', pricing_unit: 'each', standard_ft: '10', max_ft: '20',
      girth_in: '9', unit_price: '31.5', taxable: '1' }).toString() });
  assert.strictEqual(res.status, 302);
  const { rows: [p] } = await query(`SELECT p.*, cp.unit_price FROM products p LEFT JOIN v_current_prices cp USING (product_id)
    WHERE name = $1`, [name]);
  assert.deepStrictEqual([p.standard_length_in, p.max_length_in, p.girth_in, p.unit_price], [120, 240, 9, 31.5]);
  assert.strictEqual(p.price_per_flat_in, 3.4, 'new 26 ga (or no gauge) trim gets the per-inch rate');
  await fetch(`${base}/admin/products/${p.product_id}/remove`, { method: 'POST', redirect: 'manual' });
  assert.strictEqual((await query('SELECT 1 FROM products WHERE product_id = $1', [p.product_id])).rowCount, 0);

  // Trim with its own per-inch price (Parapet Cap 24 GA, $4.40 per flat inch).
  const g24 = (await query('SELECT gauge_id FROM gauges WHERE gauge = 24')).rows[0].gauge_id;
  const pname = `Parapet Cap 24 GA ${Date.now()}`;
  await fetch(`${base}/admin/products`, { method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ name: pname, category: 'trim', pricing_unit: 'each', gauge_id: g24, standard_ft: '10',
      price_per_flat_in: '4.40', taxable: '1' }) });
  const { rows: [pc] } = await query('SELECT product_id, price_per_flat_in FROM products WHERE name = $1', [pname]);
  assert.strictEqual(pc.price_per_flat_in, 4.4);
  // The migration sets it on a 24 ga parapet cap added without one.
  await query('UPDATE products SET price_per_flat_in = NULL WHERE product_id = $1', [pc.product_id]);
  await query(require('fs').readFileSync(require('path').join(__dirname, '../db/migrations/043_parapet_cap_rates.sql'), 'utf8'));
  assert.strictEqual((await query('SELECT price_per_flat_in FROM products WHERE product_id = $1', [pc.product_id])).rows[0].price_per_flat_in, 4.4);
  assert.strictEqual((await query("SELECT price_per_flat_in FROM products WHERE sku = 'TRM-PARAPET-CAP'")).rows[0].price_per_flat_in, 3.4);
  await query('DELETE FROM products WHERE product_id = $1', [pc.product_id]);

  // From the Price list: "+ Add product" and "copy" open the form and come back to the Price list.
  const list = await (await fetch(`${base}/products`)).text();
  assert.match(list, /href="\/admin\/products\/new\?back=products"/);
  const tr = await productId('PNL-TR-26');
  const copy = await (await fetch(`${base}/admin/products/new?from=${tr}&back=products`)).text();
  assert.match(copy, /Starting from Tuff Rib Panel 26 GA/);
  assert.match(copy, /name="back" value="products"/);
  const back = await fetch(`${base}/admin/products`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: `Tuff Rib Copy ${Date.now()}`, category: 'panel', pricing_unit: 'lf', profile_id: '5',
      gauge_id: '1', is_cut_to_length: '1', taxable: '1', back: 'products' }).toString() });
  assert.strictEqual(back.headers.get('location'), '/products?saved=1');
});

test('screws: per-profile rules for through-fastener, nail flange and snap lock panels', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const [red, tan] = (await query(`INSERT INTO colors (name, finish) VALUES ('Screw Red ' || gen_random_uuid(), 'smooth'),
    ('Screw Tan ' || gen_random_uuid(), 'smooth') RETURNING color_id`)).rows.map((r) => r.color_id);
  const id_ = async (sku) => productId(sku);
  const [pbr, tuff, snap, nf] = await Promise.all(['PNL-PBR-26', 'PNL-TR-26', 'PNL-SL-26', 'PNL-NF-26'].map(id_));
  const [woodtite, long, selfDrill, panhead, clip] = await Promise.all(['SCR-10-1-5-WOODTITE-SCREWS',
    'SCR-2-1-2IN-WOODTITE-SCREW-1', 'SCR-SD-125', 'SCR-PANHEAD-1', 'ACC-CLIP-SL450-2H'].map(id_));
  const order = (extra = {}) => ({
    customer_id: c.customer_id, auto_screws: true, framing: 'wood', ...extra,
    sections: [
      { area: 'roof', items: [
        // 20 @ 16'8" x 36" = 10 squares -> 1000 screws (100 a square, Tyler 2026-11-30) -> 4 bags
        { product_id: pbr, color_id: red, pieces: 20, length_in: 200, unit_price: 5.65 },
        // snap lock (SS450) 10 @ 10': 7 every-18" spots each -> 70 NT450 clips + 140 panheads (Tyler 2026-12-01)
        { product_id: snap, color_id: red, pieces: 10, length_in: 120, width_in: 16, unit_price: 3.65 },
        // nail flange 6 @ 10'10": every 6" (Tyler 2026-12-01) -> 22 spots each (rounded up) -> 132 panheads
        { product_id: nf, color_id: red, pieces: 6, length_in: 130, width_in: 16, unit_price: 3.65 }] },
      // 4 @ 12'6" x 36" = 1.5 squares -> 150 screws -> 1 bag
      { area: 'wall', items: [{ product_id: tuff, color_id: tan, pieces: 4, length_in: 150, unit_price: 5.65 }] },
      ...(extra.sections || []),
    ],
  });
  let res = await post('/orders', order());
  let out = await res.json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const screws = async () => (await query(`SELECT oi.product_id, oi.color_id, oi.pieces::int, oi.unit_price, oi.description,
      s.section_id, s.is_auto
    FROM order_items oi JOIN order_sections s USING (section_id)
    WHERE oi.order_id = $1 AND oi.product_id IN (SELECT product_id FROM products WHERE category IN ('fastener', 'accessory'))
    ORDER BY oi.line_no`, [id])).rows;
  let rows = await screws();
  // Woodtite is $30 a bag (Tyler 2026-11-12, migration 053).
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.color_id, r.pieces, r.unit_price, r.is_auto]), [
    [woodtite, red, 4, 30, true], [clip, null, 70, 0.24, true], [panhead, null, 2, 38, true], [woodtite, tan, 1, 30, true]]);
  assert.match(rows[0].description, /^1000 screws: 10 squares x 100 per square, 250 per bag$/);
  assert.match(rows[2].description, /^272 screws: 2 every 18" on 100' of panel \+ 1 every 6" on 65' of panel, 250 per bag$/);

  // Longer screws on wood; self drilling on steel. Standing seam is the same on both.
  res = await post(`/orders/${id}`, order({ screw_length: '2 1/2"' }));
  assert.ok((await res.json()).ok);
  rows = await screws();
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.pieces]), [[long, 4], [clip, 70], [panhead, 2], [long, 1]]);
  const sectionId = rows[0].section_id;
  res = await post(`/orders/${id}`, order({ framing: 'steel', sections: [{ section_id: sectionId, area: 'other', label: 'Screws', auto: true, items: [] }] }));
  assert.ok((await res.json()).ok);
  rows = await screws();
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.pieces, r.unit_price]), [[selfDrill, 4, 40], [clip, 70, 0.24], [panhead, 2, 38], [selfDrill, 1, 40]]);
  assert.strictEqual(rows[0].section_id, sectionId);
  // Snap Lock every 2' and nail flange every 1' instead: 50 clips + 100 panheads (+ 66 nail flange = 1 bag).
  const o18 = order({ framing: 'steel', sections: [{ section_id: sectionId, area: 'other', label: 'Screws', auto: true, items: [] }] });
  o18.sections[0].items[1] = { ...o18.sections[0].items[1], screw_option: 'every 2\'' };
  o18.sections[0].items[2] = { ...o18.sections[0].items[2], screw_option: 'every 1\'' };
  res = await post(`/orders/${id}`, o18);
  assert.ok((await res.json()).ok);
  rows = await screws();
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.pieces]), [[selfDrill, 4], [clip, 50], [panhead, 1], [selfDrill, 1]]);
  assert.match(rows[2].description, /^166 screws: 2 every 2' on 100' of panel \+ 1 every 1' on 65' of panel, 250 per bag$/);

  // With it off, lines the form sends are kept as typed.
  res = await post(`/orders/${id}`, order({ auto_screws: false, sections: [{ area: 'other', label: 'Screws',
    items: [{ product_id: woodtite, color_id: red, pieces: 6, unit_price: 28 }] }] }));
  assert.ok((await res.json()).ok);
  rows = await screws();
  assert.deepStrictEqual(rows.map((r) => [r.pieces, r.unit_price, r.is_auto]), [[6, 28, false]]);

  const page = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(page, /#10 1\.5 Woodtite Screws/);
  assert.strictEqual((await fetch(`${base}/admin/screws`)).status, 200);
});

test('trim screws: own lines in the trim color, choice per line, quote picks the screw type', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const [red, tan] = (await query(`INSERT INTO colors (name, finish) VALUES ('Trim Red ' || gen_random_uuid(), 'smooth'),
    ('Trim Tan ' || gen_random_uuid(), 'smooth') RETURNING color_id`)).rows.map((r) => r.color_id);
  const [pbr, ridge, gable, woodtite, selfDrill] = await Promise.all(['PNL-PBR-26', 'TRM-RIDGE-26', 'TRM-GBL-2X4',
    'SCR-10-1-5-WOODTITE-SCREWS', 'SCR-SD-125'].map((s) => productId(s)));
  const trim = (ridgeOption) => ({ area: 'trim', items: [
    // 10 ridge cap @ 10': 2 every 18" -> 7 spots x 2 = 14 each = 140 (every 9": 14 x 2 = 28 each = 280)
    { product_id: ridge, color_id: tan, pieces: 10, width_in: 14, unit_price: 44.20, screw_option: ridgeOption },
    // 5 gable @ 10': 2 every 2' -> 10 each = 50
    { product_id: gable, color_id: tan, pieces: 5, length_in: 120, unit_price: 30 }] });
  const panels = { area: 'roof', items: [{ product_id: pbr, color_id: red, pieces: 20, length_in: 200, unit_price: 5.65 }] };
  const save = async (id, o) => (await post(id ? `/orders/${id}` : '/orders',
    { customer_id: c.customer_id, auto_screws: true, framing: 'wood', ...o })).json();
  let out = await save(null, { sections: [panels, trim()] });
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const screws = async () => (await query(`SELECT product_id, color_id, pieces::int, description FROM order_items
    WHERE order_id = $1 AND product_id IN (SELECT product_id FROM products WHERE category = 'fastener') ORDER BY line_no`, [id])).rows;
  let rows = await screws();
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.color_id, r.pieces]), [[woodtite, red, 4], [woodtite, tan, 1]]);
  assert.match(rows[1].description, /^190 screws for 10 Ridge Cap 26 GA, 5 Gable 2x4, 250 per bag$/);

  // Trim with no color is the panel color, so its screws go on the panel screw line.
  const plain = trim();
  plain.items.forEach((i) => { i.color_id = null; });
  out = await save(id, { sections: [panels, plain] });
  assert.ok(out.ok, out.error);
  rows = await screws();
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.color_id, r.pieces]), [[woodtite, red, 5]]);
  assert.strictEqual(rows[0].description, '1190 screws: 10 squares x 100 per square + for 10 Ridge Cap 26 GA, 5 Gable 2x4, 250 per bag');

  out = await save(id, { sections: [panels, trim('every 9"')] });
  assert.ok(out.ok, out.error);
  rows = await screws();
  assert.match(rows[1].description, /^330 screws/);
  assert.strictEqual(rows[1].pieces, 2);
  assert.strictEqual((await query("SELECT screw_option FROM order_items WHERE order_id = $1 AND product_id = $2", [id, ridge])).rows[0].screw_option, 'every 9"');

  out = await save(id, { framing: 'steel', sections: [panels, trim()] });
  assert.deepStrictEqual((await screws()).map((r) => [r.product_id, r.color_id]), [[selfDrill, red], [selfDrill, tan]]);

  // Trim with no panels: someone has to pick.
  out = await save(id, { sections: [trim()] });
  assert.match(out.error, /Pick which screws the trim gets/);
  out = await save(id, { trim_screws_for: 'through_fastened', sections: [trim()] });
  assert.ok(out.ok, out.error);
  assert.deepStrictEqual((await screws()).map((r) => [r.product_id, r.color_id, r.pieces]), [[woodtite, tan, 1]]);
  out = await save(id, { trim_screws_for: 'none', sections: [trim()] });
  assert.deepStrictEqual(await screws(), []);
  out = await save(id, { trim_screws_for: 'concealed', sections: [trim()] });
  assert.deepStrictEqual(await screws(), []); // no standing seam rules for these yet

  const manager = await signIn('manager');
  const sales = await signIn('sales');
  assert.strictEqual((await fetch(`${base}/admin/screws?for=i:${ridge}`, { headers: { cookie: manager } })).status, 200);
  assert.strictEqual((await fetch(`${base}/admin/screws`, { headers: { cookie: sales } })).status, 403);
});

test('closures: 1 inside and 1 outside per PBR or Tuff Rib panel; vented or none per quote', async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const [pbr, tuff, snap, pbrIn, pbrOut, tuffIn, tuffOut, vented] = await Promise.all(['PNL-PBR-26', 'PNL-TR-26', 'PNL-SL-26',
    'ACC-PBR-CLOS-INNER', 'ACC-PBR-CLOS-OUTER', 'ACC-TR-CLOS-INNER', 'ACC-TR-CLOS-OUTER', 'ACC-VENTED-CLOSURE-THROUGH-F'].map((sku) => productId(sku)));
  const price = async (pid) => (await query('SELECT unit_price FROM v_current_prices WHERE product_id = $1', [pid])).rows[0].unit_price;
  const order = (closures, sectionId) => ({
    customer_id: c.customer_id, closures, accessories_checked: true,
    sections: [
      { area: 'roof', items: [
        { product_id: pbr, pieces: 20, length_in: 200, unit_price: 5.65 },
        { product_id: pbr, pieces: 4, length_in: 100, unit_price: 5.65 },
        { product_id: snap, pieces: 10, length_in: 120, width_in: 16, unit_price: 3.65 }] },
      { area: 'wall', items: [{ product_id: tuff, pieces: 6, length_in: 150, unit_price: 5.65 }] },
      ...(sectionId ? [{ section_id: sectionId, area: 'other', label: 'Closures', auto: true, items: [] }] : []),
    ],
  });
  let out = await (await post('/orders', order('standard'))).json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const closures = async () => (await query(`SELECT oi.product_id, oi.pieces::int, oi.unit_price, oi.description, s.section_id, s.label
    FROM order_items oi JOIN order_sections s USING (section_id) WHERE oi.order_id = $1 AND s.is_auto ORDER BY oi.line_no`, [id])).rows;
  let rows = await closures();
  // Snap lock gets none; 24 PBR panels -> 24 inner + 24 outer PBR closures; 6 Tuff Rib -> 6 + 6, each its own line.
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.pieces, r.label]),
    [[pbrIn, 25, 'Closures'], [pbrOut, 25, 'Closures'], [tuffIn, 10, 'Closures'], [tuffOut, 10, 'Closures']]); // sold in 5s
  assert.strictEqual(rows[0].unit_price, await price(pbrIn));
  assert.strictEqual(rows[0].description, 'Inside: 1 for each of 24 PBR Panel pieces; 24 rounded up to sell in 5s');
  assert.strictEqual(rows[1].description, 'Outside: 1 for each of 24 PBR Panel pieces; 24 rounded up to sell in 5s');
  const { rows: [o] } = await query('SELECT closures, accessories_checked FROM orders WHERE order_id = $1', [id]);
  assert.deepStrictEqual([o.closures, o.accessories_checked], ['standard', true]);

  // Vented: the inside closures stay, the outside ones are vented. The section keeps its place.
  out = await (await post(`/orders/${id}`, order('vented', rows[0].section_id))).json();
  assert.ok(out.ok, out.error);
  rows = await closures();
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.pieces]), [[pbrIn, 25], [vented, 30], [tuffIn, 10]]);

  // None: no closures section at all.
  out = await (await post(`/orders/${id}`, order('none', rows[0].section_id))).json();
  assert.ok(out.ok, out.error);
  assert.deepStrictEqual(await closures(), []);

  // In the shop the counts can be changed (0 takes a line off), and lines can be added under them.
  const universal = await productId('ACC-UNIVERSAL-CLOSURE');
  const withAdded = (o) => ({ ...o, sections: [...o.sections.slice(0, 2),
    { area: 'other', label: 'Closures', auto: true, items: [{ product_id: universal, pieces: 3, unit_price: 2.30 }] }] });
  out = await (await post(`/orders/${id}`, withAdded({ ...order('standard'), closure_qty: { [pbrIn]: 30, [tuffOut]: 0 } }))).json();
  assert.ok(out.ok, out.error);
  rows = await closures();
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.pieces]), [[pbrIn, 30], [pbrOut, 25], [tuffIn, 10], [universal, 3]]);
  assert.match(rows[0].description, /\(changed from 25\)$/);
  const { rows: added } = await query('SELECT product_id, is_added FROM order_items WHERE order_id = $1 AND is_added', [id]);
  assert.deepStrictEqual(added.map((r) => r.product_id), [universal]);
});

test('reports: Admins and Managers only; status changes are logged; lost reasons and win rate count', async () => {
  const manager = await signIn('manager');
  const sales = await signIn('sales');
  const prod = await signIn('production');
  const as = (cookie, path, body) => fetch(base + path, { redirect: 'manual', ...(body
    ? { method: 'POST', headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() }
    : { headers: { cookie } }) });
  assert.strictEqual((await as(manager, '/reports')).status, 200);
  assert.strictEqual((await as(sales, '/reports')).status, 403);
  assert.strictEqual((await as(prod, '/reports')).status, 403);

  const name = `Report Co ${Date.now()}`;
  const { rows: [c] } = await query('INSERT INTO customers (display_name) VALUES ($1) RETURNING customer_id', [name]);
  const quote = async () => {
    const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01',
      sections: [{ area: 'wall', items: [{ product_id: await productId('PNL-PBR-26'), pieces: 4, length_in: 150, unit_price: 5 }] }] });
    return Number((await res.json()).redirect.split('/').pop());
  };
  const won = await quote();
  const lostId = await quote();
  await as(manager, `/orders/${won}/status`, { status: 'confirmed' });
  await as(manager, `/orders/${lostId}/status`, { status: 'cancelled', lost_reason: 'price' });

  const { rows: hist } = await query(
    'SELECT from_status, to_status FROM order_status_history WHERE order_id = $1 ORDER BY history_id', [won]);
  assert.deepStrictEqual(hist, [{ from_status: null, to_status: 'quote' }, { from_status: 'quote', to_status: 'confirmed' }]);
  const { rows: [l] } = await query('SELECT lost_reason, approved_at, cancelled_at FROM orders WHERE order_id = $1', [lostId]);
  assert.strictEqual(l.lost_reason, 'price');
  assert.strictEqual(l.approved_at, null);
  assert.ok(l.cancelled_at);
  assert.ok((await query('SELECT approved_at FROM orders WHERE order_id = $1', [won])).rows[0].approved_at);

  const page = await (await as(manager, '/reports?range=month')).text();
  assert.match(page, /Quote win rate/);
  assert.match(page, /Price/);
  const csv = await (await as(manager, '/reports?range=month&csv=customers')).text();
  const row = csv.split('\r\n').find((r) => r.startsWith(name));
  // 4 panels x 12.5' = 50 ft at $5 = $250; 1 of 2 answered quotes won.
  assert.match(row, /,250,/);
  assert.match(row, /,50,/);
  assert.match((await as(manager, '/reports?range=month&csv=lost')).headers.get('content-type'), /text\/csv/);
});

test('supplies: receive, count, open orders, completed orders take them out and reopening puts them back', async () => {
  const boot = await productId('BOOT-1-ZIP');
  const screw = await productId('SCR-10-1-5-WOODTITE-SCREWS');
  const { rows: [col] } = await query("INSERT INTO colors (name) VALUES ('Supply ' || gen_random_uuid()) RETURNING color_id");
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body).toString() });
  const onHand = async (p, c) => (await query(
    'SELECT qty_on_hand FROM supply_stock WHERE product_id = $1 AND color_id IS NOT DISTINCT FROM $2', [p, c])).rows[0]?.qty_on_hand;
  const start = (await onHand(boot, null)) || 0;

  await form('/supplies', { product_id: boot, what: 'receive', qty: '10', note: 'PO 55' });
  assert.strictEqual(await onHand(boot, null), start + 10);
  await form('/supplies', { product_id: screw, color_id: col.color_id, what: 'count', qty: '6' });
  assert.strictEqual(await onHand(screw, col.color_id), 6);
  await form('/supplies', { product_id: screw, color_id: col.color_id, what: 'adjust', qty: '1' });
  assert.strictEqual(await onHand(screw, col.color_id), 5);
  assert.strictEqual((await form('/supplies', { product_id: boot, what: 'receive', qty: '1' }, await signIn('sales'))).status, 403);

  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Supply ' || gen_random_uuid()) RETURNING customer_id");
  const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'other', items: [
    { product_id: boot, pieces: 3, unit_price: 20 },
    { product_id: screw, color_id: col.color_id, pieces: 2, unit_price: 40 }] }] });
  const id = Number((await res.json()).redirect.split('/').pop());
  const setStatus = (status) => form(`/orders/${id}/status`, { status, tick_all: '1' });

  await setStatus('confirmed');
  let page = await (await fetch(`${base}/supplies`)).text();
  assert.match(page, /On orders/);
  await addPhotos(id);
  await packAll(id);
  await setStatus('completed');
  assert.strictEqual(await onHand(boot, null), start + 7);
  assert.strictEqual(await onHand(screw, col.color_id), 3);
  await setStatus('completed'); // no double count
  assert.strictEqual(await onHand(boot, null), start + 7);
  await setStatus('ready'); // reopened: back on the shelf
  assert.strictEqual(await onHand(boot, null), start + 10);
  assert.strictEqual(await onHand(screw, col.color_id), 5);
  await setStatus('completed');
  assert.strictEqual(await onHand(screw, col.color_id), 3);

  const { rows: [s] } = await query('SELECT supply_id FROM supply_stock WHERE product_id = $1 AND color_id = $2', [screw, col.color_id]);
  await form(`/supplies/${s.supply_id}/settings`, { reorder_at: '4', location: 'Shelf B' });
  page = await (await fetch(`${base}/supplies?show=low`)).text();
  assert.match(page, /Woodtite/);
  page = await (await fetch(`${base}/supplies/${s.supply_id}`)).text();
  assert.match(page, /Shelf B/);
  assert.match(page, /Order completed/);
});

test('tools: add a tool with a new rental item, rent it on a quote, check it out and back in', async () => {
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body).toString() });
  const tag = `T${Date.now()}`;
  const rentalName = `Seamer ${tag} rental`;
  let res = await form('/tools', { name: 'Hand seamer', tag, rental_product_id: 'new', new_rental_name: rentalName, new_rental_price: '25' });
  assert.match(res.headers.get('location'), /^\/tools\/\d+\?saved=1$/);
  const toolId = Number(res.headers.get('location').match(/\d+/)[0]);
  const { rows: [p] } = await query('SELECT p.product_id, p.name, p.is_rental, cp.unit_price FROM products p JOIN v_current_prices cp USING (product_id) WHERE p.name = $1',
    [`${rentalName} (per day)`]);
  assert.strictEqual(p.is_rental, true);
  assert.strictEqual(p.unit_price, 25);
  res = await form('/tools', { name: 'Second seamer', tag, rental_product_id: p.product_id });
  assert.match(res.headers.get('location'), /error=.*tag/);
  const { rows: [shopTool] } = await query("INSERT INTO tools (name, rental_product_id) VALUES ('Spare seamer', $1) RETURNING tool_id", [p.product_id]);
  await query("UPDATE tools SET status = 'repair' WHERE tool_id = $1", [shopTool.tool_id]);

  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Renter ' || gen_random_uuid()) RETURNING customer_id");
  res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'other', items: [
    { product_id: p.product_id, pieces: 3, unit_price: 25 }] }] });
  const id = Number((await res.json()).redirect.split('/').pop());
  const { rows: [line] } = await query('SELECT order_item_id, line_total FROM order_items WHERE order_id = $1', [id]);
  assert.strictEqual(line.line_total, 75);
  let page = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(page, /approve the quote to check it out/);

  await form(`/orders/${id}/status`, { status: 'confirmed' });
  page = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(page, /Picked up/);
  assert.doesNotMatch(page, /Spare seamer/); // in for repair
  res = await form(`/orders/${id}/rentals`, { order_item_id: line.order_item_id, tool_id: shopTool.tool_id, due_back: '2030-01-04' });
  assert.match(res.headers.get('location'), /rental_error/);
  res = await form(`/orders/${id}/rentals`, { order_item_id: line.order_item_id, tool_id: toolId, due_back: '2020-01-04' });
  assert.doesNotMatch(res.headers.get('location'), /rental_error/);
  res = await form(`/orders/${id}/rentals`, { order_item_id: line.order_item_id, tool_id: toolId, due_back: '2030-01-04' });
  assert.match(decodeURIComponent(res.headers.get('location')), /already out/);
  page = await (await fetch(`${base}/tools`)).text();
  assert.match(page, /Out with Renter/);
  assert.match(page, /overdue/);

  const { rows: [r] } = await query('SELECT rental_id FROM tool_rentals WHERE order_id = $1', [id]);
  await form(`/orders/${id}/rentals/${r.rental_id}/return`, { note: 'Good shape' });
  const { rows: [after] } = await query('SELECT returned_at, return_note FROM tool_rentals WHERE rental_id = $1', [r.rental_id]);
  assert.ok(after.returned_at);
  assert.strictEqual(after.return_note, 'Good shape');
  page = await (await fetch(`${base}/tools/${toolId}`)).text();
  assert.match(page, /Available/);
  assert.match(page, /Good shape/);
});

test('supply costs: receipts blend into an average cost; orders carry that cost into Reports', async () => {
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body).toString() });
  const { rows: [p] } = await query(`INSERT INTO products (sku, name, category, pricing_unit, taxable, track_stock)
    VALUES ('CAULK-' || gen_random_uuid(), 'Caulk ' || gen_random_uuid(), 'accessory', 'each', true, true) RETURNING product_id, name`);
  await query("INSERT INTO product_prices (product_id, unit_price, effective_from) VALUES ($1, 6, current_date - 1)", [p.product_id]);
  const stock = async () => (await query('SELECT supply_id, qty_on_hand, avg_cost FROM supply_stock WHERE product_id = $1', [p.product_id])).rows[0];
  await form('/supplies', { product_id: p.product_id, what: 'receive', qty: '10', unit_cost: '2' });
  await form('/supplies', { product_id: p.product_id, what: 'receive', qty: '10', unit_cost: '4' });
  assert.deepStrictEqual(await stock().then((s) => [s.qty_on_hand, s.avg_cost]), [20, 3]);
  // Production can count but can't set costs.
  await form('/supplies', { product_id: p.product_id, what: 'count', qty: '20', unit_cost: '99' }, await signIn('production'));
  assert.strictEqual((await stock()).avg_cost, 3);

  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Caulk ' || gen_random_uuid()) RETURNING customer_id");
  const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'other', items: [
    { product_id: p.product_id, pieces: 4, unit_price: 6 }] }] });
  const id = Number((await res.json()).redirect.split('/').pop());
  await form(`/orders/${id}/status`, { status: 'confirmed' });
  await addPhotos(id);
  await packAll(id);
  await form(`/orders/${id}/status`, { status: 'completed', tick_all: '1' });
  const { rows: [t] } = await query("SELECT qty_delta, unit_cost FROM supply_transactions WHERE order_id = $1", [id]);
  assert.deepStrictEqual([t.qty_delta, t.unit_cost], [-4, 3]);

  const s = await stock();
  assert.match(await (await fetch(`${base}/supplies/${s.supply_id}`)).text(), /50% margin/);
  const csv = await (await fetch(`${base}/reports?range=month&csv=supplies`)).text();
  const row = csv.split('\r\n').find((r) => r.startsWith(p.name));
  assert.match(row, /,4,each,12,24,50$/);
  assert.match(await (await fetch(`${base}/reports`)).text(), /Inventory at cost/);
});

test('barcodes: labels print, scans open the right page, pack and check catches wrong bundles', async () => {
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body).toString() });
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Packer ' || gen_random_uuid()) RETURNING customer_id");
  const make = async () => {
    const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'wall', items: [
      { product_id: await productId('PNL-PBR-26'), pieces: 4, length_in: 150, unit_price: 5 },
      { product_id: await productId('BOOT-1-ZIP'), pieces: 2, unit_price: 20 }] }] });
    const id = Number((await res.json()).redirect.split('/').pop());
    const { rows } = await query('SELECT order_item_id FROM order_items WHERE order_id = $1 ORDER BY line_no', [id]);
    const { rows: [o] } = await query('SELECT order_number FROM orders WHERE order_id = $1', [id]);
    return { id, number: o.order_number, lines: rows.map((r) => r.order_item_id) };
  };
  const quote = await make();
  const a = await make();
  const b = await make();
  // Ordered: bundles are made with the work orders (finding 27: not when a page opens).
  await form(`/orders/${a.id}/status`, { status: 'confirmed' });
  await form(`/orders/${b.id}/status`, { status: 'confirmed' });

  const labels = await (await fetch(`${base}/labels/order/${a.id}`)).text();
  assert.match(labels, /<svg/);
  assert.match(labels, /<div class="code">B\d+<\/div>/);
  for (const p of ['/labels/coils', '/labels/supplies', '/labels/tools']) assert.strictEqual((await fetch(base + p)).status, 200, p);

  let res = await fetch(`${base}/scan?code=${encodeURIComponent(`https://www.hpcmcrm.net/s/${a.number}`)}`, { redirect: 'manual' });
  assert.strictEqual(res.headers.get('location'), `/orders/${a.id}`);
  res = await fetch(`${base}/s/L${a.lines[1]}`, { redirect: 'manual' });
  assert.strictEqual(res.headers.get('location'), `/orders/${a.id}/pack`);
  assert.strictEqual((await fetch(`${base}/scan?code=nope-123`)).status, 404);

  const pack = (code, extra = {}) => form(`/orders/${a.id}/pack`, { code, ...extra }).then((r) => decodeURIComponent(r.headers.get('location')));
  assert.match(await form(`/orders/${quote.id}/pack`, { code: `L${quote.lines[0]}` }).then((r) => decodeURIComponent(r.headers.get('location'))), /isn't open for packing/); // still a quote
  await form(`/orders/${a.id}/status`, { status: 'confirmed' });
  assert.match(await pack(`L${b.lines[0]}`), new RegExp(`WRONG ORDER.*${b.number}`));
  assert.match(await pack(`https://www.hpcmcrm.net/s/L${a.lines[0]}`), /ok=Line 1.*1 to go/);
  assert.match(await pack(`L${a.lines[0]}`), /already checked/);
  res = await form(`/orders/${a.id}/pack/complete`, {});
  assert.match(decodeURIComponent(res.headers.get('location')), /aren't checked/);
  assert.match(await pack(`L${a.lines[1]}`), /All bundles checked/);
  // Every line needs a length check photo before it's ready.
  assert.match(await (await fetch(`${base}/orders/${a.id}/pack`)).text(), /Now take the length check photos/);
  res = await form(`/orders/${a.id}/pack/complete`, {});
  assert.match(decodeURIComponent(res.headers.get('location')), /length check photo/);
  assert.strictEqual((await form(`/orders/${a.id}/pack`, { code: `L${a.lines[1]}` }, await signIn('sales'))).status, 403);
  await addPhotos(a.id);
  assert.match(await (await fetch(`${base}/orders/${a.id}/pack`)).text(), /Mark ready for pickup/);
  await form(`/orders/${a.id}/pack/complete`, {});
  const { rows: [done] } = await query('SELECT status, inspected_by FROM orders WHERE order_id = $1', [a.id]);
  assert.strictEqual(done.status, 'ready');
  assert.ok(done.inspected_by);
  // Scanning the whole-order label of a ready order opens pickup.
  res = await fetch(`${base}/scan?code=${a.number}`, { redirect: 'manual' });
  assert.strictEqual(res.headers.get('location'), `/orders/${a.id}/handoff`);
  assert.match(await (await fetch(`${base}/orders/${a.id}/handoff`)).text(), /Mark picked up/);
  await form(`/orders/${a.id}/handoff`, { tick_all: '1', method: 'pickup', received_by: 'Joe Smith', note: 'Flatbed' });
  const { rows: [gone] } = await query(`SELECT status, handoff_method, received_by, handed_off_at, delivered_on
    FROM orders WHERE order_id = $1`, [a.id]);
  assert.strictEqual(gone.status, 'completed');
  assert.strictEqual(gone.handoff_method, 'pickup');
  assert.strictEqual(gone.received_by, 'Joe Smith');
  assert.ok(gone.handed_off_at && gone.delivered_on);
  assert.match(await (await fetch(`${base}/orders/${a.id}`)).text(), /Picked up.*received by Joe Smith/s);
  const { rows: [took] } = await query("SELECT count(*)::int AS n FROM supply_transactions WHERE order_id = $1 AND txn_type = 'order'", [a.id]);
  assert.strictEqual(took.n, 1);

  // Editing an order clears its checks.
  await form(`/orders/${b.id}/status`, { status: 'confirmed' });
  await form(`/orders/${b.id}/pack`, { code: `L${b.lines[0]}` });
  await changeOrder(b.id, { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'wall', items: [
    { order_item_id: b.lines[0], product_id: await productId('PNL-PBR-26'), pieces: 5, length_in: 150, unit_price: 5 }] }] });
  const { rows: [cleared] } = await query('SELECT count(*)::int AS n FROM order_items WHERE order_id = $1 AND packed_at IS NOT NULL', [b.id]);
  assert.strictEqual(cleared.n, 0);
});

test('bundles: drip edge splits into bundles of 10, the split can change, each bundle label is scanned', async () => {
  const form = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() })
    .then((r) => decodeURIComponent(r.headers.get('location') || ''));
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Bundler ' || gen_random_uuid()) RETURNING customer_id");
  const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'trim', items: [
    { product_id: await productId('TRM-D-STYLE-90'), pieces: 26, length_in: 120, unit_price: 10 }] }] });
  const id = Number((await res.json()).redirect.split('/').pop());
  await form(`/orders/${id}/status`, { status: 'confirmed' });
  const page = await (await fetch(`${base}/orders/${id}/pack`)).text();
  assert.match(page, /value="10, 10, 6"/);
  const { rows: [line] } = await query('SELECT order_item_id FROM order_items WHERE order_id = $1', [id]);
  const bundles = async () => (await query('SELECT bundle_id, pieces FROM order_bundles WHERE order_item_id = $1 ORDER BY seq', [line.order_item_id])).rows;
  assert.deepStrictEqual((await bundles()).map((b) => b.pieces), [10, 10, 6]);
  const labels = await (await fetch(`${base}/labels/order/${id}`)).text();
  assert.match(labels, /bundle 3 of 3/);
  assert.match(labels, /6 × 10&#39; 0&quot; D style 90/);

  assert.match(await form(`/orders/${id}/pack`, { code: `L${line.order_item_id}` }), /in 3 bundles/);
  assert.match(await form(`/orders/${id}/pack/bundles`, { order_item_id: line.order_item_id, split: '13, 12' }), /add up to 25/);
  assert.match(await form(`/orders/${id}/pack/bundles`, { order_item_id: line.order_item_id, split: '12' }),
    /3 bundles: 12 \+ 12 \+ 2.*12 per bundle is now the usual/);
  assert.strictEqual((await query('SELECT bundle_size FROM products WHERE product_id = $1', [await productId('TRM-D-STYLE-90')])).rows[0].bundle_size, 12);
  await query("UPDATE products SET bundle_size = 10 WHERE sku = 'TRM-D-STYLE-90'");
  assert.match(await form(`/orders/${id}/pack/bundles`, { order_item_id: line.order_item_id, split: '13, 13' }), /2 bundles: 13 \+ 13/);
  const [b1, b2] = await bundles();
  assert.match(await form(`/orders/${id}/pack`, { code: `B${b1.bundle_id}` }), /bundle 1 of 2.*1 to go/);
  assert.match(await form(`/orders/${id}/pack/bundles`, { order_item_id: line.order_item_id, split: '26' }), /already has checked bundles/);
  assert.match(await form(`/orders/${id}/pack`, { code: `https://www.hpcmcrm.net/s/B${b2.bundle_id}` }), /All bundles checked/);
  assert.ok((await query('SELECT packed_at FROM order_items WHERE order_item_id = $1', [line.order_item_id])).rows[0].packed_at);
  await addPhotos(id);
  await form(`/orders/${id}/pack/complete`, {});
  assert.strictEqual((await query('SELECT status FROM orders WHERE order_id = $1', [id])).rows[0].status, 'ready');
});

test('handoff: unchecked bundles block pickup (no skipping since finding 19); delivery is recorded', async () => {
  const form = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() })
    .then((r) => decodeURIComponent(r.headers.get('location') || ''));
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Truck ' || gen_random_uuid()) RETURNING customer_id");
  const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', fulfillment: 'delivery', job_address_text: '123 Main St, Cheyenne WY', sections: [{ area: 'trim', items: [
    { product_id: await productId('TRM-D-STYLE-90'), pieces: 12, length_in: 120, unit_price: 10 }] }] });
  const id = Number((await res.json()).redirect.split('/').pop());
  assert.match(await form(`/orders/${id}/handoff`, { method: 'delivery' }), /This order is quote/);
  await form(`/orders/${id}/status`, { status: 'confirmed' });
  assert.match(await form(`/orders/${id}/handoff`, { method: 'delivery' }), /length check photo.*line 1/);
  await addPhotos(id);
  assert.match(await form(`/orders/${id}/handoff`, { method: 'delivery' }), /W1 hasn't been made yet/);
  // Finding 19: the old "send it without every bundle checked" box no longer skips Pack & check.
  assert.match(await form(`/orders/${id}/handoff`, { tick_all: '1', method: 'delivery', skip_check: '1' }), /checked in Pack & check/);
  assert.strictEqual((await query('SELECT status FROM orders WHERE order_id = $1', [id])).rows[0].status, 'confirmed', 'nothing changed');
  await packAll(id);
  assert.strictEqual(await form(`/orders/${id}/handoff`, { tick_all: '1', method: 'delivery', received_by: 'Site foreman' }), `/orders/${id}`);
  const { rows: [o] } = await query('SELECT status, handoff_method, received_by FROM orders WHERE order_id = $1', [id]);
  assert.deepStrictEqual(o, { status: 'completed', handoff_method: 'delivery', received_by: 'Site foreman' });
  assert.strictEqual((await fetch(`${base}/orders/${id}/handoff`, { headers: { cookie: await signIn('production') } })).status, 200);
});

test('QuickBooks: connect, customers both ways, webhook, completed order becomes an invoice', async () => {
  const qbo = require('../src/qbo');
  const crypto = require('crypto');
  Object.assign(process.env, { QBO_CLIENT_ID: 'test-id', QBO_CLIENT_SECRET: 'test-secret', QBO_WEBHOOK_TOKEN: 'verify-me' });
  const realm = `9130${Date.now()}`;
  const run = Date.now();
  // A pretend QuickBooks company.
  const qb = { customers: new Map(), items: new Map(), invoices: new Map(), estimates: new Map(), accounts: new Map(), vendors: new Set([`Metal Supplier ${run}`]), next: 1 };
  const addCustomer = (c) => { const id = String(qb.next++); qb.customers.set(id, { ...c, Id: id, SyncToken: '0', Active: true }); return id; };
  const qbOnly = addCustomer({ DisplayName: `QB Only Roofing ${run}`, PrimaryPhone: { FreeFormNumber: '307-555-0100' },
    BillAddr: { Line1: '1 Main St', City: 'Cheyenne', CountrySubDivisionCode: 'WY', PostalCode: '82001' } });
  addCustomer({ DisplayName: `Some Job ${run}`, Job: true, ParentRef: { value: qbOnly } });
  addCustomer({ DisplayName: `Sample Shop ${run}` });
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const save = (map, body) => {
    const old = body.Id && map.get(body.Id);
    const id = old ? body.Id : String(qb.next++);
    const rec = { ...(body.sparse && old ? old : {}), ...body, Id: id, SyncToken: old ? String(Number(old.SyncToken) + 1) : '0' };
    if (rec.Active === undefined) rec.Active = true;
    map.set(id, rec);
    return rec;
  };
  const realFetchQbo = qbo.io.fetch;
  qbo.io.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname === 'oauth.platform.intuit.com') return reply(200, { access_token: 'a1', refresh_token: 'r1', expires_in: 3600, x_refresh_token_expires_in: 8640000 });
    if (u.hostname === 'developer.api.intuit.com') return reply(200, {});
    assert.strictEqual(u.hostname, 'sandbox-quickbooks.api.intuit.com');
    assert.strictEqual(opts.headers.Authorization, 'Bearer a1');
    const path = u.pathname.replace(`/v3/company/${realm}/`, '');
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (path === `companyinfo/${realm}`) return reply(200, { CompanyInfo: { CompanyName: 'Sandbox Co' } });
    // The company's invoice custom fields: #2 is turned on and named "P.O. Number".
    if (path === 'preferences' && qb.noPrefs) return reply(200, { Preferences: {} });
    if (path === 'preferences') return reply(200, { Preferences: { SalesFormsPrefs: { CustomField: [
      { CustomField: [{ Name: 'SalesFormsPrefs.UseSalesCustomName1', Type: 'BooleanType', BooleanValue: false },
        { Name: 'SalesFormsPrefs.UseSalesCustomName2', Type: 'BooleanType', BooleanValue: true }] },
      { CustomField: [{ Name: 'SalesFormsPrefs.SalesCustomName1', Type: 'StringType', StringValue: 'Crew' },
        { Name: 'SalesFormsPrefs.SalesCustomName2', Type: 'StringType', StringValue: 'P.O. Number' }] }] } } });
    if (path === 'customer' && !body.Id && qb.vendors.has(body.DisplayName)) {
      return reply(400, { Fault: { Error: [{ Message: 'Duplicate Name Exists Error', Detail: 'The name supplied already exists. : null', code: '6240' }] } });
    }
    if (path === 'customer') return reply(200, { Customer: save(qb.customers, body) });
    if (path === 'item') return reply(200, { Item: save(qb.items, body) });
    if (path === 'account') return reply(200, { Account: save(qb.accounts, body) });
    if (path === 'invoice') { qb.lastInvoiceUrl = url; return reply(200, { Invoice: save(qb.invoices, body) }); }
    let m = path.match(/^(customer|invoice|estimate)\/([\w-]+)$/);
    if (m) {
      const rec = { customer: qb.customers, invoice: qb.invoices, estimate: qb.estimates }[m[1]].get(m[2]);
      return rec ? reply(200, { [m[1][0].toUpperCase() + m[1].slice(1)]: rec })
        : reply(400, { Fault: { Error: [{ Message: 'Object Not Found' }] } });
    }
    if (path === 'query') {
      const q = u.searchParams.get('query');
      m = q.match(/from Account where Name = '([^']*)'/);
      if (m) return reply(200, { QueryResponse: { Account: [...qb.accounts.values()].filter((a) => a.Name === m[1]) } });
      if (/from Account/.test(q)) return reply(200, { QueryResponse: { Account: [{ Id: '79', Name: 'Sales of Product Income' }] } });
      m = q.match(/from (Customer|Item) where (?:DisplayName|Name) = '((?:[^'\\]|\\.)*)'( and Active = false)?/);
      if (m) {
        const name = m[2].replace(/\\(.)/g, '$1');
        const map = m[1] === 'Customer' ? qb.customers : qb.items;
        const hits = [...map.values()].filter((r) => (r.DisplayName || r.Name) === name && (m[3] ? r.Active === false : r.Active !== false));
        return reply(200, { QueryResponse: { [m[1]]: hits } });
      }
      if (/from Customer startposition/.test(q)) return reply(200, { QueryResponse: { Customer: [...qb.customers.values()] } });
      // Recent invoices, read with the newer custom fields, to find the PO box.
      if (/from Invoice orderby/.test(q)) {
        assert.strictEqual(u.searchParams.get('include'), 'enhancedAllCustomFields');
        return reply(200, { QueryResponse: { Invoice: qb.poInvoices || [...qb.invoices.values()] } });
      }
      m = q.match(/select Id, Balance from Invoice where Id in \(([^)]*)\)/);
      if (m) {
        const ids = m[1].split(',').map((x) => x.trim().replace(/'/g, ''));
        return reply(200, { QueryResponse: { Invoice: ids.map((x) => qb.invoices.get(x)).filter(Boolean).map((i) => ({ Id: i.Id, Balance: i.Balance })) } });
      }
      m = q.match(/from Invoice where DocNumber = '([^']*)'/);
      if (m) return reply(200, { QueryResponse: { Invoice: [...qb.invoices.values()].filter((i) => i.DocNumber === m[1]) } });
      m = q.match(/from (CreditMemo|SalesReceipt|RefundReceipt) where DocNumber = '([^']*)'/);
      if (m) return reply(200, { QueryResponse: { [m[1]]: (qb.otherDocs || []).filter((d) => d.type === m[1] && d.DocNumber === m[2]) } });
      m = q.match(/from Estimate where DocNumber = '([^']*)'/);
      if (m) return reply(200, { QueryResponse: { Estimate: [...qb.estimates.values()].filter((e) => e.DocNumber === m[1]) } });
    }
    if (path === 'cdc') {
      if (u.searchParams.get('entities') === 'Estimate') return reply(200, { CDCResponse: [{ QueryResponse: [{ Estimate: [...qb.estimates.values()] }] }] });
      return reply(200, { CDCResponse: [{ QueryResponse: [{ Customer: [] }] }] });
    }
    throw new Error(`pretend QuickBooks doesn't know ${opts.method || 'GET'} ${path}`);
  };
  const form = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() })
    .then((r) => decodeURIComponent(r.headers.get('location') || ''));
  try {
    assert.match(await (await fetch(`${base}/admin/quickbooks`)).text(), /Connect to QuickBooks/);
    const go = new URL(await form('/qbo/connect', {}));
    assert.strictEqual(go.hostname, 'appcenter.intuit.com');
    assert.strictEqual(go.searchParams.get('scope'), 'com.intuit.quickbooks.accounting');
    const back = await fetch(`${base}/qbo/callback?code=c1&state=${go.searchParams.get('state')}&realmId=${realm}`, { redirect: 'manual' });
    assert.match(decodeURIComponent(back.headers.get('location')), /Connected/);
    // The same link can't be used twice.
    const again = await fetch(`${base}/qbo/callback?code=c1&state=${go.searchParams.get('state')}&realmId=${realm}`, { redirect: 'manual' });
    assert.match(decodeURIComponent(again.headers.get('location')), /old or already used/);
    await qbo.idle();
    const { rows: [conn] } = await query('SELECT company_name, access_token FROM qbo_connection');
    assert.strictEqual(conn.company_name, 'Sandbox Co');
    // (Was "doesn't include 'a1'", which failed now and then when the random ciphertext did.)
    assert.ok(conn.access_token !== 'a1' && conn.access_token.length > 20, 'tokens are stored encrypted');

    // QuickBooks -> CRM: the QuickBooks customer and its address came in; its job didn't.
    const { rows: [pulled] } = await query(`SELECT c.customer_id, c.phone, a.city FROM customers c
      LEFT JOIN customer_addresses a ON a.customer_id = c.customer_id AND a.address_type = 'billing'
      WHERE c.qbo_customer_id = $1`, [qbOnly]);
    assert.deepStrictEqual({ phone: pulled.phone, city: pulled.city }, { phone: '307-555-0100', city: 'Cheyenne' });
    assert.strictEqual((await query('SELECT count(*)::int AS n FROM customers WHERE display_name = $1', [`Some Job ${run}`])).rows[0].n, 0);
    // CRM -> QuickBooks: customers already in the CRM went over.
    const { rows: [left] } = await query('SELECT count(*)::int AS n FROM customers WHERE active AND qbo_customer_id IS NULL');
    assert.strictEqual(left.n, 0);

    // A new CRM customer goes straight to QuickBooks.
    const name = `Front Range Roofing ${run}`;
    const created = await form('/customers', { display_name: name, phone: '307-555-0199', email: 'fr@example.com', tax_exempt: '1' });
    await qbo.idle();
    const customerId = Number(created.split('/').pop());
    const inQb = [...qb.customers.values()].find((c) => c.DisplayName === name);
    assert.deepStrictEqual([inQb.PrimaryPhone.FreeFormNumber, inQb.PrimaryEmailAddr.Address, inQb.Taxable], ['307-555-0199', 'fr@example.com', false]);
    assert.match(await (await fetch(`${base}/customers/${customerId}`)).text(), /Matched/);

    // A vendor already has this name in QuickBooks: the customer becomes "Name (Customer)" there and keeps its name here.
    const vendorName = `Metal Supplier ${run}`;
    const vc = Number((await form('/customers', { display_name: vendorName })).split('/').pop());
    await qbo.idle();
    const vid = [...qb.customers.values()].find((x) => x.DisplayName === `${vendorName} (Customer)`)?.Id;
    assert.ok(vid, 'created with (Customer)');
    await form(`/customers/${vc}`, { display_name: vendorName, phone: '307-555-0333' });
    await qbo.idle();
    const vq = qb.customers.get(vid);
    assert.strictEqual(vq.DisplayName, `${vendorName} (Customer)`);
    assert.strictEqual(vq.PrimaryPhone.FreeFormNumber, '307-555-0333');
    await qbo.pullCustomer(vq);
    const { rows: [vrow] } = await query('SELECT display_name, qbo_last_error FROM customers WHERE customer_id = $1', [vc]);
    assert.deepStrictEqual(vrow, { display_name: vendorName, qbo_last_error: null });

    // Changed in QuickBooks: the webhook brings it back, signed or refused.
    inQb.PrimaryPhone = { FreeFormNumber: '307-555-0222' };
    inQb.SyncToken = '5';
    const hook = JSON.stringify({ eventNotifications: [{ realmId: realm, dataChangeEvent: { entities: [{ name: 'Customer', id: inQb.Id, operation: 'Update' }] } }] });
    const sign = (s) => crypto.createHmac('sha256', 'verify-me').update(s).digest('base64');
    assert.strictEqual((await fetch(`${base}/qbo/webhook`, { method: 'POST', anonymous: true, body: hook, headers: { 'intuit-signature': 'nope' } })).status, 401);
    assert.strictEqual((await fetch(`${base}/qbo/webhook`, { method: 'POST', anonymous: true, body: hook, headers: { 'intuit-signature': sign(hook) } })).status, 200);
    await qbo.idle();
    assert.strictEqual((await query('SELECT phone FROM customers WHERE customer_id = $1', [customerId])).rows[0].phone, '307-555-0222');

    // QuickBooks -> CRM: a new estimate becomes a quote. A CRM item keeps its product; anything else
    // comes in as "Item from QuickBooks"; delivery and discount go to their own boxes.
    const E = (n) => `E${n}-${run}`;
    const boot = (await query("SELECT product_id, name FROM products WHERE sku = 'BOOT-7-PIPE-BOOT'")).rows[0];
    const estimate = { Id: E(1), DocNumber: '1001', TxnStatus: 'Pending', CustomerRef: { value: qbOnly }, ExpirationDate: '2030-02-01',
      CustomerMemo: { value: 'Thanks!' }, Line: [
        { DetailType: 'SalesItemLineDetail', Amount: 25, SalesItemLineDetail: { ItemRef: { value: 'Q50', name: boot.name }, Qty: 10, UnitPrice: 2.5 } },
        { DetailType: 'SalesItemLineDetail', Amount: 80, Description: 'Gold leaf', SalesItemLineDetail: { ItemRef: { value: 'Q51', name: 'Custom Widget' }, Qty: 2, UnitPrice: 40 } },
        { DetailType: 'SalesItemLineDetail', Amount: 50, SalesItemLineDetail: { ItemRef: { value: 'Q52', name: 'Delivery' }, Qty: 1, UnitPrice: 50 } },
        { DetailType: 'SubTotalLineDetail', Amount: 155 },
        { DetailType: 'DiscountLineDetail', Amount: 5, DiscountLineDetail: { PercentBased: false } },
      ] };
    qb.estimates.set(E(1), estimate);
    const estHook = (id) => JSON.stringify({ eventNotifications: [{ realmId: realm, dataChangeEvent: { entities: [{ name: 'Estimate', id, operation: 'Update' }] } }] });
    const sendHook = async (h) => { await fetch(`${base}/qbo/webhook`, { method: 'POST', anonymous: true, body: h, headers: { 'intuit-signature': sign(h) } }); await qbo.idle(); };
    await sendHook(estHook(E(1)));
    const quoteFromQb = async () => (await query(`SELECT o.order_id, o.status, o.created_by, o.customer_id, o.quote_expires_on::text AS expires,
        t.lines_subtotal, t.delivery_charge, t.discount_amount FROM orders o JOIN v_order_totals t USING (order_id) WHERE o.qbo_estimate_id = $1`, [E(1)])).rows[0];
    let eq = await quoteFromQb();
    assert.deepStrictEqual({ ...eq, order_id: undefined }, { order_id: undefined, status: 'quote', created_by: 'QuickBooks', customer_id: pulled.customer_id,
      expires: '2030-02-01', lines_subtotal: 105, delivery_charge: 50, discount_amount: 5 });
    const estLines = async () => (await query(`SELECT p.sku, oi.pieces::float AS pieces, oi.unit_price::float AS price, oi.description, oi.qbo_item_id
      FROM order_items oi JOIN products p USING (product_id) WHERE oi.order_id = $1 ORDER BY oi.qbo_item_id`, [eq.order_id])).rows;
    assert.deepStrictEqual(await estLines(), [
      { sku: 'BOOT-7-PIPE-BOOT', pieces: 10, price: 2.5, description: null, qbo_item_id: 'Q50' },
      { sku: 'QBO-ITEM', pieces: 2, price: 40, description: 'Custom Widget: Gold leaf', qbo_item_id: 'Q51' }]);
    // Changed in QuickBooks before anyone touches it here: the quote follows.
    estimate.Line[0] = { ...estimate.Line[0], Amount: 30, SalesItemLineDetail: { ...estimate.Line[0].SalesItemLineDetail, Qty: 12 } };
    await sendHook(estHook(E(1)));
    assert.strictEqual((await estLines())[0].pieces, 12);
    // Once changed in the CRM, the CRM's version stands.
    await query("UPDATE orders SET updated_by = 'Tyler' WHERE order_id = $1", [eq.order_id]);
    estimate.Line[0] = { ...estimate.Line[0], Amount: 50, SalesItemLineDetail: { ...estimate.Line[0].SalesItemLineDetail, Qty: 20 } };
    await sendHook(estHook(E(1)));
    assert.strictEqual((await estLines())[0].pieces, 12);
    // The regular check finds new estimates too; closed ones are left alone.
    qb.estimates.set(E(2), { ...estimate, Id: E(2), DocNumber: '1002' });
    qb.estimates.set(E(3), { ...estimate, Id: E(3), DocNumber: '1003', TxnStatus: 'Closed' });
    await query("UPDATE qbo_connection SET estimates_checked_at = now() - interval '1 hour'");
    await qbo.checkEstimates();
    assert.deepStrictEqual((await query('SELECT qbo_estimate_id FROM orders WHERE qbo_estimate_id = ANY($1)', [[E(2), E(3)]])).rows, [{ qbo_estimate_id: E(2) }]);
    // Accepted estimates come in too; bundles count as their lines.
    qb.estimates.set(E(4), { ...estimate, Id: E(4), DocNumber: `14${run}`, TxnStatus: 'Accepted', Line: [
      { DetailType: 'GroupLineDetail', GroupLineDetail: { Line: [estimate.Line[1]] } }] });
    await query("UPDATE qbo_connection SET estimates_checked_at = now() - interval '1 hour'");
    await qbo.checkEstimates();
    const { rows: [acc] } = await query('SELECT o.order_id, t.lines_subtotal FROM orders o JOIN v_order_totals t USING (order_id) WHERE qbo_estimate_id = $1', [E(4)]);
    assert.strictEqual(acc.lines_subtotal, 80);
    // A closed one can be brought in by number from Admin > QuickBooks.
    const byNumber = await fetch(`${base}/qbo/estimate`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ number: '1003' }) });
    assert.match(decodeURIComponent(byNumber.headers.get('location')), /^\/orders\/\d+\?note=Estimate 1003 is now quote HP-/);
    const missing = await fetch(`${base}/qbo/estimate`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ number: 'nope' }) });
    assert.match(decodeURIComponent(missing.headers.get('location')), /no estimate number nope/);
    // Invoicing it links (and so closes) the estimate, keeping the estimate's items.
    await query("UPDATE orders SET need_by = '2030-01-01' WHERE order_id = $1", [eq.order_id]);
    await form(`/orders/${eq.order_id}/status`, { status: 'confirmed' });
    await addPhotos(eq.order_id);
    await packAll(eq.order_id);
    await form(`/orders/${eq.order_id}/status`, { status: 'completed', tick_all: '1' });
    await qbo.idle();
    const estInv = qb.invoices.get((await query('SELECT qbo_invoice_id FROM orders WHERE order_id = $1', [eq.order_id])).rows[0].qbo_invoice_id);
    assert.deepStrictEqual(estInv.LinkedTxn, [{ TxnId: E(1), TxnType: 'Estimate' }]);
    assert.deepStrictEqual(estInv.Line.filter((l) => l.SalesItemLineDetail).slice(0, 2).map((l) => l.SalesItemLineDetail.ItemRef.value), ['Q50', 'Q51']);

    // A confirmed order becomes an invoice with the same number, lines, delivery and the CRM's tax;
    // completing it sends it again.
    const res = await post('/orders', { customer_id: pulled.customer_id, need_by: '2030-01-01', job_name: 'Barn', po_number: 'PO-7',
      delivery_charge: 75, sections: [{ area: 'roof', items: [
        { product_id: await productId('PNL-SL-26'), pieces: 10, length_in: 120, width_in: 18, unit_price: 3.65, rib: 'flat' }] }] });
    const id = Number((await res.json()).redirect.split('/').pop());
    await form(`/orders/${id}/status`, { status: 'confirmed' });
    await qbo.idle();
    // Not invoiced until it's Ready (Tyler 2026-11-16).
    assert.strictEqual((await query('SELECT qbo_invoice_id FROM orders WHERE order_id = $1', [id])).rows[0].qbo_invoice_id, null);
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /goes to QuickBooks when this order is Ready/);
    await addPhotos(id);
    // Ready means packed too (decision 8): every bundle checked first.
    assert.match(await form(`/orders/${id}/status`, { status: 'ready', tick_all: '1' }), /checked in Pack/);
    await packAll(id);
    await form(`/orders/${id}/status`, { status: 'ready', tick_all: '1' });
    await qbo.idle();
    const { rows: [early] } = await query('SELECT status, qbo_invoice_id FROM orders WHERE order_id = $1', [id]);
    assert.ok(early.qbo_invoice_id, 'invoiced when ready');
    assert.strictEqual(early.status, 'ready', 'a ready order stays in the shop steps');
    await form(`/orders/${id}/status`, { status: 'completed', tick_all: '1' });
    await qbo.idle();
    const { rows: [o] } = await query(`SELECT o.status, o.qbo_invoice_id, o.qbo_doc_number, o.order_number, o.qbo_sync_status, t.tax_amount
      FROM orders o JOIN v_order_totals t USING (order_id) WHERE o.order_id = $1`, [id]);
    assert.strictEqual(o.qbo_sync_status, 'synced');
    assert.strictEqual(o.status, 'completed', 'test company keeps orders Completed');
    const inv = qb.invoices.get(o.qbo_invoice_id);
    assert.strictEqual(inv.DocNumber, o.order_number);
    // Due Net 15 from pickup or delivery (here: completed today); payment asked for at pickup.
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
    const due = new Date(`${today}T12:00:00Z`); due.setUTCDate(due.getUTCDate() + 15);
    assert.strictEqual(inv.DueDate, due.toISOString().slice(0, 10));
    assert.match(inv.CustomerMemo.value, /Payment is requested at pickup or delivery/);
    assert.strictEqual(inv.CustomerRef.value, qbOnly);
    assert.deepStrictEqual(inv.Line.map((l) => [l.Amount, l.SalesItemLineDetail.Qty, l.SalesItemLineDetail.TaxCodeRef.value]),
      [[547.5, 150, 'TAX'], [75, 1, 'NON'], [200, 1, 'NON']]);
    assert.match(inv.Line[0].Description, /150\.00 sq ft/);
    assert.strictEqual(inv.TxnTaxDetail.TotalTax, o.tax_amount);
    assert.match(inv.CustomerMemo.value, /Job: Barn\nPO: PO-7/);
    // The PO also fills the invoice's own "P.O. Number" box (Tyler 2026-11-17).
    assert.deepStrictEqual(inv.CustomField, [{ DefinitionId: '2', Name: 'P.O. Number', Type: 'StringType', StringValue: 'PO-7' }]);
    assert.ok(!qb.lastInvoiceUrl.includes('enhancedAllCustomFields'));
    // A company on QuickBooks' newer custom fields: the box only shows on invoices read with
    // include=enhancedAllCustomFields, and is written the same way (Tyler 2026-12-07).
    qb.poInvoices = [{ Id: '1', CustomField: [{ DefinitionId: '1000000002', Name: 'Customer PO #', Type: 'StringType' }] }];
    assert.match(await form('/qbo/po-check', {}), /Found the PO box: "Customer PO #"/);
    await qbo.pushInvoice(id);
    assert.deepStrictEqual(qb.invoices.get(o.qbo_invoice_id).CustomField,
      [{ DefinitionId: '1000000002', Name: 'Customer PO #', Type: 'StringType', StringValue: 'PO-7' }]);
    assert.ok(qb.lastInvoiceUrl.includes('include=enhancedAllCustomFields'));
    assert.match(await (await fetch(`${base}/admin/quickbooks`)).text(), /Filled in "Customer PO #" \(QuickBooks custom field\)\. Last invoice with a PO \(HP-\d+\): QuickBooks kept it/);
    // No PO box anywhere: the page says which fields QuickBooks has.
    qb.poInvoices = [{ Id: '1', CustomField: [{ DefinitionId: '1000000003', Name: 'Crew lead', Type: 'StringType' }] }];
    const prefsWere = qb.noPrefs; qb.noPrefs = true;
    assert.match(await form('/qbo/po-check', {}), /Didn't find a PO box/);
    assert.match(await (await fetch(`${base}/admin/quickbooks`)).text(), /Not found\..*Fields QuickBooks showed: Crew lead/s);
    qb.noPrefs = prefsWere;
    qb.poInvoices = [];
    qbo.resetPoField();
    // Two price list items that land on the same QuickBooks product both use it (Tyler 2026-12-10:
    // "duplicate key value violates unique constraint products_qbo_item_id_key").
    {
      const { rows: [linked] } = await query('SELECT product_id, name, qbo_item_id, COALESCE(qbo_item_name, name) AS qn FROM products WHERE qbo_item_id IS NOT NULL LIMIT 1');
      const { rows: [other] } = await query('SELECT product_id, sku, taxable, category FROM products WHERE qbo_item_id IS NULL LIMIT 1');
      const shared = await qbo.productItem({ product_id: other.product_id, qbo_item_name: linked.qn, product_name: 'x',
        category: other.category, product_taxable: other.taxable, sku: other.sku });
      assert.strictEqual(shared, linked.qbo_item_id);
      await query('UPDATE products SET qbo_item_id = NULL WHERE product_id = $1', [other.product_id]);
    }
    // Paid in QuickBooks shows in the CRM (Tyler 2026-12-07): owed first, then Paid.
    qb.invoices.get(o.qbo_invoice_id).Balance = 120;
    await qbo.checkInvoicesPaid();
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /\$120\.00 still owed/);
    qb.invoices.get(o.qbo_invoice_id).Balance = 0;
    // Opening the page doesn't ask QuickBooks (finding 27); the background check or the button does.
    await form(`/orders/${id}/qbo-check`, {});
    const paidPage = await (await fetch(`${base}/orders/${id}`)).text();
    assert.match(paidPage, /badge-paid">Paid/);
    assert.match(paidPage, /<strong>Paid<\/strong>/);
    assert.match(await (await fetch(`${base}/orders?tab=completed`)).text(), /badge-paid">Paid/);
    // An edit after payment that leaves money owed makes it unpaid again.
    qb.invoices.get(o.qbo_invoice_id).Balance = 15;
    await qbo.pushInvoice(id);
    assert.strictEqual((await query('SELECT invoice_paid_at FROM orders WHERE order_id = $1', [id])).rows[0].invoice_paid_at, null);
    assert.ok([...qb.items.values()].some((i) => i.IncomeAccountRef.value === '79'));
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /In QuickBooks as invoice/);
    // A customer's invoice email wins over the order's (Capitol Roofing, Tyler 2026-11-20).
    await query("UPDATE customers SET invoice_email = 'invoices@example.com' FROM orders o WHERE o.order_id = $1 AND o.customer_id = customers.customer_id", [id]);
    await qbo.pushInvoice(id);
    assert.strictEqual(qb.invoices.get(o.qbo_invoice_id).BillEmail.Address, 'invoices@example.com');
    // QuickBooks has the invoice but the CRM lost track of it: Send again finds it by number
    // and updates it instead of failing on a duplicate number (HP-10047, 2026-11-16).
    const invoiceCount = qb.invoices.size;
    await query("UPDATE orders SET qbo_invoice_id = NULL, qbo_sync_status = 'error', qbo_last_error = 'Duplicate Document Number Error' WHERE order_id = $1", [id]);
    await qbo.pushInvoice(id);
    const { rows: [relinked] } = await query('SELECT qbo_invoice_id, qbo_sync_status FROM orders WHERE order_id = $1', [id]);
    assert.deepStrictEqual(relinked, { qbo_invoice_id: o.qbo_invoice_id, qbo_sync_status: 'synced' });
    assert.strictEqual(qb.invoices.size, invoiceCount, 'no second invoice');
    // The same number on another customer's invoice is explained, not overwritten.
    qb.invoices.get(o.qbo_invoice_id).CustomerRef = { value: 'someone-else', name: 'Other Roofing' };
    await query('UPDATE orders SET qbo_invoice_id = NULL WHERE order_id = $1', [id]);
    await assert.rejects(qbo.pushInvoice(id), /already has an invoice numbered .* for Other Roofing/);
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Use a new number/);
    // "Use a new number": the order takes the next HP number QuickBooks hasn't used; the other invoice stays.
    const { rows: [{ n: skip }] } = await query("SELECT 'HP-' || (last_value + 1) AS n FROM order_number_seq");
    save(qb.invoices, { DocNumber: skip, CustomerRef: { value: 'someone-else' } });
    await form(`/orders/${id}/qbo-renumber`, {});
    await qbo.idle();
    const { rows: [renum] } = await query('SELECT order_number, qbo_invoice_id, qbo_sync_status, internal_notes FROM orders WHERE order_id = $1', [id]);
    assert.notStrictEqual(renum.order_number, o.order_number);
    assert.notStrictEqual(renum.order_number, skip, 'skips numbers QuickBooks already has');
    assert.strictEqual(renum.qbo_sync_status, 'synced');
    assert.match(renum.internal_notes, new RegExp(`Was ${o.order_number}`));
    assert.strictEqual(qb.invoices.get(renum.qbo_invoice_id).DocNumber, renum.order_number);
    assert.strictEqual(qb.invoices.get(o.qbo_invoice_id).CustomerRef.value, 'someone-else', 'other invoice untouched');
    // The number on a credit memo (HP-10087, Tyler 2026-12-17): explained, and "Use a new number" offered.
    qb.invoices.delete(renum.qbo_invoice_id);
    await query('UPDATE orders SET qbo_invoice_id = NULL WHERE order_id = $1', [id]);
    const { rows: [{ n: skip2 }] } = await query("SELECT 'HP-' || (last_value + 1) AS n FROM order_number_seq");
    qb.otherDocs = [{ type: 'CreditMemo', DocNumber: renum.order_number, CustomerRef: { value: '9', name: 'Credit Co' } },
      { type: 'SalesReceipt', DocNumber: skip2 }];
    await assert.rejects(qbo.pushInvoice(id), /already has a credit memo numbered .* for Credit Co/);
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Use a new number/);
    // QuickBooks' own duplicate-number answer shows the button too.
    await query("UPDATE orders SET qbo_last_error = 'Duplicate Document Number Error : You must specify a different number.' WHERE order_id = $1", [id]);
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Use a new number/);
    await form(`/orders/${id}/qbo-renumber`, {});
    await qbo.idle();
    var { rows: [renum2] } = await query('SELECT order_number, qbo_sync_status, qbo_invoice_id FROM orders WHERE order_id = $1', [id]);
    assert.ok(![renum.order_number, skip2].includes(renum2.order_number), 'skips numbers on receipts too');
    assert.strictEqual(renum2.qbo_sync_status, 'synced');
    qb.otherDocs = [];
    assert.deepStrictEqual(inv.ShipAddr && [inv.ShipAddr.City, inv.ShipAddr.CountrySubDivisionCode], ['Cheyenne', 'WY'], 'pickups are taxed at the shop');
    const page = await (await fetch(`${base}/admin/quickbooks`)).text();
    assert.match(page, /Connected to Sandbox Co/);
    // Going live: the test company's customers without orders can be removed; ones with orders and CRM customers stay.
    assert.match(page, /Switching to your real QuickBooks/);
    const { rows: [sample] } = await query('SELECT customer_id FROM customers WHERE display_name = $1', [`Sample Shop ${run}`]);
    assert.ok(page.includes(`value="${sample.customer_id}"`));
    assert.ok(!page.includes(`value="${pulled.customer_id}"`), 'has an order');
    assert.ok(!page.includes(`value="${customerId}"`), 'typed into the CRM');
    assert.match(await form('/qbo/test-customers/remove', [sample.customer_id, pulled.customer_id, customerId].map((v) => ['id', v])), /Removed 1 test customer/);
    assert.strictEqual((await query('SELECT count(*)::int AS n FROM customers WHERE customer_id = ANY($1::int[])',
      [[sample.customer_id, pulled.customer_id, customerId]])).rows[0].n, 2);
    // An invoiced (test) order can only be deleted once its QuickBooks invoice is voided or deleted.
    await query("UPDATE orders SET status = 'invoiced' WHERE order_id = $1", [id]);
    assert.match(await form(`/orders/${id}/delete`, { confirm: 'DELETE' }), new RegExp(`void invoice ${renum2.order_number} in QuickBooks first`));
    Object.assign(qb.invoices.get(renum2.qbo_invoice_id), { TotalAmt: 0, PrivateNote: 'Voided' });
    // It was picked up, so the delivery record keeps it (finding 25).
    assert.match(decodeURIComponent(await form(`/orders/${id}/delete`, { confirm: 'DELETE' })), /already picked up or delivered/);

    // Deposit invoice before buying materials (Tyler 2026-11-24): its own invoice for half the
    // total with tax, on a Customer Deposit item in a Customer Deposits liability account.
    const dep = Number((await (await post('/orders', { customer_id: pulled.customer_id, need_by: '2030-01-01', job_name: 'Shop',
      sections: [{ area: 'roof', items: [
        { product_id: await productId('PNL-SL-26'), pieces: 10, length_in: 120, width_in: 18, unit_price: 4, rib: 'flat' }] }] })).json()).redirect.split('/').pop());
    const { rows: [dt] } = await query('SELECT o.order_number, t.grand_total FROM orders o JOIN v_order_totals t USING (order_id) WHERE order_id = $1', [dep]);
    assert.match(await (await fetch(`${base}/orders/${dep}`)).text(), /Send deposit invoice/);
    await form(`/orders/${dep}/qbo-deposit`, { deposit_pct: '50' });
    await qbo.idle();
    const { rows: [d1] } = await query('SELECT * FROM orders WHERE order_id = $1', [dep]);
    assert.strictEqual(d1.deposit_error, null);
    const half = Math.round(Number(dt.grand_total) * 50) / 100;
    assert.strictEqual(Number(d1.deposit_invoice_amount), half);
    const dInv = qb.invoices.get(d1.qbo_deposit_invoice_id);
    assert.strictEqual(dInv.DocNumber, `${dt.order_number}-D`);
    const depItem = qb.items.get(dInv.Line[0].SalesItemLineDetail.ItemRef.value);
    assert.strictEqual(depItem.Name, 'Customer Deposit');
    assert.strictEqual(qb.accounts.get(depItem.IncomeAccountRef.value).AccountType, 'Other Current Liability');
    assert.deepStrictEqual([dInv.Line.length, dInv.Line[0].Amount, dInv.Line[0].SalesItemLineDetail.TaxCodeRef.value], [1, half, 'NON']);
    assert.strictEqual(d1.qbo_invoice_id, null, 'the full invoice waits for Ready');
    // A set dollar amount instead of a percent (Tyler 2026-12-04); not more than the total.
    await form(`/orders/${dep}/qbo-deposit`, { deposit_kind: 'amount', deposit_value: '100' });
    await qbo.idle();
    let dd = (await query('SELECT deposit_pct, deposit_invoice_amount, deposit_error FROM orders WHERE order_id = $1', [dep])).rows[0];
    assert.deepStrictEqual([dd.deposit_pct, Number(dd.deposit_invoice_amount), dd.deposit_error], [null, 100, null]);
    assert.strictEqual(qb.invoices.get(d1.qbo_deposit_invoice_id).Line[0].Amount, 100);
    assert.match(qb.invoices.get(d1.qbo_deposit_invoice_id).Line[0].Description, /^\$100\.00 deposit on order/);
    assert.match(await (await fetch(`${base}/orders/${dep}`)).text(), /<option value="amount" selected>/);
    await form(`/orders/${dep}/qbo-deposit`, { deposit_kind: 'amount', deposit_value: String(Number(dt.grand_total) + 1) });
    await qbo.idle().catch(() => {});
    dd = (await query('SELECT deposit_invoice_amount, deposit_error FROM orders WHERE order_id = $1', [dep])).rows[0];
    assert.match(dd.deposit_error, /can't be more than the order total/);
    await form(`/orders/${dep}/qbo-deposit`, { deposit_kind: 'pct', deposit_value: '50' });
    await qbo.idle();
    // Paid in QuickBooks: the order page says so.
    Object.assign(qb.invoices.get(d1.qbo_deposit_invoice_id), { TotalAmt: half, Balance: 0 });
    await form(`/orders/${dep}/qbo-check`, {});
    assert.match(await (await fetch(`${base}/orders/${dep}`)).text(), /Deposit invoice .*-D.*<strong>Paid<\/strong>/s);
    // At Ready the full invoice takes the deposit off.
    await form(`/orders/${dep}/status`, { status: 'confirmed' });
    await addPhotos(dep);
    await packAll(dep);
    await form(`/orders/${dep}/status`, { status: 'ready', tick_all: '1' });
    await qbo.idle();
    const full = qb.invoices.get((await query('SELECT qbo_invoice_id FROM orders WHERE order_id = $1', [dep])).rows[0].qbo_invoice_id);
    const less = full.Line.at(-1);
    assert.deepStrictEqual([less.Amount, less.Description, less.SalesItemLineDetail.ItemRef.value],
      [-half, `Less deposit (invoice ${dt.order_number}-D)`, depItem.Id]);
    assert.strictEqual(qb.items.size, [...new Set([...qb.items.values()].map((i) => i.Name))].length, 'deposit item made once');
  } finally {
    await form('/qbo/disconnect', {});
    await qbo.idle();
    qbo.io.fetch = realFetchQbo;
    for (const k of ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_WEBHOOK_TOKEN']) delete process.env[k];
  }
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM qbo_connection')).rows[0].n, 0);
});

test('QuickBooks invoice queue: saved jobs, one worker per order, lost answers, restarts, sign-in, payments, cancels, check page', async () => {
  const qbo = require('../src/qbo');
  const Queue = require('../src/qbo-queue');
  Object.assign(process.env, { QBO_CLIENT_ID: 'test-id', QBO_CLIENT_SECRET: 'test-secret' });
  const realm = `9140${Date.now()}`;
  const run = Date.now();
  // A pretend QuickBooks (the sandbox address: never the real books).
  const qb = { customers: new Map(), items: new Map(), invoices: new Map(), accounts: new Map(), seen: new Map(), next: 1,
    creates: 0, loseNext: false, hideLookup: false, down: 0, badGrant: false };
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const save = (map, body) => {
    const old = body.Id && map.get(body.Id);
    const id = old ? body.Id : String(qb.next++);
    const rec = { ...(body.sparse && old ? old : {}), ...body, Id: id, SyncToken: old ? String(Number(old.SyncToken) + 1) : '0' };
    if (map === qb.invoices && !old) Object.assign(rec, { TotalAmt: 100, Balance: 100 });
    if (rec.Active === undefined) rec.Active = true;
    map.set(id, rec);
    return rec;
  };
  const realFetch = qbo.io.fetch;
  qbo.io.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname === 'oauth.platform.intuit.com') {
      if (qb.badGrant) return reply(400, { error: 'invalid_grant' });
      return reply(200, { access_token: 'a1', refresh_token: 'r1', expires_in: 3600, x_refresh_token_expires_in: 8640000 });
    }
    if (u.hostname === 'developer.api.intuit.com') return reply(200, {});
    assert.strictEqual(u.hostname, 'sandbox-quickbooks.api.intuit.com', 'tests never reach the real QuickBooks');
    const path = u.pathname.replace(`/v3/company/${realm}/`, '');
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (qb.down > 0 && path === 'invoice') { qb.down -= 1; return reply(503, { Fault: { Error: [{ Message: 'Service Unavailable' }] } }); }
    // Like Intuit: the same requestid gets the first answer again.
    const rid = u.searchParams.get('requestid');
    if (opts.method === 'POST' && qb.seen.has(rid)) return reply(200, qb.seen.get(rid));
    const remember = (out) => { if (opts.method === 'POST') qb.seen.set(rid, out); return reply(200, out); };
    if (path === `companyinfo/${realm}`) return reply(200, { CompanyInfo: { CompanyName: 'Queue Co' } });
    if (path === 'preferences') return reply(200, { Preferences: {} });
    if (path === 'customer') return remember({ Customer: save(qb.customers, body) });
    if (path === 'item') return remember({ Item: save(qb.items, body) });
    if (path === 'account') return remember({ Account: save(qb.accounts, body) });
    if (path === 'invoice' && u.searchParams.get('operation') === 'void') {
      const inv = qb.invoices.get(body.Id);
      Object.assign(inv, { TotalAmt: 0, Balance: 0, PrivateNote: `Voided - ${inv.PrivateNote || ''}`, SyncToken: String(Number(inv.SyncToken) + 1) });
      return remember({ Invoice: inv });
    }
    if (path === 'invoice') {
      if (!body.Id) qb.creates += 1;
      const out = { Invoice: save(qb.invoices, body) };
      qb.seen.set(rid, out);
      // Made in QuickBooks, but the answer never gets back.
      if (qb.loseNext) { qb.loseNext = false; throw new TypeError('fetch failed'); }
      return reply(200, out);
    }
    let m = path.match(/^(customer|invoice)\/([\w-]+)$/);
    if (m) {
      const rec = (m[1] === 'customer' ? qb.customers : qb.invoices).get(m[2]);
      return rec ? reply(200, { [m[1] === 'customer' ? 'Customer' : 'Invoice']: rec }) : reply(400, { Fault: { Error: [{ Message: 'Object Not Found' }] } });
    }
    if (path === 'query') {
      const q = u.searchParams.get('query');
      if (/from Account/.test(q)) return reply(200, { QueryResponse: { Account: [{ Id: '79', Name: 'Sales of Product Income' }] } });
      m = q.match(/from (Customer|Item) where (?:DisplayName|Name) = '((?:[^'\\]|\\.)*)'/);
      if (m) {
        const map = m[1] === 'Customer' ? qb.customers : qb.items;
        return reply(200, { QueryResponse: { [m[1]]: [...map.values()].filter((r) => (r.DisplayName || r.Name) === m[2].replace(/\\(.)/g, '$1')) } });
      }
      if (/from Customer startposition/.test(q)) return reply(200, { QueryResponse: { Customer: [] } });
      m = q.match(/from Invoice where Id in \(([^)]*)\)/);
      if (m) {
        const ids = m[1].split(',').map((x) => x.trim().replace(/'/g, ''));
        return reply(200, { QueryResponse: { Invoice: ids.map((x) => qb.invoices.get(x)).filter(Boolean) } });
      }
      m = q.match(/from Invoice where DocNumber = '([^']*)'/);
      if (m) return reply(200, { QueryResponse: { Invoice: qb.hideLookup ? [] : [...qb.invoices.values()].filter((i) => i.DocNumber === m[1]) } });
      if (/from (CreditMemo|SalesReceipt|RefundReceipt|Estimate)/.test(q)) return reply(200, { QueryResponse: {} });
    }
    if (path === 'cdc') return reply(200, { CDCResponse: [{ QueryResponse: [{}] }] });
    throw new Error(`pretend QuickBooks doesn't know ${opts.method || 'GET'} ${path}`);
  };
  const form = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() })
    .then((r) => decodeURIComponent(r.headers.get('location') || ''));
  const connect = async () => {
    const go = new URL(await form('/qbo/connect', {}));
    await fetch(`${base}/qbo/callback?code=c1&state=${go.searchParams.get('state')}&realmId=${realm}`, { redirect: 'manual' });
  };
  const ord = (id) => query('SELECT * FROM orders WHERE order_id = $1', [id]).then((r) => r.rows[0]);
  const jobs = (id) => query('SELECT * FROM qbo_jobs WHERE order_id = $1 ORDER BY job_id', [id]).then((r) => r.rows);
  const invoicesNumbered = (n) => [...qb.invoices.values()].filter((i) => i.DocNumber === n);
  const dueNow = () => query("UPDATE qbo_jobs SET run_after = now() WHERE status = 'pending'");
  try {
    await query('DELETE FROM qbo_jobs');
    await connect();
    await qbo.idle();
    const cust = Number((await form('/customers', { display_name: `Queue Roofing ${run}` })).split('/').pop());
    await qbo.idle();
    const newOrder = async (price = 4) => {
      const res = await post('/orders', { customer_id: cust, need_by: '2030-01-01', job_name: 'Queue',
        sections: [{ area: 'roof', items: [{ product_id: await productId('PNL-SL-26'), pieces: 10, length_in: 120, width_in: 18, unit_price: price, rib: 'flat' }] }] });
      const id = Number((await res.json()).redirect.split('/').pop());
      await form(`/orders/${id}/status`, { status: 'confirmed' });
      await addPhotos(id);
      return id;
    };

    // Marking Ready saves the invoice job with the status change; the job sends it once.
    const a = await newOrder();
    await packAll(a);
    await form(`/orders/${a}/status`, { status: 'ready', tick_all: '1' });
    await qbo.idle();
    let [ja] = await jobs(a);
    assert.deepStrictEqual([ja.kind, ja.reason, ja.status, ja.attempts], ['invoice', 'Marked Ready', 'done', 1]);
    const A = await ord(a);
    assert.strictEqual(invoicesNumbered(A.order_number).length, 1);
    assert.strictEqual(A.qbo_sync_status, 'synced');
    // Saving the order before Ready doesn't queue anything.
    const quiet = await newOrder();
    await qbo.idle();
    assert.strictEqual((await jobs(quiet)).length, 0);

    // QuickBooks makes the invoice but the answer is lost: tried again, and the same request id
    // gets the same invoice back (even when looking it up by number misses it).
    const b = await newOrder();
    qb.loseNext = true;
    qb.hideLookup = true;
    await packAll(b);
    await form(`/orders/${b}/status`, { status: 'ready', tick_all: '1' });
    await qbo.idle();
    let [jb] = await jobs(b);
    assert.deepStrictEqual([jb.status, jb.attempts], ['pending', 1]);
    assert.match(jb.last_error, /fetch failed/);
    assert.match((await ord(b)).qbo_last_error, /Trying again automatically/);
    await dueNow();
    await qbo.idle();
    [jb] = await jobs(b);
    assert.deepStrictEqual([jb.status, jb.attempts], ['done', 2]);
    const B = await ord(b);
    assert.strictEqual(invoicesNumbered(B.order_number).length, 1, 'not made twice');
    assert.ok(B.qbo_invoice_id);
    qb.hideLookup = false;

    // QuickBooks down: tried again later, with the order still waiting.
    const c = await newOrder();
    qb.down = 1;
    await packAll(c);
    await form(`/orders/${c}/status`, { status: 'ready', tick_all: '1' });
    await qbo.idle();
    assert.strictEqual((await jobs(c))[0].status, 'pending');
    assert.ok(new Date((await jobs(c))[0].run_after) > new Date(), 'waits before trying again');
    await dueNow();
    await qbo.idle();
    assert.strictEqual((await jobs(c))[0].status, 'done');
    assert.strictEqual(invoicesNumbered((await ord(c)).order_number).length, 1);

    // Two workers at once (the old and new app during a deploy): only one gets the order.
    const d = await newOrder();
    await query("UPDATE orders SET status = 'ready', ready_at = now() WHERE order_id = $1", [d]);
    await Queue.enqueue(null, d, 'invoice', { reason: 'test' });
    await Queue.enqueue(null, d, 'invoice', { reason: 'asked again' });
    await Queue.enqueue(null, d, 'deposit', { payload: { pct: 50 } });
    assert.strictEqual((await jobs(d)).length, 2, 'asking again reuses the waiting job');
    const [w1, w2] = await Promise.all([Queue.claim('worker-1'), Queue.claim('worker-2')]);
    const got = [w1, w2].filter(Boolean);
    assert.strictEqual(got.length, 1, 'one worker per order');
    assert.strictEqual(await Queue.claim('worker-3'), null, 'the deposit waits while the invoice is being sent');
    await qbo.later(() => Queue.run(got[0]));
    await query("UPDATE qbo_jobs SET status = 'cancelled' WHERE order_id = $1 AND kind = 'deposit'", [d]);
    assert.strictEqual(invoicesNumbered((await ord(d)).order_number).length, 1);

    // The app stopped part way through a job: once its lease is up, it runs again, once.
    const e = await newOrder();
    await query("UPDATE orders SET status = 'ready', ready_at = now() WHERE order_id = $1", [e]);
    const je = await Queue.enqueue(null, e, 'invoice', { reason: 'test' });
    await query("UPDATE qbo_jobs SET status = 'running', locked_by = 'gone', locked_at = now() - interval '1 hour', attempts = 1 WHERE job_id = $1", [je.job_id]);
    await qbo.idle();
    const [je2] = await jobs(e);
    assert.deepStrictEqual([je2.status, je2.attempts], ['done', 2]);
    assert.strictEqual(invoicesNumbered((await ord(e)).order_number).length, 1);

    // The QuickBooks sign-in expires: jobs wait without using up tries, and go once it's connected again.
    const f = await newOrder();
    qb.badGrant = true;
    await query("UPDATE qbo_connection SET access_expires_at = now() - interval '1 hour'");
    await packAll(f);
    await form(`/orders/${f}/status`, { status: 'ready', tick_all: '1' });
    await qbo.idle();
    let [jf] = await jobs(f);
    assert.deepStrictEqual([jf.status, jf.attempts, jf.waiting], ['pending', 0, 'QuickBooks needs to be connected']);
    assert.match(await (await fetch(`${base}/admin/quickbooks/invoices`)).text(), /QuickBooks needs to be connected again/);
    qb.badGrant = false;
    await connect();
    await qbo.idle();
    [jf] = await jobs(f);
    assert.strictEqual(jf.status, 'done');
    assert.ok((await ord(f)).qbo_invoice_id);

    // Part paid, then paid: the check reads the balance.
    const invA = qb.invoices.get(A.qbo_invoice_id);
    const totalA = Number((await query(`SELECT round(${Queue.EXPECTED_TOTAL}, 2) AS t FROM orders o JOIN v_order_totals t USING (order_id) WHERE o.order_id = $1`, [a])).rows[0].t);
    Object.assign(invA, { TotalAmt: totalA, Balance: Math.round(totalA * 50) / 100 });
    await qbo.later(() => Queue.reconcile({ force: true }));
    assert.strictEqual(Number((await ord(a)).invoice_balance), Math.round(totalA * 50) / 100);
    assert.strictEqual((await query('SELECT problem FROM qbo_invoice_checks WHERE order_id = $1', [a])).rows[0].problem, null);
    assert.match(await (await fetch(`${base}/orders/${a}`)).text(), /still owed/);
    // Paid in full, then the order comes to less than was paid: the invoice is left alone and a person is asked.
    invA.Balance = 0;
    await query('UPDATE order_items SET unit_price = unit_price / 4 WHERE order_id = $1', [a]);
    await form(`/orders/${a}/qbo`, {});
    await qbo.idle();
    const failedA = (await jobs(a)).at(-1);
    assert.strictEqual(failedA.status, 'failed');
    assert.match(failedA.last_error, /already paid .* credit memo or refund/);
    assert.strictEqual(invA.TotalAmt, totalA, 'paid invoice unchanged');
    let check = await (await fetch(`${base}/admin/quickbooks/invoices`)).text();
    assert.match(check, /Failed \(\d+\)[\s\S]*already paid/);
    // More than was paid: it's updated and owed again.
    await query('UPDATE order_items SET unit_price = unit_price * 8 WHERE order_id = $1', [a]);
    invA.Balance = 0;
    await form(`/orders/${a}/qbo`, {});
    await qbo.idle();
    assert.strictEqual((await jobs(a)).at(-1).status, 'done');

    // Totals that don't match are listed.
    qb.invoices.get(B.qbo_invoice_id).TotalAmt = 1;
    // Ready since the queue started but never sent (say the job was removed): the check sends it.
    const g = await newOrder();
    await query("UPDATE orders SET status = 'ready', ready_at = now() WHERE order_id = $1", [g]);
    await qbo.later(() => Queue.reconcile({ force: true }));
    await qbo.idle();
    assert.strictEqual((await jobs(g))[0].reason, 'Found missing by the check');
    assert.ok((await ord(g)).qbo_invoice_id);
    assert.match((await query('SELECT problem FROM qbo_invoice_checks WHERE order_id = $1', [b])).rows[0].problem, /Total is \$1\.00 in QuickBooks/);

    // Cancelled: waiting jobs go, the open invoice is listed, and an Admin can void it.
    await Queue.enqueue(null, c, 'invoice', { reason: 'waiting' });
    await query("UPDATE qbo_jobs SET run_after = now() + interval '1 hour' WHERE order_id = $1 AND status = 'pending'", [c]);
    await form(`/orders/${c}/status`, { status: 'cancelled' });
    assert.strictEqual((await ord(c)).status, 'cancelled');
    assert.strictEqual((await jobs(c)).at(-1).status, 'cancelled');
    await qbo.later(() => Queue.reconcile({ force: true }));
    check = await (await fetch(`${base}/admin/quickbooks/invoices`)).text();
    assert.match(check, /Order cancelled, but the invoice is still open[\s\S]*Void it/);
    assert.match(await (await fetch(`${base}/orders/${c}`)).text(), /Void it in QuickBooks/);
    await form(`/orders/${c}/qbo-void`, { back: 'check' });
    await qbo.idle();
    const C = await ord(c);
    assert.strictEqual(C.qbo_sync_status, 'voided');
    assert.strictEqual(qb.invoices.get(C.qbo_invoice_id).TotalAmt, 0);
    await qbo.later(() => Queue.reconcile({ force: true }));
    assert.strictEqual((await query('SELECT problem FROM qbo_invoice_checks WHERE order_id = $1', [c])).rows[0].problem, null);
    assert.match(await (await fetch(`${base}/orders/${c}`)).text(), /was voided in QuickBooks/);
    // Not when anything is paid on it.
    await form(`/orders/${f}/status`, { status: 'cancelled' });
    qb.invoices.get((await ord(f)).qbo_invoice_id).Balance = 0;
    await form(`/orders/${f}/qbo-void`, {});
    await qbo.idle();
    assert.match((await jobs(f)).at(-1).last_error, /has payments on it/);

    check = await (await fetch(`${base}/admin/quickbooks/invoices`)).text();
    assert.match(check, /Don.t match QuickBooks/);
    assert.match(check, /Recently done/);
    assert.ok(qb.creates >= 7);
  } finally {
    await form('/qbo/disconnect', {});
    await qbo.idle();
    qbo.io.fetch = realFetch;
    for (const k of ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET']) delete process.env[k];
    await query("DELETE FROM qbo_jobs WHERE status IN ('pending', 'running')");
  }
});

test('credit and margin: limits without double counting, stale balances, two orders at once, holds, deposits, margins, exceptions, agreements', async () => {
  const Controls = require('../src/controls');
  const run = Date.now();
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body).toString() })
    .then((r) => (r.status === 403 ? 'forbidden' : decodeURIComponent(r.headers.get('location') || '')));
  const cust = Number((await form('/customers', { display_name: `Credit Roofing ${run}` })).split('/').pop());
  const quote = async (items) => {
    const res = await post('/orders', { customer_id: cust, need_by: '2030-01-01', job_name: 'Credit', sections: [{ area: 'roof', items }] });
    return Number((await res.json()).redirect.split('/').pop());
  };
  const panel = async () => [{ product_id: await productId('PNL-SL-26'), pieces: 10, length_in: 120, width_in: 18, unit_price: 4, rib: 'flat' }];
  const status = (id) => query('SELECT status FROM orders WHERE order_id = $1', [id]).then((r) => r.rows[0].status);
  const total = (id) => query('SELECT grand_total FROM v_order_totals WHERE order_id = $1', [id]).then((r) => Number(r.rows[0].grand_total));
  await query("UPDATE app_settings SET value = '' WHERE key = 'min_margin_pct'");
  try {
    // Credit terms are set with a reason and logged.
    assert.match(await form(`/customers/${cust}/credit`, { credit_limit: '1500', reason: 'New account' }), /saved=1/);
    const { rows: [lg] } = await query('SELECT after, reason FROM customer_credit_log WHERE customer_id = $1', [cust]);
    assert.deepStrictEqual([Number(lg.after.credit_limit), lg.reason], [1500, 'New account']);
    const sales = await signIn('sales');
    assert.strictEqual(await form(`/customers/${cust}/credit`, { credit_limit: '99999', reason: 'x' }, sales), 'forbidden');

    // No QuickBooks balance read yet: the limit can't be checked, so the order waits.
    const a = await quote(await panel());
    let to = await form(`/orders/${a}/status`, { status: 'confirmed' });
    assert.match(to, /Not changed: Their QuickBooks balance hasn't been read/);
    assert.strictEqual(await status(a), 'quote');
    // Read too long ago: same.
    await query("UPDATE customers SET qbo_balance = 200, qbo_balance_at = now() - interval '30 hours' WHERE customer_id = $1", [cust]);
    assert.match(await form(`/orders/${a}/status`, { status: 'confirmed' }), /last read 30 hours ago/);
    // Fresh: $200 owed, $1,500 limit, so $1,300 available.
    await query('UPDATE customers SET qbo_balance_at = now() WHERE customer_id = $1', [cust]);
    const b = await quote(await panel());
    const t = await total(a);
    assert.ok(t > 650 && t < 1300, `each order ${t} fits on its own, not both`);
    // Two orders at once: only one gets the credit.
    const both = await Promise.all([form(`/orders/${a}/status`, { status: 'confirmed' }), form(`/orders/${b}/status`, { status: 'confirmed' })]);
    const went = [await status(a), await status(b)];
    assert.deepStrictEqual(went.filter((s) => s === 'confirmed').length, 1, `one order only: ${both.join(' | ')}`);
    assert.ok(both.some((l) => /more than their available credit/.test(l)));
    const [taken, held] = went[0] === 'confirmed' ? [a, b] : [b, a];
    let cr = await Controls.credit({ query }, cust, { orderId: held });
    assert.deepStrictEqual([cr.balance, cr.commitments, cr.available, cr.over], [200, t, 1300 - t, true]);

    // No double counting: a deposit invoiced before the balance was read is in the balance;
    // one invoiced after isn't yet. An invoice made before the balance was read is in it.
    await query(`UPDATE orders SET qbo_deposit_invoice_id = 'D1', deposit_invoice_amount = 100, deposit_invoiced_at = now() - interval '1 hour'
      WHERE order_id = $1`, [taken]);
    cr = await Controls.credit({ query }, cust, { orderId: held });
    assert.strictEqual(cr.commitments, Math.round((t - 100) * 100) / 100);
    await query("UPDATE orders SET deposit_invoiced_at = now() + interval '1 minute' WHERE order_id = $1", [taken]);
    assert.strictEqual((await Controls.credit({ query }, cust, { orderId: held })).commitments, t);
    await query(`UPDATE orders SET qbo_invoice_id = 'I1', qbo_invoiced_at = now() - interval '1 hour', status = 'ready', ready_at = now()
      WHERE order_id = $1`, [taken]);
    assert.strictEqual((await Controls.credit({ query }, cust, { orderId: held })).commitments, 0, 'in the QuickBooks balance');
    await query("UPDATE orders SET qbo_invoiced_at = now() + interval '1 minute' WHERE order_id = $1", [taken]);
    assert.strictEqual((await Controls.credit({ query }, cust, { orderId: held })).commitments, t, 'invoiced after the balance was read');
    await query("UPDATE orders SET qbo_invoice_id = NULL, qbo_deposit_invoice_id = NULL, deposit_invoice_amount = NULL, status = 'confirmed', ready_at = NULL WHERE order_id = $1", [taken]);

    // An exception: only someone with the credit permission, with a reason, at this total.
    assert.strictEqual(await form(`/orders/${held}/exceptions`, { kind: 'credit_limit', reason: 'Paying today' }, sales), 'forbidden');
    assert.match(await form(`/orders/${held}/exceptions`, { kind: 'credit_limit', reason: '' }), /Give a reason/);
    assert.match(await form(`/orders/${held}/exceptions`, { kind: 'credit_limit', reason: 'Paying by check today' }), /Exception approved/);
    let page = await (await fetch(`${base}/orders/${held}`)).text();
    assert.match(page, /Over the credit limit<\/strong> approved by Test admin/);
    // The order changes after: the exception no longer counts.
    await query('UPDATE order_items SET unit_price = unit_price + 0.5 WHERE order_id = $1', [held]);
    assert.match(await form(`/orders/${held}/status`, { status: 'confirmed' }), /more than their available credit/);
    await query('UPDATE order_items SET unit_price = unit_price - 0.5 WHERE order_id = $1', [held]);
    assert.match(await form(`/orders/${held}/status`, { status: 'confirmed' }), /^\/orders\/\d+$/);
    assert.strictEqual(await status(held), 'confirmed');

    // Credit hold: no work starts until an exception.
    await form(`/customers/${cust}/credit`, { credit_limit: '1500', credit_hold: '1', credit_hold_reason: '90 days late', reason: 'Late payments' });
    assert.match(await form(`/orders/${taken}/status`, { status: 'in_production' }), /is on credit hold \(90 days late\)/);
    await form(`/orders/${taken}/exceptions`, { kind: 'credit_hold', reason: 'Owner OK’d this job' });
    await form(`/orders/${taken}/status`, { status: 'in_production' });
    assert.strictEqual(await status(taken), 'in_production');
    await form(`/customers/${cust}/credit`, { credit_limit: '', reason: 'Paid up', deposit_required_pct: '50' });

    // Deposit before work starts: taken with the order, paid by deposit received or a paid deposit invoice.
    const d = await quote(await panel());
    await form(`/orders/${d}/status`, { status: 'confirmed' });
    assert.strictEqual(Number((await query('SELECT deposit_required_pct FROM orders WHERE order_id = $1', [d])).rows[0].deposit_required_pct), 50);
    assert.match(await form(`/orders/${d}/status`, { status: 'in_production' }), /A 50% deposit .* is needed before work starts; \$0\.00 is paid/);
    const td = await total(d);
    await query(`UPDATE orders SET qbo_deposit_invoice_id = 'D2', deposit_invoice_amount = $2, deposit_balance = $2 WHERE order_id = $1`, [d, Math.round(td * 50) / 100]);
    assert.match(await form(`/orders/${d}/status`, { status: 'in_production' }), /is needed before work starts/);
    await query('UPDATE orders SET deposit_balance = 0, deposit_paid_at = now() WHERE order_id = $1', [d]);
    await form(`/orders/${d}/status`, { status: 'in_production' });
    assert.strictEqual(await status(d), 'in_production');
    // Orders taken before the requirement keep going.
    assert.strictEqual((await query('SELECT deposit_required_pct FROM orders WHERE order_id = $1', [taken])).rows[0].deposit_required_pct, null);
    await addPhotos(taken);
    await form(`/orders/${taken}/exceptions`, { kind: 'credit_hold', reason: 'x' });
    await form(`/customers/${cust}/credit`, { reason: 'Off hold' });

    // Margin: an item's cost against the minimum; costs only for those who may see them.
    await query("UPDATE app_settings SET value = '20' WHERE key = 'min_margin_pct'");
    const butyl = await productId('ACC-BUTYL');
    await query('UPDATE products SET est_unit_cost = 9 WHERE product_id = $1', [butyl]);
    const m = await quote([{ product_id: butyl, pieces: 10, unit_price: 10 }]);
    assert.match(await form(`/orders/${m}/status`, { status: 'confirmed' }), /The estimated margin is 10%, below the 20% minimum/);
    page = await (await fetch(`${base}/orders/${m}`)).text();
    assert.match(page, /Estimated manufacturing margin: <strong>10%<\/strong>/);
    const salesPage = await (await fetch(`${base}/orders/${m}`, { headers: { cookie: sales } })).text();
    assert.ok(!/Estimated cost/.test(salesPage), 'sales sees no costs');
    assert.match(salesPage, /An Admin or Manager can approve an exception|Credit and margin/);
    await form(`/orders/${m}/exceptions`, { kind: 'margin', reason: 'Matching a competitor' });
    await form(`/orders/${m}/status`, { status: 'confirmed' });
    const { rows: [snap] } = await query('SELECT est_cost, est_margin_pct FROM orders WHERE order_id = $1', [m]);
    assert.deepStrictEqual([Number(snap.est_cost), Number(snap.est_margin_pct)], [90, 10]);
    // A category minimum.
    await form('/settings/margins', { min_margin_pct: '5', freight_pct: '0', credit_stale_hours: '24', floor_accessory: '15' });
    const m2 = await quote([{ product_id: butyl, pieces: 10, unit_price: 10 }]);
    assert.match(await form(`/orders/${m2}/status`, { status: 'confirmed' }), /accessory lines are at 10%, below their 15% minimum/);
    await query('UPDATE products SET est_unit_cost = NULL WHERE product_id = $1', [butyl]);
    await query("DELETE FROM category_rules WHERE category = 'accessory'");

    // Pricing agreement: this customer's accessories at 10% off list, on new quote lines.
    assert.match(await form(`/customers/${cust}/agreements`, { category: 'accessory', adjust_pct: '-10', note: '2027 deal' }), /saved=1/);
    const CustomerTypes = require('../src/customer-types');
    const pricing = await CustomerTypes.pricingFor(cust);
    assert.strictEqual(CustomerTypes.pctFor(pricing, { id: butyl, category: 'accessory' }), -10);
    assert.strictEqual(CustomerTypes.pctFor(pricing, { id: 1, category: 'panel' }), pricing.base);
    assert.match(await (await fetch(`${base}/orders/new`)).text(), /"agreements":\[\{"product_id":null,"category":"accessory","pct":-10/);
    const { rows: [ag] } = await query('SELECT agreement_id FROM pricing_agreements WHERE customer_id = $1', [cust]);
    await form(`/customers/${cust}/agreements/${ag.agreement_id}/end`, {});
    assert.strictEqual((await CustomerTypes.pricingFor(cust)).agreements.length, 0);
    assert.match(await (await fetch(`${base}/customers/${cust}`)).text(), /2027 deal/);
  } finally {
    await query("UPDATE app_settings SET value = '20' WHERE key = 'min_margin_pct'");
    await query("UPDATE customers SET credit_limit = NULL, credit_hold = false, deposit_required_pct = NULL WHERE customer_id = $1", [cust]);
  }
});

test('deleting: quotes and cancelled orders, customers without orders; real orders stay', async () => {
  const form = (path, body = {}) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() })
    .then((r) => decodeURIComponent(r.headers.get('location') || ''));
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Delete me ' || gen_random_uuid()) RETURNING customer_id");
  const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'trim', items: [
    { product_id: await productId('TRM-D-STYLE-90'), pieces: 2, length_in: 120, unit_price: 10 }] }] });
  const id = Number((await res.json()).redirect.split('/').pop());
  assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /action="\/orders\/\d+\/delete"/);
  await form(`/orders/${id}/status`, { status: 'confirmed' });
  assert.match(await form(`/orders/${id}/delete`, { confirm: 'DELETE' }), /Cancel it first/);
  assert.match(await form(`/customers/${c.customer_id}/delete`, { confirm: 'DELETE' }), /^$/); // has an order: 400 page
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM customers WHERE customer_id = $1', [c.customer_id])).rows[0].n, 1);
  await form(`/orders/${id}/status`, { status: 'cancelled' });
  assert.match(await form(`/orders/${id}/delete`, { confirm: 'delete' }), /type DELETE/);
  assert.strictEqual(await form(`/orders/${id}/delete`, { confirm: 'DELETE' }), '/orders');
  assert.strictEqual(await form(`/customers/${c.customer_id}/delete`), `/customers/${c.customer_id}`);
  assert.strictEqual(await form(`/customers/${c.customer_id}/delete`, { confirm: 'DELETE' }), '/customers');
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM orders WHERE order_id = $1', [id])).rows[0].n, 0);
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM customers WHERE customer_id = $1', [c.customer_id])).rows[0].n, 0);
  // Only Admins can delete, even Managers can't.
  const manager = await signIn('manager');
  for (const p of ['/orders/1/delete', '/customers/1/delete']) {
    const r = await fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie: manager } });
    assert.strictEqual(r.status, 403, p);
  }
  assert.ok(!(await (await fetch(`${base}/customers`, { headers: { cookie: manager } })).text()).includes('/delete'));
});

test('printing: Print buttons on report pages, count sheets with an optional blind count', async () => {
  for (const p of ['/reports', '/coils', '/supplies', '/stock', '/tools', '/flat-sheets']) {
    const r = await fetch(base + p);
    assert.strictEqual(r.status, 200, p);
    assert.match(await r.text(), /window\.print\(\)/, p);
  }
  for (const k of ['supplies', 'coils', 'stock', 'tools', 'flat-sheets']) {
    assert.match(await (await fetch(`${base}/${k}`)).text(), new RegExp(`/count-sheets/${k}`), k);
    const r = await fetch(`${base}/count-sheets/${k}`);
    assert.strictEqual(r.status, 200, k);
    const page = await r.text();
    assert.match(page, /Counted by:/, k);
    if (k !== 'tools') {
      assert.match(page, /CRM (shows|feet|pieces|sheets)/, k);
      const blind = await (await fetch(`${base}/count-sheets/${k}?blind=1`)).text();
      assert.doesNotMatch(blind, /<th class="num">CRM/, k);
      assert.match(blind, /\(blind\)/, k);
    }
  }
  // Coil and flat sheet sheets fill out a letter page with blank rows (Tyler 2026-11-13).
  const rows = (await (await fetch(`${base}/count-sheets/flat-sheets`)).text()).match(/<tr>/g).length;
  assert.ok(rows >= 27, `${rows} rows`);
});

test('flat sheets have their own page: add (or shear from a coil), use, count', async () => {
  const form = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
  const color = (await query('SELECT color_id FROM colors WHERE active LIMIT 1')).rows[0].color_id;
  const gauge = (await query('SELECT gauge_id FROM gauges WHERE gauge = 26')).rows[0].gauge_id;
  await query('DELETE FROM flat_sheets WHERE color_id = $1 AND gauge_id = $2 AND length_in = 123', [color, gauge]);
  const r = await form('/flat-sheets', { color_id: color, gauge_id: gauge, qty: 12, width_in: 48, ft: 10, inch: '3' });
  assert.strictEqual(r.status, 302);
  assert.doesNotMatch(r.headers.get('location'), /error/);
  const sheet = async () => (await query('SELECT * FROM flat_sheets WHERE color_id = $1 AND gauge_id = $2 AND length_in = 123', [color, gauge])).rows[0];
  assert.strictEqual((await sheet()).qty_on_hand, 12);
  // Sheared from a coil: the coil loses the footage.
  const coil = (await query(`INSERT INTO coils (coil_tag, color_id, gauge_id, width_in, initial_lf, current_lf, status)
    VALUES ('FS-' || gen_random_uuid(), $1, $2, 48, 500, 500, 'in_stock') RETURNING coil_id`, [color, gauge])).rows[0].coil_id;
  await form('/flat-sheets', { color_id: color, gauge_id: gauge, qty: 4, width_in: 48, ft: 10, inch: '3', coil_id: coil });
  assert.strictEqual((await sheet()).qty_on_hand, 16);
  assert.strictEqual(Number((await query('SELECT current_lf FROM v_coils WHERE coil_id = $1', [coil])).rows[0].current_lf), 459);
  const id = (await sheet()).flat_sheet_id;
  await form(`/flat-sheets/${id}/change`, { qty: 5, reason: 'used', note: 'HP-1' });
  assert.strictEqual((await sheet()).qty_on_hand, 11);
  const tooMany = await form(`/flat-sheets/${id}/change`, { qty: 50, reason: 'used' });
  assert.match(tooMany.headers.get('location'), /error/);
  await form(`/flat-sheets/${id}/change`, { qty: 9, reason: 'count' });
  assert.strictEqual((await sheet()).qty_on_hand, 9);
  const page = await (await fetch(`${base}/flat-sheets`)).text();
  assert.match(page, /48&quot; × 10&#39; 3&quot;/);
  assert.match(page, /Sheared from coil/);
  assert.match(await (await fetch(`${base}/count-sheets/flat-sheets`)).text(), /48("|&quot;) × 10&#39; 3&quot;/);
  // Not on the Finished stock page any more.
  assert.doesNotMatch(await (await fetch(`${base}/stock`)).text(), /count-sheets\/flat-sheets/);
});

test('customer portal: invite, set password, see only their quotes, approve; staff confirms', async () => {
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body).toString() });
  const mk = async () => (await query("INSERT INTO customers (display_name) VALUES ('Portal ' || gen_random_uuid()) RETURNING customer_id")).rows[0].customer_id;
  const cid = await mk();
  const other = await mk();
  const pbr = await productId('PNL-PBR-26');
  const quote = async (customer) => {
    const r = await post('/orders', { customer_id: customer, job_name: 'Barn', sections: [{ area: 'roof', items: [{ product_id: pbr, pieces: 10, length_in: 144, unit_price: 5 }] }] });
    return Number((await r.json()).redirect.split('/').pop());
  };
  const id = await quote(cid);
  const hidden = await quote(cid);
  const theirs = await quote(other);
  await query('UPDATE orders SET portal_hidden = true WHERE order_id = $1', [hidden]);

  // Off by default; a Manager turns it on and adds a login. Production can't.
  let res;
  const prod = await signIn('production');
  assert.strictEqual((await form(`/customers/${cid}/portal`, { enabled: '1' }, prod)).status, 403);
  const manager = await signIn('manager');
  await form(`/customers/${cid}/portal`, { enabled: '1', line_prices: '1', totals: '1' }, manager);
  await query('UPDATE customers SET portal_enabled = true WHERE customer_id = $1', [other]);
  // Email goes through a stand-in for Gmail.
  const mail = require('../src/mail');
  const sent = [];
  mail.io.forceConfigured = true;
  mail.io.send = async (m) => { sent.push(m); };
  const email = `buyer-${Date.now()}@example.com`;
  res = await form(`/customers/${cid}/logins`, { full_name: 'Pat Buyer', email }, manager);
  assert.match(res.headers.get('location'), /emailed=/);
  assert.strictEqual(sent[0].to, email);
  assert.match(sent[0].text, /\/portal\/set-password\//);
  // The same email can't be added twice.
  await form(`/customers/${cid}/logins`, { full_name: 'Pat Buyer', email }, manager);
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM customer_logins WHERE customer_id = $1', [cid])).rows[0].n, 1);
  assert.match(await (await fetch(`${base}/customers/${cid}`, { headers: { cookie: manager } })).text(), /\/portal\/set-password\//);
  const { rows: [l] } = await query('SELECT invite_token FROM customer_logins WHERE email = $1', [email]);

  // Not signed in: off to the portal sign-in (not the staff one).
  res = await fetch(`${base}/portal`, { redirect: 'manual', anonymous: true });
  assert.match(res.headers.get('location'), /^\/portal\/login/);
  res = await fetch(`${base}/portal/set-password/${l.invite_token}`, { anonymous: true });
  assert.strictEqual(res.status, 200);
  res = await fetch(`${base}/portal/set-password/${l.invite_token}`, { method: 'POST', redirect: 'manual', anonymous: true,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ full_name: 'Pat Buyer', password: 'roof-pass-1', password2: 'roof-pass-1' }).toString() });
  assert.strictEqual(res.headers.get('location'), '/portal');
  const cookie = res.headers.get('set-cookie').split(';')[0];
  // The link works once.
  assert.strictEqual((await fetch(`${base}/portal/set-password/${l.invite_token}`, { anonymous: true })).status, 404);

  const home = await (await fetch(`${base}/portal`, { headers: { cookie } })).text();
  assert.match(home, new RegExp(`/portal/orders/${id}"`));
  assert.doesNotMatch(home, new RegExp(`/portal/orders/(${hidden}|${theirs})"`));
  assert.strictEqual((await fetch(`${base}/portal/orders/${theirs}`, { headers: { cookie } })).status, 404);
  assert.strictEqual((await fetch(`${base}/portal/orders/${hidden}`, { headers: { cookie } })).status, 404);
  // A portal sign-in doesn't open staff pages.
  res = await fetch(`${base}/orders`, { headers: { cookie }, redirect: 'manual' });
  assert.match(res.headers.get('location'), /^\/login/);

  // Prices: line prices and totals each switch off per customer.
  let page = await (await fetch(`${base}/portal/orders/${id}`, { headers: { cookie } })).text();
  assert.match(page, /Price each/);
  assert.match(page, /Accept quote/);
  await query('UPDATE customers SET portal_line_prices = false, portal_totals = false WHERE customer_id = $1', [cid]);
  page = await (await fetch(`${base}/portal/orders/${id}`, { headers: { cookie } })).text();
  assert.doesNotMatch(page, /Price each|Subtotal/);

  // Accepting needs the "I checked it" box; the need-by date waits for placing the order.
  res = await form(`/portal/orders/${id}/decision`, { decision: 'approved' }, cookie);
  assert.match(res.headers.get('location'), /error=/);
  await form(`/portal/orders/${id}/decision`, { decision: 'approved', checked: '1', need_by: '2099-01-15', note: 'Thanks' }, cookie);
  let { rows: [o] } = await query('SELECT status, customer_decision, need_by, customer_decided_by FROM orders WHERE order_id = $1', [id]);
  assert.deepStrictEqual([o.status, o.customer_decision, o.need_by], ['quote', 'approved', null]);
  assert.match(await (await fetch(`${base}/portal/orders/${id}`, { headers: { cookie } })).text(), /Place the order/);
  assert.match(o.customer_decided_by, /Pat Buyer/);
  // Admins and Managers hear about it.
  await new Promise((r) => setTimeout(r, 200));
  const told = sent.find((m) => /approved by/.test(m.subject));
  assert.ok(told && told.to.length, 'managers emailed');
  assert.match(await (await fetch(`${base}/orders?tab=approved`)).text(), new RegExp(`/orders/${id}"`));
  assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Customer accepted this quote/);

  // Changing the quote's lines means the customer answers again.
  const { rows: [line] } = await query('SELECT order_item_id FROM order_items WHERE order_id = $1', [id]);
  await post(`/orders/${id}`, { customer_id: cid, job_name: 'Barn', sections: [{ area: 'roof', items: [{ order_item_id: line.order_item_id, product_id: pbr, pieces: 12, length_in: 144, unit_price: 5 }] }] });
  ({ rows: [o] } = await query('SELECT customer_decision FROM orders WHERE order_id = $1', [id]));
  assert.strictEqual(o.customer_decision, null);

  // Declining needs a reason; the shop sees it.
  await form(`/portal/orders/${id}/decision`, { decision: 'declined', reason: 'changes', note: 'Make it 14 ft' }, cookie);
  assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Customer declined this quote[\s\S]*Make it 14 ft/);

  // Sign in with the password; wrong passwords don't.
  const login = (password) => fetch(`${base}/portal/login`, { method: 'POST', redirect: 'manual', anonymous: true,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email, password }).toString() });
  assert.strictEqual((await login('nope-nope')).status, 401);
  assert.strictEqual((await login('roof-pass-1')).status, 302);

  // Forgot password emails a new link (same answer for unknown emails).
  sent.length = 0;
  await fetch(`${base}/portal/forgot`, { method: 'POST', anonymous: true, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email }).toString() });
  assert.match(sent[0].text, /set-password/);

  // Ready for pickup: the customer gets an email.
  sent.length = 0;
  await query("UPDATE orders SET status = 'in_production', need_by = '2099-01-15' WHERE order_id = $1", [id]);
  await addPhotos(id);
  await packAll(id);
  await form(`/orders/${id}/status`, { status: 'ready', tick_all: '1' });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(sent.some((m) => [].concat(m.to).includes(email) && /ready for pickup/.test(m.subject)));
  mail.io.forceConfigured = false;

  // Turning the portal off signs them out.
  await form(`/customers/${cid}/portal`, {}, manager);
  res = await fetch(`${base}/portal`, { headers: { cookie }, redirect: 'manual' });
  assert.match(res.headers.get('location'), /^\/portal\/login/);
});

test('customer portal: customers write their own quotes at list prices and add drawings', async () => {
  const mk = async () => (await query("INSERT INTO customers (display_name, portal_enabled) VALUES ('Portal Q ' || gen_random_uuid(), true) RETURNING customer_id")).rows[0].customer_id;
  const session = async (cid) => {
    const { rows: [l] } = await query(`INSERT INTO customer_logins (customer_id, full_name, email, password_hash)
      VALUES ($1, 'Sam Roofer', 'sam-' || gen_random_uuid() || '@example.com', 'x') RETURNING login_id`, [cid]);
    const sid = `ptest-${l.login_id}-${Date.now()}`;
    await query("INSERT INTO customer_sessions (session_id, login_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [sid, l.login_id]);
    return `hpcm_portal=${sid}`;
  };
  const cid = await mk();
  const other = await mk();
  const cookie = await session(cid);
  const otherCookie = await session(other);
  const send = (path, body, c = cookie) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: c }, body: JSON.stringify(body) });

  let res = await fetch(`${base}/portal/quotes/new`, { headers: { cookie } });
  assert.strictEqual(res.status, 200);
  const formHtml = await res.text();
  assert.doesNotMatch(formHtml, /Portal Q [^"]*"[^}]*Portal Q /, 'only their own customer in the form');

  const pbr = await productId('PNL-PBR-26');
  const { rows: [list] } = await query('SELECT unit_price FROM v_current_prices WHERE product_id = $1', [pbr]);
  // Prices sent from the browser and another customer's id are ignored.
  res = await send('/portal/quotes', { customer_id: other, job_name: 'Shed', delivery_charge: 0, discount_amount: 500,
    customer_note: 'Gate side first', sections: [{ area: 'roof', items: [{ product_id: pbr, pieces: 4, length_in: 120, unit_price: 0.01 }] }] });
  let out = await res.json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const { rows: [o] } = await query('SELECT customer_id, from_portal, created_by, discount_amount, internal_notes FROM orders WHERE order_id = $1', [id]);
  assert.deepStrictEqual([o.customer_id, o.from_portal, o.discount_amount], [cid, true, 0]);
  assert.match(o.created_by, /\(customer\)/);
  assert.match(o.internal_notes, /Gate side first/);
  const { rows: [line] } = await query('SELECT order_item_id, unit_price FROM order_items WHERE order_id = $1', [id]);
  assert.strictEqual(line.unit_price, list.unit_price);

  // Products we price by hand can't go on a portal quote.
  const flat = await productId('FLAT-FLAT-SHEET');
  res = await send('/portal/quotes', { sections: [{ area: 'other', items: [{ product_id: flat, pieces: 1, unit_price: 1 }] }] });
  assert.strictEqual(res.status, 400);

  // They can change it until they answer it; a price we set on a line stays.
  await query('UPDATE order_items SET unit_price = 4.25 WHERE order_item_id = $1', [line.order_item_id]);
  res = await send(`/portal/orders/${id}/save`, { job_name: 'Shed', sections: [{ area: 'roof', items: [{ order_item_id: line.order_item_id, product_id: pbr, pieces: 6, length_in: 120, unit_price: 1 }] }] });
  assert.ok((await res.json()).ok);
  const { rows: [after] } = await query('SELECT pieces, unit_price FROM order_items WHERE order_item_id = $1', [line.order_item_id]);
  assert.deepStrictEqual([after.pieces, after.unit_price], [6, 4.25]);
  assert.match(await (await fetch(`${base}/portal/orders/${id}`, { headers: { cookie } })).text(), /Edit quote/);
  assert.strictEqual((await send(`/portal/orders/${id}/save`, { sections: [] }, otherCookie)).status, 400);
  // Once it's ordered, it can't be changed here.
  await query("UPDATE orders SET status = 'confirmed' WHERE order_id = $1", [id]);
  assert.strictEqual((await send(`/portal/orders/${id}/save`, { sections: [] })).status, 400);
  await query("UPDATE orders SET status = 'quote' WHERE order_id = $1", [id]);

  // Drawings: theirs only, and not ours.
  res = await fetch(`${base}/portal/orders/${id}/files?line=${line.order_item_id}`, { method: 'POST',
    headers: { cookie, 'Content-Type': 'image/png', 'X-Filename': 'trim.png' }, body: Buffer.from('fakepng') });
  out = await res.json();
  assert.ok(out.ok, out.error);
  assert.strictEqual((await fetch(`${base}/portal/orders/${id}/files/${out.attachment_id}`, { headers: { cookie } })).status, 200);
  assert.strictEqual((await fetch(`${base}/portal/orders/${id}/files/${out.attachment_id}`, { headers: { cookie: otherCookie } })).status, 404);
  const { rows: [staff] } = await query(`INSERT INTO order_attachments (order_id, filename, content_type, byte_size, data)
    VALUES ($1, 'shop.png', 'image/png', 3, '\\x010203') RETURNING attachment_id`, [id]);
  assert.strictEqual((await fetch(`${base}/portal/orders/${id}/files/${staff.attachment_id}`, { headers: { cookie } })).status, 404);
  assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /trim\.png[\s\S]*\(customer\)/);

  // Order again opens a new quote with the same lines.
  await query("UPDATE orders SET status = 'completed', need_by = current_date, ordered_on = current_date, completed_at = now() WHERE order_id = $1", [id]);
  res = await fetch(`${base}/portal/orders/${id}/again`, { headers: { cookie } });
  assert.match(await res.text(), /New quote \(from/);
});

test('material ordered: staff record when, where from and who; the customer sees it in the portal', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name, portal_enabled) VALUES ('Mat ' || gen_random_uuid(), true) RETURNING customer_id");
  const pbr = await productId('PNL-PBR-26');
  const id = Number((await (await post('/orders', { customer_id: c.customer_id, job_name: 'Shop',
    sections: [{ area: 'wall', items: [{ product_id: pbr, pieces: 2, length_in: 120, unit_price: 5 }] }] })).json()).redirect.split('/').pop());
  const form = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual', body: new URLSearchParams(body) });
  const add = { ordered_on: '2026-11-30', supplier: 'Coated Metals Group (CMG)', ordered_by: 'Tyler Humphrey', note: '26 ga Charcoal coil' };
  // Not on a quote.
  assert.doesNotMatch(await (await fetch(`${base}/orders/${id}`)).text(), /Material ordered/);
  assert.match(decodeURIComponent((await form(`/orders/${id}/material`, add)).headers.get('location')), /once the quote is ordered/);
  await query("UPDATE orders SET status = 'confirmed', need_by = current_date + 10 WHERE order_id = $1", [id]);
  assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /\+ Material ordered/);
  assert.match(decodeURIComponent((await form(`/orders/${id}/material`, { ...add, supplier: '' })).headers.get('location')), /where it was ordered from/);
  await form(`/orders/${id}/material`, add);
  const page = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(page, /11\/30\/2026<\/strong> from <strong>Coated Metals Group \(CMG\)<\/strong>, ordered by Tyler Humphrey/);
  // The customer sees it.
  const { rows: [l] } = await query(`INSERT INTO customer_logins (customer_id, full_name, email, password_hash, role)
    VALUES ($1, 'Pat', 'pat-' || gen_random_uuid() || '@example.com', 'x', 'admin') RETURNING login_id`, [c.customer_id]);
  const sid = `ptest-${l.login_id}-${Date.now()}`;
  await query("INSERT INTO customer_sessions (session_id, login_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [sid, l.login_id]);
  const portal = await (await fetch(`${base}/portal/orders/${id}`, { headers: { cookie: `hpcm_portal=${sid}` } })).text();
  assert.match(portal, /Material ordered[\s\S]*Coated Metals Group \(CMG\)[\s\S]*Tyler Humphrey[\s\S]*26 ga Charcoal coil/);
  // A mistake can be removed.
  const { rows: [m] } = await query('SELECT material_order_id FROM order_material_orders WHERE order_id = $1', [id]);
  await form(`/orders/${id}/material/${m.material_order_id}/delete`, {});
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM order_material_orders WHERE order_id = $1', [id])).rows[0].n, 0);
});

test('commercial box gutters: priced per flat inch, need a flat width, and a drawing before ordering', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Box ' || gen_random_uuid()) RETURNING customer_id");
  const gut = await productId('GUT-BOX-COMM-26');
  const { rows: [g] } = await query(`SELECT p.category, p.price_per_flat_in, cp.unit_price FROM products p
    JOIN v_current_prices cp USING (product_id) WHERE p.product_id = $1`, [gut]);
  assert.deepStrictEqual([g.category, Number(g.price_per_flat_in), Number(g.unit_price)], ['downspout', 3.4, 3.4]);
  for (const sku of ['GUT-BOX-COMM-22', 'DS-BOX-COMM-OPEN-22', 'DS-BOX-COMM-CLOSED-22', 'GUT-BOX-COMM-24', 'DS-BOX-COMM-OPEN-24', 'DS-BOX-COMM-OPEN-26', 'DS-BOX-COMM-CLOSED-24', 'DS-BOX-COMM-CLOSED-26']) {
    assert.ok(await productId(sku), sku);
  }
  const line = (extra) => ({ customer_id: c.customer_id, job_name: 'Warehouse',
    sections: [{ area: 'other', items: [{ product_id: gut, pieces: 2, length_in: 120, unit_price: 68, ...extra }] }] });
  let res = await post('/orders', line({}));
  assert.strictEqual(res.status, 400);
  assert.match((await res.json()).error, /flat width/);
  res = await post('/orders', line({ width_in: 20 }));
  const out = await res.json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const { rows: [it] } = await query('SELECT order_item_id, width_in, billable_qty, line_total FROM order_items WHERE order_id = $1', [id]);
  assert.deepStrictEqual([it.width_in, it.billable_qty, it.line_total], [20, 2, 136]);
  // No drawing on the line: it can't become an order.
  const setStatus = () => fetch(`${base}/orders/${id}/status`, { method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ status: 'confirmed', need_by: '2099-01-15' }) });
  assert.match(decodeURIComponent((await setStatus()).headers.get('location')), /Upload a drawing to the Commercial Box Gutter 26 GA line/);
  await query(`INSERT INTO order_attachments (order_id, order_item_id, filename, content_type, byte_size, data)
    VALUES ($1, $2, 'gutter.pdf', 'application/pdf', 1, '\\x00')`, [id, it.order_item_id]);
  await setStatus();
  assert.strictEqual((await query('SELECT status FROM orders WHERE order_id = $1', [id])).rows[0].status, 'confirmed');
});

test('length check photos can be turned off: an order completes without them', async () => {
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  await form('/admin/settings/photos', {});
  try {
    const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('No Photos ' || gen_random_uuid()) RETURNING customer_id");
    const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'roof', items: [
      { product_id: await productId('PNL-SL-26'), pieces: 2, length_in: 120, width_in: 18, unit_price: 3.65, rib: 'flat' }] }] });
    const id = Number((await res.json()).redirect.split('/').pop());
    await form(`/orders/${id}/status`, { status: 'confirmed' });
    await packAll(id);
    await form(`/orders/${id}/status`, { status: 'completed', tick_all: '1' });
    assert.strictEqual((await query('SELECT status FROM orders WHERE order_id = $1', [id])).rows[0].status, 'completed');
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Optional for now/);
  } finally {
    await form('/admin/settings/photos', { on: '1' });
  }
});

test('length check photos: every line needs one before Ready; the customer sees them', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name, portal_enabled) VALUES ('Tape ' || gen_random_uuid(), true) RETURNING customer_id");
  const res = await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [
    { area: 'roof', items: [{ product_id: await productId('PNL-PBR-26'), pieces: 10, length_in: 144, unit_price: 5 },
      { product_id: await productId('PNL-PBR-26'), pieces: 6, length_in: 123, unit_price: 5 }] }] });
  const id = Number((await res.json()).redirect.split('/').pop());
  const lines = (await query('SELECT order_item_id FROM order_items WHERE order_id = $1 ORDER BY line_no', [id])).rows.map((r) => r.order_item_id);
  const status = (s) => fetch(`${base}/orders/${id}/status`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ status: s, tick_all: '1' }).toString() })
    .then((r) => decodeURIComponent(r.headers.get('location')));
  const prod = await signIn('production');
  const photo = (line, cookie = prod) => fetch(`${base}/orders/${id}/photos?line=${line}`, { method: 'POST',
    headers: { cookie, 'Content-Type': 'image/jpeg', 'X-Filename': 'tape.jpg' }, body: Buffer.from('jpegdata') });

  assert.strictEqual((await photo(lines[0])).status, 400, 'quotes get no photos');
  await status('confirmed');
  assert.match(await status('ready'), /Still needed: line 1 \(12' 0" PBR[^)]*\), line 2 \(10' 3"/);
  const out = await (await photo(lines[0])).json();
  assert.ok(out.ok, out.error);
  assert.match(await status('ready'), /Still needed: line 2 /);
  assert.strictEqual((await photo(lines[1], await signIn('sales'))).status, 200, 'sales has drawings');
  await packAll(id);
  assert.strictEqual(await status('ready'), `/orders/${id}`);
  assert.strictEqual((await query('SELECT status FROM orders WHERE order_id = $1', [id])).rows[0].status, 'ready');
  assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Length check photos[\s\S]*Every line has one/);
  // Shop photos on a phone (Tyler 2026-11-16): the job list, big camera buttons, and a photo of the packed load.
  const shopList = await (await fetch(`${base}/shop?q=${encodeURIComponent((await query('SELECT order_number FROM orders WHERE order_id = $1', [id])).rows[0].order_number)}`, { headers: { cookie: prod } })).text();
  assert.match(shopList, new RegExp(`/shop/orders/${id}"`));
  assert.match(shopList, /2 of 2 lines photographed/);
  assert.ok((await photo('pack')).ok, 'packed photo');
  const shopPage = await (await fetch(`${base}/shop/orders/${id}`, { headers: { cookie: prod } })).text();
  assert.match(shopPage, /Take photo[\s\S]*From phone/);
  assert.match(shopPage, /photos\?line=pack/);
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM order_attachments WHERE order_id = $1 AND is_proof AND order_item_id IS NULL', [id])).rows[0].n, 1);
  assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Packed &amp; loaded/);
  // Installable on a phone's home screen, with the menu behind a button.
  assert.match(shopPage, /rel="manifest" href="\/manifest.webmanifest"/);
  assert.match(shopPage, /class="menu-btn"/);
  assert.strictEqual((await fetch(`${base}/manifest.webmanifest`, { anonymous: true })).status, 200);

  // The customer sees them in the portal.
  const { rows: [l] } = await query(`INSERT INTO customer_logins (customer_id, full_name, email, password_hash)
    VALUES ($1, 'Tess', 'tess-' || gen_random_uuid() || '@example.com', 'x') RETURNING login_id`, [c.customer_id]);
  const sid = `ptest-photo-${l.login_id}`;
  await query("INSERT INTO customer_sessions (session_id, login_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [sid, l.login_id]);
  const cookie = `hpcm_portal=${sid}`;
  const page = await (await fetch(`${base}/portal/orders/${id}`, { headers: { cookie } })).text();
  assert.match(page, /Packed &amp; loaded/);
  assert.match(page, /rel="manifest" href="\/portal.webmanifest"/);
  assert.match(page, /Photos of your order/);
  assert.match(page, /Ready for pickup\.<\/strong> At our shop[\s\S]*Monday to Friday, 8 am to 4 pm/);
  assert.strictEqual((await fetch(`${base}/portal/orders/${id}/files/${out.attachment_id}`, { headers: { cookie } })).status, 200);

  // Finding 26: production can't take a photo off; an Admin or Manager can, with a reason, and
  // it's kept, marked removed.
  let r = await fetch(`${base}/orders/${id}/attachments/${out.attachment_id}/delete`, { method: 'POST', redirect: 'manual', headers: { cookie: prod } });
  assert.match(decodeURIComponent(r.headers.get('location')), /Only an Admin or Manager/);
  r = await fetch(`${base}/orders/${id}/attachments/${out.attachment_id}/delete`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({}) });
  assert.match(decodeURIComponent(r.headers.get('location')), /Say why/);
  r = await fetch(`${base}/orders/${id}/attachments/${out.attachment_id}/delete`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ reason: 'Blurry' }) });
  const kept = (await query('SELECT retired_at, retired_by, retire_reason FROM order_attachments WHERE attachment_id = $1', [out.attachment_id])).rows[0];
  assert.ok(kept.retired_at);
  assert.strictEqual(kept.retire_reason, 'Blurry');
});

test('customer portal: adding a login turns the portal on; a dead link says why', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Link ' || gen_random_uuid()) RETURNING customer_id");
  const email = `link-${Date.now()}@example.com`;
  await fetch(`${base}/customers/${c.customer_id}/logins`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ full_name: 'Taylor', email }).toString() });
  const { rows: [l] } = await query(`SELECT l.login_id, l.invite_token, c.portal_enabled FROM customer_logins l JOIN customers c USING (customer_id)
    WHERE l.email = $1`, [email]);
  assert.strictEqual(l.portal_enabled, true);
  assert.strictEqual((await fetch(`${base}/portal/set-password/${l.invite_token}`, { anonymous: true })).status, 200);
  // Portal turned off: the page says so (and the link works again once it's on).
  await query('UPDATE customers SET portal_enabled = false WHERE customer_id = $1', [c.customer_id]);
  assert.match(await (await fetch(`${base}/portal/set-password/${l.invite_token}`, { anonymous: true })).text(), /isn't turned on yet/);
  // A newer link replaces it.
  await query('UPDATE customers SET portal_enabled = true WHERE customer_id = $1', [c.customer_id]);
  await fetch(`${base}/customers/${c.customer_id}/logins/${l.login_id}/link`, { method: 'POST', redirect: 'manual' });
  assert.match(await (await fetch(`${base}/portal/set-password/${l.invite_token}`, { anonymous: true })).text(), /newer link/);
});

test('admin email page: shows if email is set up and sends a test', async () => {
  const mail = require('../src/mail');
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  let res = await fetch(`${base}/admin/email`);
  assert.match(await res.text(), /isn't set up yet/);
  const sent = [];
  mail.io.forceConfigured = true;
  mail.io.send = async (m) => { sent.push(m); };
  try {
    res = await form('/admin/email/test', { to: 'me@example.com' });
    assert.match(res.headers.get('location'), /sent=me%40example.com/);
    assert.strictEqual(sent[0].subject, 'Test email from the HPCM CRM');
    mail.io.send = async () => { throw new Error('535 Username and Password not accepted'); };
    res = await form('/admin/email/test', { to: 'me@example.com' });
    assert.match(decodeURIComponent(res.headers.get('location')), /didn't send: 535 Username/);
    assert.match(await (await fetch(`${base}/admin/email`)).text(), /Failed/);
  } finally {
    mail.io.forceConfigured = false;
  }
});

test('typos too big for the database get a plain message, not a server error', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const pbr = await productId('PNL-PBR-26');
  const ridge = (await query("SELECT product_id FROM products WHERE name = 'Ridge Cap 26 GA'")).rows[0].product_id;
  const save = async (item) => (await post('/orders', { customer_id: c.customer_id, accessories_checked: true,
    sections: [{ area: 'roof', items: [item] }] })).json();
  assert.match((await save({ product_id: pbr, pieces: 4, length_in: 1200000, unit_price: 5 })).error, /length of 100,000' looks wrong/);
  // A square-footage quote: one panel at the whole length (Tyler: 2,782' for 3,709 sq ft).
  const snap = await productId('PNL-SL-26');
  const whole = await save({ product_id: snap, pieces: 1, length_in: 2782 * 12, width_in: 16, unit_price: 3.65 });
  assert.ok(whole.ok, whole.error);
  const { rows: [t] } = await query('SELECT lines_subtotal FROM v_order_totals WHERE order_id = $1', [Number(whole.redirect.split('/').pop())]);
  assert.strictEqual(Number(t.lines_subtotal), 13539.05); // 3,709.33 sq ft x $3.65
  assert.match((await save({ product_id: ridge, pieces: 4, width_in: 1400, unit_price: 5 })).error, /width of 1400" looks wrong/);
  assert.match((await save({ product_id: pbr, pieces: 4, length_in: 120, unit_price: 50000000 })).error, /price of \$50000000 looks wrong/);
});

test('customer type premiums: homeowners +13% on list prices and auto closures; supply house type; set on the price list', async () => {
  const { loadCatalog } = require('../src/routes/orders');
  const { rows: [prem] } = await query("SELECT premium_pct FROM customer_type_premiums WHERE customer_type = 'homeowner'");
  assert.strictEqual(Number(prem.premium_pct), 13);
  const { rows: [h] } = await query(
    "INSERT INTO customers (display_name, customer_type) VALUES ('Test ' || gen_random_uuid(), 'homeowner') RETURNING customer_id");
  const { rows: [s] } = await query(
    "INSERT INTO customers (display_name, customer_type) VALUES ('Test ' || gen_random_uuid(), 'supply_house') RETURNING customer_id");
  const cat = await loadCatalog();
  assert.strictEqual(Number(cat.customers.find((c) => c.id === h.customer_id).premium), 13);
  assert.strictEqual(Number(cat.customers.find((c) => c.id === s.customer_id).premium), 0);

  const [pbr, pbrIn] = await Promise.all(['PNL-PBR-26', 'ACC-PBR-CLOS-INNER'].map((sku) => productId(sku)));
  const { rows: [lp] } = await query('SELECT unit_price FROM v_current_prices WHERE product_id = $1', [pbrIn]);
  const out = await (await post('/orders', { customer_id: h.customer_id, closures: 'standard', accessories_checked: true,
    sections: [{ area: 'roof', items: [{ product_id: pbr, pieces: 5, length_in: 120, unit_price: 6.38 }] }] })).json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const { rows: [cl] } = await query('SELECT unit_price FROM order_items WHERE order_id = $1 AND product_id = $2', [id, pbrIn]);
  assert.strictEqual(Number(cl.unit_price), Math.round(Number(lp.unit_price) * 1.13 * 100) / 100);

  // Supply house is a type on the customer form; premiums are set on the price list.
  const form = await (await fetch(`${base}/customers/new`)).text();
  assert.match(form, /value="supply_house"[^>]*>Supply house/);
  const r = await fetch(`${base}/settings/premiums`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'homeowner=15&supply_house=-10' });
  assert.strictEqual(r.status, 302);
  const list = await (await fetch(`${base}/products?saved=premiums`)).text();
  assert.match(list, /Homeowner \+15%/);
  assert.match(list, /Supply house -10%/);
  await query("UPDATE customer_type_premiums SET premium_pct = 13 WHERE customer_type = 'homeowner'");
  await query("DELETE FROM customer_type_premiums WHERE customer_type NOT IN ('homeowner', 'vip_contractor')");
  await query("UPDATE customer_type_premiums SET premium_pct = -15 WHERE customer_type = 'vip_contractor'");
});

test('colors can be removed; one already on an order is hidden instead', async () => {
  const add = async (name) => (await query(`INSERT INTO colors (name, finish) VALUES ($1, 'smooth') RETURNING color_id`, [name])).rows[0].color_id;
  const unused = await add(`Unused ${Date.now()}`);
  const used = await add(`Used ${Date.now()}`);
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const out = await (await post('/orders', { customer_id: c.customer_id, accessories_checked: true, closures: 'none',
    sections: [{ area: 'roof', items: [{ product_id: await productId('PNL-SL-26'), color_id: used, pieces: 1, length_in: 120, width_in: 16, unit_price: 3.65 }] }] })).json();
  assert.ok(out.ok, out.error);
  const page = await (await fetch(`${base}/colors/${unused}/edit`)).text();
  assert.match(page, /Remove color/);
  for (const id of [unused, used]) {
    const r = await fetch(`${base}/colors/${id}/delete`, { method: 'POST', redirect: 'manual' });
    assert.strictEqual(r.status, 302);
  }
  const { rows } = await query('SELECT color_id, active FROM colors WHERE color_id = ANY($1)', [[unused, used]]);
  assert.deepStrictEqual(rows.map((r) => [r.color_id, r.active]), [[used, false]]);
});

test('finish base premium sets every color in the finish; new colors start at it', async () => {
  const { rows: [s] } = await query("INSERT INTO suppliers (name) VALUES ('Sup ' || gen_random_uuid()) RETURNING supplier_id");
  const { rows: [a] } = await query(`INSERT INTO colors (supplier_id, name, finish, upcharge_pct) VALUES ($1, 'Tex A', 'textured', 3) RETURNING color_id`, [s.supplier_id]);
  const form = (body) => fetch(`${base}${body.path}`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body.data).toString() });
  let r = await form({ path: '/finishes/textured/premium', data: { premium_pct: '6' } });
  assert.strictEqual(r.status, 302);
  assert.match(decodeURIComponent(r.headers.get('location')), /Textured: \d+ colors set to 6%/);
  const pct = async (id) => Number((await query('SELECT upcharge_pct FROM colors WHERE color_id = $1', [id])).rows[0].upcharge_pct);
  assert.strictEqual(await pct(a.color_id), 6);
  // A new textured color with the premium left blank gets 6%; one typed in keeps its own.
  await form({ path: '/colors', data: { supplier_id: s.supplier_id, name: 'Tex B', finish: 'textured', upcharge_pct: '' } });
  await form({ path: '/colors', data: { supplier_id: s.supplier_id, name: 'Tex C', finish: 'textured', upcharge_pct: '8' } });
  const { rows } = await query('SELECT name, upcharge_pct FROM colors WHERE supplier_id = $1 ORDER BY name', [s.supplier_id]);
  assert.deepStrictEqual(rows.map((x) => [x.name, Number(x.upcharge_pct)]), [['Tex A', 6], ['Tex B', 6], ['Tex C', 8]]);
  const page = await (await fetch(`${base}/colors?finish=1`)).text();
  assert.match(page, /Set for all Textured/);
  await query("UPDATE color_finishes SET premium_pct = NULL WHERE finish = 'textured'");
});

test('customer portal: several logins; one sees all the customer\'s quotes, another only their own', async () => {
  const form = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
  const { rows: [c] } = await query("INSERT INTO customers (display_name, portal_enabled) VALUES ('Roofing ' || gen_random_uuid(), true) RETURNING customer_id");
  const cid = c.customer_id;
  const stamp = Date.now();
  await form(`/customers/${cid}/logins`, { full_name: 'Taylor Office', email: `taylor-${stamp}@example.com` });
  await form(`/customers/${cid}/logins`, { full_name: 'Kameron Sales', email: `kameron-${stamp}@example.com`, role: 'sales' });
  const { rows: logins } = await query('SELECT login_id, full_name, role, sees_all, can_approve FROM customer_logins WHERE customer_id = $1 ORDER BY full_name', [cid]);
  // The first login is the customer's Admin; a Sales login sees only its own and can't accept quotes.
  assert.deepStrictEqual(logins.map((l) => [l.full_name, l.role, l.sees_all, l.can_approve]),
    [['Kameron Sales', 'sales', false, false], ['Taylor Office', 'admin', true, true]]);
  const [kameron, taylor] = logins.map((l) => l.login_id);
  const page = await (await fetch(`${base}/customers/${cid}`)).text();
  assert.match(page, /<option value="sales" selected>Sales/);
  assert.match(page, /Add another login/);

  // A quote "for" Kameron, and one for nobody in particular; a stranger's login id is dropped.
  const pbr = await productId('PNL-PBR-26');
  const quote = async (who) => Number((await (await post('/orders', { customer_id: cid, customer_login_id: who, job_name: `Job ${who}`,
    sections: [{ area: 'roof', items: [{ product_id: pbr, pieces: 2, length_in: 120, unit_price: 5 }] }] })).json()).redirect.split('/').pop());
  const forK = await quote(kameron);
  const forAll = await quote('');
  assert.strictEqual((await query('SELECT customer_login_id FROM orders WHERE order_id = $1', [forK])).rows[0].customer_login_id, kameron);

  const session = async (loginId) => {
    const sid = `portal-test-${loginId}-${stamp}-${Math.random()}`;
    await query("INSERT INTO customer_sessions (session_id, login_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [sid, loginId]);
    return `hpcm_portal=${sid}`;
  };
  const home = async (loginId) => (await fetch(`${base}/portal`, { headers: { cookie: await session(loginId) }, anonymous: true })).text();
  const k = await home(kameron);
  assert.match(k, new RegExp(`/portal/orders/${forK}`));
  assert.doesNotMatch(k, new RegExp(`/portal/orders/${forAll}\\b`));
  const t = await home(taylor);
  assert.match(t, new RegExp(`/portal/orders/${forK}`));
  assert.match(t, new RegExp(`/portal/orders/${forAll}`));
  const r = await fetch(`${base}/portal/orders/${forAll}`, { headers: { cookie: await session(kameron) }, anonymous: true, redirect: 'manual' });
  assert.notStrictEqual(r.status, 200);

  // Making Kameron a Manager shows him everything.
  await form(`/customers/${cid}/logins/${kameron}/access`, { role: 'manager' });
  assert.match(await home(kameron), new RegExp(`/portal/orders/${forAll}`));
  assert.strictEqual((await query('SELECT can_approve FROM customer_logins WHERE login_id = $1', [kameron])).rows[0].can_approve, true);
});

test('roof pitch: D Style Eave takes one pitch, a pitch break two; shown on the cut sheet; needed to approve', async () => {
  const [eave, brk] = await Promise.all(['TRM-D-STYLE-EAVE', 'TRM-PITCH-BREAK-TRANSITION'].map((sku) => productId(sku)));
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const order = (p1, p2) => ({ customer_id: c.customer_id, accessories_checked: true, closures: 'none', need_by: '2030-01-01',
    sections: [{ area: 'trim', items: [
      { product_id: eave, pieces: 4, length_in: 120, unit_price: 20, pitch: p1 },
      { product_id: brk, pieces: 2, length_in: 120, unit_price: 20, pitch: p2 }] }] });
  // Bad pitch: a plain message.
  let out = await (await post('/orders', order('4:12', '4:12'))).json();
  assert.match(out.error, /both roof pitches/);
  // Blank is fine on a quote, but it can't be approved like that.
  out = await (await post('/orders', order('', ''))).json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const r = await fetch(`${base}/orders/${id}/status`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'status=confirmed' });
  assert.match(decodeURIComponent(r.headers.get('location')), /Enter the roof pitch on D Style Eave, Pitch Break\/Transition/);
  out = await (await post(`/orders/${id}`, order('5/12', '4 to 1:12'))).json();
  assert.ok(out.ok, out.error);
  const { rows } = await query('SELECT pitch FROM order_items WHERE order_id = $1 ORDER BY line_no', [id]);
  assert.deepStrictEqual(rows.map((x) => x.pitch), ['5:12', '4:12 to 1:12']);
  const sheet = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(sheet, /Pitch 4:12 to 1:12/);
});

test('quote form uploads: the save says which saved line each form line became, and a drawing goes on that line', async () => {
  const eave = await productId('TRM-D-STYLE-EAVE');
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const out = await (await post('/orders', { customer_id: c.customer_id, accessories_checked: true, closures: 'none',
    sections: [{ area: 'trim', items: [{ product_id: eave, pieces: 2, length_in: 120, unit_price: 20, ckey: 'kabc' }] }] })).json();
  assert.ok(out.ok, out.error);
  const { rows: [line] } = await query('SELECT order_item_id FROM order_items WHERE order_id = $1', [out.order_id]);
  assert.strictEqual(out.keys.kabc, line.order_item_id);
  const r = await fetch(`${base}/orders/${out.order_id}/attachments?line=${out.keys.kabc}`, { method: 'POST',
    headers: { 'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent('eave drawing.pdf') }, body: Buffer.from('%PDF-1.4 test') });
  assert.ok((await r.json()).ok);
  const { rows: [a] } = await query('SELECT order_item_id, filename FROM order_attachments WHERE order_id = $1', [out.order_id]);
  assert.deepStrictEqual(a, { order_item_id: line.order_item_id, filename: 'eave drawing.pdf' });
});

test('VIP Contractor pays 15% below list; a customer can have their own percent instead', async () => {
  await query("UPDATE customer_type_premiums SET premium_pct = -15 WHERE customer_type = 'vip_contractor'");
  const { rows: [v] } = await query(
    "INSERT INTO customers (display_name, customer_type) VALUES ('Test ' || gen_random_uuid(), 'vip_contractor') RETURNING customer_id");
  const CustomerTypes = require('../src/customer-types');
  assert.strictEqual(await CustomerTypes.premiumFor(v.customer_id), -15);
  // Their own percent, set on their Edit page, replaces the type's.
  const form = await (await fetch(`${base}/customers/${v.customer_id}/edit`)).text();
  assert.match(form, /name="premium_pct"/);
  assert.match(form, /VIP Contractor -15%/);
  const { rows: [c] } = await query('SELECT * FROM customers WHERE customer_id = $1', [v.customer_id]);
  const body = new URLSearchParams({ display_name: c.display_name, customer_type: 'vip_contractor', premium_pct: '-20' });
  const r = await fetch(`${base}/customers/${v.customer_id}`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  assert.strictEqual(r.status, 302);
  assert.strictEqual(await CustomerTypes.premiumFor(v.customer_id), -20);
  const page = await (await fetch(`${base}/customers/${v.customer_id}`)).text();
  assert.match(page, /20% below list \(set for this customer\)/);
  const eave = await productId('TRM-D-STYLE-EAVE');
  const { rows: [lp] } = await query('SELECT unit_price FROM v_current_prices WHERE product_id = $1', [eave]);
  const { loadCatalog } = require('../src/routes/orders');
  assert.strictEqual(Number((await loadCatalog()).customers.find((x) => x.id === v.customer_id).premium), -20);
  // Blank goes back to the type's.
  body.set('premium_pct', '');
  await fetch(`${base}/customers/${v.customer_id}`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  assert.strictEqual(await CustomerTypes.premiumFor(v.customer_id), -15);
  assert.ok(lp);
});

test("a customer's new email reaches their open quotes that had the old one", async () => {
  const { rows: [c] } = await query(
    "INSERT INTO customers (display_name, email) VALUES ('Test ' || gen_random_uuid(), 'old@example.com') RETURNING *");
  const mk = (status, email) => query(`INSERT INTO orders (customer_id, status, contact_email, need_by)
    VALUES ($1, $2, $3, CURRENT_DATE + 20) RETURNING order_id`, [c.customer_id, status, email]).then((r) => r.rows[0].order_id);
  const open = await mk('quote', 'old@example.com');
  const other = await mk('quote', 'someone.else@example.com');
  const done = await mk('cancelled', 'old@example.com');
  const body = new URLSearchParams({ display_name: c.display_name, customer_type: c.customer_type, email: 'new@example.com' });
  const r = await fetch(`${base}/customers/${c.customer_id}`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  assert.strictEqual(r.status, 302);
  const { rows } = await query('SELECT order_id, contact_email FROM orders WHERE customer_id = $1', [c.customer_id]);
  const by = Object.fromEntries(rows.map((x) => [x.order_id, x.contact_email]));
  assert.deepStrictEqual([by[open], by[other], by[done]], ['new@example.com', 'someone.else@example.com', 'old@example.com']);
});

test('emails: a portal quote goes to the shop inbox; a Ready order tells the customer with the PO in the subject', async () => {
  const mail = require('../src/mail');
  const notices = require('../src/notices');
  const sent = [];
  mail.io.forceConfigured = true;
  mail.io.send = async (m) => { sent.push(m); };
  try {
    const { rows: [c] } = await query(
      "INSERT INTO customers (display_name, email) VALUES ('Test ' || gen_random_uuid(), 'office@example.com') RETURNING customer_id");
    const { rows: [o] } = await query(`INSERT INTO orders (customer_id, po_number, contact_email, fulfillment)
      VALUES ($1, '1111 Dunn Ave', 'Site@Example.com', 'pickup') RETURNING order_id, order_number`, [c.customer_id]);
    // Notices send in the background: wait for each.
    const waitFor = async (n) => { for (let i = 0; i < 100 && sent.length < n; i += 1) await new Promise((r) => setTimeout(r, 20)); };
    notices.quoteCreated(o.order_id);
    await waitFor(1);
    assert.ok([].concat(sent[0].to).includes('info@highplainscustommetal.com'));
    notices.orderReady(o.order_id);
    await waitFor(2);
    assert.strictEqual(sent[1].subject, `PO 1111 Dunn Ave: ${o.order_number} is ready for pickup`);
    assert.deepStrictEqual(sent[1].to, ['site@example.com']);
    assert.match(sent[1].text, /PO 1111 Dunn Ave/);
  } finally {
    mail.io.forceConfigured = false;
  }
});

test('quotes waiting on the office show as a count; expired quotes move to their own tab and reopen with today\'s prices', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  // A portal quote no one has opened yet waits on the office.
  const { rows: [w] } = await query(`INSERT INTO orders (customer_id, from_portal, need_by)
    VALUES ($1, true, (now() AT TIME ZONE 'America/Denver')::date + 3) RETURNING order_id, order_number`, [c.customer_id]);
  let list = await (await fetch(`${base}/orders?tab=waiting`)).text();
  assert.match(list, /class="nav-badge"/);
  assert.ok(list.includes(w.order_number));
  const page = await (await fetch(`${base}/orders/${w.order_id}`)).text();
  assert.match(page, /<strong>Rush:<\/strong>/);
  // Opening it isn't enough: it waits until HPCM confirms it.
  assert.match(page, /Mark quote checked/);
  assert.match(page, /Quote, not an order/);
  assert.match(page, /has not placed this order in their portal. Make this quote an order/);
  assert.ok((await (await fetch(`${base}/orders?tab=waiting`)).text()).includes(w.order_number), 'still waiting after opening');
  await fetch(`${base}/orders/${w.order_id}/hpcm-confirm`, { method: 'POST', redirect: 'manual' });
  list = await (await fetch(`${base}/orders?tab=waiting`)).text();
  assert.ok(!list.includes(w.order_number), 'confirmed, so no longer waiting');

  // Past its good-until date: out of Open and Quotes, into Expired.
  const eave = await productId('TRM-D-STYLE-EAVE');
  const out = await (await post('/orders', { customer_id: c.customer_id, accessories_checked: true, closures: 'none',
    sections: [{ area: 'trim', items: [{ product_id: eave, pieces: 2, length_in: 120, width_in: 6, unit_price: 1 }] }] })).json();
  assert.ok(out.ok, out.error);
  await query("UPDATE orders SET quote_expires_on = current_date - 1 WHERE order_id = $1", [out.order_id]);
  const { rows: [o] } = await query('SELECT order_number FROM orders WHERE order_id = $1', [out.order_id]);
  assert.ok(!(await (await fetch(`${base}/orders?tab=quote`)).text()).includes(o.order_number));
  assert.ok((await (await fetch(`${base}/orders?tab=expired`)).text()).includes(o.order_number));
  assert.match(await (await fetch(`${base}/orders/${out.order_id}`)).text(), /Reopen with today's prices/);
  // Saved from the reopen page: good for two more weeks.
  const { rows: [line] } = await query('SELECT order_item_id, section_id FROM order_items WHERE order_id = $1', [out.order_id]);
  const r = await (await post(`/orders/${out.order_id}`, { customer_id: c.customer_id, accessories_checked: true, closures: 'none', renew: true,
    sections: [{ section_id: line.section_id, area: 'trim', items: [{ order_item_id: line.order_item_id, product_id: eave, pieces: 2, length_in: 120, width_in: 6, unit_price: 20.4 }] }] })).json();
  assert.ok(r.ok, r.error);
  const { rows: [e] } = await query("SELECT quote_expires_on - (now() AT TIME ZONE 'America/Denver')::date AS days FROM orders WHERE order_id = $1", [out.order_id]);
  assert.strictEqual(e.days, 14);
});

test('customer portal: the one who sent a quote can cancel it, or cancel and delete it from their list', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name, portal_enabled) VALUES ('Portal C ' || gen_random_uuid(), true) RETURNING customer_id");
  const { rows: [l] } = await query(`INSERT INTO customer_logins (customer_id, full_name, email, password_hash)
    VALUES ($1, 'Pat Cancel', 'pat-' || gen_random_uuid() || '@example.com', 'x') RETURNING login_id`, [c.customer_id]);
  const sid = `ptest-c-${l.login_id}-${Date.now()}`;
  await query("INSERT INTO customer_sessions (session_id, login_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [sid, l.login_id]);
  const cookie = `hpcm_portal=${sid}`;
  const mk = async (status = 'quote') => (await query(`INSERT INTO orders (customer_id, customer_login_id, from_portal, status, need_by)
    VALUES ($1, $2, true, $3, current_date + 30) RETURNING order_id`, [c.customer_id, l.login_id, status])).rows[0].order_id;
  const cancel = (id, body) => fetch(`${base}/portal/orders/${id}/cancel`, { method: 'POST', redirect: 'manual',
    headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
  const a = await mk();
  assert.match(await (await fetch(`${base}/portal/orders/${a}`, { headers: { cookie } })).text(), /Cancel or delete this quote/);
  let r = await cancel(a, { reason: 'Job postponed' });
  assert.match(r.headers.get('location'), /cancelled=1/);
  let { rows: [o] } = await query('SELECT status, portal_hidden, customer_decision_note FROM orders WHERE order_id = $1', [a]);
  assert.deepStrictEqual(o, { status: 'cancelled', portal_hidden: false, customer_decision_note: 'Cancelled: Job postponed' });
  // Delete it from the list afterwards: still in the CRM.
  r = await cancel(a, { delete: '1' });
  assert.match(r.headers.get('location'), /deleted=1/);
  ({ rows: [o] } = await query('SELECT status, portal_hidden FROM orders WHERE order_id = $1', [a]));
  assert.deepStrictEqual(o, { status: 'cancelled', portal_hidden: true });
  // Cancel and delete in one go.
  const b = await mk();
  await cancel(b, { delete: '1' });
  ({ rows: [o] } = await query('SELECT status, portal_hidden FROM orders WHERE order_id = $1', [b]));
  assert.deepStrictEqual(o, { status: 'cancelled', portal_hidden: true });
  // An order already confirmed for the shop: they call instead.
  const d = await mk('confirmed');
  r = await cancel(d, {});
  assert.match(decodeURIComponent(r.headers.get('location')), /Call us/);
  ({ rows: [o] } = await query('SELECT status FROM orders WHERE order_id = $1', [d]));
  assert.strictEqual(o.status, 'confirmed');
});

test('delivery: needs the job address; charge is $50 up to 10 miles, else $50 + $0.55 a mile for the round-trip miles past 10; run on site is for standing seam', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Test ' || gen_random_uuid()) RETURNING customer_id");
  const eave = await productId('TRM-D-STYLE-EAVE');
  const trim = [{ area: 'trim', items: [{ product_id: eave, pieces: 2, length_in: 120, width_in: 6, unit_price: 20 }] }];
  const order = (extra, sections = trim) => ({ customer_id: c.customer_id, accessories_checked: true, closures: 'none', sections, ...extra });
  let out = await (await post('/orders', order({ fulfillment: 'delivery' }))).json();
  assert.match(out.error, /job address for delivery/);
  out = await (await post('/orders', order({ fulfillment: 'delivery', job_address_text: '1 Near St, Cheyenne WY' }))).json();
  assert.ok(out.ok, out.error);
  let { rows: [o] } = await query('SELECT delivery_charge, delivery_miles FROM orders WHERE order_id = $1', [out.order_id]);
  assert.deepStrictEqual([Number(o.delivery_charge), Number(o.delivery_miles)], [50, 5]);
  out = await (await post('/orders', order({ fulfillment: 'delivery', job_address_text: '9 Far Rd, Burns WY' }))).json();
  ({ rows: [o] } = await query('SELECT delivery_charge FROM orders WHERE order_id = $1', [out.order_id]));
  assert.strictEqual(Number(o.delivery_charge), 52.2); // 50 + 0.55 x (12 - 10) x 2
  // A charge typed in on the staff form stays.
  out = await (await post('/orders', order({ fulfillment: 'delivery', job_address_text: '9 Far Rd, Burns WY', delivery_charge: 40 }))).json();
  ({ rows: [o] } = await query('SELECT delivery_charge FROM orders WHERE order_id = $1', [out.order_id]));
  assert.strictEqual(Number(o.delivery_charge), 40);
  // Run on site: the address, and standing seam or Board & Batten on the quote.
  out = await (await post('/orders', order({ fulfillment: 'run_on_site', job_address_text: '1 Near St' }))).json();
  assert.match(out.error, /Run on site is for standing seam/);
  const { rows: [ss] } = await query("SELECT p.product_id FROM products p JOIN panel_profiles pp USING (profile_id) WHERE pp.fastening = 'concealed' AND p.active LIMIT 1");
  out = await (await post('/orders', order({ fulfillment: 'run_on_site', job_address_text: '1 Near St' },
    [{ area: 'roof', items: [{ product_id: ss.product_id, pieces: 2, length_in: 120, unit_price: 5 }] }]))).json();
  assert.ok(out.ok, out.error);
  assert.match(await (await fetch(`${base}/orders/${out.order_id}`)).text(), /Run on site/);
  assert.deepStrictEqual(await (await fetch(`${base}/orders/delivery-charge?address=${encodeURIComponent('9 Far Rd')}`)).json(),
    { miles: 12, charge: 52.2, matched: 'TEST' });
});

test('run on site is charged like delivery; standing seam and Board & Batten quotes get the machine setup fee', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Setup ' || gen_random_uuid()) RETURNING customer_id");
  const snap = await productId('PNL-SL-26');
  const pbr = await productId('PNL-PBR-26');
  const order = (extra, pid = snap) => ({ customer_id: c.customer_id, accessories_checked: true, closures: 'none', auto_screws: false,
    sections: [{ area: 'roof', items: [{ product_id: pid, pieces: 2, length_in: 120, width_in: pid === snap ? 18 : undefined, unit_price: 5 }] }], ...extra });
  const totals = async (id) => (await query(`SELECT o.delivery_charge, o.setup_charge, t.pre_tax_total
    FROM orders o JOIN v_order_totals t USING (order_id) WHERE order_id = $1`, [id])).rows[0];
  // Run on site, 12 miles out: same charge as a delivery there; plus the setup fee.
  let out = await (await post('/orders', order({ fulfillment: 'run_on_site', job_address_text: '9 Far Rd, Burns WY' }))).json();
  assert.ok(out.ok, out.error);
  let t = await totals(out.order_id);
  assert.deepStrictEqual([Number(t.delivery_charge), Number(t.setup_charge)], [52.2, 200]);
  assert.strictEqual(Number(t.pre_tax_total), 150 + 52.2 + 200); // 30 sq ft x $5
  assert.match(await (await fetch(`${base}/orders/${out.order_id}`)).text(), /Machine setup/);
  // The office can change it, or 0 for none.
  out = await (await post(`/orders/${out.order_id}`, order({ fulfillment: 'pickup', setup_charge: 0 }))).json();
  t = await totals(out.order_id);
  assert.deepStrictEqual([Number(t.delivery_charge), Number(t.setup_charge)], [0, 0]);
  out = await (await post(`/orders/${out.order_id}`, order({ fulfillment: 'pickup', setup_charge: 150 }))).json();
  assert.strictEqual(Number((await totals(out.order_id)).setup_charge), 150);
  // Through-fastened panels: no setup fee.
  out = await (await post('/orders', order({ fulfillment: 'pickup', setup_charge: 200 }, pbr))).json();
  assert.ok(out.ok, out.error);
  assert.strictEqual(Number((await totals(out.order_id)).setup_charge), 0);
  // An order placed before the fee existed doesn't pick it up when edited.
  out = await (await post('/orders', order({ fulfillment: 'pickup' }))).json();
  await query("UPDATE orders SET setup_charge = NULL, status = 'confirmed', need_by = '2099-01-01' WHERE order_id = $1", [out.order_id]);
  const before = order({ fulfillment: 'pickup', need_by: '2099-01-01' });
  before.sections[0].items[0].pieces += 1;
  // The changed order must still have its rib finish (finding 18).
  before.sections[0].items[0].rib = 'flat';
  out = await changeOrder(out.order_id, before);
  assert.ok(out.approved, out.where || out.error);
  assert.strictEqual((await totals(out.order_id)).setup_charge, null);
});

test('standing seam by profile: each profile gets its own clips; the rib finish is needed before ordering', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Seam ' || gen_random_uuid()) RETURNING customer_id");
  const id_ = (sku) => productId(sku);
  const [ss550, ss200, ss210, nt550, m2, panhead] = await Promise.all(['PNL-SL550-26', 'PNL-MS200-24', 'PNL-MS210-26',
    'ACC-CLIP-SL550-20', 'ACC-CLIP-MF2-24', 'SCR-PANHEAD-1'].map(id_));
  // Priced per sq ft of coil, like Board & Batten: the same coil price as SS450 of the gauge.
  const { rows: prices } = await query(`SELECT p.sku, cp.unit_price, pp.coil_extra_in FROM products p JOIN v_current_prices cp USING (product_id)
    JOIN panel_profiles pp USING (profile_id) WHERE p.sku IN ('PNL-SL-26', 'PNL-SL550-26', 'PNL-MS200-24', 'PNL-SL-24') ORDER BY p.sku`);
  assert.deepStrictEqual(prices.map((r) => [r.sku, Number(r.unit_price), Number(r.coil_extra_in)]),
    [['PNL-MS200-24', 3.5337, 5.813], ['PNL-SL-24', 3.5337, 4.375], ['PNL-SL-26', 2.8663, 4.375], ['PNL-SL550-26', 2.8663, 5.125]]);
  const line = (pid, extra = {}) => ({ product_id: pid, pieces: 10, length_in: 120, width_in: 16, unit_price: 3.8, ...extra });
  const order = (items) => ({ customer_id: c.customer_id, auto_screws: true, framing: 'wood', closures: 'none', accessories_checked: true,
    sections: [{ area: 'roof', items }] });
  const out = await (await post('/orders', order([line(ss550), line(ss200), line(ss210, { rib: 'striation' })]))).json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  const { rows } = await query(`SELECT product_id, pieces::int FROM order_items oi JOIN order_sections s USING (section_id)
    WHERE oi.order_id = $1 AND s.is_auto ORDER BY line_no`, [id]);
  // 10 @ 10' -> 7 spots every 18" each: SS550 70 NT550 clips; SS200 + SS210 140 M2 clips; 2 panheads a clip = 420 (2 bags).
  assert.deepStrictEqual(rows.map((r) => [r.product_id, r.pieces]), [[nt550, 70], [panhead, 2], [m2, 140]]);
  // No finish picked on two lines: can't be ordered yet.
  const setStatus = () => fetch(`${base}/orders/${id}/status`, { method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ status: 'confirmed', need_by: '2099-01-15' }) });
  assert.match(decodeURIComponent((await setStatus()).headers.get('location')), /Pick Flat, Bead rib or Striations on Mechanical Seam 2" SS200 24 GA, Snap Lock 1.5" SS550 26 GA/);
  await query("UPDATE order_items SET rib = 'bead' WHERE order_id = $1", [id]);
  await setStatus();
  assert.strictEqual((await query('SELECT status FROM orders WHERE order_id = $1', [id])).rows[0].status, 'confirmed');
  assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Bead rib/);
  // The quote form has the pictures.
  assert.match(await (await fetch(`${base}/orders/new`)).text(), /profiles\/ss200\.png/);
});

test('portal roles: Sales sends a quote, HPCM confirms it, a Manager places the order with its Need by date; the Admin runs the team', async () => {
  const mail = require('../src/mail');
  const sent = [];
  mail.io.forceConfigured = true;
  mail.io.send = async (m) => { sent.push(m); return true; };
  const waitFor = async (re) => { for (let i = 0; i < 100 && !sent.some((m) => re.test(m.subject)); i += 1) await new Promise((r) => setTimeout(r, 20)); };
  try {
    const { rows: [c] } = await query("INSERT INTO customers (display_name, portal_enabled) VALUES ('Roles ' || gen_random_uuid(), true) RETURNING customer_id");
    const cid = c.customer_id;
    const stamp = `${Date.now()}-${Math.random()}`;
    const mkLogin = async (name, role) => (await query(`INSERT INTO customer_logins (customer_id, full_name, email, role, password_hash)
      VALUES ($1, $2, $3, $4, 'x') RETURNING login_id`, [cid, name, `${name.split(' ')[0].toLowerCase()}-${stamp}@example.com`, role])).rows[0].login_id;
    const ids = { admin: await mkLogin('Ann Admin', 'admin'), manager: await mkLogin('Max Manager', 'manager'), sales: await mkLogin('Sal Sales', 'sales') };
    const cookies = {};
    for (const [k, id] of Object.entries(ids)) {
      const sid = `roles-${id}-${stamp}`;
      await query("INSERT INTO customer_sessions (session_id, login_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [sid, id]);
      cookies[k] = `hpcm_portal=${sid}`;
    }
    const get = async (path, who) => (await fetch(base + path, { headers: { cookie: cookies[who] }, anonymous: true })).text();
    const form = (path, body, who) => fetch(base + path, { method: 'POST', redirect: 'manual', anonymous: true,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: cookies[who] }, body: new URLSearchParams(body).toString() });
    const send = (path, body, who) => fetch(base + path, { method: 'POST', anonymous: true,
      headers: { 'Content-Type': 'application/json', cookie: cookies[who] }, body: JSON.stringify(body) });

    // Sales writes a quote: no Need by on the form; it goes to HPCM to confirm.
    const pbr = await productId('PNL-PBR-26');
    let out = await (await send('/portal/quotes', { job_name: 'Shop', need_by: '2099-01-01',
      sections: [{ area: 'roof', items: [{ product_id: pbr, pieces: 4, length_in: 120 }] }] }, 'sales')).json();
    assert.ok(out.ok, out.error);
    const id = out.order_id;
    let { rows: [o] } = await query('SELECT need_by, customer_decision, hpcm_confirmed_at, valid_until FROM orders o, LATERAL (SELECT o.quote_expires_on AS valid_until) v WHERE order_id = $1', [id]);
    assert.deepStrictEqual([o.need_by, o.customer_decision, o.hpcm_confirmed_at], [null, 'approved', null]);
    assert.match(await get(`/portal/orders/${id}`, 'sales'), /We have this quote and will check it/);
    assert.ok((await (await fetch(`${base}/orders?tab=waiting`)).text()).includes(`/orders/${id}"`), 'waits on the office');
    // Nobody can place it before HPCM confirms.
    assert.match((await form(`/portal/orders/${id}/place`, { need_by: '2099-01-15', checked: '1' }, 'manager')).headers.get('location'), /isn.t%20ready|error=/);

    // HPCM confirms: the one who wrote it hears about it.
    await fetch(`${base}/orders/${id}/hpcm-confirm`, { method: 'POST', redirect: 'manual' });
    await waitFor(/checked by High Plains/);
    const confirmed = sent.find((m) => /checked by High Plains/.test(m.subject));
    assert.ok(confirmed && /sal-/.test([].concat(confirmed.to).join()), 'author emailed');
    assert.match(await get(`/portal/orders/${id}`, 'sales'), /nothing is ordered until a manager or admin at .* places the order/);
    assert.match(await get(`/portal/orders/${id}`, 'manager'), /Place the order/);

    // Sales can't place orders; a Manager must give the Need by date.
    assert.match((await form(`/portal/orders/${id}/place`, { need_by: '2099-01-15', checked: '1' }, 'sales')).headers.get('location'), /Only%20a%20manager/);
    assert.match((await form(`/portal/orders/${id}/place`, { checked: '1' }, 'manager')).headers.get('location'), /error=/);
    const res = await form(`/portal/orders/${id}/place`, { need_by: '2099-01-15', checked: '1', po_number: 'PO-77' }, 'manager');
    assert.match(res.headers.get('location'), /placed=1/);
    ({ rows: [o] } = await query('SELECT status, need_by, po_number, placed_in_portal, approved_by, ordered_on FROM orders WHERE order_id = $1', [id]));
    assert.deepStrictEqual([o.status, o.need_by, o.po_number, o.placed_in_portal], ['confirmed', '2099-01-15', 'PO-77', true]);
    assert.match(o.approved_by, /Max Manager/);
    await waitFor(/Order placed/);
    assert.ok(sent.some((m) => /Order placed: .*PO-77/.test(m.subject) && [].concat(m.to).includes('info@highplainscustommetal.com')));
    // The placed order waits on the office until someone opens it.
    assert.ok((await (await fetch(`${base}/orders?tab=waiting`)).text()).includes(`/orders/${id}"`), 'placed order waits');
    assert.match(await (await fetch(`${base}/orders/${id}`)).text(), /Ordered by the customer in the portal/);
    assert.ok(!(await (await fetch(`${base}/orders?tab=waiting`)).text()).includes(`/orders/${id}"`), 'opened');
    assert.match(await get('/portal', 'sales'), /Ordered/);

    // A change after HPCM confirmed it sends it back to be confirmed again.
    out = await (await send('/portal/quotes', { job_name: 'Barn', sections: [{ area: 'roof', items: [{ product_id: pbr, pieces: 2, length_in: 120 }] }] }, 'sales')).json();
    await fetch(`${base}/orders/${out.order_id}/hpcm-confirm`, { method: 'POST', redirect: 'manual' });
    assert.match(await get(`/portal/orders/${out.order_id}/edit`, 'sales'), /comes back to us to check again/);
    assert.ok((await (await send(`/portal/orders/${out.order_id}/save`, { job_name: 'Barn',
      sections: [{ area: 'roof', items: [{ product_id: pbr, pieces: 3, length_in: 120 }] }] }, 'sales')).json()).ok);
    assert.strictEqual((await query('SELECT hpcm_confirmed_at FROM orders WHERE order_id = $1', [out.order_id])).rows[0].hpcm_confirmed_at, null);

    // Team: only the Admin, who adds people and sets roles, but not their own.
    assert.match(await get('/portal', 'admin'), /href="\/portal\/team"/);
    assert.doesNotMatch(await get('/portal', 'manager'), /href="\/portal\/team"/);
    assert.match((await fetch(`${base}/portal/team`, { headers: { cookie: cookies.manager }, anonymous: true, redirect: 'manual' })).headers.get('location'), /^\/portal$/);
    assert.match(await get('/portal/team', 'admin'), /Sal Sales/);
    const newEmail = `new-${stamp}@example.com`;
    let r = await form('/portal/team', { full_name: 'Nia New', email: newEmail, role: 'manager' }, 'admin');
    assert.match(r.headers.get('location'), /emailed=/);
    assert.ok(sent.some((m) => m.to === newEmail && /set-password/.test(m.text)));
    assert.strictEqual((await query('SELECT role FROM customer_logins WHERE lower(email) = $1', [newEmail])).rows[0].role, 'manager');
    await form(`/portal/team/${ids.sales}/role`, { role: 'manager' }, 'admin');
    assert.strictEqual((await query('SELECT sees_all FROM customer_logins WHERE login_id = $1', [ids.sales])).rows[0].sees_all, true);
    r = await form(`/portal/team/${ids.admin}/role`, { role: 'sales' }, 'admin');
    assert.match(r.headers.get('location'), /error=/);
    await form(`/portal/team/${ids.manager}/active`, { active: '0' }, 'admin');
    assert.match((await fetch(`${base}/portal`, { headers: { cookie: cookies.manager }, anonymous: true, redirect: 'manual' })).headers.get('location'), /\/portal\/login/);
  } finally {
    mail.io.forceConfigured = false;
  }
});

test('sign-in: too many wrong passwords lock the email for a while; Admins are emailed when something breaks', async () => {
  const throttle = require('../src/throttle');
  const alerts = require('../src/alerts');
  const mail = require('../src/mail');
  const { hashPassword } = require('../src/auth');
  throttle.reset();
  const email = `lock-${Date.now()}@example.com`;
  await query(`INSERT INTO users (email, full_name, role, permissions, password_hash) VALUES ($1, 'Lock Test', 'sales', '{}', $2)`,
    [email, await hashPassword('right-pass-123')]);
  const tryLogin = (password) => fetch(`${base}/login`, { method: 'POST', anonymous: true, redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email, password }) });
  assert.strictEqual((await tryLogin('right-pass-123')).status, 302);
  for (let i = 0; i < throttle.PER_EMAIL; i += 1) assert.strictEqual((await tryLogin('wrong')).status, 401);
  const locked = await tryLogin('right-pass-123');
  assert.strictEqual(locked.status, 429);
  assert.match(await locked.text(), /Too many tries/);
  throttle.reset();
  assert.strictEqual((await tryLogin('right-pass-123')).status, 302);

  const sent = [];
  const realSend = mail.io.send;
  mail.io.forceConfigured = true;
  mail.io.send = async (m) => { sent.push(m); };
  try {
    alerts.reset();
    const req = { method: 'GET', path: '/orders/12', user: { full_name: 'Pat', email: 'pat@example.com' } };
    assert.ok(await alerts.pageError(new Error('boom'), req));
    assert.strictEqual(await alerts.pageError(new Error('boom'), { ...req, path: '/orders/13' }), false); // same page, within 6 hours
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0].subject, /CRM problem: a page failed \(GET \/orders\/12\)/);
    assert.match(sent[0].text, /boom/);
    const { rows } = await query("SELECT email FROM users WHERE active AND role = 'admin'");
    assert.ok(rows.every((r) => sent[0].to.includes(r.email)));
  } finally {
    mail.io.forceConfigured = false;
    mail.io.send = realSend;
    alerts.reset();
  }
});

test('search: a search looks through every quote and order; the top box finds HP-n from just the number', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Searchy ' || gen_random_uuid()) RETURNING customer_id, display_name");
  const { rows: [o] } = await query(`INSERT INTO orders (customer_id, status, job_name) VALUES ($1, 'cancelled', 'Old shed') RETURNING order_id, order_number`, [c.customer_id]);
  // Not on the Open tab, but a search from it finds it.
  assert.doesNotMatch(await (await fetch(`${base}/orders`)).text(), new RegExp(c.display_name));
  const found = await (await fetch(`${base}/orders?tab=open&q=${encodeURIComponent(c.display_name)}`)).text();
  assert.match(found, new RegExp(o.order_number));
  assert.match(found, /Searching every quote and order/);
  const digits = o.order_number.replace('HP-', '');
  const r = await fetch(`${base}/scan?code=${digits}`, { redirect: 'manual' });
  assert.strictEqual(r.headers.get('location'), `/orders/${o.order_id}`);
  assert.match(await (await fetch(`${base}/scan?code=nothing-like-this`)).text(), /Search quotes and orders for it/);
});

test('items marked "No color" never keep a color on quote lines (Tyler 2026-11-19)', async () => {
  const cleat = await productId('TRM-WIND-CLEAT');
  const { rows: [col] } = await query('SELECT color_id FROM colors WHERE active LIMIT 1');
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('NoColor ' || gen_random_uuid()) RETURNING customer_id");
  await query('UPDATE products SET no_color = true WHERE product_id = $1', [cleat]);
  try {
    // The item's settings page shows the box ticked.
    assert.match(await (await fetch(`${base}/admin/products/${cleat}`)).text(), /name="no_color" value="1" checked/);
    const res = await post('/orders', { customer_id: c.customer_id, sections: [{ area: 'trim', items: [
      { product_id: cleat, color_id: col.color_id, pieces: 2, unit_price: 10 }] }] });
    const out = await res.json();
    const { rows: [line] } = await query('SELECT color_id FROM order_items WHERE order_id = $1', [out.order_id]);
    assert.strictEqual(line.color_id, null);
  } finally {
    await query('UPDATE products SET no_color = false WHERE product_id = $1', [cleat]);
  }
});

test('customer quote emails go to the shop inbox only, once an hour per quote (Tyler 2026-11-19)', async () => {
  const notices = require('../src/notices');
  const mail = require('../src/mail');
  const sent = [];
  const realSend = mail.io.send;
  mail.io.forceConfigured = true;
  mail.io.send = async (m) => { sent.push(m); };
  try {
    const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Inbox ' || gen_random_uuid()) RETURNING customer_id");
    const { rows: [o] } = await query("INSERT INTO orders (customer_id, from_portal) VALUES ($1, true) RETURNING order_id", [c.customer_id]);
    await notices.now.quoteCreated(o.order_id);
    await notices.now.quoteCreated(o.order_id, { changed: true });
    await notices.now.quoteCreated(o.order_id, { changed: true });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].to, 'info@highplainscustommetal.com');
  } finally {
    mail.io.forceConfigured = false;
    mail.io.send = realSend;
  }
});

test('flat sheets: priced by gauge and the color\'s finish from the supplier sheets at a 35% margin (Tyler 2026-11-19)', async () => {
  const price = async (supplier, name, gauge) => (await query(`SELECT v.price FROM v_flat_sheet_prices v JOIN colors c USING (color_id)
    JOIN suppliers s USING (supplier_id) WHERE s.name ILIKE $1 AND c.name = $2 AND v.gauge = $3 ORDER BY c.finish <> 'smooth' LIMIT 1`,
  [supplier, name, gauge])).rows[0]?.price;
  assert.strictEqual(await price('Sheffield%', 'Charcoal Gray', 24), 121.24); // 78.80 / 0.65
  assert.strictEqual(await price('Sheffield%', 'Regal Red', 26), 89.24); // premium color 58.00
  assert.strictEqual(await price('Coated Metals%', 'Black Ore', 24), 179.31); // 116.55
  assert.strictEqual(await price('United Steel%', 'Charcoal Gray', 24), 121.24); // higher of the two sheets
  const { rows } = await query("SELECT name FROM products WHERE category = 'flat_sheet' AND active ORDER BY name");
  assert.deepStrictEqual(rows.map((r) => r.name), ["Flat Sheet 22 GA (4' x 10')", "Flat Sheet 24 GA (4' x 10')", "Flat Sheet 26 GA (4' x 10')", "Flat Sheet 28 GA (4' x 10')"]);
  // The quote form gets each color's flat sheet prices.
  assert.match(await (await fetch(`${base}/orders/new`)).text(), /"flat":\{"2\d":/);
});

test('chimney caps: three sizes; a line needs its size and a drawing before it becomes an order (Tyler 2026-11-19)', async () => {
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  const { rows: caps } = await query(`SELECT p.product_id, p.name, cp.unit_price FROM products p JOIN v_current_prices cp USING (product_id)
    WHERE p.sku LIKE 'ACC-CHIMNEY-CAP-%' AND p.needs_dims ORDER BY cp.unit_price`);
  assert.deepStrictEqual(caps.map((c) => Number(c.unit_price)), [100, 160, 240]);
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Chimney ' || gen_random_uuid()) RETURNING customer_id");
  const line = (dims) => ({ customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'other', items: [
    { product_id: caps[0].product_id, pieces: 1, unit_price: 100, ...(dims ? { dims } : {}) }] }] });
  // A half-filled size is refused; a blank one is fine on a quote.
  assert.match((await (await post('/orders', line({ top_l: 20, top_w: '', side_h: 6 }))).json()).error, /top length, top width and side height/);
  const out = await (await post('/orders', line(null))).json();
  let r = await form(`/orders/${out.order_id}/status`, { status: 'confirmed', need_by: '2030-01-01' });
  assert.match(decodeURIComponent(r.headers.get('location')), /needs its size .* and a drawing/);
  // With the size and a drawing it can be ordered; the cut sheet shows the size.
  const saved = await (await post(`/orders/${out.order_id}`, line({ top_l: 20, top_w: 18, side_h: 6 }))).json();
  assert.ok(saved.ok !== false, JSON.stringify(saved));
  const { rows: [li] } = await query('SELECT order_item_id, dims FROM order_items WHERE order_id = $1', [out.order_id]);
  assert.strictEqual(li.dims, 'Top 20" x 18", sides 6"');
  await query(`INSERT INTO order_attachments (order_id, order_item_id, filename, content_type, byte_size, data)
    VALUES ($1, $2, 'cap.pdf', 'application/pdf', 1, '\\x00')`, [out.order_id, li.order_item_id]);
  r = await form(`/orders/${out.order_id}/status`, { status: 'confirmed', need_by: '2030-01-01' });
  assert.doesNotMatch(decodeURIComponent(r.headers.get('location') || ''), /status_error/);
  assert.match(await (await fetch(`${base}/orders/${out.order_id}`)).text(), /Top 20&quot; x 18&quot;, sides 6&quot;|Top 20" x 18", sides 6"/);
});

test('sales rep: typed on the quote, shown on the quote and cut sheet, found by search (Tyler 2026-11-20)', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Rep Co ' || gen_random_uuid()) RETURNING customer_id");
  const out = await (await post('/orders', { customer_id: c.customer_id, sales_rep: 'Fred Roberts', sections: [] })).json();
  assert.strictEqual((await query('SELECT sales_rep FROM orders WHERE order_id = $1', [out.order_id])).rows[0].sales_rep, 'Fred Roberts');
  assert.match(await (await fetch(`${base}/orders/${out.order_id}`)).text(), /Sales rep: <strong>Fred Roberts<\/strong>/);
  assert.match(await (await fetch(`${base}/orders/${out.order_id}/customer`)).text(), /<dt>Sales rep<\/dt><dd>Fred Roberts<\/dd>/);
  assert.match(await (await fetch(`${base}/orders?q=Fred%20Roberts`)).text(), new RegExp(`/orders/${out.order_id}"`));
  // Offered again on this customer's next quote.
  assert.match(await (await fetch(`${base}/orders/new`)).text(), /"reps":\["Fred Roberts"\]/);
});

test('invoice and Ready emails: set per customer; Ready goes to who put it in or the customer\'s Ready person (Tyler 2026-11-20)', async () => {
  const mail = require('../src/mail');
  const notices = require('../src/notices');
  const sent = [];
  mail.io.forceConfigured = true;
  const realSend = mail.io.send;
  mail.io.send = async (m) => { sent.push(m); };
  try {
    const { rows: [c] } = await query(`INSERT INTO customers (display_name, email, portal_enabled)
      VALUES ('Test ' || gen_random_uuid(), 'office@example.com', true) RETURNING customer_id`);
    const u = Date.now();
    const login = async (name, role) => (await query(`INSERT INTO customer_logins (customer_id, full_name, email, role, password_hash)
      VALUES ($1, $2, $3, $4, 'x') RETURNING login_id`, [c.customer_id, name, `${name.toLowerCase()}${u}@example.com`, role])).rows[0].login_id;
    const taylor = await login('Taylor', 'manager');
    const fred = await login('Fred', 'sales');
    // The customer page sets the invoice email and the Ready person.
    const post = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
    const { rows: [cust] } = await query('SELECT display_name FROM customers WHERE customer_id = $1', [c.customer_id]);
    await post(`/customers/${c.customer_id}`, { display_name: cust.display_name, email: 'office@example.com', invoice_email: 'invoices@example.com' });
    await post(`/customers/${c.customer_id}/portal`, { enabled: '1', ready_login_id: String(taylor) });
    const { rows: [after] } = await query('SELECT invoice_email, ready_login_id FROM customers WHERE customer_id = $1', [c.customer_id]);
    assert.deepStrictEqual(after, { invoice_email: 'invoices@example.com', ready_login_id: taylor });
    const page = await (await fetch(`${base}/customers/${c.customer_id}`)).text();
    assert.match(page, /Invoices go to/);
    assert.match(page, /Other Ready emails go to/);
    // A new Sales login's Ready emails go to Taylor.
    await post(`/customers/${c.customer_id}/logins`, { full_name: 'Sam Rep', email: `sam${u}@example.com`, role: 'sales' });
    const { rows: [sam] } = await query("SELECT login_id, ready_emails FROM customer_logins WHERE email = $1", [`sam${u}@example.com`]);
    assert.strictEqual(sam.ready_emails, false);
    await query("UPDATE customer_logins SET password_hash = 'x' WHERE login_id = $1", [sam.login_id]);

    const order = async (loginId) => (await query(`INSERT INTO orders (customer_id, customer_login_id, contact_email, fulfillment)
      VALUES ($1, $2, 'someone@example.com', 'pickup') RETURNING order_id`, [c.customer_id, loginId])).rows[0].order_id;
    const readyTo = async (loginId) => { sent.length = 0; await notices.now.orderReady(await order(loginId)); return sent[0].to; };
    assert.deepStrictEqual(await readyTo(fred), [`fred${u}@example.com`], 'Fred gets his own');
    assert.deepStrictEqual(await readyTo(sam.login_id), [`taylor${u}@example.com`], 'other reps go to Taylor');
    assert.deepStrictEqual(await readyTo(null), [`taylor${u}@example.com`], 'put in at the shop goes to Taylor');
    // Ticking Ready emails on a login sends it its own.
    await post(`/customers/${c.customer_id}/logins/${sam.login_id}/ready`, { ready_emails: '1' });
    assert.deepStrictEqual(await readyTo(sam.login_id), [`sam${u}@example.com`]);
  } finally {
    mail.io.forceConfigured = false;
    mail.io.send = realSend;
  }
});

test('gutter supplies: section renamed; gutter coil sold by the foot (Tyler 2026-11-24)', async () => {
  const list = await (await fetch(`${base}/products`)).text();
  assert.match(list, /<h2>Gutter Supplies<\/h2>/);
  assert.match(list, /Gutter Coil 5&quot; \(11 7\/8&quot;\)|Gutter Coil 5" \(11 7\/8"\)/);
  const coil = await productId('GUT-COIL-6');
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Gutter ' || gen_random_uuid()) RETURNING customer_id");
  const out = await (await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'other', items: [
    { product_id: coil, pieces: 1, length_in: 600, unit_price: 2 }] }] })).json();
  const { rows: [li] } = await query('SELECT line_total FROM order_items WHERE order_id = $1', [out.order_id]);
  assert.strictEqual(Number(li.line_total), 100);
});

test('Board & Batten: 10" to 24" coverage, priced by the coil it takes; 13.5" keeps its price (Tyler 2026-11-24)', async () => {
  const TrimPrice = require('../public/trim-price');
  const { loadCatalog } = require('../src/routes/orders');
  const bb = (await loadCatalog()).products.find((p) => p.name === 'Board & Batten 24 GA');
  assert.deepStrictEqual([Number(bb.cov_min), Number(bb.cov_max), Number(bb.coil_extra)], [10, 24, 3.625]);
  const per = (w) => TrimPrice.piecePrice(bb, w);
  // The coil price is set so 13.5" stays what it was ($4.75 in the seed price list).
  assert.strictEqual(per(13.5), Math.round(Number(bb.price) * 17.125 / 13.5 * 100) / 100);
  assert.ok(per(10) > per(13.5) && per(13.5) > per(20.375), 'narrow panels cost more per covered sq ft');
  assert.strictEqual(per(20.375), Math.round(Number(bb.price) * 24 / 20.375 * 100) / 100);
  // A 10" line saves, shows its coil and the guide rod note on the cut sheet.
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('BB ' || gen_random_uuid()) RETURNING customer_id");
  const out = await (await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'wall', items: [
    { product_id: bb.id, pieces: 2, length_in: 120, width_in: 10, unit_price: per(10) }] }] })).json();
  const sheet = await (await fetch(`${base}/orders/${out.order_id}`)).text();
  assert.match(sheet, /10" cov\. \(13-5\/8" coil\) · remove left guide rod|10&quot; cov\. \(13-5\/8&quot; coil\) · remove left guide rod/);
  // Over 24" is refused.
  const bad = await (await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', sections: [{ area: 'wall', items: [
    { product_id: bb.id, pieces: 1, length_in: 120, width_in: 25, unit_price: 4 }] }] })).json();
  assert.ok(bad.error, 'a 25" coverage is refused');
  assert.match(await (await fetch(`${base}/products`)).text(), /per sq ft of coil/);
});

test('Board & Batten screws: panheads every 6" (usual), 12" or 18" per line; marked quotes are figured again (Tyler 2026-11-24)', async () => {
  const bb = await productId('PNL-BB-26');
  const panhead = await productId('SCR-PANHEAD-1');
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('BB screws ' || gen_random_uuid()) RETURNING customer_id");
  const quote = (option) => ({ customer_id: c.customer_id, auto_screws: true, framing: 'wood', sections: [{ area: 'wall', items: [
    { product_id: bb, pieces: 50, length_in: 120, width_in: 13.5, unit_price: 3.75, ...(option ? { screw_option: option } : {}) }] }] });
  const screwLine = async (id) => (await query(`SELECT oi.product_id, oi.pieces, oi.color_id, oi.description FROM order_items oi
    JOIN order_sections s USING (section_id) WHERE oi.order_id = $1 AND s.is_auto`, [id])).rows;
  // 50 panels x 10' every 6" = 1,000 screws = 4 bags of 250, no color.
  const out = await (await post('/orders', quote(null))).json();
  let lines = await screwLine(out.order_id);
  assert.deepStrictEqual(lines.map((l) => [l.product_id, Number(l.pieces), l.color_id]), [[panhead, 4, null]]);
  assert.match(lines[0].description, /^1000 screws: 1 every 6" on 500' of panel/);
  const again = await (await post(`/orders/${out.order_id}`, quote('every 12"'))).json();
  assert.ok(again.ok, JSON.stringify(again));
  assert.strictEqual(Number((await screwLine(out.order_id))[0].pieces), 2);
  // The form offers the three choices on the line.
  const { loadCatalog } = require('../src/routes/orders');
  const Screws = require('../public/screws');
  const cat = await loadCatalog();
  const p = cat.products.find((x) => x.id === bb);
  assert.deepStrictEqual(Screws.lineOptions(cat.screw_rules, p.id, p.profile_id),
    { options: ['every 6"', 'every 12"', 'every 18" (not suggested)'], usual: 'every 6"' });

  // A quote written before the rules (no screws yet), approved by the customer, gets them
  // when marked, and keeps the customer's answer.
  await query(`DELETE FROM order_items WHERE order_id = $1 AND section_id IN (SELECT section_id FROM order_sections WHERE order_id = $1 AND is_auto)`, [out.order_id]);
  await query("UPDATE orders SET refigure_screws = true, customer_decision = 'approved', updated_by = 'Somebody' WHERE order_id = $1", [out.order_id]);
  assert.strictEqual((await screwLine(out.order_id)).length, 0);
  const { refigureMarked } = require('../src/refigure');
  const r = await refigureMarked();
  assert.ok(r.done >= 1);
  lines = await screwLine(out.order_id);
  assert.deepStrictEqual(lines.map((l) => Number(l.pieces)), [2], 'keeps the line\'s every 12" choice');
  const { rows: [o] } = await query('SELECT refigure_screws, customer_decision, updated_by FROM orders WHERE order_id = $1', [out.order_id]);
  assert.deepStrictEqual(o, { refigure_screws: false, customer_decision: 'approved', updated_by: 'Somebody' });
});

test('Board & Batten: Flat / Bead rib / Striations and its drawing in the picker (Tyler 2026-12-02)', async () => {
  const { loadCatalog } = require('../src/routes/orders');
  const bb = (await loadCatalog()).products.find((p) => p.name === 'Board & Batten 24 GA');
  assert.ok(bb.has_rib);
  assert.strictEqual(bb.picture, '/profiles/bb750.png');
  const pbr = (await loadCatalog()).products.find((p) => p.category === 'panel' && /PBR/.test(p.name));
  assert.ok(!pbr.has_rib);
});

test('discount as a percent of the materials or a dollar amount (Tyler 2026-12-02)', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Disc ' || gen_random_uuid()) RETURNING customer_id");
  const pbr = await productId('PNL-PBR-26');
  const order = (extra, price = 5) => ({ customer_id: c.customer_id, accessories_checked: true, closures: 'none', auto_screws: false,
    fulfillment: 'pickup', delivery_charge: 30,
    sections: [{ area: 'roof', items: [{ product_id: pbr, pieces: 2, length_in: 120, unit_price: price }] }], ...extra });
  const disc = async (id) => (await query(`SELECT o.discount_pct, o.discount_amount, t.pre_tax_total
    FROM orders o JOIN v_order_totals t USING (order_id) WHERE order_id = $1`, [id])).rows[0];
  // 10% of $100 of panels (not the delivery).
  let out = await (await post('/orders', order({ discount_pct: 10, discount_amount: 999 }))).json();
  assert.ok(out.ok, out.error);
  let d = await disc(out.order_id);
  assert.deepStrictEqual([Number(d.discount_pct), Number(d.discount_amount), Number(d.pre_tax_total)], [10, 10, 120]);
  assert.match(await (await fetch(`${base}/orders/${out.order_id}/customer`)).text(), /Discount \(10%\)/);
  // The lines change: the discount follows.
  out = await (await post(`/orders/${out.order_id}`, order({ discount_pct: 10 }, 6))).json();
  assert.strictEqual(Number((await disc(out.order_id)).discount_amount), 12);
  // Back to dollars.
  out = await (await post(`/orders/${out.order_id}`, order({ discount_pct: '', discount_amount: 7 }, 6))).json();
  d = await disc(out.order_id);
  assert.deepStrictEqual([d.discount_pct, Number(d.discount_amount)], [null, 7]);
  out = await (await post('/orders', order({ discount_pct: 150 }))).json();
  assert.match(out.error, /percent must be from 0 to 100/);
});

test('price list shows items that differ only by gauge as one item with a row per gauge (Tyler 2026-12-02)', async () => {
  const page = await (await fetch(`${base}/products`)).text();
  assert.match(page, /class="fam-head"><td colspan="6"><strong>Locking Fascia<\/strong>\s*<span class="muted small">4 gauges/);
  assert.match(page, /<strong>20 ga<\/strong><div class="muted small">TRM-LOCKING-FACIA-20/);
});

test('item settings add a gauge with its own price, and hide one (Tyler 2026-12-02)', async () => {
  const { rows: [p] } = await query("SELECT product_id FROM products WHERE sku = 'PNL-R-26'");
  const form = (o) => new URLSearchParams(o);
  let r = await fetch(`${base}/admin/products/${p.product_id}`);
  assert.match(await r.text(), /Gauges of R Panel/);
  await query("DELETE FROM products WHERE name = 'R Panel 29 GA'");
  r = await fetch(`${base}/admin/products/${p.product_id}/gauges`, { method: 'POST', body: form({ gauge: '29', price: '4.25' }), redirect: 'manual' });
  assert.strictEqual(r.status, 302);
  const { rows: [n] } = await query(`SELECT p.product_id, p.name, p.active, g.gauge, cp.unit_price FROM products p JOIN gauges g USING (gauge_id)
    LEFT JOIN v_current_prices cp USING (product_id) WHERE p.name = 'R Panel 29 GA'`);
  assert.deepStrictEqual([n.gauge, Number(n.unit_price), n.active], [29, 4.25, true]);
  await fetch(`${base}/admin/products/${p.product_id}/gauges/${n.product_id}`, { method: 'POST', body: form({ active: '0' }), redirect: 'manual' });
  assert.strictEqual((await query('SELECT active FROM products WHERE product_id = $1', [n.product_id])).rows[0].active, false);
  // Trim priced by the inch: the new gauge's rate.
  const { rows: [f] } = await query("SELECT product_id FROM products WHERE sku = 'TRM-FACIA'");
  await query("DELETE FROM products WHERE sku LIKE 'TRM-FACIA-28%'");
  await fetch(`${base}/admin/products/${f.product_id}/gauges`, { method: 'POST', body: form({ gauge: '28', price: '3.10' }), redirect: 'manual' });
  const { rows: [t] } = await query("SELECT price_per_flat_in FROM products WHERE name = 'Fascia 28 GA'");
  assert.strictEqual(Number(t.price_per_flat_in), 3.1);
});

test('change orders: Rev 1 when ordered; changes wait for the shop, the customer and an Admin; small edits save (Tyler 2026-12-22)', async () => {
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual', body: new URLSearchParams(body || {}),
    ...(cookie ? { headers: { cookie } } : {}) });
  const where = (res) => decodeURIComponent(res.headers.get('location') || '');
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('CO ' || gen_random_uuid()) RETURNING customer_id");
  const pbr = await productId('PNL-PBR-26');
  const trim = await productId('TRM-CUST-26');
  const body = (items, extra = {}) => ({ customer_id: c.customer_id, job_name: 'Barn', po_number: 'PO-1', need_by: '2030-06-10',
    accessories_checked: true, closures: 'none', auto_screws: false, sections: [{ area: 'wall', items }], ...extra });
  // A quote edits freely: no change order.
  let out = await (await post('/orders', body([{ product_id: pbr, pieces: 4, length_in: 150, unit_price: 5 }]))).json();
  const id = out.order_id;
  out = await (await post(`/orders/${id}`, body([{ product_id: pbr, pieces: 4, length_in: 150, unit_price: 5 },
    { product_id: trim, pieces: 2, length_in: 120, width_in: 12, unit_price: 40.8 }]))).json();
  assert.ok(out.ok && !out.change_order_id, out.error);
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM order_revisions WHERE order_id = $1', [id])).rows[0].n, 0);
  await query(`INSERT INTO order_attachments (order_id, filename, content_type, byte_size, data) VALUES ($1, 'plan.png', 'image/png', 3, '\\x010203')`, [id]);
  const lines = async () => (await query('SELECT order_item_id, pieces, length_in, done_at FROM order_items WHERE order_id = $1 ORDER BY line_no', [id])).rows;
  const [panel, strip] = await lines();
  const items = (over = {}) => [{ order_item_id: panel.order_item_id, product_id: pbr, pieces: 4, length_in: 150, unit_price: 5, ...over.panel },
    { order_item_id: strip.order_item_id, product_id: trim, pieces: 2, length_in: 120, width_in: 12, unit_price: 40.8, ...over.strip }];

  // Ordered: Rev 1, a frozen copy with the drawing's fingerprint and who authorized it.
  await form(`/orders/${id}/status`, { status: 'confirmed' });
  let { rows: [o] } = await query('SELECT current_rev, status FROM orders WHERE order_id = $1', [id]);
  assert.deepStrictEqual([o.current_rev, o.status], [1, 'confirmed']);
  const { rows: [rev1] } = await query('SELECT kind, snapshot, authorization_method FROM order_revisions WHERE order_id = $1 AND rev_no = 1', [id]);
  assert.strictEqual(rev1.kind, 'approval');
  assert.strictEqual(rev1.snapshot.lines.length, 2);
  assert.strictEqual(rev1.snapshot.attachments[0].sha256, '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81');
  assert.match(rev1.authorization_method, /Ordered by the office/);
  await assert.rejects(query('UPDATE order_revisions SET kind = $2 WHERE order_id = $1', [id, 'change']), /permanent record/);
  await assert.rejects(query('DELETE FROM order_revisions WHERE order_id = $1', [id]), /permanent record/);
  let page = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(page, /class="rev-no">Rev 1</);
  // No going back to a quote once it's ordered.
  assert.doesNotMatch(page, /<option value="quote">/);
  assert.match(where(await form(`/orders/${id}/status`, { status: 'quote' })), /can't make that status change/);

  // Small edits save straight away and are logged: PO #, notes, a later Need by.
  out = await (await post(`/orders/${id}`, body(items(), { po_number: 'PO-2', need_by: '2030-06-20', internal_notes: 'Side door' }))).json();
  assert.ok(out.ok && !out.change_order_id, out.error);
  ({ rows: [o] } = await query('SELECT po_number, need_by, internal_notes, current_rev FROM orders WHERE order_id = $1', [id]));
  assert.deepStrictEqual([o.po_number, o.need_by, o.internal_notes, o.current_rev], ['PO-2', '2030-06-20', 'Side door', 1]);
  const { rows: edits } = await query('SELECT field, previous, revised FROM order_edits WHERE order_id = $1 ORDER BY edit_id', [id]);
  assert.deepStrictEqual(edits.map((e) => e.field).sort(), ['internal_notes', 'need_by', 'po_number']);
  assert.ok(edits.some((e) => e.field === 'po_number' && e.previous === 'PO-1' && e.revised === 'PO-2'));
  // An earlier Need by is a change order.
  out = await (await post(`/orders/${id}`, body(items(), { po_number: 'PO-2', need_by: '2030-06-01', internal_notes: 'Side door' }))).json();
  assert.match(out.error, /Say why this order is changing/);

  // The shop already made the trim line.
  await form(`/orders/${id}/lines/${strip.order_item_id}/done`, { done: '1' });
  assert.ok((await lines())[1].done_at);
  // A material change: no reason, no change order.
  const change = body(items({ panel: { pieces: 6 }, strip: { length_in: 126 } }), { po_number: 'PO-2', need_by: '2030-06-20', internal_notes: 'Side door' });
  out = await (await post(`/orders/${id}`, change)).json();
  assert.match(out.error, /Say why/);
  out = await (await post(`/orders/${id}`, { ...change, change_reason: 'Customer added 2 panels; trim 10\' 6"' })).json();
  assert.ok(out.ok && out.change_order_id, out.error);
  const coId = out.change_order_id;
  // The order itself hasn't changed; the lines it touches are on hold.
  assert.deepStrictEqual((await lines()).map((l) => [Number(l.pieces), Number(l.length_in)]), [[4, 150], [2, 120]]);
  let { rows: [co] } = await query('SELECT * FROM change_orders WHERE change_order_id = $1', [coId]);
  assert.deepStrictEqual([co.status, co.kind, co.base_rev, co.needs_production, co.needs_customer], ['open', 'change', 1, true, true]);
  assert.ok(Number(co.total_after) > Number(co.total_before));
  const { rows: coLines } = await query('SELECT order_item_id, field, previous, revised, cut_state FROM change_order_lines WHERE change_order_id = $1 ORDER BY sort', [coId]);
  assert.ok(coLines.some((l) => l.field === 'pieces' && l.previous === '4' && l.revised === '6' && l.cut_state === 'not_started'));
  assert.ok(coLines.some((l) => l.field === 'length' && l.previous === "10' 0\"" && l.revised === "10' 6\"" && l.cut_state === 'done'));
  page = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(page, /CHANGE PENDING \(CO-1\): lines 1, 2/);
  assert.match(page, /Change order CO-1/);
  assert.match(page, /Waiting on the shop and the customer/);
  assert.match(page, /name="disp_\d+"/);
  // Held lines can't be ticked done; the order can't be Ready; a second change waits its turn.
  assert.match(where(await form(`/orders/${id}/lines/${panel.order_item_id}/done`, { done: '1' })), /on hold/);
  assert.match(where(await form(`/orders/${id}/status`, { status: 'ready' })), /CO-1 is waiting/);
  out = await (await post(`/orders/${id}`, { ...body(items({ panel: { pieces: 9 } }), { po_number: 'PO-2', need_by: '2030-06-20', internal_notes: 'Side door' }), change_reason: 'More' })).json();
  assert.match(out.error, /CO-1 is already waiting/);
  // The waiting list counts it.
  assert.ok((await query(`SELECT 1 FROM orders o WHERE o.order_id = $1 AND ${require('../src/waiting').WAITING}`, [id])).rowCount);

  // Approving needs the shop and the customer first, and an Admin or Manager.
  assert.match(where(await form(`/orders/${id}/change-orders/${coId}/approve`)), /needs the shop and the customer/);
  const sales = await signIn('sales');
  assert.match(where(await form(`/orders/${id}/change-orders/${coId}/approve`, {}, sales)), /Only an Admin or Manager/);
  // The shop says what happens to the trim already made.
  assert.match(where(await form(`/orders/${id}/change-orders/${coId}/ack`, { note: 'ok' })), /Pick Recut, Put in stock or Scrap/);
  assert.match(where(await form(`/orders/${id}/change-orders/${coId}/ack`, { note: 'ok', [`disp_${strip.order_item_id}`]: 'scrap' })), /Shop sign-off saved/);
  // The customer OKs it in the portal.
  await query('UPDATE customers SET portal_enabled = true WHERE customer_id = $1', [c.customer_id]);
  const { rows: [l] } = await query(`INSERT INTO customer_logins (customer_id, full_name, email, password_hash, role)
    VALUES ($1, 'Cora', 'cora-' || gen_random_uuid() || '@example.com', 'x', 'admin') RETURNING login_id`, [c.customer_id]);
  const sid = `ptest-co-${l.login_id}`;
  await query("INSERT INTO customer_sessions (session_id, login_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [sid, l.login_id]);
  const cookie = `hpcm_portal=${sid}`;
  const portal = await (await fetch(`${base}/portal/orders/${id}`, { headers: { cookie } })).text();
  assert.match(portal, /Change to your order: needs your OK/);
  assert.doesNotMatch(portal, /Side door/);
  assert.match(where(await form(`/portal/orders/${id}/changes/${coId}`, { answer: 'ok' }, cookie)), /Tick the box/);
  await form(`/portal/orders/${id}/changes/${coId}`, { answer: 'ok', checked: '1' }, cookie);
  ({ rows: [co] } = await query('SELECT * FROM change_orders WHERE change_order_id = $1', [coId]));
  assert.deepStrictEqual([co.customer_ok_method, /^Cora/.test(co.customer_ok_by)], ['portal', true]);
  // Approved: the order takes the change, becomes Rev 2, and the old revision is untouched.
  assert.match(where(await form(`/orders/${id}/change-orders/${coId}/approve`)), /Rev 2/);
  assert.deepStrictEqual((await lines()).map((l) => [Number(l.pieces), Number(l.length_in)]), [[6, 150], [2, 126]]);
  ({ rows: [o] } = await query('SELECT current_rev, po_number, internal_notes, customer_decided_by FROM orders WHERE order_id = $1', [id]));
  assert.deepStrictEqual([o.current_rev, o.po_number, o.internal_notes], [2, 'PO-2', 'Side door']);
  ({ rows: [co] } = await query('SELECT status, applied_rev, approved_by FROM change_orders WHERE change_order_id = $1', [coId]));
  assert.deepStrictEqual([co.status, co.applied_rev], ['approved', 2]);
  const { rows: revs } = await query('SELECT rev_no, kind, snapshot, authorized_by FROM order_revisions WHERE order_id = $1 ORDER BY rev_no', [id]);
  assert.deepStrictEqual(revs.map((r) => [r.rev_no, r.kind]), [[1, 'approval'], [2, 'change']]);
  assert.strictEqual(Number(revs[0].snapshot.lines[0].pieces), 4);
  assert.strictEqual(Number(revs[1].snapshot.lines[0].pieces), 6);
  assert.match(revs[1].authorized_by, /^Cora/);
  assert.strictEqual((await query("SELECT disposition FROM change_order_lines WHERE change_order_id = $1 AND field = 'length'", [coId])).rows[0].disposition, 'scrap');
  page = await (await fetch(`${base}/orders/${id}`)).text();
  assert.match(page, /class="rev-no">Rev 2</);
  assert.doesNotMatch(page, /CHANGE PENDING/);
  const revPage = await (await fetch(`${base}/orders/${id}/revisions/2`)).text();
  assert.match(revPage, /Changes from Rev 1/);
  assert.match(revPage, /Customer added 2 panels/);
  // Revision numbers on the production papers.
  assert.match(await (await fetch(`${base}/labels/order/${id}`)).text(), /Rev 2/);
  assert.match(await (await fetch(`${base}/board`)).text(), new RegExp(`${(await query('SELECT order_number FROM orders WHERE order_id = $1', [id])).rows[0].order_number} <span class="rev">Rev 2`));
  assert.match(await (await fetch(`${base}/orders/${id}/customer`)).text(), /Rev 2/);

  // Drawings on an order: a new one waits in a change order, a removed one is retired, not deleted.
  const up = (reason) => fetch(`${base}/orders/${id}/attachments?${new URLSearchParams(reason ? { reason } : {})}`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Filename': 'new.png' }, body: Buffer.from([4, 5, 6]) });
  let res = await (await up()).json();
  assert.ok(res.ok && !res.change_order_id);
  assert.strictEqual((await query('SELECT pending FROM order_attachments WHERE attachment_id = $1', [res.attachment_id])).rows[0].pending, true);
  assert.doesNotMatch(await (await fetch(`${base}/orders/${id}`)).text(), /<img src="\/orders\/\d+\/attachments\/\d+" alt="new.png"/);
  const waiting = res.attachment_id;
  const { rows: [plan] } = await query("SELECT attachment_id FROM order_attachments WHERE order_id = $1 AND filename = 'plan.png'", [id]);
  assert.match(where(await form(`/orders/${id}/attachments/${plan.attachment_id}/delete`, {})), /Say why the drawing is coming off/);
  assert.match(where(await form(`/orders/${id}/attachments/${plan.attachment_id}/delete`, { reason: 'New plan' })), /comes off once the change order is approved/);
  const co2 = (await query("SELECT change_order_id, needs_customer FROM change_orders WHERE order_id = $1 AND status = 'open'", [id])).rows[0];
  assert.ok(co2.needs_customer);
  await form(`/orders/${id}/attachments/${waiting}/to-change`, {});
  assert.strictEqual(Number((await query('SELECT change_order_id FROM order_attachments WHERE attachment_id = $1', [waiting])).rows[0].change_order_id), Number(co2.change_order_id));
  // Withdrawn: nothing changes; the new drawing waits on its own again.
  assert.match(where(await form(`/orders/${id}/change-orders/${co2.change_order_id}/close`, { status: 'withdrawn', note: 'Not yet' })), /withdrawn/);
  assert.deepStrictEqual((await query('SELECT retired_at, retire_change_order_id FROM order_attachments WHERE attachment_id = $1', [plan.attachment_id])).rows[0], { retired_at: null, retire_change_order_id: null });
  assert.strictEqual((await query('SELECT change_order_id FROM order_attachments WHERE attachment_id = $1', [waiting])).rows[0].change_order_id, null);
  // Again, through to approval (an OK recorded by the office this time).
  await form(`/orders/${id}/attachments/${plan.attachment_id}/delete`, { reason: 'New plan' });
  const co3 = (await query("SELECT change_order_id FROM change_orders WHERE order_id = $1 AND status = 'open'", [id])).rows[0].change_order_id;
  await form(`/orders/${id}/attachments/${waiting}/to-change`, {});
  assert.match(where(await form(`/orders/${id}/change-orders/${co3}/customer-ok`, { by: 'Bob at the job', method: 'phone' })), /Customer OK saved/);
  await query("UPDATE change_orders SET production_ack_by = 'Shop', production_ack_at = now() WHERE change_order_id = $1", [co3]);
  assert.match(where(await form(`/orders/${id}/change-orders/${co3}/approve`)), /Rev 3/);
  const { rows: files } = await query('SELECT filename, pending, retired_at FROM order_attachments WHERE order_id = $1 AND NOT is_proof ORDER BY attachment_id', [id]);
  assert.deepStrictEqual(files.map((f) => [f.filename, f.pending, Boolean(f.retired_at)]), [['plan.png', false, true], ['new.png', false, false]]);
  const { rows: [rev3] } = await query('SELECT snapshot FROM order_revisions WHERE order_id = $1 AND rev_no = 3', [id]);
  assert.deepStrictEqual(rev3.snapshot.attachments.map((a) => a.filename), ['new.png']);
  assert.deepStrictEqual(revs[0].snapshot.attachments.map((a) => a.filename), ['plan.png']);

  // A cheaper price only: no shop or customer sign-off needed, but still an Admin's approval.
  out = await (await post(`/orders/${id}`, { ...body(items({ panel: { pieces: 6, unit_price: 4.5 }, strip: { length_in: 126 } }),
    { po_number: 'PO-2', need_by: '2030-06-20', internal_notes: 'Side door' }), change_reason: 'Price match' })).json();
  ({ rows: [co] } = await query('SELECT needs_production, needs_customer FROM change_orders WHERE change_order_id = $1', [out.change_order_id]));
  assert.deepStrictEqual([co.needs_production, co.needs_customer], [false, false]);
  assert.match(where(await form(`/orders/${id}/change-orders/${out.change_order_id}/approve`)), /Rev 4/);
  // Runs logged now are marked with the revision they were cut from.
  assert.strictEqual((await query('SELECT current_rev FROM orders WHERE order_id = $1', [id])).rows[0].current_rev, 4);

  // An order from before revisions gets Rev 1 (marked as recorded later) from the one-time job,
  // not by opening the page (finding 27).
  const old = (await (await post('/orders', body([{ product_id: pbr, pieces: 1, length_in: 100, unit_price: 5 }]))).json()).order_id;
  await query("UPDATE orders SET status = 'in_production', ordered_on = current_date WHERE order_id = $1", [old]);
  await fetch(`${base}/orders/${old}`);
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM order_revisions WHERE order_id = $1', [old])).rows[0].n, 0, 'opening the page writes nothing');
  await require('../src/revisions').backfillAll();
  const { rows: [bf] } = await query('SELECT rev_no, kind FROM order_revisions WHERE order_id = $1', [old]);
  assert.deepStrictEqual([bf.rev_no, bf.kind], [1, 'backfill']);
  // In production, any spec change needs the shop's sign-off even if the line isn't started.
  const [oldLine] = (await query('SELECT order_item_id FROM order_items WHERE order_id = $1', [old])).rows;
  out = await (await post(`/orders/${old}`, { ...body([{ order_item_id: oldLine.order_item_id, product_id: pbr, pieces: 2, length_in: 100, unit_price: 5 }]),
    change_reason: 'One more' })).json();
  ({ rows: [co] } = await query('SELECT needs_production, needs_customer FROM change_orders WHERE change_order_id = $1', [out.change_order_id]));
  assert.deepStrictEqual([co.needs_production, co.needs_customer], [true, true]);
  // Cancelling the order withdraws its waiting change.
  await form(`/orders/${old}/status`, { status: 'cancelled' });
  assert.strictEqual((await query('SELECT status FROM change_orders WHERE change_order_id = $1', [out.change_order_id])).rows[0].status, 'withdrawn');
});

// ---------------------------------------------------------------------------
// Coil reservations (Tyler 2026-12-22)
// ---------------------------------------------------------------------------
test('coil reservations: orders at once, coil on the way, partial runs, undo, change orders, cancel, by hand', async () => {
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  const one = async (sql, params) => (await query(sql, params)).rows[0];
  const n = (v) => Number(v);
  const { rows: [col] } = await query(`INSERT INTO colors (name, finish) VALUES ('Res Test ' || gen_random_uuid(), 'smooth') RETURNING color_id`);
  const { gauge_id: g26 } = await one('SELECT gauge_id FROM gauges WHERE gauge = 26');
  await query('INSERT INTO color_gauges (color_id, gauge_id) SELECT $1, gauge_id FROM gauges ON CONFLICT DO NOTHING', [col.color_id]).catch(() => {});
  const pbr = await productId('PNL-PBR-26');
  const { coil_width_in: width } = await one('SELECT pp.coil_width_in FROM products p JOIN panel_profiles pp USING (profile_id) WHERE p.product_id = $1', [pbr]);
  const tag = Math.random().toString(36).slice(2, 8);
  const coil = async (t, lf) => (await one(`INSERT INTO coils (coil_tag, color_id, gauge_id, width_in, initial_lf, current_lf)
    VALUES ($1, $2, $3, $4, $5, $5) RETURNING coil_id`, [`${t}-${tag}`, col.color_id, g26, width, lf])).coil_id;
  const coilA = await coil('RA', 300);
  const coilB = await coil('RB', 200);
  const avail = async (id) => n((await one('SELECT available_lf FROM v_coil_availability WHERE coil_id = $1', [id])).available_lf);
  const reservedOn = async (id) => n((await one('SELECT reserved_lf FROM v_coil_availability WHERE coil_id = $1', [id])).reserved_lf);

  // Two quotes, each 10 x 25' PBR = 250 LF + 2% waste = 255 LF.
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Res ' || gen_random_uuid()) RETURNING customer_id");
  const quote = async () => {
    const out = await (await post('/orders', { customer_id: c.customer_id, job_name: 'Res', need_by: '2027-01-15',
      sections: [{ area: 'wall', items: [{ product_id: pbr, color_id: col.color_id, pieces: 10, length_in: 300, unit_price: 5 }] }] })).json();
    assert.ok(out.ok, out.error);
    return Number(out.redirect.split('/').pop());
  };
  const o1 = await quote();
  const o2 = await quote();
  const line = async (id) => one('SELECT * FROM coil_line_needs WHERE order_id = $1', [id]);

  // Both ordered at the same moment: 500 LF on hand covers 255, the other gets 245 and is 10 short.
  await Promise.all([o1, o2].map((id) => form(`/orders/${id}/status`, { status: 'confirmed', need_by: '2027-01-15' })));
  const [l1, l2] = [await line(o1), await line(o2)];
  assert.strictEqual(n(l1.need_lf), 255);
  assert.strictEqual(n(l1.short_lf) + n(l2.short_lf), 10);
  assert.ok(await reservedOn(coilA) <= 300 && await reservedOn(coilB) <= 200);
  assert.strictEqual(await reservedOn(coilA) + await reservedOn(coilB), 500);
  const [full, short] = n(l1.short_lf) ? [o2, o1] : [o1, o2];
  assert.strictEqual((await one('SELECT material_status FROM orders WHERE order_id = $1', [full])).material_status, 'covered');
  assert.strictEqual((await one('SELECT material_status FROM orders WHERE order_id = $1', [short])).material_status, 'short');
  // The one that fits on a single coil takes the coil with the least to spare (A), and keeps it whole.
  const fullRes = (await query("SELECT * FROM coil_reservations WHERE order_id = $1 AND status = 'active'", [full])).rows;
  assert.deepStrictEqual(fullRes.map((r) => [r.coil_id, n(r.lf)]), [[coilA, 255]]);
  // The database refuses more than a coil has free.
  await assert.rejects(query(`INSERT INTO coil_reservations (order_id, coil_id, lf, source) VALUES ($1, $2, 1, 'manual')`, [full, coilA]), /only 0 LF free/);

  // Coil on the way: the short order reserves its 10 LF there.
  let res = await form('/coils/incoming', { color_id: col.color_id, gauge_id: g26, width_in: width, lf: 100, expected_on: '2027-01-05' });
  assert.strictEqual(res.status, 302);
  assert.strictEqual((await line(short)).status, 'incoming');
  assert.strictEqual(n((await line(short)).incoming_lf), 10);

  // Partial production: 4 of 10 panels (100 LF) cut from coil A. The coil loses 100 LF and the
  // reservation 100 LF, so what's available doesn't drop twice.
  const { order_item_id: item } = await one('SELECT order_item_id FROM order_items WHERE order_id = $1', [full]);
  const availBefore = await avail(coilA);
  res = await form(`/orders/${full}/runs`, { order_item_id: item, coil_id: coilA, pieces: 4, ft: 25, inch: '' });
  assert.ok(!/error=/.test(res.headers.get('location')), decodeURIComponent(res.headers.get('location')));
  assert.strictEqual(n((await one('SELECT current_lf FROM coils WHERE coil_id = $1', [coilA])).current_lf), 200);
  assert.strictEqual(await avail(coilA), availBefore);
  assert.strictEqual(n((await line(full)).cut_lf), 100);
  assert.strictEqual(n((await line(full)).reserved_lf), 155);

  // Undo the run: footage and reservation both come back.
  const { production_run_id: run } = await one('SELECT production_run_id FROM production_runs WHERE order_item_id = $1', [item]);
  res = await form(`/runs/${run}/undo`, { back: `/orders/${full}`, reason: 'Wrong coil' });
  assert.strictEqual(n((await one('SELECT current_lf FROM coils WHERE coil_id = $1', [coilA])).current_lf), 300);
  assert.strictEqual(await avail(coilA), availBefore);
  assert.strictEqual(n((await line(full)).reserved_lf), 255);
  assert.strictEqual(n((await line(full)).cut_lf), 0);

  // An approved change order to 6 panels lets go of what's no longer needed: 6 x 25' + 2% = 153.
  const ch = await changeOrder(full, { customer_id: c.customer_id, job_name: 'Res', need_by: '2027-01-15',
    sections: [{ area: 'wall', items: [{ order_item_id: item, product_id: pbr, color_id: col.color_id, pieces: 6, length_in: 300, unit_price: 5 }] }] }, 'Fewer panels');
  assert.ok(ch.approved, JSON.stringify(ch));
  assert.strictEqual(n((await line(full)).reserved_lf), 153);
  // The freed footage goes to the short order the next time it's looked at.
  await form(`/orders/${short}/material/refigure`, {});
  assert.strictEqual((await line(short)).status, 'covered');

  // By hand: letting go needs a reason, is logged, and the line stops reserving.
  const { reservation_id: rid } = await one("SELECT reservation_id FROM coil_reservations WHERE order_id = $1 AND status = 'active' LIMIT 1", [full]);
  res = await form(`/orders/${full}/material/release/${rid}`, { reason: '' });
  assert.match(decodeURIComponent(res.headers.get('location')), /Give a reason/);
  res = await form(`/orders/${full}/material/release/${rid}`, { reason: 'Using a drop' });
  assert.strictEqual((await line(full)).status, 'hold_off');
  assert.ok((await one("SELECT 1 AS x FROM coil_reservation_events WHERE order_id = $1 AND action = 'release' AND reason LIKE '%Using a drop%' AND performed_by IS NOT NULL", [full])).x);
  res = await form(`/orders/${full}/material/reserve`, { order_item_id: item, source: `c:${coilA}`, lf: '', reason: 'Partial coil on the machine' });
  assert.ok(!/material_error/.test(res.headers.get('location')), decodeURIComponent(res.headers.get('location')));
  assert.strictEqual(n((await line(full)).reserved_lf), 153);
  assert.ok((await query("SELECT 1 FROM coil_reservations WHERE order_id = $1 AND status = 'active' AND source = 'manual' AND coil_id = $2", [full, coilA])).rows.length);

  // Cancelled: everything it held is let go.
  const before = (await reservedOn(coilA)) + (await reservedOn(coilB));
  const heldShort = n((await one("SELECT COALESCE(sum(lf - consumed_lf), 0) AS s FROM coil_reservations WHERE order_id = $1 AND status = 'active' AND coil_id IS NOT NULL", [short])).s);
  await form(`/orders/${short}/status`, { status: 'cancelled' });
  assert.strictEqual(n((await one("SELECT count(*) AS k FROM coil_reservations WHERE order_id = $1 AND status = 'active'", [short])).k), 0);
  assert.strictEqual((await one('SELECT material_status FROM orders WHERE order_id = $1', [short])).material_status, null);
  assert.strictEqual((await reservedOn(coilA)) + (await reservedOn(coilB)), before - heldShort);

  // Pages show it.
  for (const p of [`/orders/${full}`, '/coils', `/coils/${coilA}`]) {
    const r = await fetch(base + p);
    assert.strictEqual(r.status, 200, p);
    assert.match(await r.text(), /Coil reserved|Reserved/, p);
  }
});

test('coil reservations: a run that cuts into coil promised to another order asks first, then that order reserves elsewhere', async () => {
  const form = (path, body) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  const one = async (sql, params) => (await query(sql, params)).rows[0];
  const { rows: [col] } = await query(`INSERT INTO colors (name, finish) VALUES ('Res2 ' || gen_random_uuid(), 'smooth') RETURNING color_id`);
  const { gauge_id: g26 } = await one('SELECT gauge_id FROM gauges WHERE gauge = 26');
  const pbr = await productId('PNL-PBR-26');
  const { coil_width_in: width } = await one('SELECT pp.coil_width_in FROM products p JOIN panel_profiles pp USING (profile_id) WHERE p.product_id = $1', [pbr]);
  const tag = Math.random().toString(36).slice(2, 8);
  const coil = async (t, lf) => (await one(`INSERT INTO coils (coil_tag, color_id, gauge_id, width_in, initial_lf, current_lf)
    VALUES ($1, $2, $3, $4, $5, $5) RETURNING coil_id`, [`${t}-${tag}`, col.color_id, g26, width, lf])).coil_id;
  const small = await coil('S', 120);
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Res2 ' || gen_random_uuid()) RETURNING customer_id");
  const order = async (pieces) => {
    const out = await (await post('/orders', { customer_id: c.customer_id, job_name: 'Res2', need_by: '2027-01-15',
      sections: [{ area: 'wall', items: [{ product_id: pbr, color_id: col.color_id, pieces, length_in: 120, unit_price: 5 }] }] })).json();
    const id = Number(out.redirect.split('/').pop());
    await form(`/orders/${id}/status`, { status: 'confirmed', need_by: '2027-01-15' });
    return id;
  };
  const a = await order(10); // 100 LF + 2% = 102, all on the 120 LF coil
  const b = await order(5);  // 51 LF: only 18 free
  const { order_item_id: itemB } = await one('SELECT order_item_id FROM order_items WHERE order_id = $1', [b]);
  let res = await form(`/orders/${b}/runs`, { order_item_id: itemB, coil_id: small, pieces: 5, ft: 10, inch: '' });
  assert.match(decodeURIComponent(res.headers.get('location')), /reserved for/);
  res = await form(`/orders/${b}/runs`, { order_item_id: itemB, coil_id: small, pieces: 5, ft: 10, inch: '', use_reserved: '1' });
  assert.ok(!/error=/.test(res.headers.get('location')), decodeURIComponent(res.headers.get('location')));
  // 70 LF left on the coil: order A now holds 70 and is 32 short; nothing over-promised.
  const avail = await one('SELECT * FROM v_coil_availability WHERE coil_id = $1', [small]);
  assert.strictEqual(Number(avail.on_hand_lf), 70);
  assert.ok(Number(avail.available_lf) >= 0);
  const la = await one('SELECT * FROM coil_line_needs WHERE order_id = $1', [a]);
  assert.strictEqual(la.status, 'short');
  assert.strictEqual(Number(la.short_lf), 32);
});

// ---------------------------------------------------------------------------
// Work orders (Tyler 2026-12-22)
// ---------------------------------------------------------------------------
test('work orders: one per work center from the revision; runs, rejects, holds, QC, coil OKs, change orders, export, cancel', async () => {
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual', headers: cookie ? { cookie } : {} });
  const where = (res) => decodeURIComponent(res.headers.get('location') || '');
  const one = async (sql, params) => (await query(sql, params)).rows[0];
  const { rows: [col] } = await query(`INSERT INTO colors (name, finish) VALUES ('WO Test ' || gen_random_uuid(), 'smooth') RETURNING color_id`);
  const { rows: [other] } = await query(`INSERT INTO colors (name, finish) VALUES ('WO Other ' || gen_random_uuid(), 'smooth') RETURNING color_id`);
  const { gauge_id: g26 } = await one('SELECT gauge_id FROM gauges WHERE gauge = 26');
  const pbr = await productId('PNL-PBR-26');
  const trim = await productId('TRM-CUST-26');
  const { product_id: acc } = await one("SELECT product_id FROM products WHERE category = 'accessory' AND active AND NOT is_rental ORDER BY product_id LIMIT 1");
  const tag = Math.random().toString(36).slice(2, 8);
  const coil = async (t, color, width) => (await one(`INSERT INTO coils (coil_tag, color_id, gauge_id, width_in, initial_lf, current_lf)
    VALUES ($1, $2, $3, $4, 500, 500) RETURNING coil_id`, [`${t}-${tag}`, color, g26, width])).coil_id;
  const good = await coil('WG', col.color_id, 43);
  const wrong = await coil('WX', other.color_id, 43);
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('WO ' || gen_random_uuid()) RETURNING customer_id");
  const body = (pieces) => ({ customer_id: c.customer_id, job_name: 'WO', need_by: '2027-01-20', sections: [
    { area: 'wall', items: [{ product_id: pbr, color_id: col.color_id, pieces, length_in: 120, unit_price: 5 }] },
    { area: 'trim', items: [{ product_id: trim, color_id: col.color_id, pieces: 3, length_in: 120, width_in: 12, unit_price: 40.8 }] },
    { area: 'other', items: [{ product_id: acc, pieces: 2, unit_price: 5 }] }] });
  const out = await (await post('/orders', body(10))).json();
  assert.ok(out.ok, out.error);
  const id = Number(out.redirect.split('/').pop());
  await form(`/orders/${id}/status`, { status: 'confirmed', need_by: '2027-01-20' });

  // One work order per center, made from Rev 1.
  const wos = (await query(`SELECT w.*, wc.code FROM work_orders w JOIN work_centers wc USING (work_center_id) WHERE order_id = $1 ORDER BY seq`, [id])).rows;
  assert.deepStrictEqual(wos.map((w) => w.code).sort(), ['PANEL', 'PICK', 'TRIM']);
  assert.ok(wos.every((w) => w.order_rev === 1 && w.status === 'planned'));
  const wo = wos.find((w) => w.code === 'PANEL');
  const { order_item_id: item } = await one('SELECT wl.order_item_id FROM work_order_lines wl WHERE work_order_id = $1', [wo.work_order_id]);

  // Plan it, then log 4 of 10 panels from the work order.
  await form(`/work-orders/${wo.work_order_id}/plan`, { machine: 'PBR mill', tooling: 'PBR rolls', operator: 'Sam', planned_start: '2027-01-10', planned_finish: '2027-01-11' });
  let res = await form(`/orders/${id}/runs`, { work_order_id: wo.work_order_id, order_item_id: item, coil_id: good, pieces: 4, ft: 10, inch: '' });
  assert.match(where(res), new RegExp(`/work-orders/${wo.work_order_id}#runs$`));
  let w = await one('SELECT * FROM work_orders WHERE work_order_id = $1', [wo.work_order_id]);
  assert.strictEqual(w.status, 'in_progress');
  assert.ok(w.actual_start);
  assert.strictEqual(w.operator, 'Sam');
  assert.strictEqual((await one('SELECT work_order_id FROM production_runs WHERE order_item_id = $1', [item])).work_order_id, wo.work_order_id);
  assert.strictEqual(Number((await one('SELECT current_lf FROM coils WHERE coil_id = $1', [good])).current_lf), 460);

  // Wrong coil: the shop can't use it; an Admin can, with a reason that's recorded.
  const shop = await signIn('production');
  res = await form(`/orders/${id}/runs`, { work_order_id: wo.work_order_id, order_item_id: item, coil_id: wrong, pieces: 1, ft: 10, inch: '' }, shop);
  assert.match(where(res), /Admin or Manager has to OK this coil/);
  res = await form(`/orders/${id}/runs`, { work_order_id: wo.work_order_id, order_item_id: item, coil_id: wrong, pieces: 1, ft: 10, inch: '' });
  assert.match(where(res), /give a reason/);
  res = await form(`/orders/${id}/runs`, { work_order_id: wo.work_order_id, order_item_id: item, coil_id: wrong, pieces: 1, ft: 10, inch: '', override_reason: 'Customer OK\'d the close color' });
  assert.doesNotMatch(where(res), /error=/);
  const ov = await one('SELECT * FROM material_overrides WHERE order_item_id = $1 AND coil_id = $2', [item, wrong]);
  assert.match(ov.mismatch, /the coil is/);
  assert.strictEqual(ov.reason, 'Customer OK\'d the close color');
  assert.ok((await one('SELECT override_id FROM production_runs WHERE order_item_id = $1 AND coil_id = $2', [item, wrong])).override_id);
  // Once OK'd, the shop can use that coil for that line.
  res = await form(`/orders/${id}/runs`, { work_order_id: wo.work_order_id, order_item_id: item, coil_id: wrong, pieces: 1, ft: 10, inch: '' }, shop);
  assert.doesNotMatch(where(res), /error=/);

  // 6 made; 1 rejected for paint damage: 5 good, 5 left.
  const { work_order_line_id: wl } = await one('SELECT work_order_line_id FROM work_order_lines WHERE order_item_id = $1', [item]);
  await form(`/work-orders/${wo.work_order_id}/lines/${wl}/reject`, { qty: 1, reason: 'paint', note: 'scratched' });
  let page = await (await fetch(`${base}/work-orders/${wo.work_order_id}`)).text();
  assert.match(page, /Paint defect or finish damage/);
  const WorkOrders = require('../src/work-orders');
  let [ln] = await WorkOrders.lines({ query }, wo.work_order_id);
  assert.deepStrictEqual([ln.made, Number(ln.rejected), ln.remaining], [6, 1, 5]);

  // On hold: no runs until it's lifted.
  await form(`/work-orders/${wo.work_order_id}/hold`, { reason: 'Waiting on rolls' });
  res = await form(`/orders/${id}/runs`, { work_order_id: wo.work_order_id, order_item_id: item, coil_id: good, pieces: 5, ft: 10, inch: '' });
  assert.match(where(res), /on hold: Waiting on rolls/);
  await form(`/work-orders/${wo.work_order_id}/release`, {});
  res = await form(`/orders/${id}/runs`, { work_order_id: wo.work_order_id, order_item_id: item, coil_id: good, pieces: 5, ft: 10, inch: '' });
  assert.doesNotMatch(where(res), /error=/);

  // Finished, then QC. The order can't go Ready while it waits for QC.
  await form(`/work-orders/${wo.work_order_id}/finish`, {});
  assert.strictEqual((await one('SELECT status FROM work_orders WHERE work_order_id = $1', [wo.work_order_id])).status, 'qc');
  await addPhotos(id);
  res = await form(`/orders/${id}/status`, { status: 'ready' });
  assert.match(where(res), /has to pass QC first/);
  res = await form(`/work-orders/${wo.work_order_id}/qc`, { pass: '0', note: '' });
  assert.match(where(res), /Say what failed/);
  await form(`/work-orders/${wo.work_order_id}/qc`, { pass: '1', note: 'Lengths checked' });
  w = await one('SELECT * FROM work_orders WHERE work_order_id = $1', [wo.work_order_id]);
  assert.strictEqual(w.status, 'done');
  assert.ok(w.qc_by && w.qc_at);

  // An approved change order to 12 panels: the work order opens again on Rev 2.
  const ids = (await query('SELECT order_item_id FROM order_items WHERE order_id = $1 ORDER BY line_no', [id])).rows.map((r) => r.order_item_id);
  const b2 = body(12);
  b2.sections.forEach((s, k) => { s.items[0].order_item_id = ids[k]; });
  const ch = await changeOrder(id, b2, 'Two more panels');
  assert.ok(ch.approved, JSON.stringify(ch));
  w = await one('SELECT * FROM work_orders WHERE work_order_id = $1', [wo.work_order_id]);
  assert.strictEqual(w.status, 'in_progress');
  assert.strictEqual(w.order_rev, 2);
  [ln] = await WorkOrders.lines({ query }, wo.work_order_id);
  assert.deepStrictEqual([Number(ln.qty_ordered), ln.remaining], [12, 2]);

  // Printable and exportable cut list.
  page = await (await fetch(`${base}/work-orders/${wo.work_order_id}`)).text();
  assert.match(page, /Rev 2/);
  assert.match(page, /PBR mill/);
  const csv = await (await fetch(`${base}/work-orders/${wo.work_order_id}/cut-list.csv`)).text();
  assert.match(csv, /^Work order,Order,Rev,Work center,Line/);
  assert.match(csv, /,2,"In-house rollformer \(Tuff Rib, PBR, R panel\)",1,/);
  for (const p of ['/work-orders', '/work-orders?show=all', '/work-centers', `/orders/${id}`]) {
    assert.strictEqual((await fetch(base + p)).status, 200, p);
  }

  // Cancelled order: its open work orders are cancelled.
  await form(`/orders/${id}/status`, { status: 'cancelled' });
  const left = (await query(`SELECT status FROM work_orders WHERE order_id = $1 AND status <> 'done'`, [id])).rows;
  assert.ok(left.every((x) => x.status === 'cancelled'));
});

test('suggested credit limits: QuickBooks history, jobs count as the parent, the reasons, paperwork, use it, lien reminder', async () => {
  const qbo = require('../src/qbo');
  const Suggest = require('../src/credit-suggest');
  Object.assign(process.env, { QBO_CLIENT_ID: 'test-id', QBO_CLIENT_SECRET: 'test-secret' });
  const realm = `9150${Date.now()}`;
  const run = Date.now();
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body).toString() })
    .then((r) => (r.status === 403 ? 'forbidden' : decodeURIComponent(r.headers.get('location') || '')));
  const cust = async (name, qid) => {
    const id = Number((await form('/customers', { display_name: `${name} ${run}` })).split('/').pop());
    await query('UPDATE customers SET qbo_customer_id = $2 WHERE customer_id = $1', [id, qid]);
    return id;
  };
  const steady = await cust('Steady Roofing', `QS${run}`);
  const fresh = await cust('Fresh Roofing', `QF${run}`);
  // Steady: a year of $4,000 months and three $12,000 ones, each paid 20 days after (due in 15).
  // One invoice is on a QuickBooks job under them.
  const inv = [];
  const pay = [];
  const ymd = (d) => d.toISOString().slice(0, 10);
  for (let m = 1; m <= 12; m += 1) {
    const now = new Date();
    const on = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - m, 5));
    const plus = (n) => ymd(new Date(on.getTime() + n * 86400000));
    const id = `I${run}-${m}`;
    inv.push({ Id: id, DocNumber: `HP-${m}`, CustomerRef: { value: m === 2 ? `QJ${run}` : `QS${run}` }, TxnDate: ymd(on), DueDate: plus(15),
      TotalAmt: m <= 3 ? 12000 : 4000, Balance: 0 });
    pay.push({ Id: `P${run}-${m}`, TxnDate: plus(20), Line: [{ Amount: m <= 3 ? 12000 : 4000, LinkedTxn: [{ TxnId: id, TxnType: 'Invoice' }] }] });
  }
  inv.push({ Id: `I${run}-f`, DocNumber: 'HP-f', CustomerRef: { value: `QF${run}` }, TxnDate: day(30), DueDate: day(15), TotalAmt: 900, Balance: 900 });
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const realFetch = qbo.io.fetch;
  const asked = [];
  qbo.io.fetch = async (url) => {
    const u = new URL(url);
    if (u.hostname === 'oauth.platform.intuit.com') return reply(200, { access_token: 'a1', refresh_token: 'r1', expires_in: 3600, x_refresh_token_expires_in: 8640000 });
    if (u.hostname === 'developer.api.intuit.com') return reply(200, {});
    assert.strictEqual(u.hostname, 'sandbox-quickbooks.api.intuit.com', 'tests never reach the real QuickBooks');
    const path = u.pathname.replace(`/v3/company/${realm}/`, '');
    if (path === `companyinfo/${realm}`) return reply(200, { CompanyInfo: { CompanyName: 'Credit Co' } });
    if (path !== 'query') return reply(200, {});
    const q = u.searchParams.get('query');
    asked.push(q);
    const page = (rows) => (/startposition 1 /.test(q) ? rows : []);
    if (/from Customer where Job = true/.test(q)) return reply(200, { QueryResponse: { Customer: page([{ Id: `QJ${run}`, ParentRef: { value: `QS${run}` } }]) } });
    if (/from Invoice where (TxnDate|MetaData)/.test(q)) return reply(200, { QueryResponse: { Invoice: page(inv) } });
    if (/from Payment where/.test(q)) return reply(200, { QueryResponse: { Payment: page(pay) } });
    if (/from CreditMemo where/.test(q)) return reply(200, { QueryResponse: { CreditMemo: page([{ Id: `C${run}`, CustomerRef: { value: `QS${run}` }, TxnDate: day(40), TotalAmt: 300 }]) } });
    return reply(200, { QueryResponse: {} });
  };
  try {
    const go = new URL(await form('/qbo/connect', {}));
    await fetch(`${base}/qbo/callback?code=c1&state=${go.searchParams.get('state')}&realmId=${realm}`, { redirect: 'manual' });
    await qbo.idle();
    // (Connecting sends the CRM's customers to the pretend QuickBooks; link these two by hand after.)
    await query('UPDATE customers SET qbo_customer_id = $2 WHERE customer_id = $1', [steady, `QS${run}`]);
    await query('UPDATE customers SET qbo_customer_id = $2 WHERE customer_id = $1', [fresh, `QF${run}`]);
    const sales = await signIn('sales');
    assert.strictEqual(await form('/credit/sync', {}, sales), 'forbidden');
    assert.match(await form('/credit/sync', {}), /Reading QuickBooks history/);
    await qbo.idle();
    assert.ok(asked.some((q) => /TxnDate >= /.test(q)), 'the first read takes two years by date');
    const { rows: docs } = await query('SELECT * FROM ar_docs WHERE qbo_id LIKE $1', [`I${run}-%`]);
    assert.strictEqual(docs.length, 13);
    assert.strictEqual(docs.find((d) => d.qbo_id === `I${run}-2`).customer_id, steady, 'a job counts as its parent');
    assert.ok(docs.filter((d) => d.customer_id === steady).every((d) => d.paid_on), 'paid on the payment date');

    // Busy months $12,000, paid in 20 days: owes about 12,000 x 35/30 = $14,000; no application caps it at $10,000.
    let [s] = await Suggest.suggestions({ customerId: steady });
    assert.strictEqual(s.stats.busy_month, 12000);
    assert.strictEqual(s.stats.avg_days, 20);
    assert.strictEqual(s.stats.late_pct, 0);
    assert.strictEqual(s.suggested, 10000);
    assert.ok(s.reasons.some((r) => /No credit application on file/.test(r)));
    assert.strictEqual((await Suggest.suggestions({ customerId: fresh }))[0].suggested, 2500, 'new: the starter limit');
    // Paperwork on file: the full $14,000.
    assert.strictEqual(await form(`/customers/${steady}/credit-paperwork`, { credit_application_on: day(1), personal_guarantee: '1' }, sales), 'forbidden');
    await form(`/customers/${steady}/credit-paperwork`, { credit_application_on: day(1), personal_guarantee: '1', trade_references: 'ABC Supply: pays on time' });
    [s] = await Suggest.suggestions({ customerId: steady });
    assert.strictEqual(s.suggested, 14000);
    let page = await (await fetch(`${base}/customers/${steady}`)).text();
    assert.match(page, /Suggested limit: \$14,000/);
    assert.match(page, /ABC Supply: pays on time/);
    page = await (await fetch(`${base}/credit?show=all`)).text();
    assert.match(page, new RegExp(`Steady Roofing ${run}`));
    assert.strictEqual(await form(`/credit/${steady}/use`, {}, sales), 'forbidden');
    await form(`/credit/${steady}/use`, {});
    const { rows: [c] } = await query('SELECT credit_limit FROM customers WHERE customer_id = $1', [steady]);
    assert.strictEqual(Number(c.credit_limit), 14000);
    const { rows: [lg] } = await query('SELECT reason FROM customer_credit_log WHERE customer_id = $1 ORDER BY log_id DESC LIMIT 1', [steady]);
    assert.strictEqual(lg.reason, 'Suggested limit');

    // Late payers and money long overdue get less, with the reason.
    const late = Suggest.work({ credit_application_on: '2026-01-01', credit_limit: null }, [
      ...Array.from({ length: 6 }, (_, i) => ({ kind: 'invoice', total: 5000, balance: 0, txn_date: day(60 + i * 30), due_date: day(45 + i * 30), paid_on: i < 3 ? day(5 + i * 30) : day(40 + i * 30) })),
      { kind: 'invoice', total: 2000, balance: 2000, txn_date: day(120), due_date: day(105), paid_on: null },
    ], [], 0, { starter: 2500, max: 50000, noApplicationCap: 10000 });
    assert.ok(late.flags.includes('More than 60 days overdue'));
    assert.ok(late.reasons.some((r) => /paid late/.test(r)));
    assert.ok(late.suggested < 5000, `less for paying late: ${late.suggested}`);

    // Lien notice reminder on a big job site order.
    await query("UPDATE app_settings SET value = '100' WHERE key = 'lien_notice_over'");
    const res = await post('/orders', { customer_id: steady, need_by: '2030-01-01', job_name: 'Lien', fulfillment: 'delivery', job_address_text: '1 Main St, Cheyenne',
      sections: [{ area: 'roof', items: [{ product_id: await productId('PNL-SL-26'), pieces: 10, length_in: 120, width_in: 18, unit_price: 4, rib: 'flat' }] }] });
    const oid = Number((await res.json()).redirect.split('/').pop());
    await query("UPDATE orders SET status = 'confirmed', fulfillment = 'delivery', job_address_text = '1 Main St, Cheyenne' WHERE order_id = $1", [oid]);
    page = await (await fetch(`${base}/orders/${oid}`)).text();
    assert.match(page, /send the customer and owner a notice of your right to a lien/);
    await form(`/orders/${oid}/lien-notice`, {});
    page = await (await fetch(`${base}/orders/${oid}`)).text();
    assert.match(page, /Lien notice sent \d{4}-\d{2}-\d{2} \(Test admin\)/);
  } finally {
    await query("UPDATE app_settings SET value = '10000' WHERE key = 'lien_notice_over'");
    await form('/qbo/disconnect', {});
    await qbo.idle();
    qbo.io.fetch = realFetch;
    for (const k of ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET']) delete process.env[k];
  }
});

test('one set of rules: Done ticks, work orders, pack and hand-off check credit, deposit, change orders and work orders; change orders re-check credit; coil OKs follow the revision', async () => {
  const OrderStatus = require('../src/order-status');
  const WorkOrders = require('../src/work-orders');
  const qbo = require('../src/qbo');
  const where = (res) => decodeURIComponent(res.headers.get('location') || '');
  const form = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() }).then(where);
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Rules ' || gen_random_uuid()) RETURNING customer_id");
  const cust = c.customer_id;
  const pbr = await productId('PNL-PBR-26');
  const body = (items) => ({ customer_id: cust, job_name: 'Shop', need_by: '2030-06-10', accessories_checked: true, closures: 'none', auto_screws: false,
    sections: [{ area: 'wall', items }] });
  const make = async (price = 5) => {
    const out = await (await post('/orders', body([{ product_id: pbr, pieces: 4, length_in: 150, unit_price: price }]))).json();
    assert.match(await form(`/orders/${out.order_id}/status`, { status: 'confirmed' }), /^\/orders\/\d+$/);
    return out.order_id;
  };
  const st = async (id) => (await query('SELECT status FROM orders WHERE order_id = $1', [id])).rows[0].status;
  const line = async (id) => (await query('SELECT order_item_id FROM order_items WHERE order_id = $1 ORDER BY line_no LIMIT 1', [id])).rows[0].order_item_id;
  const wo = async (id) => (await query('SELECT work_order_id, status FROM work_orders WHERE order_id = $1 ORDER BY seq LIMIT 1', [id])).rows[0];
  const realInvoiceNeeded = qbo.invoiceNeeded;
  const invoiced = [];
  qbo.invoiceNeeded = async (db, orderId, why) => { invoiced.push([orderId, why.reason]); };
  try {
    const a = await make();
    const b = await make();
    // 1. On credit hold: a Done tick and starting a work order are refused, and the order stays Ordered.
    await query("UPDATE customers SET credit_hold = true, credit_hold_reason = 'Past due' WHERE customer_id = $1", [cust]);
    assert.match(await form(`/orders/${a}/lines/${await line(a)}/done`, { done: '1' }), /Not ticked: .*credit hold \(Past due\)/);
    assert.match(await form(`/work-orders/${(await wo(b)).work_order_id}/start`, {}), /credit hold/);
    assert.deepStrictEqual([await st(a), await st(b), (await wo(b)).status], ['confirmed', 'confirmed', 'planned']);
    // With an exception, it goes ahead.
    assert.match(await form(`/orders/${a}/exceptions`, { kind: 'credit_hold', reason: 'Paid by check' }), /Exception approved/);
    assert.match(await form(`/orders/${a}/lines/${await line(a)}/done`, { done: '1' }), /^\/orders\/\d+$/);
    assert.strictEqual(await st(a), 'in_production');
    await query('UPDATE customers SET credit_hold = false WHERE customer_id = $1', [cust]);

    // 2. Deposit not paid: no work starts.
    await query('UPDATE orders SET deposit_required_pct = 50 WHERE order_id = $1', [b]);
    assert.match(await form(`/orders/${b}/lines/${await line(b)}/done`, { done: '1' }), /deposit/);
    assert.match(await form(`/work-orders/${(await wo(b)).work_order_id}/start`, {}), /deposit/);
    await query('UPDATE orders SET deposit_required_pct = NULL WHERE order_id = $1', [b]);

    // 5. A planned work order with lines not ticked Done blocks Ready; "It's all made" ticks them,
    // closes the work order and Ready goes through, with the QuickBooks invoice saved with it.
    await addPhotos(b);
    assert.match(await form(`/orders/${b}/status`, { status: 'ready' }), /W1 hasn't been made yet: tick line 1 Done/);
    assert.strictEqual(await st(b), 'confirmed');
    await packAll(b);
    assert.match(await form(`/orders/${b}/status`, { status: 'ready', tick_all: '1' }), /^\/orders\/\d+$/);
    assert.deepStrictEqual([await st(b), (await wo(b)).status], ['ready', 'done']);
    assert.deepStrictEqual(invoiced.filter((x) => x[0] === b), [[b, 'Marked Ready']]);

    // 3 and 4. Pack & check: refused while a change waits; otherwise Ready with the invoice saved.
    const d = await make();
    await query(`INSERT INTO change_orders (order_id, co_no, kind, status, reason, requested_by, total_before, total_after)
      VALUES ($1, 1, 'change', 'open', 'Test', 'Test', 0, 0)`, [d]);
    await addPhotos(d);
    await assert.rejects(require('../src/db').tx((db) => OrderStatus.finishChecks(db, d, 'Test')), /CO-1 is waiting/);
    assert.match(await form(`/orders/${d}/handoff`, { method: 'pickup', skip_check: '1', tick_all: '1' }), /CO-1 is waiting/);
    await query("UPDATE change_orders SET status = 'withdrawn' WHERE order_id = $1", [d]);
    // A started work order that hasn't passed QC blocks hand-off too.
    await query("UPDATE work_orders SET status = 'in_progress' WHERE order_id = $1", [d]);
    assert.match(await form(`/orders/${d}/handoff`, { method: 'pickup', skip_check: '1', tick_all: '1' }), /has to pass QC first/);
    await query("UPDATE work_orders SET status = 'planned' WHERE order_id = $1", [d]);
    await packAll(d);
    assert.match(await form(`/orders/${d}/handoff`, { method: 'pickup', tick_all: '1' }), /^\/orders\/\d+$/);
    assert.strictEqual(await st(d), 'completed');
    assert.ok(invoiced.some((x) => x[0] === d && /Picked up/.test(x[1])));

    // 6. A change order that takes them over their limit needs a credit exception.
    const e = await make(5);
    await query("UPDATE customers SET credit_limit = 5000, qbo_balance = 0, qbo_balance_at = now() WHERE customer_id = $1", [cust]);
    await query("UPDATE orders SET status = 'completed', completed_at = now(), ready_at = COALESCE(ready_at, now()) WHERE customer_id = $1 AND order_id <> $2", [cust, e]);
    await query("UPDATE orders SET qbo_invoice_id = 'X-' || order_id, qbo_invoiced_at = now() - interval '1 day' WHERE customer_id = $1 AND order_id <> $2", [cust, e]);
    let co = await changeOrder(e, body([{ product_id: pbr, pieces: 4, length_in: 150, unit_price: 500 }]), 'Bigger job');
    assert.ok(co.change_order_id, co.error);
    assert.strictEqual(co.approved, false);
    assert.match(co.where, /Not approved: .*more than their available credit.*exception for CO-1/);
    assert.match(await form(`/orders/${e}/exceptions`, { kind: 'credit_limit', reason: 'Big deposit coming', change_order_id: co.change_order_id }), /for the change order/);
    const res = await fetch(`${base}/orders/${e}/change-orders/${co.change_order_id}/approve`, { method: 'POST', redirect: 'manual' });
    assert.match(where(res), /Change approved/);
    await query("UPDATE orders SET qbo_invoice_id = NULL WHERE customer_id = $1", [cust]);

    // 7. A coil OK counts only for the revision and mismatch it was given for.
    const item = await line(e);
    const { rows: [coil] } = await query(`INSERT INTO coils (coil_tag, gauge_id, color_id, width_in, initial_lf, current_lf)
      VALUES ('RULES-' || gen_random_uuid(), (SELECT min(gauge_id) FROM gauges), (SELECT min(color_id) FROM colors), 48, 100, 100) RETURNING coil_id`);
    await require('../src/db').tx((db) => WorkOrders.override(db, { orderItemId: item, coilId: coil.coil_id, problems: ['wrong color'], reason: 'Customer OK', who: 'Test' }));
    assert.ok(await WorkOrders.validOverride({ query }, item, coil.coil_id, ['wrong color']));
    assert.strictEqual(await WorkOrders.validOverride({ query }, item, coil.coil_id, ['wrong gauge']), null, 'a different mismatch asks again');
    await query('UPDATE orders SET current_rev = current_rev + 1 WHERE order_id = $1', [e]);
    assert.strictEqual(await WorkOrders.validOverride({ query }, item, coil.coil_id, ['wrong color']), null, 'a new revision asks again');
    await query('DELETE FROM material_overrides WHERE order_item_id = $1', [item]);
    await query('UPDATE orders SET current_rev = current_rev - 1 WHERE order_id = $1', [e]);

    // 10. The wording says the invoice goes when it's Ready.
    const page = await (await fetch(`${base}/orders/${(await (await post('/orders', body([{ product_id: pbr, pieces: 1, length_in: 120, unit_price: 5 }]))).json()).order_id}`)).text();
    assert.match(page, /The invoice goes to QuickBooks when it.s Ready/);
    assert.doesNotMatch(page, /and the invoice goes to QuickBooks\. Only/);
  } finally {
    qbo.invoiceNeeded = realInvoiceNeeded;
    await query('UPDATE customers SET credit_limit = NULL, credit_hold = false WHERE customer_id = $1', [cust]);
  }
});

test('purchasing: approval, coil on the way for orders, partial and duplicate receipts, quarantine, short supplier, cancel, freight, landed cost, reorder', async () => {
  const P = require('../src/purchasing');
  const { tx } = require('../src/db');
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual', ...(cookie ? { headers: { cookie } } : {}) });
  const where = (res) => decodeURIComponent((res.headers.get('location') || '').replace(/\+/g, ' '));
  const one = async (sql, params) => (await query(sql, params)).rows[0];
  const n = (v) => Number(v);
  const u = Math.random().toString(36).slice(2, 8);
  const sup = await one("INSERT INTO suppliers (name, lead_time_days, order_email) VALUES ($1, 10, 'po@example.com') RETURNING supplier_id", [`PO Sup ${u}`]);
  const col = await one("INSERT INTO colors (name, finish, supplier_id) VALUES ($1, 'smooth', $2) RETURNING color_id", [`PO Test ${u}`, sup.supplier_id]);
  await query('INSERT INTO color_gauges (color_id, gauge_id) SELECT $1, gauge_id FROM gauges ON CONFLICT DO NOTHING', [col.color_id]).catch(() => {});
  const { gauge_id: g26 } = await one('SELECT gauge_id FROM gauges WHERE gauge = 26');
  const pbr = await productId('PNL-PBR-26');
  const { coil_width_in: width } = await one('SELECT pp.coil_width_in FROM products p JOIN panel_profiles pp USING (profile_id) WHERE p.product_id = $1', [pbr]);
  const line = async (id) => one('SELECT * FROM coil_line_needs WHERE order_id = $1', [id]);

  // An order for 10 x 25' PBR (255 LF with waste) with no coil at all: short.
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('PO cust ' || gen_random_uuid()) RETURNING customer_id");
  const out = await (await post('/orders', { customer_id: c.customer_id, job_name: 'PO', need_by: '2027-02-15',
    sections: [{ area: 'wall', items: [{ product_id: pbr, color_id: col.color_id, pieces: 10, length_in: 300, unit_price: 5 }] }] })).json();
  const order = Number(out.redirect.split('/').pop());
  await form(`/orders/${order}/status`, { status: 'confirmed', need_by: '2027-02-15' });
  assert.strictEqual(n((await line(order)).short_lf), 255);

  // A buyer writes a PO: one coil line (by the pound, about 400 LF) and a box of screws.
  let res = await form('/purchasing/orders', { supplier_id: sup.supplier_id, expected_on: '2027-01-20' });
  const poId = Number(where(res).match(/orders\/(\d+)/)[1]);
  res = await form(`/purchasing/orders/${poId}/lines`, { kind: 'coil', color_id: col.color_id, gauge_id: g26, width_in: width, qty: 2000, uom: 'lb',
    unit_cost: 1.5, est_lf: 400, est_weight_lb: 2000 });
  assert.ok(!/error=/.test(where(res)), where(res));
  // Its own stocked item, so the landed cost it gets doesn't change other tests' margins.
  const screws = (await one(`INSERT INTO products (sku, name, category, pricing_unit, track_stock) VALUES ($1, $2, 'fastener', 'bag', true) RETURNING product_id`,
    [`PO-SCR-${u}`, `PO test screws ${u}`])).product_id;
  res = await form(`/purchasing/orders/${poId}/lines`, { kind: 'supply', product_id: screws, qty: 10, uom: 'box', unit_cost: 50, est_weight_lb: 50 });
  assert.match(where(res), /counted in stock by the bag/);
  res = await form(`/purchasing/orders/${poId}/lines`, { kind: 'supply', product_id: screws, qty: 10, uom: 'bag', unit_cost: 50, est_weight_lb: 50 });
  assert.ok(!/error=/.test(where(res)), where(res));
  // A coil line without footage is refused: orders couldn't count on it.
  res = await form(`/purchasing/orders/${poId}/lines`, { kind: 'coil', color_id: col.color_id, gauge_id: g26, width_in: width, qty: 1, uom: 'coil' });
  assert.match(where(res), /footage/);

  // Freight 100 shared by value: coil 3000 of 3500 material -> 85.71; by weight 2000 of 2050 -> 97.56.
  await form(`/purchasing/orders/${poId}/charges`, { kind: 'freight', amount: 100 });
  const ls = await P.lines({ query }, poId);
  const cs = await P.charges({ query }, poId);
  const coilLine = ls.find((l) => l.kind === 'coil');
  assert.strictEqual(P.allocate(ls, cs, 'value').byId.get(coilLine.po_line_id).share, 85.71);
  assert.strictEqual(P.allocate(ls, cs, 'weight').byId.get(coilLine.po_line_id).share, 97.56);
  const byValue = P.allocate(ls, cs, 'value');
  assert.strictEqual(byValue.total, 3600);
  assert.strictEqual(Math.round([...byValue.byId.values()].reduce((a, x) => a + x.share, 0) * 100) / 100, 100);

  // Over the approval amount (3600 > 1000): a buyer without approval submits, it waits; a manager approves.
  await query("UPDATE app_settings SET value = '1000' WHERE key = 'po_approval_over'");
  const buyer = await signIn('sales', ['purchasing', 'receiving']);
  const shop = await signIn('production');
  res = await form('/purchasing/orders', { supplier_id: sup.supplier_id }, shop);
  assert.strictEqual(res.status, 403);
  res = await form(`/purchasing/orders/${poId}/submit`, {}, buyer);
  assert.strictEqual((await P.load({ query }, poId)).status, 'awaiting_approval');
  res = await form(`/purchasing/orders/${poId}/approve`, {}, buyer);
  assert.strictEqual(res.status, 403);
  assert.strictEqual(n((await line(order)).incoming_lf), 0, 'nothing counts as coming before approval');
  res = await form(`/purchasing/orders/${poId}/approve`, {});
  assert.strictEqual((await P.load({ query }, poId)).status, 'approved');

  // Approved coil is coil on the way: the short order now counts on it, depending on it arriving.
  const incId = (await P.lines({ query }, poId)).find((l) => l.kind === 'coil').incoming_id;
  assert.ok(incId);
  assert.strictEqual(n((await line(order)).incoming_lf), 255);
  assert.strictEqual((await line(order)).status, 'incoming');
  const deps = await P.dependentOrders({ query }, poId);
  assert.ok(deps.some((d) => d.order_id === order));
  assert.strictEqual(n((await one('SELECT on_hand FROM (SELECT sum(current_lf) AS on_hand FROM coils WHERE color_id = $1) x', [col.color_id])).on_hand || 0), 0, 'not on hand until received');
  // The price went into the supplier's history? (no supplier item here, so nothing), and the email needs a tick.
  res = await form(`/purchasing/orders/${poId}/email`, { to: 'po@example.com', subject: 'x', text: 'y' });
  assert.match(where(res), /Tick the box/);
  assert.strictEqual((await P.load({ query }, poId)).status, 'approved');
  // Pages, the print copy and the PDF.
  for (const p of ['/purchasing', '/purchasing/orders', `/purchasing/orders/${poId}`, `/purchasing/orders/${poId}/print`, `/purchasing/orders/${poId}/receive`,
    `/purchasing/orders/${poId}/email`, '/purchasing/quarantine', '/purchasing/suppliers', `/purchasing/suppliers/${sup.supplier_id}`, '/purchasing/reorder', '/purchasing/settings']) {
    res = await fetch(base + p);
    assert.strictEqual(res.status, 200, p);
  }
  res = await fetch(`${base}/purchasing/orders/${poId}/pdf`);
  assert.strictEqual(res.headers.get('content-type'), 'application/pdf');
  assert.ok((await res.arrayBuffer()).byteLength > 1000);
  res = await form(`/purchasing/orders/${poId}/mark`, { to: 'sent', via: 'phone' });
  assert.strictEqual((await P.load({ query }, poId)).status, 'sent');

  // Partial receipt: one 150 LF coil (750 lb), held for checking. Pressing Save twice adds nothing twice.
  const token = require('crypto').randomUUID();
  const receipt = { token, packing_slip: 'PS-1', row: ['0'], line_0: String(coilLine.po_line_id), lf_0: '150', weight_lb_0: '750', heat_number_0: 'H1', quarantine_0: '1' };
  const [r1, r2] = await Promise.all([form(`/purchasing/orders/${poId}/receive`, receipt, buyer), form(`/purchasing/orders/${poId}/receive`, receipt, buyer)]);
  assert.ok(!/error=/.test(where(r1)) && !/error=/.test(where(r2)), where(r1) + where(r2));
  assert.strictEqual(n((await one('SELECT count(*) FROM po_receipts WHERE po_id = $1', [poId])).count), 1);
  assert.strictEqual(n((await one('SELECT received_qty FROM purchase_order_lines WHERE po_line_id = $1', [coilLine.po_line_id])).received_qty), 750);
  assert.strictEqual((await P.load({ query }, poId)).status, 'partial');
  const q = await one('SELECT * FROM coils WHERE po_line_id = $1', [coilLine.po_line_id]);
  assert.strictEqual(q.status, 'quarantine');
  assert.strictEqual(q.heat_number, 'H1');
  // Landed: (3000 + 85.71) / 2000 lb = 1.5429/lb; 750 lb over 150 LF = 7.7143/LF.
  assert.strictEqual(n(q.cost_per_lf), 7.7143);
  assert.strictEqual(n(q.supplier_cost_per_lf), 7.5);
  // Quarantined coil can't be promised or run.
  assert.strictEqual(n((await one("SELECT COALESCE(sum(lf), 0) AS s FROM coil_reservations WHERE coil_id = $1 AND status = 'active'", [q.coil_id])).s), 0);
  const { order_item_id: item } = await one('SELECT order_item_id FROM order_items WHERE order_id = $1', [order]);
  await assert.rejects(query('INSERT INTO production_runs (coil_id, order_item_id, pieces, length_in, lf_used) VALUES ($1, $2, 1, 120, 10)', [q.coil_id, item]), /quarantine/);
  // The coil on the way shrank to the rest still coming (400 - 150), and the order still counts on it.
  assert.strictEqual(n((await one('SELECT lf FROM coil_incoming WHERE incoming_id = $1', [incId])).lf), 250);
  assert.strictEqual(n((await line(order)).incoming_lf), 250);
  assert.strictEqual(n((await line(order)).short_lf), 5);
  // Released: the order reserves the real coil first, the rest from what's still coming.
  res = await form(`/purchasing/quarantine/${(await one('SELECT receipt_line_id FROM po_receipt_lines WHERE coil_id = $1', [q.coil_id])).receipt_line_id}`, { do: 'release' });
  assert.strictEqual((await one('SELECT status FROM coils WHERE coil_id = $1', [q.coil_id])).status, 'in_stock');
  assert.strictEqual(n((await line(order)).reserved_lf), 150);
  assert.strictEqual(n((await line(order)).incoming_lf), 105);
  assert.strictEqual(n((await line(order)).short_lf), 0);

  // Two people receive the last 1300 lb at once with different receipts: the second is over the
  // 110% limit (750 + 1300 + 1300 > 2200) and refused; the line is right either way.
  const rest = (t) => ({ token: t, row: ['0'], line_0: String(coilLine.po_line_id), lf_0: '260', weight_lb_0: '1300' });
  const [a, b] = await Promise.all([form(`/purchasing/orders/${poId}/receive`, rest(require('crypto').randomUUID()), buyer),
    form(`/purchasing/orders/${poId}/receive`, rest(require('crypto').randomUUID()), buyer)]);
  assert.strictEqual([a, b].filter((x) => /more than was ordered/.test(where(x))).length, 1, where(a) + where(b));
  assert.strictEqual(n((await one('SELECT received_qty FROM purchase_order_lines WHERE po_line_id = $1', [coilLine.po_line_id])).received_qty), 2050);
  assert.strictEqual((await one('SELECT status FROM coil_incoming WHERE incoming_id = $1', [incId])).status, 'received');
  assert.strictEqual(n((await line(order)).reserved_lf), 255);
  assert.strictEqual(n((await line(order)).incoming_lf), 0);
  assert.strictEqual((await line(order)).status, 'covered');

  // The screws: 4 of 10 boxes, then the supplier is short: the rest isn't coming. Stock goes up 4 once.
  const screwLine = ls.find((l) => l.kind === 'supply');
  const supplyBefore = n((await one('SELECT COALESCE(sum(qty_on_hand), 0) AS q FROM supply_stock WHERE product_id = $1', [screws])).q);
  res = await form(`/purchasing/orders/${poId}/receive`, { token: require('crypto').randomUUID(), row: ['0'], line_0: String(screwLine.po_line_id), qty_0: '4' }, buyer);
  assert.ok(!/error=/.test(where(res)), where(res));
  assert.strictEqual(n((await one('SELECT COALESCE(sum(qty_on_hand), 0) AS q FROM supply_stock WHERE product_id = $1', [screws])).q), supplyBefore + 4);
  assert.strictEqual((await P.load({ query }, poId)).status, 'partial');
  res = await form(`/purchasing/orders/${poId}/backorder/${screwLine.po_line_id}`, { not_coming: '1', reason: 'Discontinued' });
  assert.strictEqual((await P.load({ query }, poId)).status, 'received');
  // A PO with receipts can't be cancelled; it closes.
  res = await form(`/purchasing/orders/${poId}/cancel`, { reason: 'x' });
  assert.match(where(res), /error=/);
  res = await form(`/purchasing/orders/${poId}/close`, {});
  assert.strictEqual((await P.load({ query }, poId)).status, 'closed');

  // The freight bill comes in higher (300): landed cost is recorded as an adjustment; coil costs change
  // from now on; the order's cost snapshot and logged production don't change.
  const snapBefore = (await one('SELECT est_cost FROM orders WHERE order_id = $1', [order])).est_cost;
  const charge = await one("SELECT charge_id FROM purchase_order_charges WHERE po_id = $1", [poId]);
  await form(`/purchasing/orders/${poId}/charges/${charge.charge_id}/remove`, {});
  await form(`/purchasing/orders/${poId}/charges`, { kind: 'freight', amount: 300, estimated: '0' });
  res = await form(`/purchasing/orders/${poId}/recost`, { reason: 'Freight bill', final: '1' });
  assert.match(where(res), /changed cost/);
  const adj = (await query('SELECT * FROM landed_cost_adjustments WHERE po_id = $1 ORDER BY adjustment_id', [poId])).rows;
  assert.ok(adj.length >= 2);
  // Coil: (3000 + 257.14 freight share) / 2000 lb = 1.62857/lb -> 750 lb over 150 LF = 8.1428/LF.
  assert.strictEqual(n((await one('SELECT cost_per_lf FROM coils WHERE coil_id = $1', [q.coil_id])).cost_per_lf), 8.1428);
  assert.strictEqual(n((await one('SELECT landed_unit_cost FROM po_receipt_lines WHERE coil_id = $1', [q.coil_id])).landed_unit_cost), 1.5429, 'the receipt keeps what it was booked at');
  assert.strictEqual((await one('SELECT est_cost FROM orders WHERE order_id = $1', [order])).est_cost, snapBefore);
  assert.ok((await P.load({ query }, poId)).landed_final_at);
  // Running it again with nothing changed adds nothing.
  await form(`/purchasing/orders/${poId}/recost`, { reason: 'again' });
  assert.strictEqual((await query('SELECT * FROM landed_cost_adjustments WHERE po_id = $1', [poId])).rows.length, adj.length);

  // A second PO for coil the order no longer needs, then cancelled: its coil on the way goes.
  res = await form('/purchasing/orders', { supplier_id: sup.supplier_id, expected_on: '2027-03-01' });
  const po2 = Number(where(res).match(/orders\/(\d+)/)[1]);
  await form(`/purchasing/orders/${po2}/lines`, { kind: 'slit_coil', color_id: col.color_id, gauge_id: g26, width_in: width, qty: 500, uom: 'lf', unit_cost: 1 });
  await form(`/purchasing/orders/${po2}/submit`, {});
  const l2 = (await P.lines({ query }, po2))[0];
  assert.strictEqual((await one('SELECT status FROM coil_incoming WHERE incoming_id = $1', [l2.incoming_id])).status, 'open');
  res = await form(`/purchasing/orders/${po2}/cancel`, { reason: 'Changed our mind' });
  assert.strictEqual((await P.load({ query }, po2)).status, 'cancelled');
  assert.strictEqual((await one('SELECT status FROM coil_incoming WHERE incoming_id = $1', [l2.incoming_id])).status, 'cancelled');

  // Supplier short on coil an order counts on: "rest not coming" lets go and the order shows short again.
  const out2 = await (await post('/orders', { customer_id: c.customer_id, job_name: 'PO2', need_by: '2027-02-15',
    sections: [{ area: 'wall', items: [{ product_id: pbr, color_id: col.color_id, pieces: 20, length_in: 300, unit_price: 60 }] }] })).json();
  const order2 = Number(out2.redirect.split('/').pop());
  res = await form(`/orders/${order2}/status`, { status: 'confirmed', need_by: '2027-02-15' });
  assert.ok(!/error=/.test(where(res)), where(res));
  const shortBefore = n((await line(order2)).short_lf);
  assert.ok(shortBefore > 0);
  res = await form('/purchasing/orders', { supplier_id: sup.supplier_id, expected_on: '2027-03-01' });
  const po3 = Number(where(res).match(/orders\/(\d+)/)[1]);
  await form(`/purchasing/orders/${po3}/lines`, { kind: 'coil', color_id: col.color_id, gauge_id: g26, width_in: width, qty: 1000, uom: 'lf', unit_cost: 1 });
  await form(`/purchasing/orders/${po3}/submit`, {});
  assert.strictEqual(n((await line(order2)).short_lf), 0);
  const l3 = (await P.lines({ query }, po3))[0];
  res = await form(`/purchasing/orders/${po3}/backorder/${l3.po_line_id}`, { not_coming: '1', reason: 'Mill short' });
  assert.strictEqual(n((await line(order2)).short_lf), shortBefore);
  assert.strictEqual((await P.load({ query }, po3)).status, 'received', 'nothing more is coming');

  // Reorder: order2 is short, so this coil is below its reorder point; ticking it makes a draft PO,
  // never sent. Settings: minimum buy 1000, steps of 500.
  res = await form('/purchasing/reorder/settings', { kind: 'coil', color_id: col.color_id, gauge_id: g26, width_in: width, order_min: 1000, order_increment: 500, usage_days: 90 });
  assert.match(where(res), /Saved/);
  const plans = await require('../src/purchasing-plan').coilPlans({ query });
  const mine = plans.find((x) => x.color_id === col.color_id);
  assert.ok(mine.below);
  assert.strictEqual(mine.recommend % 500, 0);
  assert.ok(mine.recommend >= 1000 && mine.recommend >= shortBefore);
  res = await form('/purchasing/reorder/draft', { pick: mine.key });
  assert.match(where(res), /draft/);
  const draft = await one("SELECT * FROM purchase_orders WHERE supplier_id = $1 AND status = 'draft' ORDER BY po_id DESC LIMIT 1", [sup.supplier_id]);
  assert.ok(draft);
  assert.strictEqual(n((await P.lines({ query }, draft.po_id))[0].qty), mine.recommend);
  assert.strictEqual(draft.sent_at, null);
  // Supplier items: their code and color name, a price history, and no other supplier's paint.
  res = await form(`/purchasing/suppliers/${sup.supplier_id}/items`, { kind: 'coil', supplier_code: 'X-1', description: 'Their coil', supplier_color_name: 'Night', color_id: col.color_id,
    gauge_id: g26, width_in: width, uom: 'lf', unit_cost: '1.10', active: '1' });
  assert.match(where(res), /Item added/);
  const sItem = await one('SELECT * FROM supplier_items WHERE supplier_id = $1', [sup.supplier_id]);
  res = await form(`/purchasing/suppliers/${sup.supplier_id}/items/${sItem.supplier_item_id}`, { kind: 'coil', supplier_code: 'X-1', description: 'Their coil', color_id: col.color_id,
    gauge_id: g26, width_in: width, uom: 'lf', unit_cost: '1.25', active: '1' });
  assert.match(where(res), /Saved/);
  assert.deepStrictEqual((await query('SELECT unit_cost FROM supplier_prices WHERE supplier_item_id = $1 ORDER BY price_id', [sItem.supplier_item_id])).rows.map((r) => n(r.unit_cost)), [1.1, 1.25]);
  const other = await one("INSERT INTO suppliers (name) VALUES ($1) RETURNING supplier_id", [`Other ${u}`]);
  res = await form(`/purchasing/suppliers/${other.supplier_id}/items`, { kind: 'coil', description: 'Same color?', color_id: col.color_id, uom: 'lf', active: '1' });
  assert.match(where(res), /another supplier's paint/);
  res = await fetch(`${base}/purchasing/suppliers/${sup.supplier_id}/docs?kind=warranty`, { method: 'POST', body: Buffer.from('%PDF-1.4 test'), headers: { 'Content-Type': 'application/pdf', 'X-Filename': 'warranty.pdf' } });
  assert.strictEqual(res.status, 200);
  const rid = (await one('SELECT receipt_id FROM po_receipts WHERE po_id = $1 LIMIT 1', [poId])).receipt_id;
  res = await fetch(`${base}/purchasing/receipts/${rid}/files?kind=certification`, { method: 'POST', body: Buffer.from('%PDF-1.4 cert'), headers: { 'Content-Type': 'application/pdf', 'X-Filename': 'cert.pdf' } });
  assert.strictEqual(res.status, 200);
  res = await fetch(`${base}/purchasing/orders/${poId}`);
  assert.match(await res.text(), /cert\.pdf/);
  res = await fetch(`${base}/labels/coils?receipt=${rid}`);
  assert.strictEqual(res.status, 200);
  await query("UPDATE app_settings SET value = '5000' WHERE key = 'po_approval_over'");
  // Nothing went to QuickBooks.
  assert.strictEqual(n((await one('SELECT count(*) FROM purchase_orders WHERE qbo_po_id IS NOT NULL OR qbo_bill_id IS NOT NULL')).count), 0);
  void tx;
});

test('production schedule: estimates, hours, holidays, DST, shared machines, conflicts, release checks, time, downtime, completion dates, batching, cancel', async () => {
  const S = require('../src/schedule');
  const D = require('../src/denver');
  const { tx } = require('../src/db');
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual', headers: cookie ? { cookie } : {} });
  const where = (res) => decodeURIComponent((res.headers.get('location') || '').replace(/\+/g, ' '));
  const one = async (sql, params) => (await query(sql, params)).rows[0];
  const tag = Math.random().toString(36).slice(2, 8);
  const group = `T${tag}`.toUpperCase();
  // Two test centers on one machine (like the SSQ2 in the shop and in the trailer), with their own hours.
  const center = async (code) => (await one(`INSERT INTO work_centers (code, name, kind, uses_coil, machine_group, active, sort_order)
    VALUES ($1, $1, 'machine', true, $2, true, 999) RETURNING *`, [`${code}${tag}`, group])).work_center_id;
  const A = await center('A');
  const B = await center('B');
  for (const c of [A, B]) {
    for (let d = 1; d <= 5; d += 1) await query("INSERT INTO work_hours (work_center_id, weekday, starts, ends) VALUES ($1, $2, '07:00', '15:30')", [c, d]);
  }
  const { rows: [col] } = await query(`INSERT INTO colors (name, finish) VALUES ('Sched ' || gen_random_uuid(), 'smooth') RETURNING color_id`);
  const pbr = await productId('PNL-PBR-26');
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Sched ' || gen_random_uuid()) RETURNING customer_id");
  const order = async (pieces, needBy = '2027-03-30', status = 'confirmed') => {
    const out = await (await post('/orders', { customer_id: c.customer_id, job_name: 'Sched', need_by: needBy, sections: [
      { area: 'wall', items: [{ product_id: pbr, color_id: col.color_id, pieces, length_in: 120, unit_price: 60 }] }] })).json();
    assert.ok(out.ok, out.error);
    const id = Number(out.redirect.split('/').pop());
    if (status === 'confirmed') await form(`/orders/${id}/status`, { status: 'confirmed', need_by: needBy });
    return id;
  };
  const woOf = async (orderId, to = A) => {
    const w = await one("SELECT w.work_order_id FROM work_orders w JOIN work_centers wc USING (work_center_id) WHERE order_id = $1 AND wc.code = 'PANEL'", [orderId]);
    await query('UPDATE work_orders SET work_center_id = $2 WHERE work_order_id = $1', [w.work_order_id, to]);
    return w.work_order_id;
  };
  const run = (fn) => tx(fn);
  const o1 = await order(10);
  const w1 = await woOf(o1);

  // No speeds set: no estimate, and the unset values are listed (nothing invented).
  let e = await run((db) => S.estimate(db, w1));
  assert.strictEqual(e.minutes, null);
  assert.ok(e.missing.length && e.unset.includes('setup'), JSON.stringify(e));
  await assert.rejects(run((db) => S.schedule(db, w1, { date: '2027-03-15', who: 'T' })), /no time estimate/i);
  // 10 panels x 10' = 100 LF at 10 ft/min = 10 min, + 20 min setup = 30 min.
  await query("UPDATE work_centers SET setup_min = 20 WHERE work_center_id IN ($1, $2)", [A, B]);
  await query('INSERT INTO work_center_speeds (work_center_id, ft_per_min) VALUES ($1, 10), ($2, 10)', [A, B]);
  e = await run((db) => S.estimate(db, w1));
  assert.strictEqual(e.minutes, 30, JSON.stringify(e));

  // Daylight saving: 7:00 is 14:00 UTC in March before the change, 13:00 UTC after it.
  const now = D.at('2027-03-01', '06:00');
  let r = await run((db) => S.schedule(db, w1, { date: '2027-03-12', time: '07:00', mode: 'at', who: 'T', now }));
  assert.strictEqual(r.segs[0].start.toISOString(), '2027-03-12T14:00:00.000Z');
  r = await run((db) => S.schedule(db, w1, { date: '2027-03-15', time: '07:00', mode: 'at', who: 'T', now }));
  assert.strictEqual(r.segs[0].start.toISOString(), '2027-03-15T13:00:00.000Z');
  assert.strictEqual(r.firm, false);

  // Weekends and holidays are skipped.
  await query("INSERT INTO shop_holidays (day, name) VALUES ('2027-03-17', 'Test holiday') ON CONFLICT (day) DO UPDATE SET name = 'Test holiday'");
  const o2 = await order(10);
  const w2 = await woOf(o2, B);
  r = await run((db) => S.schedule(db, w2, { date: '2027-03-13', who: 'T', now }));   // Saturday
  assert.strictEqual(D.local(r.segs[0].start).date, '2027-03-15');
  assert.strictEqual(D.local(r.segs[0].start).time, '07:30', 'after the other job on the same machine');
  r = await run((db) => S.schedule(db, w2, { date: '2027-03-17', who: 'T', now }));   // holiday
  assert.strictEqual(D.local(r.segs[0].start).date, '2027-03-18');

  // Same physical machine: a job can't start on top of another, even on the other center in the group.
  await assert.rejects(run((db) => S.schedule(db, w2, { centerId: A, date: '2027-03-15', time: '07:10', mode: 'at', who: 'T', now })), /is on the machine then/);
  // Out-of-date screen: someone else moved it first.
  const { schedule_version: v2 } = await one('SELECT schedule_version FROM work_orders WHERE work_order_id = $1', [w2]);
  await run((db) => S.schedule(db, w2, { date: '2027-03-18', who: 'T', now, version: v2 }));
  await assert.rejects(run((db) => S.schedule(db, w2, { date: '2027-03-19', who: 'T', now, version: v2 })), /Someone else changed/);

  // Two people scheduling different jobs on the one machine at the same moment: no overlap.
  const o3 = await order(10);
  const w3 = await woOf(o3, A);
  // Whichever is saved second waits for the first; the "at 7:00" one is refused if the other got
  // there first (this test used to expect both to succeed, which failed now and then).
  const both = await Promise.allSettled([
    run((db) => S.schedule(db, w2, { date: '2027-03-22', time: '07:00', mode: 'at', who: 'X', now })),
    run((db) => S.schedule(db, w3, { date: '2027-03-22', who: 'Y', now })),
  ]);
  assert.strictEqual(both[1].status, 'fulfilled');
  if (both[0].status === 'rejected') assert.match(both[0].reason.message, /is on the machine then/);
  const { rows: overlap } = await query(`SELECT count(*)::int AS n FROM schedule_blocks a JOIN schedule_blocks b ON a.block_id < b.block_id
    AND a.work_center_id IN ($1, $2) AND b.work_center_id IN ($1, $2) AND a.starts_at < b.ends_at AND b.starts_at < a.ends_at`, [A, B]);
  assert.strictEqual(overlap[0].n, 0);

  // Firm needs everything ready, and only a manager moves firm work.
  await query('UPDATE customers SET credit_hold = true WHERE customer_id = $1', [c.customer_id]);
  let checks = await S.releaseChecks({ query }, w1);
  assert.ok(checks.some((x) => x.kind === 'credit' && x.blocking));
  r = await run((db) => S.schedule(db, w1, { date: '2027-03-15', time: '07:00', mode: 'at', firm: true, canFirm: true, who: 'M', now }));
  assert.strictEqual(r.firm, false, 'kept tentative while on credit hold');
  let res = await form(`/work-orders/${w1}/start`, {});
  assert.match(where(res), /credit hold/i);
  await query('UPDATE customers SET credit_hold = false WHERE customer_id = $1', [c.customer_id]);
  // Unpaid deposit.
  await query('UPDATE orders SET deposit_required_pct = 50 WHERE order_id = $1', [o1]);
  checks = await S.releaseChecks({ query }, w1);
  assert.ok(checks.some((x) => x.kind === 'payment' && x.blocking));
  await assert.rejects(run((db) => S.makeFirm(db, w1, { who: 'M' })), /Deposit|deposit/);
  await query('UPDATE orders SET deposit_required_pct = NULL WHERE order_id = $1', [o1]);
  // Short material: a warning unless the setting says to hold the start.
  await query('UPDATE coil_line_needs SET short_lf = 50 WHERE order_id = $1', [o1]);
  checks = await S.releaseChecks({ query }, w1);
  assert.ok(checks.some((x) => x.kind === 'material' && !x.blocking));
  await query("INSERT INTO app_settings (key, value) VALUES ('schedule_block_short_material', 'on') ON CONFLICT (key) DO UPDATE SET value = 'on'");
  res = await form(`/work-orders/${w1}/start`, {});
  assert.match(where(res), /Short 50 LF/);
  await query("UPDATE app_settings SET value = '' WHERE key = 'schedule_block_short_material'");
  await query('UPDATE coil_line_needs SET short_lf = 0 WHERE order_id = $1', [o1]);
  await run((db) => S.makeFirm(db, w1, { who: 'M' }));
  const prodCookie = await signIn('production');
  res = await fetch(`${base}/schedule/work-orders/${w1}`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: prodCookie }, body: JSON.stringify({ date: '2027-03-23' }) });
  assert.strictEqual(res.status, 409);
  assert.match((await res.json()).error, /only a manager/i);
  res = await fetch(`${base}/schedule/work-orders/${w3}`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: prodCookie }, body: JSON.stringify({ center_id: A, date: '2027-03-24' }) });
  assert.strictEqual(res.status, 200, 'the shop can pencil in tentative work');

  // A change waiting for approval holds up the start.
  const chg = await (await post(`/orders/${o3}`, { customer_id: c.customer_id, job_name: 'Sched', need_by: '2027-03-30', change_reason: 'More panels',
    sections: [{ area: 'wall', items: [{ product_id: pbr, color_id: col.color_id, pieces: 12, length_in: 120, unit_price: 60 }] }] })).json();
  assert.ok(chg.change_order_id, JSON.stringify(chg));
  checks = await S.releaseChecks({ query }, w3);
  assert.ok(checks.some((x) => x.kind === 'change_order' && x.blocking));
  res = await form(`/work-orders/${w3}/start`, {});
  assert.match(where(res), /Change order/);

  // Time at the machine: start, pause, resume, down, operator change, finish; one open entry at a time.
  res = await form(`/work-orders/${w1}/start`, { operator: 'Sam' });
  assert.ok(!/error/.test(where(res)), where(res));
  for (const [action, extra] of [['pause', {}], ['start', {}], ['down', { reason: 'jam', note: 'Misfeed' }], ['start', {}], ['operator', { operator: 'Lee' }]]) {
    res = await form(`/work-orders/${w1}/time`, { action, ...extra });
    assert.ok(!/error/.test(where(res)), `${action}: ${where(res)}`);
  }
  res = await form(`/work-orders/${w1}/time`, { action: 'start' });
  assert.match(where(res), /already running/);
  const { rows: openTimes } = await query('SELECT * FROM work_order_time WHERE work_order_id = $1 AND ended_at IS NULL', [w1]);
  assert.strictEqual(openTimes.length, 1);
  assert.strictEqual(openTimes[0].operator, 'Lee');
  // A job that ran across two days: yesterday's two hours count once.
  await query("UPDATE work_order_time SET started_at = started_at - interval '1 day', ended_at = started_at - interval '1 day' + interval '2 hours' WHERE time_id = (SELECT min(time_id) FROM work_order_time WHERE work_order_id = $1 AND kind = 'run')", [w1]);
  res = await form(`/work-orders/${w1}/finish`, { note: 'Short test' });
  const w1row = await one('SELECT status, actual_minutes FROM work_orders WHERE work_order_id = $1', [w1]);
  assert.strictEqual(w1row.status, 'qc');
  assert.ok(Number(w1row.actual_minutes) >= 119 && Number(w1row.actual_minutes) < 130, String(w1row.actual_minutes));
  assert.strictEqual((await one('SELECT count(*)::int AS n FROM work_order_time WHERE work_order_id = $1 AND ended_at IS NULL', [w1])).n, 0);
  assert.strictEqual((await one('SELECT count(*)::int AS n FROM schedule_blocks WHERE work_order_id = $1 AND starts_at > now()', [w1])).n, 0, 'finished: off the calendar ahead');
  // QC fail sends it back to production and the clock runs again.
  await form(`/work-orders/${w1}/qc`, { pass: '0', note: 'Bad hem' });
  assert.strictEqual((await one("SELECT count(*)::int AS n FROM work_order_time WHERE work_order_id = $1 AND ended_at IS NULL AND kind = 'run'", [w1])).n, 1);

  // A breakdown lands on scheduled work: the jobs it hits and where they'd go.
  await run((db) => S.schedule(db, w2, { date: '2027-04-05', time: '07:00', mode: 'at', who: 'T', now }));
  const down = await run((db) => S.addDowntime(db, { centerId: A, kind: 'maintenance', startsAt: D.at('2027-04-05', '06:00'), endsAt: D.at('2027-04-06', '12:00'), reason: 'Rolls', who: 'M' }));
  const plan = await S.proposePlan({ query }, down.downtime_id, { now });
  assert.deepStrictEqual(plan.jobs.map((j) => j.work_order_id), [w2], 'other center on the same machine is affected too');
  assert.strictEqual(D.local(plan.plan[0].new_start).date, '2027-04-06');
  assert.strictEqual(D.local(plan.plan[0].new_start).time, '12:00');
  await run((db) => S.applyPlan(db, down.downtime_id, { who: 'M', now }));
  const moved = await one('SELECT min(starts_at) AS s FROM schedule_blocks WHERE work_order_id = $1', [w2]);
  assert.strictEqual(D.local(moved.s).time, '12:00');
  // Nothing new can be put inside the maintenance.
  r = await run((db) => S.schedule(db, w3, { centerId: A, date: '2027-04-05', who: 'T', now }));
  assert.ok(r.segs[0].start >= D.at('2027-04-06', '12:00'), r.segs[0].start.toISOString());

  // Earliest completion for a quote: nothing is held on the calendar, and a too-early request is flagged.
  const blocksBefore = (await one('SELECT count(*)::int AS n FROM schedule_blocks')).n;
  const q = await order(10, '2027-03-02', 'quote');
  let est = await run((db) => S.earliest(db, q, { now }));
  assert.ok(!est.date && est.unknown.length, 'no speeds on the real machine yet: says so instead of guessing');
  const panel = (await one("SELECT work_center_id FROM work_centers WHERE code = 'PANEL'")).work_center_id;
  const { speed_id: tmpSpeed } = await one('INSERT INTO work_center_speeds (work_center_id, product_id, ft_per_min, note) VALUES ($1, $2, 10, $3) RETURNING speed_id', [panel, pbr, `test ${tag}`]);
  est = await run((db) => S.earliest(db, q, { now, save: true, who: 'T' }));
  await query('DELETE FROM work_center_speeds WHERE speed_id = $1', [tmpSpeed]);
  assert.ok(est.date, JSON.stringify(est));
  assert.strictEqual(est.late, true, 'requested 3/2 can not be met with coil to order');
  assert.strictEqual((await one('SELECT count(*)::int AS n FROM schedule_blocks')).n, blocksBefore, 'a quote holds no time');
  // The promised date only changes when a person changes it, with a reason.
  await run((db) => S.promise(db, o2, '2027-04-10', null, 'Sales'));
  await run((db) => S.earliest(db, o2, { now, save: true }));
  assert.strictEqual(D.local((await one('SELECT promised_on FROM orders WHERE order_id = $1', [o2])).promised_on).date >= '2027-04-09', true);
  await assert.rejects(run((db) => S.promise(db, o2, '2027-04-14', '', 'Sales')), /Say why/);
  await run((db) => S.promise(db, o2, '2027-04-14', 'Machine maintenance', 'Sales'));
  assert.strictEqual((await one('SELECT count(*)::int AS n FROM order_promise_log WHERE order_id = $1', [o2])).n, 2);
  res = await form(`/orders/${o2}/completion`, {});
  assert.match(where(res), /worked out/);

  // Batching: two unscheduled jobs on the same coil and machine, due close together.
  const o4 = await order(5, '2027-03-29');
  const o5 = await order(6, '2027-03-31');
  const w4 = await woOf(o4, B);
  const w5 = await woOf(o5, A);
  const sug = (await S.suggestions({ query })).find((s) => s.jobs.some((j) => j.work_order_id === w4));
  assert.ok(sug && sug.jobs.some((j) => j.work_order_id === w5), 'same coil on the same machine is suggested');
  res = await form('/schedule/suggestions/apply', { wo: w4 }, prodCookie);
  assert.strictEqual(res.status, 403, 'only a manager applies a suggestion');
  const done = await run((db) => S.applyBatch(db, [w4, w5], { who: 'M', now }));
  assert.strictEqual(done[1].segs[0].start.getTime(), done[0].segs[done[0].segs.length - 1].end.getTime(), 'back to back');

  // Cancelling the order takes its work off the calendar.
  assert.ok((await one('SELECT count(*)::int AS n FROM schedule_blocks WHERE work_order_id = $1', [w5])).n > 0);
  await form(`/orders/${o5}/status`, { status: 'cancelled' });
  assert.strictEqual((await one('SELECT count(*)::int AS n FROM schedule_blocks WHERE work_order_id = $1', [w5])).n, 0);

  // Pages load (calendar views, dashboard, shop screen without money, setup, downtime, suggestions).
  for (const p of ['/schedule', '/schedule?view=day&date=2027-03-15', '/schedule?view=month&date=2027-03-15', `/schedule?center=${A}&q=Sched`,
    '/schedule/dashboard', '/schedule/setup', '/schedule/downtime', `/schedule/downtime/${down.downtime_id}`, '/schedule/suggestions', `/work-orders/${w1}`, `/orders/${o2}`]) {
    res = await fetch(base + p);
    assert.strictEqual(res.status, 200, p);
  }
  res = await fetch(`${base}/schedule/shop`);
  const tv = await res.text();
  assert.strictEqual(res.status, 200);
  assert.ok(!/\$\d/.test(tv), 'no money on the shop screen');
  res = await fetch(`${base}/schedule/setup`, { headers: { cookie: await signIn('sales') } });
  assert.strictEqual(res.status, 403);

  // Tidy up the shared test data.
  await query("DELETE FROM shop_holidays WHERE name = 'Test holiday'");
  await query('DELETE FROM work_center_downtime WHERE work_center_id IN ($1, $2)', [A, B]);
  await query('DELETE FROM schedule_blocks WHERE work_center_id IN ($1, $2)', [A, B]);
  await query("UPDATE work_orders SET status = 'cancelled' WHERE work_center_id IN ($1, $2)", [A, B]);
  await query('UPDATE work_centers SET active = false WHERE work_center_id IN ($1, $2)', [A, B]);
});

test('job costing: estimate kept when ordered, several coils, partial and undone runs, scrap counted once, split labor, remnants, credits, tax, deposits, discounts, remakes, cancel, missing costs, final, reports', async () => {
  const JC = require('../src/job-cost');
  const { undoRun } = require('../src/production');
  const { tx } = require('../src/db');
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual', headers: cookie ? { cookie } : {} });
  const where = (res) => decodeURIComponent((res.headers.get('location') || '').replace(/\+/g, ' '));
  const one = async (sql, params) => (await query(sql, params)).rows[0];
  const n = Number;
  const near = (a, b, msg) => assert.ok(Math.abs(n(a) - n(b)) < 0.011, `${msg}: ${a} vs ${b}`);
  const db = { query };
  const tag = Math.random().toString(36).slice(2, 8);
  const keep = (await query("SELECT key, value FROM app_settings WHERE key IN ('packing_cost_per_order', 'delivery_cost_per_mile', 'cost_method', 'job_overhead_parts')")).rows;
  const setting = (k, v) => query('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, v]);
  await setting('packing_cost_per_order', '');
  await setting('cost_method', 'inventory');
  await setting('job_overhead_parts', 'overhead');
  const priorRates = (await one('SELECT count(*)::int AS n FROM labor_rates')).n;

  const { rows: [col] } = await query(`INSERT INTO colors (name, finish) VALUES ('Cost ' || gen_random_uuid(), 'smooth') RETURNING color_id`);
  const { gauge_id: g26 } = await one('SELECT gauge_id FROM gauges WHERE gauge = 26');
  await query('INSERT INTO color_gauges (color_id, gauge_id) SELECT $1, gauge_id FROM gauges ON CONFLICT DO NOTHING', [col.color_id]).catch(() => {});
  const pbr = await productId('PNL-PBR-26');
  const { coil_width_in: width } = await one('SELECT pp.coil_width_in FROM products p JOIN panel_profiles pp USING (profile_id) WHERE p.product_id = $1', [pbr]);
  const coil = async (t, lf, cost) => (await one(`INSERT INTO coils (coil_tag, color_id, gauge_id, width_in, initial_lf, current_lf, cost_per_lf, received_on)
    VALUES ($1, $2, $3, $4, $5, $5, $6, current_date) RETURNING coil_id`, [`${t}-${tag}`, col.color_id, g26, width, lf, cost])).coil_id;
  const coilA = await coil('CA', 300, 2);
  const coilB = await coil('CB', 200, 3);
  const { rows: [c] } = await query("INSERT INTO customers (display_name, customer_type) VALUES ('Cost ' || gen_random_uuid(), 'contractor') RETURNING customer_id");
  const order = async (pieces = 10) => {
    const out = await (await post('/orders', { customer_id: c.customer_id, job_name: 'Cost', need_by: '2027-03-30', fulfillment: 'pickup', sections: [
      { area: 'wall', items: [{ product_id: pbr, color_id: col.color_id, pieces, length_in: 300, unit_price: 5 }] }] })).json();
    assert.ok(out.ok, out.error);
    return Number(out.redirect.split('/').pop());
  };
  const o1 = await order();
  const item = (await one('SELECT order_item_id FROM order_items WHERE order_id = $1', [o1])).order_item_id;

  // A quote: estimated cost, nothing saved yet. 10 x 25' = 250 LF + 2% waste = 255 LF at the
  // coil on hand's average ($2 x 300 + $3 x 200) / 500 = $2.40 = $612.
  let e = await JC.estimate(db, o1);
  near(e.costs.material, 612, 'estimated coil');
  near(e.revenue.net, 1250, 'sales');
  assert.ok(!e.complete && e.missing.some((m) => /time estimate|labor rate|Packing/.test(m)), 'missing costs listed, not zero');
  assert.strictEqual((await one("SELECT count(*)::int AS n FROM order_cost_snapshots WHERE order_id = $1", [o1])).n, 0);

  // Ordered: the estimate is saved as it was.
  let res = await form(`/orders/${o1}/status`, { status: 'confirmed', need_by: '2027-03-30' });
  assert.ok(!/error/.test(where(res)), where(res));
  const snap = await one("SELECT * FROM order_cost_snapshots WHERE order_id = $1 AND reason = 'ordered'", [o1]);
  assert.ok(snap, 'estimate saved when ordered');
  near(snap.data.costs.material, 612, 'saved estimate');
  await assert.rejects(query("UPDATE order_cost_snapshots SET reason = 'x' WHERE snapshot_id = $1", [snap.snapshot_id]), /can't be changed|cannot|frozen/i);
  // Replacement cost uses the supplier's price instead.
  const sup = await one("INSERT INTO suppliers (name) VALUES ('Cost sup ' || gen_random_uuid()) RETURNING supplier_id");
  await query(`INSERT INTO supplier_items (supplier_id, kind, description, color_id, gauge_id, width_in, uom, unit_cost, active)
    VALUES ($1, 'coil', 'test coil', $2, $3, $4, 'lf', 2.80, true)`, [sup.supplier_id, col.color_id, g26, width]);
  near((await JC.estimate(db, o1, { method: 'replacement' })).costs.material, 255 * 2.8, 'replacement cost');

  // Rates: a shop rate, a person's own rate, and a machine with operating cost, setup and overhead.
  const { rows: [wc] } = await query(`INSERT INTO work_centers (code, name, kind, uses_coil, machine_group, active, sort_order) VALUES ($1, $1, 'machine', true, $1, true, 999) RETURNING work_center_id`, [`JC${tag}`]);
  const w1 = (await one("SELECT w.work_order_id FROM work_orders w JOIN work_centers c USING (work_center_id) WHERE order_id = $1 AND c.code = 'PANEL'", [o1])).work_order_id;
  await query('UPDATE work_orders SET work_center_id = $2, manual_minutes = 120 WHERE work_order_id = $1', [w1, wc.work_center_id]);
  await query("INSERT INTO labor_rates (per_hour, effective_from, note) VALUES (30, '2020-01-01', $1)", [`test ${tag}`]);
  await query("INSERT INTO labor_rates (person, per_hour, effective_from) VALUES ($1, 40, '2020-01-01')", [`Op ${tag}`]);
  await query("INSERT INTO machine_rates (work_center_id, effective_from, operating_per_hour, setup_cost, overhead_per_hour, energy_per_hour) VALUES ($1, '2020-01-01', 60, 15, 12, 5)", [wc.work_center_id]);
  e = await JC.estimate(db, o1);
  near(e.costs.labor, 60, '2 h x $30');
  near(e.costs.machine, 135, '2 h x $60 + $15 setup');
  near(e.costs.overhead, 24, 'only the overhead part switched on (energy is off)');

  // A coil price change later doesn't change the saved estimate.
  await query('UPDATE coils SET cost_per_lf = 4 WHERE coil_id = $1', [coilA]);
  let p = await JC.profit(db, o1);
  near(p.estimate.costs.material, 612, 'saved estimate kept');
  assert.ok(p.live.costs.material > 612, 'today it would cost more');
  await query('UPDATE coils SET cost_per_lf = 2 WHERE coil_id = $1', [coilA]);

  // Partial production on coil A: 150 LF with 10 LF of scrap, logged on the run form.
  const pieces = (k) => ({ order_item_id: item, coil_id: k, ft: '25', inch: '0' });
  res = await form(`/orders/${o1}/runs`, { ...pieces(coilA), pieces: '5', lf_used: '150', scrap_lf: '10', scrap_reason: 'coil_change', scrap_class: 'recyclable',
    scrap_recovery: '4.50', operator: `Op ${tag}` });
  assert.ok(!/error/i.test(where(res)), where(res));
  const r1 = await one('SELECT * FROM production_runs WHERE order_item_id = $1', [item]);
  near(r1.unit_cost, 2, 'run keeps the coil cost');
  assert.strictEqual(r1.scrap_class, 'recyclable');
  let a = await JC.actual(db, o1);
  assert.strictEqual(a.stage, 'provisional');
  near(a.costs.material, 300, '150 LF x $2, scrap inside it');
  near(a.scrap.cost, 20, 'scrap cost shown');
  near(a.scrap.recovery, 4.5, 'scrap sold for, kept apart');
  // A coil price change after the run doesn't change what the run cost.
  await query('UPDATE coils SET cost_per_lf = 9 WHERE coil_id = $1', [coilA]);
  near((await JC.actual(db, o1)).costs.material, 300, 'run cost frozen');
  await query('UPDATE coils SET cost_per_lf = 2 WHERE coil_id = $1', [coilA]);

  // The rest on coil B (another coil, another price), and a run that's undone.
  await query('INSERT INTO production_runs (coil_id, order_item_id, pieces, length_in, lf_used) VALUES ($1, $2, 5, 300, 100)', [coilB, item]);
  const extra = await one('INSERT INTO production_runs (coil_id, order_item_id, pieces, length_in, lf_used) VALUES ($1, $2, 1, 300, 25) RETURNING production_run_id', [coilB, item]);
  near((await JC.actual(db, o1)).costs.material, 675, 'with the extra run');
  await tx((t) => undoRun(t, extra.production_run_id));
  a = await JC.actual(db, o1);
  near(a.costs.material, 600, 'two coils at their own cost, undone run gone');

  // A coil with no cost: listed as missing, not $0.
  const coilC = await coil('CC', 100, null);
  const nc = await one('INSERT INTO production_runs (coil_id, order_item_id, pieces, length_in, lf_used) VALUES ($1, $2, 1, 300, 25) RETURNING production_run_id', [coilC, item]);
  a = await JC.actual(db, o1);
  assert.ok(a.missing.some((m) => m.includes(`CC-${tag}`)), JSON.stringify(a.missing));
  assert.ok(!a.complete);
  await tx((t) => undoRun(t, nc.production_run_id));

  // Labor: the operator on the clock 9:00-11:00 with a helper from 10:00. The operator was also on
  // another job 10:00-11:00, so that hour is split: 1 h + 0.5 h at $40, helper 1 h at $30.
  const o2 = await order(2);
  await form(`/orders/${o2}/status`, { status: 'confirmed', need_by: '2027-03-30' });
  const w2 = (await one('SELECT work_order_id FROM work_orders WHERE order_id = $1 ORDER BY seq LIMIT 1', [o2])).work_order_id;
  const t0 = new Date('2026-12-01T16:00:00Z').getTime();
  const at = (h) => new Date(t0 + h * 3600000);
  await query("DELETE FROM work_order_time WHERE work_order_id IN ($1, $2)", [w1, w2]);
  await query("INSERT INTO work_order_time (work_order_id, kind, started_at, ended_at, operator) VALUES ($1, 'run', $2, $3, $4)", [w1, at(0), at(2), `Op ${tag}`]);
  await query("INSERT INTO work_order_time (work_order_id, kind, started_at, ended_at, operator) VALUES ($1, 'run', $2, $3, $4)", [w2, at(1), at(2), `Op ${tag}`]);
  await query('INSERT INTO work_order_crew (work_order_id, person, joined_at, left_at) VALUES ($1, $2, $3, $4)', [w1, `Helper ${tag}`, at(1), at(3)]);
  await query('UPDATE work_orders SET actual_start = $2 WHERE work_order_id = $1', [w1, at(0)]);
  a = await JC.actual(db, o1);
  near(a.costs.labor, 1.5 * 40 + 1 * 30, 'split labor, helper only while it ran');
  near(a.costs.machine, 2 * 60 + 15, 'machine: running time + setup');
  near(a.costs.overhead, 24, 'overhead apart');
  assert.ok(a.people.some((x) => x.person === `Op ${tag}` && Math.abs(x.hours - 1.5) < 0.01), JSON.stringify(a.people));

  // A remake: its coil goes to rework, not material.
  res = await form(`/orders/${o1}/remakes`, { cause_code: 'operator_error', description: 'Two panels cut short', order_item_id: String(item), pieces: '2' });
  const ncr = await one('SELECT * FROM nonconformances WHERE order_id = $1', [o1]);
  assert.ok(ncr && ncr.status === 'open' && !ncr.responsibility, 'nobody named before review');
  await query('INSERT INTO production_runs (coil_id, order_item_id, pieces, length_in, lf_used, ncr_id) VALUES ($1, $2, 2, 300, 50, $3)', [coilA, item, ncr.ncr_id]);
  a = await JC.actual(db, o1);
  near(a.costs.material, 600, 'remake not in material');
  near(a.costs.rework, 100, '50 LF x $2 as rework');
  res = await form(`/remakes/${ncr.ncr_id}/step`, { step: 'approve', responsibility: 'Cut list read wrong' });
  assert.strictEqual((await one('SELECT status FROM nonconformances WHERE ncr_id = $1', [ncr.ncr_id])).status, 'approved');

  // Sales: discount comes off, tax and deposits don't count, credits come off.
  await query('UPDATE orders SET discount_pct = NULL, discount_amount = 50, deposit_amount = 300 WHERE order_id = $1', [o1]);
  const tot = await one('SELECT * FROM v_order_totals WHERE order_id = $1', [o1]);
  let rev = await JC.revenue(db, o1);
  near(rev.net, n(tot.pre_tax_total), 'sales before tax');
  assert.ok(n(tot.tax_amount) === 0 || rev.net < n(tot.grand_total), 'tax left out');
  near(rev.net, 1200, '1250 - 50 discount, deposit not added');
  await form(`/orders/${o1}/costs`, { kind: 'customer_credit', amount: '25', note: 'Scratched sheet' });
  const on = (await one('SELECT order_number FROM orders WHERE order_id = $1', [o1])).order_number;
  // Finding 1: tax is stored as a percent (5 = 5%). Expected values worked out by hand, not from
  // the code's formula: a $22.05 memo at 5% is $21.00 before tax.
  await query('UPDATE orders SET tax_rate = 5, tax_exempt = false WHERE order_id = $1', [o1]);
  await query("INSERT INTO ar_docs (kind, qbo_id, customer_id, doc_number, total, voided, txn_date) VALUES ('credit_memo', $1, $2, $3, 22.05, false, current_date)", [`cm-${tag}`, c.customer_id, `${on}-C`]);
  rev = await JC.revenue(db, o1);
  near(rev.credit_memos, 21, '$22.05 memo is $21.00 before 5% tax (the old code made it $3.68)');
  near(rev.net, 1154, '1200 - 25 credit - 21 memo');
  await query("INSERT INTO ar_docs (kind, qbo_id, customer_id, doc_number, total, voided, txn_date) VALUES ('credit_memo', $1, $2, $3, 105, false, current_date)", [`cm2-${tag}`, c.customer_id, `${on}-C2`]);
  near((await JC.revenue(db, o1)).credit_memos, 121, 'plus a $105 memo = $100 before tax');
  await query('DELETE FROM ar_docs WHERE qbo_id = $1', [`cm2-${tag}`]);
  await query('UPDATE orders SET tax_exempt = true WHERE order_id = $1', [o1]);
  near((await JC.revenue(db, o1)).credit_memos, 22.05, 'tax-exempt order: the memo has no tax in it');
  await query('UPDATE orders SET tax_exempt = false WHERE order_id = $1', [o1]);
  // Supplier credit comes off material; delivery cost entered counts.
  await form(`/orders/${o1}/costs`, { kind: 'supplier_credit', amount: '10' });
  await form(`/orders/${o1}/costs`, { kind: 'delivery', amount: '40' });
  a = await JC.actual(db, o1);
  near(a.costs.material, 590, 'supplier credit');
  near(a.costs.delivery, 40, 'truck cost');

  // Remnant: leftover pieces sold from stock cost nothing (the first job paid for them).
  const fg = await one('INSERT INTO finished_goods (product_id, color_id, length_in, qty_on_hand, is_remnant) VALUES ($1, $2, 120, 3, true) RETURNING finished_good_id', [pbr, col.color_id]);
  const o3 = await order(3);
  const item3 = (await one('SELECT order_item_id FROM order_items WHERE order_id = $1', [o3])).order_item_id;
  await query("INSERT INTO finished_goods_transactions (finished_good_id, txn_type, qty_delta, order_item_id) VALUES ($1, 'sell', -3, $2)", [fg.finished_good_id, item3]);
  const a3 = await JC.actual(db, o3);
  near(a3.lines[0].material, 0, 'remnant at no cost');
  assert.ok(a3.notes.some((x) => /leftover/.test(x)));

  // Cancelled: no sales.
  await query("UPDATE orders SET status = 'cancelled' WHERE order_id = $1", [o3]);
  near((await JC.revenue(db, o3)).net, 0, 'cancelled order has no sales');

  // Made final: only once completed; costs then stay put even if rates change.
  await assert.rejects(tx((t) => JC.finalize(t, o1, 'T', '')), /completed/);
  await query("UPDATE orders SET status = 'completed', completed_at = now() WHERE order_id = $1", [o1]);
  await query('UPDATE order_items SET done_at = now() WHERE order_id = $1', [o1]);
  res = await form(`/orders/${o1}/cost-final`, { note: '' });
  a = await JC.actual(db, o1);
  if (!a.complete || a.provisional) {
    assert.match(where(res), /Say why/);
    res = await form(`/orders/${o1}/cost-final`, { note: 'Packing cost not set yet' });
  }
  assert.match(where(res), /final/);
  const finalTotal = (await JC.profit(db, o1)).actual.total;
  await query("UPDATE labor_rates SET per_hour = 99 WHERE person = $1", [`Op ${tag}`]);
  near((await JC.profit(db, o1)).actual.total, finalTotal, 'final job cost unchanged by later rate changes');
  await assert.rejects(query("UPDATE order_cost_snapshots SET data = '{}' WHERE order_id = $1 AND reason = 'finalized'", [o1]));

  // Order page, reports, export, alerts, setup; costs hidden without permission.
  res = await fetch(`${base}/orders/${o1}`);
  let page = await res.text();
  assert.match(page, /Job cost and profit/);
  assert.match(page, /Final/);
  const salesCookie = await signIn('sales');
  page = await (await fetch(`${base}/orders/${o1}`, { headers: { cookie: salesCookie } })).text();
  assert.doesNotMatch(page, /Job cost and profit/);
  assert.strictEqual((await fetch(`${base}/reports/profit`, { headers: { cookie: salesCookie }, redirect: 'manual' })).status >= 300, true);
  const mgr = await signIn('manager');
  assert.strictEqual((await fetch(`${base}/cost-setup`, { headers: { cookie: mgr }, redirect: 'manual' })).status >= 300, true, 'wages: Admin only');
  assert.strictEqual((await fetch(`${base}/cost-setup`)).status, 200);
  const today = new Date().toISOString().slice(0, 10);
  for (const g of ['customer', 'order', 'customer_type', 'product', 'family', 'profile', 'gauge', 'color', 'supplier', 'machine', 'work_center', 'market', 'fulfillment', 'department', 'related', 'salesperson', 'dealer']) {
    res = await fetch(`${base}/reports/profit?group=${g}&from=${today}&to=${today}`);
    assert.strictEqual(res.status, 200, g);
  }
  const csv = await (await fetch(`${base}/reports/profit?group=customer&from=${today}&to=${today}&csv=1`)).text();
  assert.match(csv, /"Total"|"All"/);
  const cached = await one('SELECT data FROM profit_cache WHERE order_id = $1', [o1]);
  near(cached.data.revenue, 1154, 'report uses net sales');
  const lines = await one('SELECT sum(revenue) AS r, sum(cost) AS c FROM profit_cache_lines WHERE order_id = $1', [o1]);
  near(lines.r, cached.data.revenue, 'lines add up to the order');
  near(lines.c, cached.data.total, 'line costs add up to the order');
  assert.strictEqual((await fetch(`${base}/reports/profit-alerts`)).status, 200);
  assert.strictEqual((await fetch(`${base}/remakes`)).status, 200);
  assert.strictEqual((await fetch(`${base}/remakes/${ncr.ncr_id}`)).status, 200);
  assert.strictEqual((await fetch(`${base}/reports/profit/how`)).status, 200);

  // Clean up shared settings and rates.
  await query('DELETE FROM labor_rates WHERE note = $1 OR person = $2', [`test ${tag}`, `Op ${tag}`]);
  assert.strictEqual((await one('SELECT count(*)::int AS n FROM labor_rates')).n, priorRates);
  await query('UPDATE work_centers SET active = false WHERE work_center_id = $1', [wc.work_center_id]);
  await query('UPDATE supplier_items SET active = false WHERE supplier_id = $1', [sup.supplier_id]);
  for (const k of keep) await setting(k.key, k.value);
});

test('dispatch: partial shipments, two orders on one truck, wrong bundles, release checks, failed and repeated saves, one invoice, costs, held notices, 300 miles', async () => {
  const X = require('../src/dispatch');
  const qbo = require('../src/qbo');
  const where = (res) => decodeURIComponent(res.headers.get('location') || '');
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body).toString() }).then(where);
  const { rows: [c] } = await query("INSERT INTO customers (display_name, email) VALUES ('Dispatch ' || gen_random_uuid(), 'site@example.com') RETURNING customer_id");
  const cust = c.customer_id;
  const pbr = await productId('PNL-PBR-26');
  const make = async (lines, ready = true) => {
    const out = await (await post('/orders', { customer_id: cust, job_name: 'Barn', need_by: '2030-06-10', accessories_checked: true, closures: 'none', auto_screws: false,
      fulfillment: 'delivery', job_address_text: '12 Far Rd, Cheyenne, WY 82001', sections: [{ area: 'wall', items: lines }] })).json();
    assert.ok(out.order_id, JSON.stringify(out));
    await query("UPDATE orders SET job_address_text = '12 Far Rd, Cheyenne, WY 82001', fulfillment = 'delivery' WHERE order_id = $1", [out.order_id]);
    assert.match(await form(`/orders/${out.order_id}/status`, { status: 'confirmed' }), /^\/orders\/\d+$/);
    if (ready) {
      await addPhotos(out.order_id);
      await packAll(out.order_id);
      assert.match(await form(`/orders/${out.order_id}/status`, { status: 'ready', tick_all: '1' }), /^\/orders\/\d+$/);
    }
    await X.bundles({ query }, out.order_id);
    await query("UPDATE order_bundles SET packed_at = now(), packed_by = 'T' WHERE order_item_id IN (SELECT order_item_id FROM order_items WHERE order_id = $1)", [out.order_id]);
    return out.order_id;
  };
  const bundlesOf = async (id) => (await query(`SELECT b.bundle_id, oi.line_no FROM order_bundles b JOIN order_items oi USING (order_item_id) WHERE oi.order_id = $1 ORDER BY oi.line_no, b.seq`, [id])).rows;
  const st = async (id) => (await query('SELECT status FROM orders WHERE order_id = $1', [id])).rows[0].status;
  const ship = async (id) => (await query('SELECT * FROM shipments WHERE shipment_id = $1', [id])).rows[0];
  const realInvoiceNeeded = qbo.invoiceNeeded;
  const invoiced = [];
  qbo.invoiceNeeded = async (db, orderId, why) => { invoiced.push([orderId, why.reason]); };
  try {
    const a = await make([{ product_id: pbr, pieces: 4, length_in: 150, unit_price: 5 }, { product_id: pbr, pieces: 2, length_in: 100, unit_price: 5 }]);
    const b = await make([{ product_id: pbr, pieces: 3, length_in: 120, unit_price: 5 }]);
    const [a1, a2] = await bundlesOf(a);
    const [b1] = await bundlesOf(b);

    // Partial shipment: only line 1 now. The same bundle can't go on a second shipment.
    const s1 = Number((await form(`/orders/${a}/shipments`, { kind: 'local_delivery', bundle_id: a1.bundle_id })).match(/\/shipments\/(\d+)/)[1]);
    assert.match(await form(`/orders/${a}/shipments`, { kind: 'local_delivery', bundle_id: a1.bundle_id }), /already on shipment 1/);
    const sb = Number((await form(`/orders/${b}/shipments`, { kind: 'local_delivery' })).match(/\/shipments\/(\d+)/)[1]);
    assert.strictEqual((await ship(s1)).address_text, '12 Far Rd, Cheyenne, WY 82001');

    // Scanning: the other order's bundle and this order's other line are caught.
    assert.match(await form(`/shipments/${s1}/scan`, { code: `B${b1.bundle_id}`, step: 'load' }), /WRONG ORDER/);
    assert.match(await form(`/shipments/${s1}/scan`, { code: `B${a2.bundle_id}`, step: 'load' }), /isn't on this shipment/);
    assert.match(await form(`/shipments/${s1}/scan`, { code: `B${a1.bundle_id}`, step: 'load' }), /✓ line 1/);
    assert.match(await form(`/shipments/${s1}/scan`, { code: `B${a1.bundle_id}`, step: 'load' }), /Already done/);

    // Credit hold stops it leaving.
    await query("UPDATE customers SET credit_hold = true, credit_hold_reason = 'Past due' WHERE customer_id = $1", [cust]);
    assert.match(await form(`/shipments/${s1}/status`, { to: 'out' }), /Not released: .*credit hold/);
    await query('UPDATE customers SET credit_hold = false WHERE customer_id = $1', [cust]);

    // Incomplete production: an order still Ordered with its work order not made can't be loaded.
    const cOrd = await make([{ product_id: pbr, pieces: 2, length_in: 100, unit_price: 5 }], false);
    const scRes = await form(`/orders/${cOrd}/shipments`, { kind: "local_delivery" });
    const sc = Number((scRes.match(/\/shipments\/(\d+)/) || assert.fail(scRes))[1]);
    assert.ok(X.blocking(await X.releaseChecks({ query }, sc)).some((x) => x.kind === 'work_order'));
    assert.match(await form(`/shipments/${sc}/status`, { to: 'out' }), /Work order W1/);

    // Two orders on one truck run. Equipment limits are only what's entered: none yet, so warnings.
    const { rows: [drv] } = await query("INSERT INTO drivers (name) VALUES ('Dale') RETURNING driver_id");
    const { rows: [trk] } = await query("INSERT INTO vehicles (kind, name, cost_per_mile) VALUES ('truck', 'GMC 3500HD AT4 test', 1) RETURNING vehicle_id");
    const run = Number((await form('/dispatch/runs', { run_date: '2030-06-01' })).match(/runs\/(\d+)/)[1]);
    const { rows: [rv] } = await query('SELECT version FROM dispatch_runs WHERE run_id = $1', [run]);
    await form(`/dispatch/runs/${run}`, { version: rv.version, run_date: '2030-06-01', depart_at: '07:00', driver_id: drv.driver_id, truck_id: trk.vehicle_id });
    await form(`/shipments/${s1}/run`, { run_id: run });
    await form(`/shipments/${sb}/run`, { run_id: run });
    let conf = await X.runConflicts({ query }, run);
    assert.ok(conf.some((x) => x.kind === 'specs' && !x.blocking));
    assert.ok(conf.some((x) => x.kind === 'length_unknown'));
    assert.ok(conf.some((x) => x.kind === 'payload_unknown' || x.kind === 'weight_unknown'));
    // A deck shorter than the 12.5' pieces is a conflict; another run with the same truck too.
    await query('UPDATE vehicles SET deck_length_ft = 10, payload_lb = 3000 WHERE vehicle_id = $1', [trk.vehicle_id]);
    const run2 = Number((await form('/dispatch/runs', { run_date: '2030-06-01' })).match(/runs\/(\d+)/)[1]);
    await query('UPDATE dispatch_runs SET truck_id = $2, depart_at = $3 WHERE run_id = $1', [run2, trk.vehicle_id, '08:00']);
    conf = await X.runConflicts({ query }, run);
    assert.ok(conf.some((x) => x.kind === 'length' && x.blocking), JSON.stringify(conf));
    assert.ok(conf.some((x) => x.kind === 'vehicle_double'));
    assert.ok(conf.some((x) => x.kind === 'authorized' && !x.blocking));
    await query("UPDATE dispatch_runs SET status = 'cancelled' WHERE run_id = $1", [run2]);
    // Stale screen: an edit made from an old copy is refused.
    assert.match(await form(`/dispatch/runs/${run}`, { version: rv.version, run_date: '2030-06-01', driver_id: drv.driver_id }), /Someone else changed this run/);

    // Route (free map service) and the suggested order.
    assert.match(await form(`/dispatch/runs/${run}/plan`, {}), /About [\d.]+ miles/);
    const { rows: [planned] } = await query('SELECT planned_miles, route_detail FROM dispatch_runs WHERE run_id = $1', [run]);
    assert.ok(Number(planned.planned_miles) > 0);
    assert.strictEqual(planned.route_detail.suggested.length, 2);
    assert.ok((await (await fetch(`${base}/dispatch/runs/${run}`)).text()).includes('planning help, not a safety clearance'));

    // Notices are held (not turned on); a repeat doesn't add a second.
    await X.notify({ query }, s1, 'out');
    await X.notify({ query }, s1, 'out');
    const { rows: nts } = await query("SELECT status FROM shipment_notices WHERE shipment_id = $1 AND kind = 'out'", [s1]);
    assert.deepStrictEqual(nts.map((n) => n.status), ['held']);

    // The driver's phone, signed in as Production: deliver then finish; a repeated save is done once.
    const prodCookie = await signIn('production');
    const api = (id, body) => fetch(`${base}/driver/api/shipments/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: prodCookie }, body: JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, ...(await r.json()) }));
    const driverPage = await (await fetch(`${base}/driver?date=2030-06-01`, { headers: { cookie: prodCookie } })).text();
    assert.ok(driverPage.includes('Dale') || driverPage.includes('Run'), 'driver page');
    assert.ok(!/\$\d/.test(driverPage), 'no prices on the driver screen');
    await query("UPDATE shipments SET status = 'out' WHERE shipment_id IN ($1, $2)", [s1, sb]);
    assert.strictEqual((await api(s1, { action: 'deliver', codes: [`B${a1.bundle_id}`], token: X.uuid() })).ok, true);
    assert.match((await api(s1, { action: 'complete', recipient_name: 'Sam', token: X.uuid() })).error, /signature/);
    const sig = 'data:image/png;base64,iVBORw0KGgo=';
    const tok = X.uuid();
    const first = await api(s1, { action: 'complete', recipient_name: 'Sam', signature: sig, token: tok });
    assert.strictEqual(first.status, 'delivered', JSON.stringify(first));
    const again = await api(s1, { action: 'complete', recipient_name: 'Sam', signature: sig, token: tok });
    assert.strictEqual(again.repeated, true);
    assert.strictEqual((await query("SELECT count(*)::int AS n FROM bundle_events WHERE shipment_id = $1 AND action = 'delivered'", [s1])).rows[0].n, 1);
    // Line 2 is still to go, so the order isn't completed.
    const prog = await X.progress({ query }, a);
    assert.deepStrictEqual(prog.map((l) => [l.delivered, l.remaining]), [[4, 0], [0, 2]]);
    assert.strictEqual(await st(a), 'ready');

    // Order B's delivery fails: its bundle goes back to the order to send again.
    assert.strictEqual((await api(sb, { action: 'fail', kind: 'customer_unavailable', note: 'Gate locked', token: X.uuid() })).ok, true);
    assert.strictEqual((await ship(sb)).status, 'failed');
    assert.strictEqual((await query('SELECT count(*)::int AS n FROM shipment_bundles WHERE bundle_id = $1 AND live', [b1.bundle_id])).rows[0].n, 0);

    // The rest of order A is picked up: the order completes, with one invoice update and the
    // Ready one before it (never one per shipment).
    const s2 = Number((await form(`/orders/${a}/shipments`, { kind: 'pickup' })).match(/\/shipments\/(\d+)/)[1]);
    assert.match(await form(`/shipments/${s2}/complete`, { recipient_name: 'Pat', signature: sig, all_bundles: '1' }), /Picked up: 1 bundle\. The order is completed/);
    assert.strictEqual(await st(a), 'completed');
    assert.deepStrictEqual(invoiced.filter((x) => x[0] === a).map((x) => x[1]), ['Marked Ready', 'Picked up or delivered']);
    assert.match(await form(`/shipments/${s2}/complete`, { recipient_name: 'Pat', signature: sig, all_bundles: '1' }), /Already picked up/);

    // Costs: the run's truck miles, fuel and driver split between the stops by their miles.
    await query("INSERT INTO app_settings (key, value) VALUES ('driver_cost_per_hour', '30'), ('fuel_cost_per_mile', '0.5') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
    await query("UPDATE dispatch_runs SET actual_miles = 100, started_at = '2030-06-01 07:00-06', finished_at = '2030-06-01 09:00-06' WHERE run_id = $1", [run]);
    const rc = await X.runCost({ query }, run);
    assert.deepStrictEqual([rc.truck, rc.fuel, rc.driver, rc.total], [100, 50, 60, 210]);
    // Fuel already in the mile rate isn't added again.
    await query('UPDATE vehicles SET mile_rate_includes_fuel = true WHERE vehicle_id = $1', [trk.vehicle_id]);
    assert.strictEqual((await X.runCost({ query }, run)).total, 160);
    const c1 = await X.shipmentCost({ query }, s1);
    const cb = await X.shipmentCost({ query }, sb);
    assert.strictEqual(Math.round((c1.total + cb.total) * 100) / 100, 160);
    const jc = await require('../src/job-cost').actual({ query }, a);
    assert.strictEqual(jc.costs.delivery, c1.total);
    await query("UPDATE app_settings SET value = '' WHERE key IN ('driver_cost_per_hour', 'fuel_cost_per_mile')");

    // The old Picked up / Delivered page records a shipment, and sends people to an open one.
    const d = await make([{ product_id: pbr, pieces: 2, length_in: 100, unit_price: 5 }]);
    assert.match(await form(`/orders/${d}/handoff`, { method: 'pickup', received_by: 'Lee' }), /^\/orders\/\d+$/);
    const { rows: hs } = await query('SELECT status, recipient_name FROM shipments WHERE order_id = $1', [d]);
    assert.deepStrictEqual(hs, [{ status: 'picked_up', recipient_name: 'Lee' }]);
    assert.match(await form(`/orders/${b}/shipments`, { kind: 'pickup' }), /\/shipments\/\d+/);
    assert.match(await form(`/orders/${b}/handoff`, { method: 'pickup', received_by: 'Lee' }), /has a shipment open/);

    // Pages load.
    for (const p of ['/dispatch', '/dispatch?view=month', '/dispatch?view=day&date=2030-06-01', '/pickups', '/dispatch/equipment', '/dispatch/reports?from=2020-01-01&to=2031-01-01',
      `/shipments/${s1}`, `/shipments/${s2}`, `/orders/${a}`, `/customers/${cust}`, `/driver?date=2030-06-01`]) {
      const r = await fetch(base + p);
      assert.strictEqual(r.status, 200, p);
    }

    // Deliveries past 300 miles: priced by the office.
    await query("INSERT INTO app_settings (key, value) VALUES ('delivery_auto_max_miles', '10') ON CONFLICT (key) DO UPDATE SET value = '10'");
    const far = await Delivery.quote('99 Far Rd, Laramie, WY');
    assert.strictEqual(far.far, true);
    assert.match(far.error, /priced one by one/);
    await query("UPDATE app_settings SET value = '300' WHERE key = 'delivery_auto_max_miles'");
  } finally {
    qbo.invoiceNeeded = realInvoiceNeeded;
  }
});

test('executive reports: periods and Denver days, revised and cancelled orders, credits, tax, deposits, QuickBooks credits and refunds, related companies, weighted margins, missing costs, customer lists, follow-ups, exceptions, permissions', async () => {
  const E = require('../src/exec');
  const db = { query };
  const where = (res) => decodeURIComponent(res.headers.get('location') || '');
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body).toString() }).then(where);

  // Periods: month end, year end, leap day, weeks start Monday, partial periods compare like with like.
  let p = E.period('last_month', { today: '2031-03-31' });
  assert.deepStrictEqual([p.from, p.to, p.prev.from, p.prev.to], ['2031-02-01', '2031-02-28', '2031-01-01', '2031-01-31']);
  p = E.period('last_year', { today: '2032-01-01' });
  assert.deepStrictEqual([p.from, p.to, p.prev.from], ['2031-01-01', '2031-12-31', '2030-01-01']);
  p = E.period('mtd', { today: '2032-02-29' });
  assert.deepStrictEqual([p.from, p.to, p.partial, p.prev.to, p.ly.from, p.ly.to], ['2032-02-01', '2032-02-29', true, '2032-01-29', '2031-02-01', '2031-02-28']);
  p = E.period('last_week', { today: '2031-01-05' });
  assert.deepStrictEqual([p.from, p.to], ['2030-12-23', '2030-12-29']);
  p = E.period('custom', { from: '2031-01-01', to: '2031-01-31' });
  assert.deepStrictEqual([p.from, p.to, p.prev.from, p.prev.to], ['2031-01-01', '2031-01-31', '2030-12-01', '2030-12-31']);

  const cust = async (name, related = false) => (await query("INSERT INTO customers (display_name, related_company) VALUES ($1 || ' ' || gen_random_uuid(), $2) RETURNING customer_id", [name, related])).rows[0].customer_id;
  const X = await cust('Exec outside'); const R = await cust('Exec related', true); const Y = await cust('Exec habits'); const Z = await cust('Exec once');
  const pbr = await productId('PNL-PBR-26');
  const ridge = await productId('TRM-RIDGE-26');
  const make = async (c, pieces, extra = []) => {
    const out = await (await post('/orders', { customer_id: c, job_name: 'Shop', need_by: '2031-03-01', accessories_checked: true, closures: 'none', auto_screws: false,
      sections: [{ area: 'wall', items: [{ product_id: pbr, pieces, length_in: 120, unit_price: 5 }, ...extra] }] })).json();
    assert.ok(out.order_id, JSON.stringify(out));
    assert.match(await form(`/orders/${out.order_id}/status`, { status: 'confirmed' }), /^\/orders\/\d+$/);
    return out.order_id;
  };
  const at = (id, col, ts) => query(`UPDATE orders SET ${col} = $2 WHERE order_id = $1`, [id, ts]);
  const pre = async (id) => Number((await query('SELECT pre_tax_total FROM v_order_totals WHERE order_id = $1', [id])).rows[0].pre_tax_total);

  // A: Jan 31 at 11:30 pm in Denver (Feb 1 in UTC) counts in January; then a change order raises it.
  const A = await make(X, 10, [{ product_id: ridge, pieces: 2, unit_price: 40 }]);
  const wo = (await query('SELECT count(*)::int AS n FROM work_orders WHERE order_id = $1', [A])).rows[0].n;
  const ch = await changeOrder(A, { customer_id: X, job_name: 'Shop', need_by: '2031-03-01', accessories_checked: true, closures: 'none', auto_screws: false,
    sections: [{ area: 'wall', items: [{ product_id: pbr, pieces: 14, length_in: 120, unit_price: 5 }, { product_id: ridge, pieces: 2, unit_price: 40 }] }] });
  assert.ok(ch.approved, JSON.stringify(ch));
  await at(A, 'approved_at', '2031-02-01T06:30:00Z');
  // B: cancelled. C: completed with tax, a deposit and a credit. E: Feb 1 at 12:30 am Denver is February. F: Ready, partly delivered, not invoiced.
  const B = await make(X, 3); await query("UPDATE orders SET status = 'cancelled' WHERE order_id = $1", [B]); await at(B, 'approved_at', '2031-01-12T18:00:00Z');
  const C = await make(X, 20);
  await query(`UPDATE orders SET status = 'completed', approved_at = '2031-01-15T18:00:00Z', completed_at = '2031-01-20T18:00:00Z', deposit_required_pct = 50, deposit_balance = 0, tax_rate = 0.05, tax_exempt = false,
    deposit_paid_at = '2031-01-16T18:00:00Z' WHERE order_id = $1`, [C]);
  await query("INSERT INTO order_costs (order_id, kind, amount, note, created_by) VALUES ($1, 'customer_credit', 50, 'Bent sheet', 'Test')", [C]);
  const Eo = await make(X, 2); await at(Eo, 'approved_at', '2031-02-01T07:30:00Z');
  const F = await make(X, 4); await query("UPDATE orders SET status = 'ready', approved_at = '2031-01-18T18:00:00Z', ready_at = '2031-01-25T18:00:00Z', qbo_invoice_id = NULL WHERE order_id = $1", [F]);
  const G = await make(X, 6); await query("UPDATE orders SET status = 'completed', approved_at = '2031-01-05T18:00:00Z', completed_at = '2031-01-21T18:00:00Z' WHERE order_id = $1", [G]);
  const Dr = await make(R, 8); await at(Dr, 'approved_at', '2031-01-10T18:00:00Z');

  const jan = await E.sales(db, '2031-01-01', '2031-01-31', `c:${X}`);
  // Totals match the records: one count per order, current totals after the change, before tax, no cancelled.
  assert.strictEqual(jan.confirmed_n, 4, JSON.stringify(jan));
  assert.strictEqual(jan.confirmed, Math.round(((await pre(A)) + (await pre(C)) + (await pre(F)) + (await pre(G))) * 100) / 100);
  assert.ok((await pre(A)) >= 700, 'A counts at its changed total');
  assert.strictEqual(wo, 2, 'panel and trim work orders; the order still counts once');
  // Invoiced = completed orders before tax less credits; the Ready order isn't in it; deposits and tax aren't sales.
  assert.strictEqual(jan.invoiced_n, 2);
  assert.strictEqual(jan.invoiced, Math.round(((await pre(C)) - 50 + (await pre(G))) * 100) / 100);
  const { rows: [gt] } = await query('SELECT grand_total, pre_tax_total FROM v_order_totals WHERE order_id = $1', [C]);
  assert.ok(Number(gt.grand_total) > Number(gt.pre_tax_total), 'C has tax, left out of sales');
  const feb = await E.sales(db, '2031-02-01', '2031-02-28', `c:${X}`);
  assert.strictEqual(feb.confirmed_n, 1, 'Feb 1 12:30 am Denver is February');
  const snap = await E.snapshot(db, `c:${X}`);
  assert.ok(snap.unbilled_n >= 1);

  // QuickBooks: everything billed = invoices (deposit invoices -D included, finding 3: the final
  // invoice already has the deposit taken off) less credit memos and refunds; payments by date.
  const doc = async (kind, n, date, total) => query(`INSERT INTO ar_docs (kind, qbo_id, customer_id, doc_number, txn_date, due_date, total, balance, voided)
    VALUES ($1, 'x' || gen_random_uuid(), $2, $3, $4, $4, $5, 0, false) RETURNING qbo_id`, [kind, X, n, date, total]).then((r) => r.rows[0].qbo_id);
  const inv = await doc('invoice', 'HP-T1', '2031-01-20', 1050);
  await doc('invoice', 'HP-T1-D', '2031-01-16', 500);
  await doc('credit_memo', 'HP-T1-1', '2031-01-22', 100);
  await doc('refund', 'R-T1', '2031-01-23', 20);
  await query("INSERT INTO ar_payments (payment_id, qbo_invoice, paid_on, amount) VALUES ('p' || gen_random_uuid(), $1, '2031-01-25', 400)", [inv]);
  const jq = await E.sales(db, '2031-01-01', '2031-01-31', `c:${X}`);
  assert.strictEqual(jq.qbo_invoiced, 1430, '1050 final + 500 deposit - 100 credit memo - 20 refund');
  assert.strictEqual(jq.qbo_deposit_invoices, 500);
  assert.strictEqual(jq.qbo_invoices_n, 1, 'the deposit invoice is not counted as a second invoice');
  assert.strictEqual(jq.qbo_payments, 400);

  // Related companies: kept apart, and all business = outside + related.
  const jr = await E.sales(db, '2031-01-01', '2031-01-31', `c:${R}`);
  assert.strictEqual(jr.confirmed, await pre(Dr));
  const [all, ext, rel] = await Promise.all(['all', 'external', 'related'].map((s) => E.sales(db, '2031-01-01', '2031-01-31', s)));
  assert.strictEqual(Math.round((ext.confirmed + rel.confirmed) * 100), Math.round(all.confirmed * 100));
  assert.ok(rel.confirmed >= jr.confirmed);
  const rg = await E.related(db, '2031-01-01', '2031-01-31');
  const g = Object.fromEntries(rg.groups.map((x) => [x.scope, x]));
  assert.strictEqual(Math.round((g.external.confirmed + g.related.confirmed) * 100), Math.round(g.all.confirmed * 100));

  // Weighted margin and missing costs, from the job cost numbers.
  const pc = (id, data) => query('INSERT INTO profit_cache (order_id, stage, data) VALUES ($1, $2, $3) ON CONFLICT (order_id) DO UPDATE SET data = EXCLUDED.data', [id, 'test', data]);
  // Finding 2: a job with costs missing is left out of profit and margin (its sales still count).
  await pc(C, { revenue: 1000, gp: 100, costed_revenue: 1000, gp_known: 100, complete: true, est_revenue: 1000, est_gp: 200, est_costed_revenue: 1000 });
  await pc(G, { revenue: 100, gp: 90, costed_revenue: 100, gp_known: 90, complete: true, est_revenue: 100, est_gp: 40, est_costed_revenue: 100 });
  const H = await make(X, 2); await query("UPDATE orders SET status = 'completed', approved_at = '2031-01-06T18:00:00Z', completed_at = '2031-01-22T18:00:00Z' WHERE order_id = $1", [H]);
  await pc(H, { revenue: 400, gp: null, costed_revenue: null, gp_known: 400, complete: false, est_revenue: 400, est_gp: null, est_costed_revenue: null });
  await pc(F, { revenue: null, gp: null, complete: false });
  await pc(A, { est_revenue: 500, est_gp: 100, est_costed_revenue: 500 });
  const pr = await E.profit(db, '2031-01-01', '2031-01-31', `c:${X}`);
  assert.strictEqual(pr.gp, 190, 'the $400 job with no costs adds nothing (it would have added $400 at "zero cost")');
  assert.strictEqual(pr.margin, 17.3, 'weighted: 190 / 1100, not the average of 10% and 90%, and not 590 / 1500');
  assert.strictEqual(pr.incomplete_n, 1);
  assert.strictEqual(pr.uncosted_revenue, 400);
  assert.strictEqual(pr.est_gp, 340);
  assert.strictEqual(pr.est_margin, Math.round((340 / 1600) * 1000) / 10, 'estimated margin over orders with a complete estimate');
  assert.strictEqual(pr.est_missing, 2, 'the Ready order (no estimate) and the order with costs missing: counted, not $0');
  await query('DELETE FROM profit_cache WHERE order_id = $1', [H]);
  await query("UPDATE orders SET status = 'cancelled' WHERE order_id = $1", [H]);

  // Customer lists: the usual gap keeps a slow season off the inactive list.
  for (const d of ['2031-01-01', '2031-03-01', '2031-04-15']) { const o = await make(Y, 3); await at(o, 'approved_at', `${d}T18:00:00Z`); }
  const z1 = await make(Z, 3); await at(z1, 'approved_at', '2031-01-01T18:00:00Z');
  let L = (await E.lists(db, { scope: `c:${Y}`, today: '2031-06-30' })).lists;
  assert.strictEqual(L.lapsing.rows.length, 1);
  assert.strictEqual(L.inactive_60.rows.length, 0, '76 days is within 1.5x their usual 52-day gap');
  L = (await E.lists(db, { scope: `c:${Y}`, today: '2031-07-30' })).lists;
  assert.strictEqual(L.inactive_60.rows.length, 1);
  assert.strictEqual(L.inactive_90.rows.length, 1);
  assert.strictEqual((await E.lists(db, { scope: `c:${Z}`, today: '2031-06-30' })).lists.first_no_reorder.rows.length, 1);
  const st = (await E.customerStats(db, { scope: `c:${Y}`, today: '2031-06-30' }))[0];
  assert.strictEqual(st.orders, 3); assert.strictEqual(st.avg_gap, 52);

  // Follow-ups: set one, record what happened, it shows on the customer page. Nothing is sent.
  assert.match(await form('/exec/follow-ups', { customer_id: Y, title: 'Check on spring work', due_on: '2031-07-01', back: '/exec/bizdev' }), /Follow-up set/);
  const { rows: [fu] } = await query('SELECT * FROM follow_ups WHERE customer_id = $1', [Y]);
  assert.strictEqual(fu.status, 'open');
  await form(`/exec/follow-ups/${fu.task_id}/done`, { kind: 'call', outcome: 'Ordering in May', back: '/exec/bizdev' });
  const { rows: acts } = await query('SELECT * FROM customer_activities WHERE customer_id = $1', [Y]);
  assert.strictEqual(acts.length, 1); assert.strictEqual(acts[0].outcome, 'Ordering in May');
  assert.match(await (await fetch(`${base}/customers/${Y}`)).text(), /Ordering in May/);

  // Exceptions: stale QuickBooks shows once; resolving hides it; the same problem isn't listed twice.
  const cl = await pool.connect();
  try {
    await cl.query('BEGIN');
    await cl.query(`INSERT INTO qbo_connection (id, environment, realm_id, access_token, access_expires_at, refresh_token, ar_checked_at) VALUES (1, 'sandbox', 'r', 'a', now(), 'r', now() - interval '3 days')
      ON CONFLICT (id) DO UPDATE SET ar_checked_at = now() - interval '3 days'`);
    const cdb = { query: (...a) => cl.query(...a) };
    let ex = await E.exceptions(cdb);
    const stale = ex.filter((x) => x.kind === 'QuickBooks numbers are old');
    assert.strictEqual(stale.length, 1);
    assert.strictEqual(new Set(ex.map((x) => x.key)).size, ex.length, 'each problem once');
    await E.actOnException(cdb, stale[0].key, 'resolved', { who: 'Test', note: 'Reconnected' });
    ex = await E.exceptions(cdb);
    assert.strictEqual(ex.find((x) => x.key === stale[0].key).action_row.status, 'resolved');
  } finally { await cl.query('ROLLBACK'); cl.release(); }

  // Pages load, downloads work, and permissions hold on the server.
  const q = `period=custom&from=2031-01-01&to=2031-01-31&scope=c:${X}`;
  for (const path of ['/exec', '/exec/sales', '/exec/bizdev', '/exec/markets', '/exec/related', '/exec/manufacturing', '/exec/inventory', '/exec/money', '/exec/goals', '/exec/exceptions', '/exec/definitions']) {
    const res = await fetch(`${base}${path}?${q}`);
    assert.strictEqual(res.status, 200, path);
    assert.doesNotMatch(await res.text(), /undefined|NaN/, path);
  }
  const csv = await (await fetch(`${base}/exec/sales?${q}&csv=salesperson`)).text();
  assert.match(csv, /^Salesperson/);
  const sales = await signIn('sales'); const prod = await signIn('production');
  const r1 = await fetch(`${base}/exec`, { headers: { cookie: sales }, redirect: 'manual' });
  assert.strictEqual(r1.headers.get('location'), '/exec/bizdev');
  assert.strictEqual((await fetch(`${base}/exec/bizdev`, { headers: { cookie: sales } })).status, 200);
  assert.strictEqual((await fetch(`${base}/exec/money?csv=uninvoiced`, { headers: { cookie: sales }, redirect: 'manual' })).status, 403);
  assert.strictEqual((await fetch(`${base}/exec/bizdev`, { headers: { cookie: prod }, redirect: 'manual' })).status, 403);
  const bd = await (await fetch(`${base}/exec/bizdev`, { headers: { cookie: sales } })).text();
  assert.doesNotMatch(bd, /Lifetime gross profit/, 'no profit without the costs permission');

  // Goals: target, actual, forecast labelled.
  assert.match(await form('/exec/goals', { metric: 'revenue', period_kind: 'year', period_start: '2031-05-05', target: '100000' }), /Goal saved/);
  const gs = await E.goals(db);
  assert.ok(gs.some((x) => x.metric === 'revenue' && x.from === '2031-01-01' && Number(x.target) === 100000));
  await query("DELETE FROM goals WHERE period_start = '2031-01-01'");
});

test('outside services page: shows each service and lets an Admin claim a copied database', async () => {
  const Outbound = require('../src/outbound');
  const page = await (await fetch(`${base}/admin/outbound`)).text();
  assert.match(page, /Outside services/);
  assert.match(page, /QuickBooks/);
  await query("INSERT INTO app_settings (key, value) VALUES ('outbound_instance', 'live') ON CONFLICT (key) DO UPDATE SET value = 'live'");
  Outbound.forget();
  const copied = await (await fetch(`${base}/admin/outbound`)).text();
  assert.match(copied, /belongs to &quot;live&quot;|belongs to "live"/);
  assert.match(copied, /Claim this database/);
  const res = await fetch(`${base}/admin/outbound/claim`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'sure=1' });
  assert.match(decodeURIComponent(res.headers.get('location')), /now belongs to this site/);
  Outbound.forget();
  assert.strictEqual(await Outbound.blocked('quickbooks'), null);
  assert.strictEqual((await query("SELECT value FROM app_settings WHERE key = 'outbound_claimed_by'")).rows[0].value.length > 0, true);
});

// ---- Phase 10.7 regression tests: each would have failed on the code before its fix ----------
const p107 = {
  form: (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual', body: new URLSearchParams(body), ...(cookie ? { headers: { cookie } } : {}) })
    .then((r) => ({ status: r.status, where: decodeURIComponent((r.headers.get('location') || '').replace(/\+/g, ' ')) })),
  one: async (sql, params) => (await query(sql, params)).rows[0],
  async order({ status = 'confirmed', items, fulfillment = 'pickup', extra = {} } = {}) {
    const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('P107 ' || gen_random_uuid()) RETURNING customer_id");
    const out = await (await post('/orders', { customer_id: c.customer_id, need_by: '2030-01-01', fulfillment, ...extra,
      sections: [{ area: 'trim', items: items || [{ product_id: await productId('TRM-D-STYLE-90'), pieces: 4, length_in: 120, unit_price: 10 }] }] })).json();
    assert.ok(out.ok, out.error);
    if (status !== 'quote') await p107.form(`/orders/${out.order_id}/status`, { status });
    return { id: out.order_id, customer: c.customer_id };
  },
  async coil(lf = 500, extra = {}) {
    const g = await p107.one('SELECT gauge_id FROM gauges WHERE gauge = 26');
    const col = await p107.one('SELECT color_id FROM colors WHERE active LIMIT 1');
    return p107.one(`INSERT INTO coils (coil_tag, color_id, gauge_id, width_in, initial_lf, current_lf, cost_per_lf, status)
      VALUES ('P107-' || substr(gen_random_uuid()::text, 1, 8), $1, $2, 48, $3, $3, 1.25, $4) RETURNING *`,
    [col.color_id, g.gauge_id, lf, extra.status || 'in_stock']);
  },
};

test('finding 2 + 4: profit report leaves missing costs out of margin; order controls use the job-costing estimate', async () => {
  const res = await fetch(`${base}/reports/profit`);
  assert.strictEqual(res.status, 200);
  const page = await res.text();
  assert.match(page, /Gross profit \(complete costs\)/);
  assert.match(page, /Sales with costs missing/);
  assert.doesNotMatch(page, /NaN|undefined/);
  // Controls and job costing give the same estimated cost for an order (one calculation).
  const { id } = await p107.order();
  const Controls = require('../src/controls');
  const JC = require('../src/job-cost');
  const c = await Controls.estimate({ query }, id);
  const j = await JC.estimate({ query }, id);
  assert.strictEqual(c.complete, j.complete);
  assert.deepStrictEqual(c.missing, j.missing);
});

test('finding 5: exec credit exposure and the order credit check use one calculation', async () => {
  const { customer } = await p107.order();
  await query("UPDATE customers SET credit_limit = 5000, qbo_balance = 120, qbo_balance_at = now() WHERE customer_id = $1", [customer]);
  const Controls = require('../src/controls');
  const c = await Controls.credit({ query }, customer);
  const { exposure } = await p107.one(`SELECT ${Controls.EXPOSURE_SQL} AS exposure FROM customers c WHERE c.customer_id = $1`, [customer]);
  assert.strictEqual(Math.round(Number(exposure) * 100) / 100, c.exposure);
  assert.ok(c.exposure > 120, 'open order counted');
});

test('finding 6: a delivery charge typed as $0 stays $0; blank is figured', async () => {
  const { rows: [c] } = await query("INSERT INTO customers (display_name) VALUES ('Zero del ' || gen_random_uuid()) RETURNING customer_id");
  const body = (extra) => ({ customer_id: c.customer_id, need_by: '2030-01-01', fulfillment: 'delivery', job_address_text: '1 Main St, Cheyenne WY',
    sections: [{ area: 'trim', items: [{ product_id: 0, pieces: 1, length_in: 120, unit_price: 10 }] }], ...extra });
  const pid = await productId('TRM-D-STYLE-90');
  const b = body({ delivery_charge: 0, delivery_charge_manual: true }); b.sections[0].items[0].product_id = pid;
  const out = await (await post('/orders', b)).json();
  assert.ok(out.ok, out.error);
  assert.strictEqual(Number((await p107.one('SELECT delivery_charge FROM orders WHERE order_id = $1', [out.order_id])).delivery_charge), 0);
  const b2 = body({ delivery_charge: '' }); b2.sections[0].items[0].product_id = pid;
  const out2 = await (await post('/orders', b2)).json();
  assert.strictEqual(Number((await p107.one('SELECT delivery_charge FROM orders WHERE order_id = $1', [out2.order_id])).delivery_charge), 50);
});

test('finding 7: only orders cancelled after they were placed count against suggested credit', async () => {
  const { customer, id } = await p107.order();
  await query("UPDATE customers SET credit_limit = 1000 WHERE customer_id = $1", [customer]);
  await p107.form(`/orders/${id}/status`, { status: 'cancelled', lost_reason: 'price' });
  for (let i = 0; i < 2; i += 1) {
    const q = await (await post('/orders', { customer_id: customer, need_by: '2030-01-01', sections: [{ area: 'trim', items: [{ product_id: await productId('TRM-D-STYLE-90'), pieces: 1, length_in: 120, unit_price: 10 }] }] })).json();
    await p107.form(`/orders/${q.order_id}/status`, { status: 'cancelled', lost_reason: 'price' });
  }
  const [s] = await require('../src/credit-suggest').suggestions({ customerId: customer });
  assert.strictEqual(s.stats.cancelled_12m, 1, 'two cancelled quotes are not cancelled orders');
});

test('finding 8: the database reports in Denver time', async () => {
  assert.strictEqual((await p107.one("SELECT current_setting('TimeZone') AS tz")).tz, 'America/Denver');
  const { d } = await p107.one("SELECT ('2030-01-01T05:00:00Z'::timestamptz)::date::text AS d");
  assert.strictEqual(d, '2029-12-31', '10 PM Denver on New Year\'s Eve is still December 31');
});

test('finding 9: printed balance takes off deposits received and paid deposit invoices', () => {
  const B = require('../src/balance');
  const rows = B.balanceRows({ grand_total: 1000, deposit_amount: 100, qbo_deposit_invoice_id: '9', deposit_invoice_amount: 500, deposit_balance: 200, deposit_doc_number: 'HP-1-D' });
  assert.deepStrictEqual(rows, [['Deposit received', -100], ['Deposit paid (invoice HP-1-D)', -300], ['Balance due', 600]]);
  assert.deepStrictEqual(B.balanceRows({ grand_total: 50, deposit_amount: 0 }), []);
});

test('finding 10-12: partly received POs count as coming; slow coil follows its setting; quarantined coil is not available', async () => {
  const E = require('../src/exec');
  const before = await E.stock({ query });
  const q = await p107.coil(300, { status: 'quarantine' });
  const after = await E.stock({ query });
  assert.strictEqual(Math.round((after.quarantine_lf - before.quarantine_lf) * 10) / 10, 300);
  assert.strictEqual(Math.round((after.available_lf - before.available_lf) * 10) / 10, 0, 'quarantine is not available');
  const inv = await E.inventory({ query });
  const slow = (await require('../src/purchasing').settings({ query })).slowDays;
  assert.strictEqual(inv.slow_days, slow);
  assert.ok(String(require('fs').readFileSync(require.resolve('../src/exec'), 'utf8')).includes("'partial'"));
  assert.ok(!String(require('fs').readFileSync(require.resolve('../src/exec'), 'utf8')).includes("'partially_received'"));
  await query("UPDATE coils SET status = 'scrapped' WHERE coil_id = $1", [q.coil_id]);
});

test('finding 13: deposits need the credit permission, a method and a reference, and keep a frozen record', async () => {
  const { id } = await p107.order();
  const sales = await signIn('sales');
  assert.strictEqual((await p107.form(`/orders/${id}/deposits`, { amount: 100, method: 'cash', received_on: '2030-01-01' }, sales)).status, 403);
  assert.match((await p107.form(`/orders/${id}/deposits`, { amount: 100, method: 'check', received_on: '2030-01-01' })).where, /check, receipt or transaction number/);
  assert.match((await p107.form(`/orders/${id}/deposits`, { amount: 100, method: 'check', reference: '1001', received_on: '2030-01-01' })).where, /recorded/);
  assert.match((await p107.form(`/orders/${id}/deposits`, { amount: -150, method: 'correction', note: 'oops', received_on: '2030-01-01' })).where, /less than zero/);
  assert.strictEqual(Number((await p107.one('SELECT deposit_amount FROM orders WHERE order_id = $1', [id])).deposit_amount), 100);
  await assert.rejects(query('UPDATE order_deposits SET amount = 1 WHERE order_id = $1', [id]));
  // Typing a deposit on the edit form does nothing.
  const o = await require('../src/routes/orders').loadOrder(id);
  const body = { ...require('../src/refigure').bodyFromOrder(o), deposit_amount: 999, change_reason: 'try' };
  await (await post(`/orders/${id}`, body)).json();
  assert.strictEqual(Number((await p107.one('SELECT deposit_amount FROM orders WHERE order_id = $1', [id])).deposit_amount), 100);
});

test('finding 14: a status sent for an invoiced order, a stale tab, or the same status changes nothing', async () => {
  const { id } = await p107.order();
  await query("UPDATE orders SET status = 'invoiced', completed_at = now() WHERE order_id = $1", [id]);
  const ev = async () => Number((await p107.one('SELECT count(*) FROM coil_reservation_events WHERE order_id = $1', [id])).count);
  const n = await ev();
  const r = await p107.form(`/orders/${id}/status`, { status: 'completed', from_status: 'invoiced' });
  assert.match(r.where, /status_error/);
  assert.strictEqual((await p107.one('SELECT status FROM orders WHERE order_id = $1', [id])).status, 'invoiced');
  assert.strictEqual(await ev(), n);
  const { id: id2 } = await p107.order();
  assert.match((await p107.form(`/orders/${id2}/status`, { status: 'cancelled', from_status: 'quote', lost_reason: 'x' })).where, /changed to/);
});

test('finding 15: coil on a purchase order is received only on the purchase order', async () => {
  const col = await p107.one('SELECT color_id FROM colors WHERE active LIMIT 1');
  const g = await p107.one('SELECT gauge_id FROM gauges WHERE gauge = 26');
  const sup = await p107.one("INSERT INTO suppliers (name) VALUES ('P107 sup ' || gen_random_uuid()) RETURNING supplier_id");
  const po = await p107.one("INSERT INTO purchase_orders (supplier_id, status, created_by) VALUES ($1, 'sent', 'test') RETURNING po_id", [sup.supplier_id]);
  const pl = await p107.one(`INSERT INTO purchase_order_lines (po_id, line_no, kind, description, color_id, gauge_id, width_in, qty, uom, unit_cost, est_lf)
    VALUES ($1, 1, 'coil', 'Test coil', $2, $3, 48, 100, 'lf', 1, 100) RETURNING po_line_id`, [po.po_id, col.color_id, g.gauge_id]);
  const inc = await p107.one(`INSERT INTO coil_incoming (color_id, gauge_id, width_in, lf, po_line_id, created_by) VALUES ($1, $2, 48, 100, $3, 'test') RETURNING incoming_id`,
    [col.color_id, g.gauge_id, pl.po_line_id]);
  const r = await p107.form(`/coils/incoming/${inc.incoming_id}/receive`, { coil_tag: 'P107-PO', lf: 100 });
  assert.match(r.where, /Receive it on the purchase order/);
  assert.strictEqual((await p107.one('SELECT status FROM coil_incoming WHERE incoming_id = $1', [inc.incoming_id])).status, 'open');
  assert.match((await p107.form(`/coils/incoming/${inc.incoming_id}/cancel`, { reason: 'x' })).where, /purchase order/);
});

test('finding 16: quarantined coil can\'t be run once rejected; the return is recorded', async () => {
  const c = await p107.coil(200);
  await query("UPDATE coils SET status = 'returned' WHERE coil_id = $1", [c.coil_id]);
  const { id } = await p107.order();
  const item = await p107.one('SELECT order_item_id FROM order_items WHERE order_id = $1', [id]);
  await assert.rejects(query('INSERT INTO production_runs (coil_id, order_item_id, pieces, length_in, lf_used) VALUES ($1, $2, 1, 120, 10)', [c.coil_id, item.order_item_id]));
  const src = require('fs').readFileSync(require.resolve('../src/purchasing'), 'utf8');
  assert.match(src, /return_to_vendor/);
});

test('finding 17: stock runs and shearing get the same coil checks as order runs', async () => {
  const { id } = await p107.order();
  const item = await p107.one('SELECT order_item_id FROM order_items WHERE order_id = $1', [id]);
  const c = await p107.coil(100);
  await query("INSERT INTO coil_reservations (order_id, order_item_id, coil_id, lf, source) VALUES ($1, $2, $3, 90, 'manual')", [id, item.order_item_id, c.coil_id]);
  const col = c.color_id;
  const pid = await productId('TRM-D-STYLE-90');
  let r = await p107.form('/stock', { product_id: pid, color_id: col, qty: 3, ft: 10, coil_id: c.coil_id, lf_used: 30 });
  assert.match(r.where, /reserved for/);
  r = await p107.form('/flat-sheets', { color_id: col, gauge_id: c.gauge_id, qty: 3, width_in: 48, ft: 10, coil_id: c.coil_id, lf_used: 30 });
  assert.match(r.where, /reserved for/);
  assert.strictEqual(Number((await p107.one('SELECT current_lf FROM coils WHERE coil_id = $1', [c.coil_id])).current_lf), 100);
  // Told to cut into it: a production run is recorded for the sheets, with the coil's cost.
  r = await p107.form('/flat-sheets', { color_id: col, gauge_id: c.gauge_id, qty: 3, width_in: 48, ft: 10, coil_id: c.coil_id, lf_used: 30, use_reserved: '1' });
  const run = await p107.one('SELECT * FROM production_runs WHERE coil_id = $1 AND flat_sheet_id IS NOT NULL', [c.coil_id]);
  assert.ok(run, r.where);
  assert.strictEqual(Number(run.unit_cost), 1.25);
  assert.strictEqual(Number((await p107.one('SELECT current_lf FROM coils WHERE coil_id = $1', [c.coil_id])).current_lf), 70);
  // Quarantined coil: refused for stock too.
  const q = await p107.coil(100, { status: 'quarantine' });
  assert.match((await p107.form('/stock', { product_id: pid, color_id: col, qty: 1, ft: 10, coil_id: q.coil_id, lf_used: 10 })).where, /quarantine/);
});

test('finding 18: the same spec list for the status box, portal, change orders and work orders', async () => {
  const Specs = require('../src/specs');
  const { id } = await p107.order({ status: 'quote', items: [{ product_id: await productId('PNL-SL-26'), pieces: 2, length_in: 120, width_in: 18, unit_price: 3 }] });
  const miss = await Specs.missing({ query }, { orderId: id });
  assert.ok(miss.length && miss[0].rib);
  assert.match((await p107.form(`/orders/${id}/status`, { status: 'confirmed' })).where, /Pick Flat, Bead rib or Striations/);
  const ws = require('fs').readFileSync(require.resolve('../src/work-orders'), 'utf8');
  assert.match(ws, /require\('\.\/specs'\)/);
});

test('finding 20: a drawing added after the customer OK clears the OK, and the history says so', async () => {
  const { id } = await p107.order();
  const o = await require('../src/routes/orders').loadOrder(id);
  const body = require('../src/refigure').bodyFromOrder(o);
  body.sections[0].items[0].pieces += 1;
  const out = await (await post(`/orders/${id}`, { ...body, change_reason: 'More', edit_version: o.edit_version })).json();
  assert.ok(out.change_order_id, out.error);
  await query("UPDATE change_orders SET customer_ok_by = 'Cust', customer_ok_at = now(), customer_ok_method = 'phone' WHERE change_order_id = $1", [out.change_order_id]);
  const item = await p107.one('SELECT order_item_id FROM order_items WHERE order_id = $1', [id]);
  const res = await fetch(`${base}/orders/${id}/attachments?line=${item.order_item_id}`, { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Filename': 'new.png' }, body: Buffer.from('x') });
  assert.strictEqual(res.status, 200);
  const co = await p107.one('SELECT customer_ok_at FROM change_orders WHERE change_order_id = $1', [out.change_order_id]);
  assert.strictEqual(co.customer_ok_at, null);
  const ev = await p107.one('SELECT detail FROM change_order_events WHERE change_order_id = $1', [out.change_order_id]);
  assert.match(ev.detail, /cleared customer OK from Cust/);
});

test('finding 21: a tab opened before someone else saved can\'t save over it', async () => {
  const { id } = await p107.order({ status: 'quote' });
  const o = await require('../src/routes/orders').loadOrder(id);
  const body = { ...require('../src/refigure').bodyFromOrder(o), edit_version: o.edit_version };
  const first = await (await post(`/orders/${id}`, { ...body, job_name: 'First' })).json();
  assert.ok(first.ok, first.error);
  const second = await (await post(`/orders/${id}`, { ...body, job_name: 'Stale' })).json();
  assert.strictEqual(second.ok, false);
  assert.match(second.error, /changed this order after you opened it/);
  assert.strictEqual((await p107.one('SELECT job_name FROM orders WHERE order_id = $1', [id])).job_name, 'First');
});

test('finding 22: picking 0 starts nothing; nothing is picked on a finished work order', async () => {
  const WO = require('../src/work-orders');
  const { tx } = require('../src/db');
  const pid = (await p107.one("SELECT product_id FROM products WHERE category = 'accessory' AND active AND NOT is_rental LIMIT 1")).product_id;
  const { id } = await p107.order({ items: [{ product_id: pid, pieces: 3, unit_price: 5 }] });
  const wl = await p107.one(`SELECT w.work_order_id, wl.work_order_line_id FROM work_orders w JOIN work_order_lines wl USING (work_order_id) WHERE w.order_id = $1 LIMIT 1`, [id]);
  assert.ok(wl, 'a picking work order exists for an accessory line');
  await tx((db) => WO.pick(db, wl.work_order_id, wl.work_order_line_id, 0, 'test'));
  assert.strictEqual((await p107.one('SELECT status FROM work_orders WHERE work_order_id = $1', [wl.work_order_id])).status, 'planned');
  assert.strictEqual((await p107.one('SELECT status FROM orders WHERE order_id = $1', [id])).status, 'confirmed');
  await query("UPDATE work_orders SET status = 'done' WHERE work_order_id = $1", [wl.work_order_id]);
  await assert.rejects(tx((db) => WO.pick(db, wl.work_order_id, wl.work_order_line_id, 1, 'test')), /nothing can be picked/);
});

test('finding 23: costs need the cost permission, not the price permission', async () => {
  const sales = await signIn('sales', ['prices', 'quotes', 'inventory', 'reports']);
  const sup = await (await fetch(`${base}/supplies`, { headers: { cookie: sales } })).text();
  assert.doesNotMatch(sup, /Cost each|Value on hand/);
  const rep = await (await fetch(`${base}/reports`, { headers: { cookie: sales } })).text();
  assert.doesNotMatch(rep, /Inventory at cost/);
  const admin = await (await fetch(`${base}/supplies`)).text();
  assert.match(admin, /Cost each/);
});

// ---- Phase 10.8: history and the manufacturing lifecycle -------------------------------------
const p108 = {
  async readyOrder(extra = {}) {
    const { id, customer } = await p107.order(extra);
    await addPhotos(id);
    await packAll(id);
    const r = await p107.form(`/orders/${id}/status`, { status: 'ready', tick_all: '1' });
    assert.strictEqual(r.where, `/orders/${id}`, r.where);
    return { id, customer };
  },
};

test('finding 24: taking back a run keeps the original, adds a reversal, and needs a reason; finished orders need a manager', async () => {
  const { reverseRun } = require('../src/production');
  const { tx } = require('../src/db');
  const { id } = await p107.order();
  const item = (await p107.one('SELECT order_item_id FROM order_items WHERE order_id = $1', [id])).order_item_id;
  const coil = await p107.coil(500);
  const run = await p107.one('INSERT INTO production_runs (coil_id, order_item_id, pieces, length_in, lf_used) VALUES ($1, $2, 4, 120, 40) RETURNING production_run_id', [coil.coil_id, item]);
  assert.strictEqual(Number((await p107.one('SELECT current_lf FROM coils WHERE coil_id = $1', [coil.coil_id])).current_lf), 460);
  await assert.rejects(tx((db) => reverseRun(db, run.production_run_id, { who: 'T', reason: ' ' })), /Say why/);
  // Two people take it back at the same moment: one wins, the footage comes back once.
  const both = await Promise.allSettled([1, 2].map(() => tx((db) => reverseRun(db, run.production_run_id, { who: 'T', reason: 'Wrong coil' }))));
  assert.strictEqual(both.filter((x) => x.status === 'fulfilled').length, 1);
  assert.match(both.find((x) => x.status === 'rejected').reason.message, /already taken back/);
  assert.strictEqual(Number((await p107.one('SELECT current_lf FROM coils WHERE coil_id = $1', [coil.coil_id])).current_lf), 500);
  const rev = await p107.one('SELECT * FROM production_run_reversals WHERE production_run_id = $1', [run.production_run_id]);
  assert.strictEqual(rev.reason, 'Wrong coil');
  assert.strictEqual(Number(rev.original.lf_used), 40);
  const txns = (await query('SELECT txn_type::text AS t, lf_delta FROM coil_transactions WHERE reversed_run_id = $1 ORDER BY coil_txn_id', [run.production_run_id])).rows;
  assert.deepStrictEqual(txns.map((t) => [t.t, Number(t.lf_delta)]), [['production', -40], ['run_reversal', 40]], 'the original use is still there');
  await assert.rejects(query('UPDATE production_run_reversals SET reason = $2 WHERE production_run_id = $1', [run.production_run_id, 'x']));
  // On a completed order only an Admin or Manager can take it back.
  const run2 = await p107.one('INSERT INTO production_runs (coil_id, order_item_id, pieces, length_in, lf_used) VALUES ($1, $2, 4, 120, 40) RETURNING production_run_id', [coil.coil_id, item]);
  await query("UPDATE orders SET status = 'completed', completed_at = now() WHERE order_id = $1", [id]);
  await assert.rejects(tx((db) => reverseRun(db, run2.production_run_id, { who: 'T', reason: 'x' })), /Only an Admin or Manager/);
  const prod = await signIn('production');
  const r = await p107.form(`/runs/${run2.production_run_id}/undo`, { reason: 'Bad cut', back: `/orders/${id}` }, prod);
  assert.match(r.where, /Only an Admin or Manager/);
  const r2 = await p107.form(`/runs/${run2.production_run_id}/undo`, { reason: 'Bad cut', back: `/orders/${id}` });
  assert.doesNotMatch(r2.where, /error/);
  assert.strictEqual((await p107.one('SELECT authorized_by FROM production_run_reversals WHERE production_run_id = $1', [run2.production_run_id])).authorized_by !== null, true);
});

test('finding 25 + decision 2: shipped bundles stay; only an Admin or Manager corrects a finished order', async () => {
  const { id } = await p108.readyOrder();
  const X = require('../src/dispatch');
  const { tx } = require('../src/db');
  await tx((db) => X.recordHandoff(db, id, 'pickup', 'Joe', null, 'T'));
  const b = await p107.one('SELECT sb.bundle_id FROM shipment_bundles sb JOIN shipments s USING (shipment_id) WHERE s.order_id = $1 LIMIT 1', [id]);
  await assert.rejects(query('DELETE FROM order_bundles WHERE bundle_id = $1', [b.bundle_id]), /foreign key|violates/);
  await query("UPDATE orders SET status = 'completed', completed_at = now() WHERE order_id = $1", [id]);
  const withStatus = await signIn('production', ['drawings', 'production', 'status']);
  assert.match((await p107.form(`/orders/${id}/correct`, { reason: 'Wrong length' }, withStatus)).where, /Only an Admin or Manager/);
  assert.strictEqual((await p107.one('SELECT correcting FROM orders WHERE order_id = $1', [id])).correcting, false);
  assert.match((await p107.form(`/orders/${id}/correct`, { reason: 'Wrong length' })).where, /\/edit$/);
});

test('finding 27: opening an order changes nothing; one-time jobs run once', async () => {
  const { id } = await p107.order();
  const snap = async () => (await query(`SELECT
      (SELECT count(*) FROM work_orders WHERE order_id = $1) AS wo, (SELECT count(*) FROM work_order_events e JOIN work_orders w USING (work_order_id) WHERE w.order_id = $1) AS woe,
      (SELECT count(*) FROM coil_reservation_events) AS re, (SELECT count(*) FROM order_revisions WHERE order_id = $1) AS rev,
      (SELECT updated_at FROM orders WHERE order_id = $1) AS upd, (SELECT count(*) FROM exception_seen) AS seen`, [id])).rows[0];
  const before = await snap();
  assert.strictEqual((await fetch(`${base}/orders/${id}`)).status, 200);
  await fetch(`${base}/exec/exceptions`);
  await fetch(`${base}/schedule`);
  assert.deepStrictEqual(await snap(), before);
  const M = require('../src/maintenance');
  await query("DELETE FROM maintenance_jobs WHERE name = 'backfill-bundles'");
  await M.run('backfill-bundles');
  await M.run('backfill-bundles');
  const j = await p107.one("SELECT runs, finished_at FROM maintenance_jobs WHERE name = 'backfill-bundles'");
  assert.strictEqual(j.runs, 1);
  assert.ok(j.finished_at);
});

test('finding 28 + decisions 7-10: one work order lifecycle; Ready means packed; Completed records the hand-over; cancel closes the rest', async () => {
  const WO = require('../src/work-orders');
  const { tx } = require('../src/db');
  // Filled from stock: needs a reason, closes as done that way, and Ready can follow.
  const { id } = await p107.order();
  const w = await p107.one("SELECT work_order_id FROM work_orders WHERE order_id = $1 AND status = 'planned'", [id]);
  await assert.rejects(tx((db) => WO.fromStock(db, w.work_order_id, 'T', '')), /what stock/);
  const sales = await signIn('sales');
  assert.match((await p107.form(`/work-orders/${w.work_order_id}/from-stock`, { reason: 'rack 3' }, sales)).where, /Only an Admin or Manager/);
  assert.strictEqual((await p107.form(`/work-orders/${w.work_order_id}/from-stock`, { reason: '4 pieces from rack 3' })).where, `/work-orders/${w.work_order_id}`);
  const done = await p107.one('SELECT status, resolution, resolution_reason, resolved_by FROM work_orders WHERE work_order_id = $1', [w.work_order_id]);
  assert.deepStrictEqual([done.status, done.resolution, done.resolution_reason], ['done', 'from_stock', '4 pieces from rack 3']);
  await addPhotos(id);
  // Ready needs Pack & check.
  assert.match((await p107.form(`/orders/${id}/status`, { status: 'ready', tick_all: '1' })).where, /checked in Pack/);
  await packAll(id);
  assert.strictEqual((await p107.form(`/orders/${id}/status`, { status: 'ready', tick_all: '1' })).where, `/orders/${id}`);
  // Completed on the order page records a picked-up shipment with every bundle.
  assert.strictEqual((await p107.form(`/orders/${id}/status`, { status: 'completed' })).where, `/orders/${id}`);
  const s = await p107.one("SELECT status, (SELECT count(*)::int FROM shipment_bundles sb WHERE sb.shipment_id = s.shipment_id) AS n FROM shipments s WHERE order_id = $1", [id]);
  assert.strictEqual(s.status, 'picked_up');
  assert.strictEqual(s.n, (await p107.one('SELECT count(*)::int AS n FROM order_bundles b JOIN order_items oi USING (order_item_id) WHERE oi.order_id = $1', [id])).n);

  // Waived work orders say so; a work order left with no lines is superseded, not deleted.
  const { id: o2 } = await p107.order({ items: [{ product_id: await productId('TRM-D-STYLE-90'), pieces: 2, length_in: 120, unit_price: 10 }] });
  const w2 = await p107.one("SELECT work_order_id FROM work_orders WHERE order_id = $1", [o2]);
  await p107.form(`/work-orders/${w2.work_order_id}/cancel`, { reason: 'Customer had some' });
  assert.strictEqual((await p107.one('SELECT resolution FROM work_orders WHERE work_order_id = $1', [w2.work_order_id])).resolution, 'waived');
  // A line comes off the order: its picking work order has nothing left and is superseded.
  const acc = (await p107.one("SELECT product_id FROM products WHERE category = 'accessory' AND active AND NOT is_rental LIMIT 1")).product_id;
  const { id: o4 } = await p107.order({ items: [{ product_id: await productId('TRM-D-STYLE-90'), pieces: 2, length_in: 120, unit_price: 10 }, { product_id: acc, pieces: 3, unit_price: 5 }] });
  const pick = await p107.one("SELECT w.work_order_id, wl.order_item_id FROM work_orders w JOIN work_centers c USING (work_center_id) JOIN work_order_lines wl USING (work_order_id) WHERE w.order_id = $1 AND c.code = 'PICK'", [o4]);
  await query('DELETE FROM work_order_lines WHERE order_item_id = $1', [pick.order_item_id]);
  await query('DELETE FROM order_items WHERE order_item_id = $1', [pick.order_item_id]);
  await tx((db) => WO.sync(db, o4, 'T'));
  const sup = await p107.one('SELECT status, resolution FROM work_orders WHERE work_order_id = $1', [pick.work_order_id]);
  assert.deepStrictEqual([sup.status, sup.resolution], ['cancelled', 'superseded']);

  // Cancel: open shipments are called off, open work orders close as order_cancelled, reservations go.
  const { id: o3 } = await p107.order();
  await packAll(o3);
  const X = require('../src/dispatch');
  const sh = Number((await p107.form(`/orders/${o3}/shipments`, { kind: 'pickup' })).where.match(/\/shipments\/(\d+)/)[1]);
  assert.strictEqual((await p107.form(`/orders/${o3}/status`, { status: 'cancelled' })).where, `/orders/${o3}`);
  assert.strictEqual((await p107.one('SELECT status FROM shipments WHERE shipment_id = $1', [sh])).status, 'cancelled');
  const w3 = await p107.one('SELECT status, resolution FROM work_orders WHERE order_id = $1', [o3]);
  assert.deepStrictEqual([w3.status, w3.resolution], ['cancelled', 'order_cancelled']);
  assert.strictEqual((await p107.one("SELECT count(*)::int AS n FROM coil_reservations r JOIN order_items oi USING (order_item_id) WHERE oi.order_id = $1 AND r.status = 'active'", [o3])).n, 0);
  assert.ok(X);
});

test('decision 14: two people finishing the same shipment at once hand it over once', async () => {
  const X = require('../src/dispatch');
  const { tx } = require('../src/db');
  const { id } = await p108.readyOrder();
  const sh = Number((await p107.form(`/orders/${id}/shipments`, { kind: 'pickup' })).where.match(/\/shipments\/(\d+)/)[1]);
  const qbo = require('../src/qbo');
  const real = qbo.invoiceNeeded;
  const calls = [];
  qbo.invoiceNeeded = async (db, orderId) => { calls.push(orderId); };
  try {
    const both = await Promise.allSettled([1, 2].map(() => tx((db) => X.complete(db, sh, { recipientName: 'Joe', allBundles: true, who: 'T', hasPhoto: true }))));
    assert.strictEqual(both.filter((x) => x.status === 'fulfilled').length, 1, JSON.stringify(both.map((x) => x.reason && x.reason.message)));
    assert.match(both.find((x) => x.status === 'rejected').reason.message, /Already/);
  } finally { qbo.invoiceNeeded = real; }
  assert.strictEqual(calls.length, 1, 'one invoice');
  assert.strictEqual((await p107.one('SELECT status FROM orders WHERE order_id = $1', [id])).status, 'completed');
  assert.strictEqual((await p107.one("SELECT count(*)::int AS n FROM shipment_bundles sb WHERE sb.shipment_id = $1 AND done_at IS NOT NULL", [sh])).n,
    (await p107.one('SELECT count(*)::int AS n FROM order_bundles b JOIN order_items oi USING (order_item_id) WHERE oi.order_id = $1', [id])).n);
});

test('finding 29: two report requests at once keep their own filters', async () => {
  const pages = await Promise.all(['2026-01', '2026-02', '2026-03', '2026-04'].map((m) => fetch(`${base}/exec/sales?from=${m}-01&to=${m}-28`).then((r) => r.text())));
  pages.forEach((p, i) => {
    const links = [...p.matchAll(/href="\?([^"]*csv=[^"]*)"/g)].map((x) => x[1].replace(/&amp;/g, '&'));
    assert.ok(links.length, 'has a spreadsheet link');
    for (const l of links) assert.match(l, new RegExp(`from=2026-0${i + 1}-01`), l);
  });
});

test('historical data review is read-only and lists what needs a decision', async () => {
  const { id } = await p107.order();
  await query("INSERT INTO order_deposits (order_id, amount, method, note, entered_by, received_on) VALUES ($1, 50, 'carried_over', 'old box', 'T', current_date)", [id]);
  await query("UPDATE orders SET status = 'completed', completed_at = now() WHERE order_id = $1", [id]);
  const before = (await p107.one('SELECT count(*)::int AS n FROM work_orders')).n;
  const page = await (await fetch(`${base}/admin/data-review`)).text();
  assert.match(page, /Deposits entered without how or when they were paid/);
  assert.match(page, /work orders still open/);
  assert.doesNotMatch(page, /Couldn't run/);
  const csv = await (await fetch(`${base}/admin/data-review?csv=1`)).text();
  assert.match(csv, new RegExp((await p107.one('SELECT order_number FROM orders WHERE order_id = $1', [id])).order_number));
  assert.strictEqual((await p107.one('SELECT count(*)::int AS n FROM work_orders')).n, before);
  assert.strictEqual((await p107.one("SELECT status FROM work_orders WHERE order_id = $1 LIMIT 1", [id])).status, 'planned', 'nothing closed by the review');
  const sales = await signIn('sales');
  assert.strictEqual((await fetch(`${base}/admin/data-review`, { headers: { cookie: sales }, redirect: 'manual' })).status !== 200, true);
});
