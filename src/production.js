// Production runs: cutting pieces from a coil, for an order line or for stock.
// Coils are tracked by linear feet. The database triggers take the footage off
// the coil and add stock when a run is made to stock; this module adds the
// default footage and the undo.

// Coil footage for pieces x length (the coil feeds lengthwise). Trim is slit
// from the coil: when a piece's flat width (girth) is known, as many pieces as
// fit across the coil come out of each length of coil.
// Product categories that are cut from coil.
const RUNNABLE = ['panel', 'custom_trim', 'trim', 'flat_sheet', 'downspout'];

function footage(pieces, lengthIn, { girth, coilWidth } = {}) {
  if (!(pieces > 0 && lengthIn > 0)) return null;
  const across = girth > 0 && coilWidth >= girth ? Math.floor(coilWidth / girth) : 1;
  return Math.round(((Math.ceil(pieces / across) * lengthIn) / 12) * 10) / 10;
}

// A run logged by mistake is reversed, never deleted (finding 24, Tyler 2026-12-23): the run's own
// coil and stock transactions stay as they were; a reversal transaction puts the footage back (and
// takes the pieces back out of stock); the run row as it was, its transactions, who reversed it,
// why and who allowed it are kept in production_run_reversals, which can't be changed. The run row
// itself leaves production_runs so usage, cost and reports no longer count it.
// Runs on completed, invoiced or cancelled orders need an Admin or Manager (authorizedBy).
class ReverseError extends Error {}
async function reverseRun(db, runId, { who, reason, authorizedBy = null }) {
  const why = String(reason || '').trim();
  if (!why) throw new ReverseError('Say why this run is being taken back.');
  const { rows: [run] } = await db.query('SELECT * FROM production_runs WHERE production_run_id = $1 FOR UPDATE', [runId]);
  if (!run) throw new ReverseError('That run was already taken back.');
  if (run.order_item_id) {
    const { rows: [o] } = await db.query(`SELECT o.status::text AS status, o.order_number FROM order_items oi JOIN orders o USING (order_id)
      WHERE oi.order_item_id = $1 FOR UPDATE OF o`, [run.order_item_id]);
    if (o && ['completed', 'invoiced', 'cancelled'].includes(o.status) && !authorizedBy) {
      throw new ReverseError(`${o.order_number} is ${o.status}. Only an Admin or Manager can take back its production.`);
    }
  }
  const { rows: txns } = await db.query("SELECT 'coil' AS ledger, t.* FROM coil_transactions t WHERE production_run_id = $1 ORDER BY coil_txn_id", [runId]);
  const { rows: fg } = await db.query("SELECT 'stock' AS ledger, t.* FROM finished_goods_transactions t WHERE production_run_id = $1", [runId]);
  await db.query(`INSERT INTO production_run_reversals (production_run_id, coil_id, order_item_id, original, original_txns, reason, reversed_by, authorized_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [runId, run.coil_id, run.order_item_id, run, JSON.stringify([...txns, ...fg]), why, who, authorizedBy]);
  // The originals stay, marked as reversed; the reversal puts the footage back.
  await db.query('UPDATE coil_transactions SET reversed_run_id = production_run_id, production_run_id = NULL WHERE production_run_id = $1', [runId]);
  await db.query(`INSERT INTO coil_transactions (coil_id, txn_type, lf_delta, performed_by, note, reversed_run_id)
    VALUES ($1, 'run_reversal', $2, $3, $4, $5)`, [run.coil_id, run.lf_used, who, `Run taken back: ${why}`, runId]);
  await db.query(`UPDATE coils SET status = 'in_stock' WHERE coil_id = $1 AND status = 'depleted' AND current_lf > 0`, [run.coil_id]);
  if (run.finished_good_id) {
    await db.query('UPDATE finished_goods_transactions SET reversed_run_id = production_run_id, production_run_id = NULL WHERE production_run_id = $1', [runId]);
    await db.query(`INSERT INTO finished_goods_transactions (finished_good_id, txn_type, qty_delta, performed_by, reversed_run_id)
      VALUES ($1, 'adjust', $2, $3, $4)`, [run.finished_good_id, -run.pieces, who, runId]);
  }
  if (run.flat_sheet_id) {
    await db.query('UPDATE flat_sheets SET qty_on_hand = qty_on_hand - $2, updated_at = now() WHERE flat_sheet_id = $1', [run.flat_sheet_id, run.pieces]);
    await db.query(`INSERT INTO flat_sheet_transactions (flat_sheet_id, reason, qty_delta, coil_id, lf_used, performed_by)
      VALUES ($1, 'run_reversal', $2, $3, $4, $5)`, [run.flat_sheet_id, -run.pieces, run.coil_id, run.lf_used, who]);
  }
  // The run row goes; its reservation use comes back (database trigger, with its own events).
  await db.query('DELETE FROM production_runs WHERE production_run_id = $1', [runId]);
  return run;
}
// Kept for callers written before the reversal: same thing, with a reason.
const undoRun = (db, runId, opts = {}) => reverseRun(db, runId, { who: opts.who || 'CRM', reason: opts.reason || 'Taken back', authorizedBy: opts.authorizedBy });

// The coil checks every cut from a coil goes through (finding 17): order runs, stock runs and
// flat-sheet shearing. Locks the coil. Refuses a coil that can't be used, and footage promised
// to other order lines unless the person said to cut into it (those orders then reserve elsewhere).
class CoilUseError extends Error {}
async function protect(db, { coilId, lf, orderItemId = null, useReserved = false }) {
  const { rows: [f] } = await db.query(`SELECT c.coil_tag, c.status::text AS status, c.current_lf,
      COALESCE((SELECT sum(r.lf - r.consumed_lf) FROM coil_reservations r WHERE r.coil_id = c.coil_id AND r.status = 'active'
                AND r.order_item_id IS DISTINCT FROM $2), 0) AS others,
      (SELECT string_agg(DISTINCT o.order_number, ', ') FROM coil_reservations r JOIN orders o USING (order_id)
        WHERE r.coil_id = c.coil_id AND r.status = 'active' AND r.order_item_id IS DISTINCT FROM $2) AS whose
    FROM coils c WHERE c.coil_id = $1 FOR UPDATE`, [coilId, orderItemId]);
  if (!f) throw new CoilUseError('Pick a coil.');
  if (f.status === 'quarantine') throw new CoilUseError(`Coil ${f.coil_tag} is in quarantine. Someone with receiving approval has to release it first.`);
  if (['returned', 'scrapped'].includes(f.status)) throw new CoilUseError(`Coil ${f.coil_tag} was ${f.status === 'returned' ? 'sent back to the supplier' : 'scrapped'}, so it can't be used.`);
  const free = Number(f.current_lf) - Number(f.others);
  if (lf > free + 0.05 && Number(f.others) > 0 && !useReserved) {
    throw new CoilUseError(`Only ${Math.max(0, Math.round(free * 10) / 10)} LF of coil ${f.coil_tag} is free: ${Math.round(Number(f.others) * 10) / 10} LF is reserved for ${f.whose}. Pick another coil, or tick "Cut into coil reserved for other orders" (they'll reserve from other coils).`);
  }
  return f;
}

// Database messages worth showing to a person as-is.
const runError = (err) => {
  if (err.code === '23514' && /qty_on_hand/.test(err.message)) {
    return "Some of those pieces have already left stock, so this can't be undone.";
  }
  if (err.code === '23514' && /current_lf/.test(err.message)) {
    return 'That would put more footage back on the coil than it came with.';
  }
  if (err instanceof ReverseError) return err.message;
  if (err.code === 'P0001') return err.message;
  return null;
};

module.exports = { RUNNABLE, footage, undoRun, reverseRun, ReverseError, runError, protect, CoilUseError };
