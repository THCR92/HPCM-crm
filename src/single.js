// Background work that must run on only one server at a time (Phase 10.6).
// During a deploy, or if a second copy of the app ever points at the same database,
// each copy has its own timers. Each job takes a Postgres advisory lock named after it;
// a copy that can't get the lock skips that round instead of doing the work twice.
const { pool } = require('./db');

async function once(name, fn) {
  const client = await pool.connect();
  let got = false;
  try {
    const { rows: [r] } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [`hpcm-job:${name}`]);
    got = r.ok;
    if (!got) return { skipped: true };
    return { result: await fn() };
  } finally {
    if (got) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`hpcm-job:${name}`]).catch(() => {});
    client.release();
  }
}

module.exports = { once };
