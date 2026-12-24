// Read-only historical data review (Phase 10.8). Prints each check and its rows as CSV.
//   DATABASE_URL=... node scripts/data-review.js > review.csv
// Runs in a READ ONLY transaction: it cannot change anything. The same list is on Admin > Data review.
const { Pool } = require('pg');
const { run } = require('../src/data-review');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, options: '-c search_path=hpcm,public -c timezone=America/Denver' });
const cell = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
run(pool).then((checks) => {
  console.log(['check', 'management review', 'record', 'original', 'proposed', 'reason', 'impact', 'unit'].join(','));
  for (const c of checks) {
    if (c.error) console.error(`${c.key}: could not run: ${c.error}`);
    for (const r of c.rows) console.log([c.title, c.review ? 'yes' : 'no', r.record, r.original, r.proposed, r.reason, r.impact, r.unit].map(cell).join(','));
  }
  for (const c of checks) console.error(`${c.key}: ${c.rows.length}${c.error ? ' (error)' : ''}`);
}).finally(() => pool.end());
