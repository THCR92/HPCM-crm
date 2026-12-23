// Loaded first by every test file (Phase 10.6). Tests only run on a database that
// scripts/test-db.js created for this run and marked as authorized; never DATABASE_URL.
// Nothing real can be contacted: QuickBooks, email and map calls throw unless a test
// puts its own fake in place.
if (process.env.RENDER || process.env.NODE_ENV === 'production') throw new Error('Refusing to run tests on a production host.');
if (!process.env.TEST_DATABASE_URL || !process.env.HPCM_TEST_TOKEN) {
  throw new Error('Run the tests with "npm test": they need a fresh test database (TEST_DATABASE_URL and HPCM_TEST_TOKEN are set by scripts/test-db.js).');
}
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
// The fakes below stand in for the outside services, so the switches are on for this process only.
process.env.HPCM_OUTBOUND = 'quickbooks,email,maps';
process.env.HPCM_INSTANCE = 'automated-tests';

const refuse = (what) => () => { throw new Error(`A test tried to reach the real ${what}.`); };
require('../src/mail').io.send = refuse('email server');
require('../src/mail').io.sendRelay = refuse('email relay');
require('../src/qbo').io.fetch = refuse('QuickBooks');
require('../src/delivery').io.getJson = refuse('map services');

// Positive check against the database itself: it carries this run's authorization row,
// has no live QuickBooks connection, and belongs to no real deployment.
async function verify(query) {
  const { rows: [a] } = await query('SELECT db_name, token, current_database() AS cur FROM public.hpcm_test_authorization LIMIT 1')
    .catch(() => ({ rows: [] }));
  if (!a || a.db_name !== a.cur || a.token !== process.env.HPCM_TEST_TOKEN) throw new Error('This database is not authorized for tests.');
  const { rows: [q] } = await query("SELECT count(*)::int AS n FROM qbo_connection WHERE environment = 'production'");
  if (q.n) throw new Error('This database has a live QuickBooks connection: not a test database.');
  const { rows: [o] } = await query("SELECT value FROM app_settings WHERE key = 'outbound_instance'");
  if (o && o.value && o.value !== 'automated-tests') throw new Error(`This database belongs to "${o.value}": not a test database.`);
}
module.exports = { verify };
