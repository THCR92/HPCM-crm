// Outside-service switches (Phase 10.6, Tyler 2026-12-23). Nothing leaves the CRM for
// QuickBooks, email or the map services unless THIS server is told it may:
//
//   HPCM_OUTBOUND   comma list of what this server may contact: quickbooks, email, maps.
//                   Unset or empty = nothing. (The live site sets all three; the test site maps only.)
//   HPCM_INSTANCE   this deployment's name, e.g. "live" or "test".
//
// The database remembers which deployment it belongs to (app_settings outbound_instance,
// written the first time a server with HPCM_INSTANCE starts on an empty claim). A copied or
// restored database started by another deployment (a different HPCM_INSTANCE) can't send to
// QuickBooks or email anyone, even if that deployment has the keys: an Admin must say so on
// Admin > Outside services ("This database belongs to this site now").
//
// Maps (free public geocoder and road-distance services) only send job addresses, so they
// follow HPCM_OUTBOUND but not the database claim.
const CHANNELS = ['quickbooks', 'email', 'maps'];
const CLAIM_KEY = 'outbound_instance';
const CLAIMED_CHANNELS = new Set(['quickbooks', 'email']);

const envList = () => String(process.env.HPCM_OUTBOUND || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
const instance = () => String(process.env.HPCM_INSTANCE || '').trim();
const enabledHere = (channel) => envList().includes(channel) || envList().includes('all');

let cache = null; // { at, claim }
const TTL = 60 * 1000;
async function claim(db) {
  if (cache && Date.now() - cache.at < TTL) return cache.claim;
  const q = db || require('./db');
  const { rows: [r] } = await q.query('SELECT value FROM app_settings WHERE key = $1', [CLAIM_KEY]).catch(() => ({ rows: [] }));
  let value = r ? r.value : null;
  // First start of a named deployment on a database nobody has claimed: it's ours.
  if ((value === null || value === '') && instance()) {
    await q.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE app_settings.value IS NULL OR app_settings.value = ''`, [CLAIM_KEY, instance()]).catch(() => {});
    const again = await q.query('SELECT value FROM app_settings WHERE key = $1', [CLAIM_KEY]).catch(() => ({ rows: [] }));
    value = again.rows[0] ? again.rows[0].value : null;
  }
  cache = { at: Date.now(), claim: value || null };
  return cache.claim;
}
const forget = () => { cache = null; };

// Why a channel is off, or null when it's on.
async function blocked(channel, db) {
  if (!CHANNELS.includes(channel)) return `Unknown outside service ${channel}.`;
  if (!enabledHere(channel)) return `Sending to ${label(channel)} is turned off on this server (HPCM_OUTBOUND doesn't include ${channel}).`;
  if (CLAIMED_CHANNELS.has(channel)) {
    if (!instance()) return `Sending to ${label(channel)} is off: this server has no HPCM_INSTANCE name.`;
    const c = await claim(db);
    if (c !== instance()) return `Sending to ${label(channel)} is off: this database belongs to "${c}", and this server is "${instance()}" (a copied or restored database). An Admin can claim it on Admin > Outside services.`;
  }
  return null;
}
const allowed = async (channel, db) => !(await blocked(channel, db));
const label = (c) => ({ quickbooks: 'QuickBooks', email: 'email', maps: 'the map services' }[c] || c);

// Admin: this database belongs to this deployment from now on.
async function takeOver(db, who) {
  if (!instance()) throw new Error('This server has no HPCM_INSTANCE name, so it can\'t claim the database.');
  await db.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [CLAIM_KEY, instance()]);
  await db.query(`INSERT INTO app_settings (key, value) VALUES ('outbound_claimed_by', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [`${who} at ${new Date().toISOString()}`]);
  forget();
}
async function status(db) {
  const out = [];
  for (const c of CHANNELS) out.push({ channel: c, label: label(c), enabled_here: enabledHere(c), blocked: await blocked(c, db) });
  return { instance: instance() || null, claim: await claim(db), channels: out };
}

module.exports = { CHANNELS, allowed, blocked, status, takeOver, forget, instance };
