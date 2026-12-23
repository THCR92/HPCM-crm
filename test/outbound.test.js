// Phase 10.6: outside-service switches, the database owner claim, one QuickBooks
// sign-in refresh at a time, one migration run at a time, one background job at a time.
require('./guard');
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const path = require('path');
const { query } = require('../src/db');
const Outbound = require('../src/outbound');
const qbo = require('../src/qbo');
const mail = require('../src/mail');

const setEnv = (outbound, instance) => {
  if (outbound === undefined) delete process.env.HPCM_OUTBOUND; else process.env.HPCM_OUTBOUND = outbound;
  if (instance === undefined) delete process.env.HPCM_INSTANCE; else process.env.HPCM_INSTANCE = instance;
  Outbound.forget();
};
const setOwner = async (v) => {
  await query("DELETE FROM app_settings WHERE key = 'outbound_instance'");
  if (v) await query("INSERT INTO app_settings (key, value) VALUES ('outbound_instance', $1)", [v]);
  Outbound.forget();
};

test.after(async () => {
  setEnv('quickbooks,email,maps', 'automated-tests');
  await setOwner(null);
  await require('../src/db').pool.end();
});

test('outside services: off unless this server is told, and a copied database stays quiet', async () => {
  setEnv(undefined, undefined);
  await setOwner(null);
  assert.match(await Outbound.blocked('quickbooks'), /turned off on this server/);
  assert.match(await Outbound.blocked('email'), /turned off/);
  assert.match(await Outbound.blocked('maps'), /turned off/);

  setEnv('quickbooks,email,maps', undefined);
  assert.match(await Outbound.blocked('quickbooks'), /no HPCM_INSTANCE/);
  assert.strictEqual(await Outbound.blocked('maps'), null, 'maps need only the switch');

  // First named server on an unclaimed database claims it.
  setEnv('quickbooks,email', 'live');
  assert.strictEqual(await Outbound.blocked('quickbooks'), null);
  assert.strictEqual((await query("SELECT value FROM app_settings WHERE key = 'outbound_instance'")).rows[0].value, 'live');
  assert.match(await Outbound.blocked('maps'), /turned off/);

  // The same database restored under another deployment (the test site, a restore check):
  // QuickBooks and email stay off even when that server has them switched on.
  setEnv('all', 'restore-check');
  assert.match(await Outbound.blocked('quickbooks'), /belongs to "live"/);
  assert.match(await Outbound.blocked('email'), /belongs to "live"/);
  assert.strictEqual(await qbo.connected(), false);
  await assert.rejects(qbo.accessToken({ access_expires_at: new Date(0) }), /belongs to "live"/);

  // Email that is held back is written to the sent log as not sent, with the reason.
  process.env.SMTP_USER = 'x@example.com'; process.env.SMTP_PASS = 'y';
  let sent = 0;
  const realSend = mail.io.send;
  mail.io.send = async () => { sent++; };
  try {
    const ok = await mail.send({ to: 'customer@example.com', subject: 'Outbound check', text: 'x', kind: 'outbound_test' });
    assert.strictEqual(ok, false);
    assert.strictEqual(sent, 0);
    const { rows: [l] } = await query("SELECT ok, error FROM email_log WHERE kind = 'outbound_test' ORDER BY 1 DESC LIMIT 1");
    assert.strictEqual(l.ok, false);
    assert.match(l.error, /belongs to "live"/);
  } finally {
    mail.io.send = realSend; delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
  }

  // An Admin takes the database over (after a real restore of the live database).
  await Outbound.takeOver({ query }, 'Test Admin');
  assert.strictEqual(await Outbound.blocked('quickbooks'), null);
  const s = await Outbound.status({ query });
  assert.strictEqual(s.claim, 'restore-check');
});

test('QuickBooks sign-in: two refreshes at once spend the refresh token only once', async () => {
  setEnv('quickbooks', 'automated-tests');
  await setOwner('automated-tests');
  Object.assign(process.env, { QBO_CLIENT_ID: 'test-id', QBO_CLIENT_SECRET: 'test-secret' });
  await query('DELETE FROM qbo_connection');
  await query(`INSERT INTO qbo_connection (id, environment, realm_id, access_token, access_expires_at, refresh_token)
    VALUES (1, 'sandbox', '1', $1, now() - interval '1 hour', $2)`, [qbo.seal('old-access'), qbo.seal('refresh-1')]);
  let calls = 0;
  const real = qbo.io.fetch;
  qbo.io.fetch = async (url, opts) => {
    calls++;
    assert.match(String(opts.body), /refresh_token=refresh-1/);
    await new Promise((r) => setTimeout(r, 150));
    return { ok: true, status: 200, json: async () => ({ access_token: 'new-access', expires_in: 3600, refresh_token: 'refresh-2', x_refresh_token_expires_in: 8640000 }) };
  };
  try {
    const { rows: [conn] } = await query('SELECT * FROM qbo_connection WHERE id = 1');
    const got = await Promise.all([1, 2, 3].map(() => qbo.accessToken(conn)));
    assert.deepStrictEqual(got, ['new-access', 'new-access', 'new-access']);
    assert.strictEqual(calls, 1, 'one refresh, the others used its token');
  } finally {
    qbo.io.fetch = real;
    await query('DELETE FROM qbo_connection');
    delete process.env.QBO_CLIENT_ID; delete process.env.QBO_CLIENT_SECRET;
  }
});

test('background jobs: the same job never runs twice at once', async () => {
  const { once } = require('../src/single');
  let running = 0; let most = 0; let ran = 0;
  const job = () => once('test-job', async () => { running++; ran++; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 100)); running--; });
  const r = await Promise.all([job(), job(), job()]);
  assert.strictEqual(most, 1);
  assert.strictEqual(ran, 1);
  assert.strictEqual(r.filter((x) => x.skipped).length, 2);
  await job();
  assert.strictEqual(ran, 2, 'runs again once the first has finished');
});

test('migrations: two servers starting together both finish cleanly', async () => {
  const root = path.join(__dirname, '..');
  const runOne = () => new Promise((resolve) => {
    let out = '';
    const p = spawn(process.execPath, ['scripts/setup-db.js'], { cwd: root, env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL } });
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
  });
  const before = (await query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
  const [a, b] = await Promise.all([runOne(), runOne()]);
  assert.strictEqual(a.code, 0, a.out);
  assert.strictEqual(b.code, 0, b.out);
  assert.strictEqual((await query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n, before);
});
