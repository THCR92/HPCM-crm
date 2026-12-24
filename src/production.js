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

async function undoRun(db, runId) {
  const { rows: [run] } = await db.query(
    'SELECT * FROM production_runs WHERE production_run_id = $1 FOR UPDATE', [runId]);
  if (!run) return null;
  // Put the footage back on the coil and remove the stock the run added.
  await db.query(`
    UPDATE coils SET current_lf = current_lf + $2,
           status = CASE WHEN status = 'depleted' THEN 'in_stock'::coil_status ELSE status END
    WHERE coil_id = $1`, [run.coil_id, run.lf_used]);
  await db.query('DELETE FROM coil_transactions WHERE production_run_id = $1', [runId]);
  if (run.finished_good_id) {
    await db.query('UPDATE finished_goods SET qty_on_hand = qty_on_hand - $2 WHERE finished_good_id = $1',
      [run.finished_good_id, run.pieces]);
    await db.query('DELETE FROM finished_goods_transactions WHERE production_run_id = $1', [runId]);
  }
  await db.query('DELETE FROM production_runs WHERE production_run_id = $1', [runId]);
  return run;
}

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
  if (err.code === 'P0001') return err.message;
  return null;
};

module.exports = { RUNNABLE, footage, undoRun, runError, protect, CoilUseError };
