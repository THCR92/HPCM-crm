// Brings the database up to date. Safe to run on every start.
//   npm run db:setup     schema + full price list on an empty database, then updates
//   npm run db:sample    the same, plus one sample customer and order
// Updates are the files in db/migrations, run once each, in name order.
const fs = require('fs');
const path = require('path');
const { pool } = require('../src/db');

const dbDir = path.join(__dirname, '..', 'db');
const sql = (file) => fs.readFileSync(path.join(dbDir, file), 'utf8');

async function migrate(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const { rows } = await client.query('SELECT name FROM schema_migrations');
  const done = new Set(rows.map((r) => r.name));
  const files = fs.readdirSync(path.join(dbDir, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files.filter((f) => !done.has(f))) {
    console.log(`Applying db/migrations/${file} ...`);
    await client.query('BEGIN');
    try {
      await client.query(sql(`migrations/${file}`));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw new Error(`${file}: ${err.message}`);
    }
  }
}

(async () => {
  const client = await pool.connect();
  try {
    // One server at a time (Phase 10.6): during a deploy two copies of the app can start
    // together; the second waits here until the first has finished, then finds nothing to do.
    await client.query("SELECT pg_advisory_lock(hashtext('hpcm-migrations'))");
    const { rows } = await client.query(
      "SELECT 1 FROM information_schema.schemata WHERE schema_name = 'hpcm'");
    if (!rows.length) {
      // The first install is all or nothing, so a failure halfway can't leave a half-made schema.
      await client.query('BEGIN');
      try {
        for (const file of ['schema.sql', 'price_list.sql']) {
          console.log(`Running db/${file} ...`);
          // These files carry their own BEGIN/COMMIT; here they run inside the one transaction.
          await client.query(sql(file).replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, ''));
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`First install failed and was undone: ${err.message}`);
      }
    }
    await migrate(client);
    if (!rows.length && process.argv.includes('--sample')) {
      console.log('Running db/sample_data.sql ...');
      await client.query(sql('sample_data.sql'));
    }
    console.log('Database is up to date.');
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('hpcm-migrations'))").catch(() => {});
    client.release();
    await pool.end();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
