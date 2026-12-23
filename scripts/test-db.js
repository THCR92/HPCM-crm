// Runs the automated tests on a brand-new database made for this run, then drops it
// (Phase 10.6, Tyler 2026-12-23). The tests never use DATABASE_URL: they only run against
// a database this script created and marked as authorized for testing.
//
//   npm test                        make a database, set it up, run every test, drop it
//   KEEP_TEST_DB=1 npm test         keep the database afterwards (its name is printed)
//   TEST_ADMIN_DATABASE_URL=...     a Postgres login allowed to CREATE DATABASE
//                                   (default postgres://hpcm:hpcm@localhost:5432/postgres)
//   npm test -- --test-name-pattern="dispatch"   pass options through to node --test
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const { Client } = require('pg');

if (process.env.RENDER || process.env.NODE_ENV === 'production') {
  console.error('Refusing to run tests on a production host (RENDER or NODE_ENV=production is set).');
  process.exit(2);
}
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL || 'postgres://hpcm:hpcm@localhost:5432/postgres';
const name = `hpcm_autotest_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
const u = new URL(adminUrl);
u.pathname = `/${name}`;
const testUrl = u.toString();
const token = crypto.randomBytes(24).toString('hex');
const root = path.join(__dirname, '..');

async function admin(sql) {
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

(async () => {
  await admin(`CREATE DATABASE ${name}`);
  console.log(`Test database ${name} created.`);
  let code = 1;
  try {
    const env = { ...process.env, DATABASE_URL: testUrl };
    const setup = spawnSync(process.execPath, ['scripts/setup-db.js'], { cwd: root, env, stdio: 'inherit' });
    if (setup.status !== 0) throw new Error('Setting up the test database failed.');
    const c = new Client({ connectionString: testUrl });
    await c.connect();
    await c.query(`CREATE TABLE public.hpcm_test_authorization (db_name text NOT NULL, token text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO public.hpcm_test_authorization (db_name, token) VALUES (current_database(), '${token}')`);
    await c.end();
    const testEnv = { ...process.env, TEST_DATABASE_URL: testUrl, HPCM_TEST_TOKEN: token };
    delete testEnv.DATABASE_URL;
    const files = require('fs').readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.js')).map((f) => `test/${f}`);
    const run = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...process.argv.slice(2), ...files], { cwd: root, env: testEnv, stdio: 'inherit' });
    code = run.status === null ? 1 : run.status;
  } catch (err) {
    console.error(err.message);
  } finally {
    if (process.env.KEEP_TEST_DB === '1') console.log(`Kept test database ${name}.`);
    else await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).then(() => console.log(`Test database ${name} dropped.`)).catch((e) => console.error('Drop failed:', e.message));
  }
  process.exit(code);
})().catch((err) => { console.error(err.message); process.exit(1); });
