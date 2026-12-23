// Phase 10.6: the tests refuse any database that wasn't made and marked for this test run,
// and nothing reaches the real QuickBooks, email or map services.
const guard = require('./guard');
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const path = require('path');
const { query } = require('../src/db');

const root = path.join(__dirname, '..');
const tryLoad = (env) => spawnSync(process.execPath, ['-e', "require('./test/guard')"], { cwd: root, env, encoding: 'utf8' });

test('test guard: refuses to start without a test database made by npm test', () => {
  const env = { PATH: process.env.PATH, DATABASE_URL: 'postgres://hpcm:hpcm@localhost:5432/hpcm' };
  const r = tryLoad(env);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /npm test/);
  const r2 = tryLoad({ ...env, TEST_DATABASE_URL: env.DATABASE_URL, HPCM_TEST_TOKEN: 'x', RENDER: 'true' });
  assert.notStrictEqual(r2.status, 0);
  assert.match(r2.stderr, /production host/);
});

test('test guard: a database is only accepted with this run\'s authorization, no live QuickBooks and no real owner', async () => {
  await guard.verify(query); // the real test database passes
  const fake = (over) => async (sql) => {
    if (/hpcm_test_authorization/.test(sql)) return { rows: [over.auth === undefined ? { db_name: 'a', cur: 'a', token: process.env.HPCM_TEST_TOKEN } : over.auth].filter(Boolean) };
    if (/qbo_connection/.test(sql)) return { rows: [{ n: over.qbo || 0 }] };
    if (/outbound_instance/.test(sql)) return { rows: over.owner ? [{ value: over.owner }] : [] };
    return { rows: [] };
  };
  await assert.doesNotReject(guard.verify(fake({})));
  await assert.rejects(guard.verify(fake({ auth: null })), /not authorized/);
  await assert.rejects(guard.verify(fake({ auth: { db_name: 'a', cur: 'b', token: process.env.HPCM_TEST_TOKEN } })), /not authorized/);
  await assert.rejects(guard.verify(fake({ auth: { db_name: 'a', cur: 'a', token: 'old-run' } })), /not authorized/);
  await assert.rejects(guard.verify(fake({ qbo: 1 })), /live QuickBooks/);
  await assert.rejects(guard.verify(fake({ owner: 'live' })), /belongs to "live"/);
  // A database whose name says "test" is not enough on its own.
  await assert.rejects(guard.verify(fake({ auth: null })), /not authorized/);
});

test('test guard: the real outside services are replaced with refusals', async () => {
  assert.throws(() => require('../src/qbo').io.fetch('https://quickbooks.api.intuit.com'), /real QuickBooks/);
  assert.throws(() => require('../src/mail').io.send({}), /real email/);
  assert.throws(() => require('../src/delivery').io.getJson('https://x'), /real map/);
});

test.after(async () => { await require('../src/db').pool.end(); });
