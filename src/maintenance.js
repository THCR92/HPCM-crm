// One-time data jobs (finding 27, Tyler 2026-12-23): each runs until it finishes once, is recorded
// in maintenance_jobs, and never runs again on that database (a restored copy keeps the record).
// They used to run at every start and some ran again when a page was opened.
// Admin > Outside services lists them.
const { query } = require('./db');
const { once } = require('./single');

const JOBS = {
  'backfill-revisions': { label: 'Rev 1 for orders from before revisions', run: () => require('./revisions').backfillAll() },
  'backfill-reservations': { label: 'Coil reservations for orders from before reservations', run: () => require('./reservations').backfillAll() },
  'backfill-work-orders': { label: 'Work orders for orders from before work orders', run: () => require('./work-orders').backfillAll() },
  'backfill-bundles': { label: 'Bundles for open orders (no longer made when a page opens)', run: () => require('./work-orders').backfillBundles() },
};

async function run(name) {
  const job = JOBS[name];
  if (!job) throw new Error(`No maintenance job ${name}`);
  return once(`maintenance:${name}`, async () => {
    const { rows: [done] } = await query('SELECT finished_at FROM maintenance_jobs WHERE name = $1', [name]);
    if (done && done.finished_at) return { already: true };
    await query(`INSERT INTO maintenance_jobs (name, started_at, runs) VALUES ($1, now(), 1)
      ON CONFLICT (name) DO UPDATE SET started_at = now(), runs = maintenance_jobs.runs + 1, error = NULL`, [name]);
    try {
      const result = await job.run();
      await query('UPDATE maintenance_jobs SET finished_at = now(), result = $2 WHERE name = $1', [name, String(result ?? '')]);
      return { result };
    } catch (err) {
      await query('UPDATE maintenance_jobs SET error = $2 WHERE name = $1', [name, err.message]);
      throw err;
    }
  });
}

async function runAll() {
  for (const name of Object.keys(JOBS)) {
    try { await run(name); } catch (err) { console.error(`Maintenance ${name}:`, err.message); }
  }
}

async function status() {
  const { rows } = await query('SELECT * FROM maintenance_jobs');
  const by = new Map(rows.map((r) => [r.name, r]));
  return Object.entries(JOBS).map(([name, j]) => ({ name, label: j.label, ...(by.get(name) || {}) }));
}

module.exports = { JOBS, run, runAll, status };
