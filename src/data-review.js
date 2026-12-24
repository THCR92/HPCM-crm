// Historical data review (Phase 10.8): a READ-ONLY list of existing records the corrections may
// affect. Nothing here changes a record, QuickBooks, or manufacturing history: it runs in a
// read-only transaction. Each row says what is recorded, what the corrected rules would say,
// why, the money or inventory involved, and whether a manager has to decide.
const CHECKS = [
  {
    key: 'deposit_no_evidence', title: 'Deposits entered without how or when they were paid (finding 13)', review: true,
    sql: `SELECT o.order_number AS record, d.amount AS original, 'Record the payment method, reference and date, or remove the deposit' AS proposed,
            d.note AS reason, d.amount AS impact, 'money' AS unit
          FROM order_deposits d JOIN orders o USING (order_id) WHERE d.method = 'carried_over' ORDER BY o.order_number`,
  },
  {
    key: 'finished_open_wo', title: 'Completed, invoiced or cancelled orders with work orders still open (finding 28)', review: true,
    sql: `SELECT o.order_number || ' / ' || c.code || '-' || w.seq AS record, o.status::text || ' order, work order ' || w.status AS original,
            CASE WHEN o.status = 'cancelled' THEN 'Close as order cancelled' ELSE 'Close as made, filled from stock or not needed (manager picks)' END AS proposed,
            'Open work orders on a finished order stay on the schedule and in workload counts' AS reason, NULL::numeric AS impact, NULL AS unit
          FROM work_orders w JOIN orders o USING (order_id) JOIN work_centers c USING (work_center_id)
          WHERE o.status IN ('completed', 'invoiced', 'cancelled') AND w.status IN ('planned', 'in_progress', 'on_hold', 'qc') ORDER BY o.order_number, w.seq`,
  },
  {
    key: 'active_res_finished', title: 'Coil still held for orders that are finished or cancelled (decision 10)', review: false,
    sql: `SELECT o.order_number || ' / coil ' || COALESCE(cl.coil_tag, 'on the way #' || r.incoming_id) AS record, (r.lf - r.consumed_lf) || ' LF held' AS original,
            'Release the hold' AS proposed, 'Order is ' || o.status::text || '; held footage hides coil from other orders' AS reason, r.lf - r.consumed_lf AS impact, 'LF' AS unit
          FROM coil_reservations r JOIN orders o USING (order_id) LEFT JOIN coils cl USING (coil_id)
          WHERE r.status = 'active' AND o.status IN ('completed', 'invoiced', 'cancelled') ORDER BY o.order_number`,
  },
  {
    key: 'coil_ledger_mismatch', title: "Coils whose footage doesn't match their history (findings 15, 24)", review: true,
    sql: `SELECT c.coil_tag AS record, c.current_lf || ' LF on the coil' AS original, round(t.lf, 2) || ' LF by its transactions' AS proposed,
            'Footage and transaction history disagree; could be a double receipt or an old undo' AS reason, round(c.current_lf - t.lf, 2) AS impact, 'LF' AS unit
          FROM coils c JOIN (SELECT coil_id, sum(lf_delta) AS lf FROM coil_transactions GROUP BY coil_id) t USING (coil_id)
          WHERE abs(c.current_lf - t.lf) > 0.01 ORDER BY c.coil_tag`,
  },
  {
    key: 'runs_bad_coil', title: 'Production runs on coils that were returned, scrapped or in quarantine (findings 16, 17)', review: true,
    sql: `SELECT COALESCE(o.order_number, 'stock') || ' / run ' || r.production_run_id || ' / coil ' || c.coil_tag AS record, r.lf_used || ' LF from a ' || c.status::text || ' coil' AS original,
            'Check the coil and the run; reverse the run if the material was not used' AS proposed, 'Material counted as used from a coil that should not be cut' AS reason,
            r.lf_used AS impact, 'LF' AS unit
          FROM production_runs r JOIN coils c USING (coil_id) LEFT JOIN order_items oi USING (order_item_id) LEFT JOIN orders o USING (order_id)
          WHERE c.status IN ('returned', 'scrapped') OR (c.status = 'quarantine' AND r.run_at > c.quarantined_at)
          ORDER BY r.run_at`,
  },
  {
    key: 'completed_no_handover', title: 'Completed orders with no picked-up or delivered record (decision 9)', review: false,
    sql: `SELECT o.order_number AS record, 'Completed ' || to_char(o.completed_at AT TIME ZONE 'America/Denver', 'YYYY-MM-DD') AS original,
            'Leave as is (history); counted as handed over by its completed date' AS proposed, 'Completed before shipments were recorded, or marked Completed by hand' AS reason,
            NULL::numeric AS impact, NULL AS unit
          FROM orders o WHERE o.status IN ('completed', 'invoiced')
            AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.order_id AND s.status IN ('delivered', 'picked_up')) ORDER BY o.completed_at DESC NULLS LAST`,
  },
  {
    key: 'zero_delivery', title: 'Delivery orders with a $0 delivery charge (finding 6)', review: true,
    sql: `SELECT o.order_number AS record, '$0 delivery' AS original, 'Keep $0 if it was given on purpose; otherwise it may have been lost when the order was saved' AS proposed,
            'Before the fix a typed $0 could be replaced by the standard charge, and a blank charge saved as $0' AS reason, NULL::numeric AS impact, 'money' AS unit
          FROM orders o WHERE o.fulfillment IN ('delivery', 'run_on_site') AND COALESCE(o.delivery_charge, 0) = 0 AND o.delivery_charge_manual IS NULL
            AND o.status NOT IN ('quote', 'cancelled') ORDER BY o.order_number`,
  },
  {
    key: 'profit_incomplete', title: 'Finished orders whose profit is missing costs (finding 2)', review: false,
    sql: `SELECT o.order_number AS record, 'Margin shown ' || COALESCE((p.data->>'margin'), '?') || '%' AS original, 'Shown as "costs missing" and left out of margin totals' AS proposed,
            'Coil cost, labor or machine rates are missing, so profit looks higher than it is' AS reason, (p.data->>'revenue')::numeric AS impact, 'money' AS unit
          FROM profit_cache p JOIN orders o USING (order_id) WHERE (p.data->>'complete')::boolean IS FALSE AND o.status IN ('completed', 'invoiced') ORDER BY o.order_number`,
  },
  {
    key: 'co_ok_then_changed', title: 'Customer approvals given before the change order was changed again (finding 20)', review: true,
    sql: `SELECT o.order_number || ' / CO-' || co.co_no AS record, 'Customer OK ' || to_char(co.customer_ok_at AT TIME ZONE 'America/Denver', 'YYYY-MM-DD HH24:MI') AS original,
            'Ask the customer again' AS proposed, 'A drawing was added or taken off after the customer said yes' AS reason, co.total_after - co.total_before AS impact, 'money' AS unit
          FROM change_orders co JOIN orders o USING (order_id)
          WHERE co.customer_ok_at IS NOT NULL AND co.status NOT IN ('cancelled', 'declined')
            AND EXISTS (SELECT 1 FROM order_attachments a WHERE (a.change_order_id = co.change_order_id OR a.retire_change_order_id = co.change_order_id) AND a.created_at > co.customer_ok_at)`,
  },
];

async function run(pool) {
  const client = await pool.connect();
  const out = [];
  try {
    await client.query('BEGIN READ ONLY');
    for (const c of CHECKS) {
      try {
        await client.query('SAVEPOINT c');
        const { rows } = await client.query(c.sql);
        out.push({ ...c, rows });
        await client.query('RELEASE SAVEPOINT c');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT c');
        out.push({ ...c, rows: [], error: err.message });
      }
    }
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
  return out;
}

module.exports = { CHECKS, run };
