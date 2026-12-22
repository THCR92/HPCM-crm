// The QuickBooks invoice queue (Tyler 2026-12-22).
//
// Every invoice job is a row in qbo_jobs, written in the same transaction as the change
// that needs it, so nothing is lost to a restart, a deploy or QuickBooks being down:
//   invoice   send the order's invoice (create, or update the one it has)
//   deposit   send the deposit invoice (payload: pct or dollars)
//   renumber  give the order the next free HP number, then send it
//   void      void the invoice of a cancelled order (an Admin presses it; nothing paid)
//
// Safety:
//   * One waiting job per order and kind: asking again reuses it.
//   * One running job per order (a unique index), and jobs are claimed with SKIP LOCKED, so
//     two workers (say, the old and new app during a deploy) can't send the same order.
//   * Each job's op_id is QuickBooks' requestid for the create, and the invoice is looked up
//     by number first, so a create whose answer was lost finds the invoice instead of
//     making a second one.
//   * A job left running by a restart goes back in the queue after its lease runs out.
//   * QuickBooks down or busy: tried again later (1, 5, 15 min, 1, 3, 6 h...). QuickBooks
//     not connected (sign-in expired): waits without using up its tries, and runs as soon
//     as an Admin connects again. QuickBooks refusing it (a number already used, say): it
//     fails at once and is listed on the check page for someone to fix.
const crypto = require('crypto');
const { query, tx } = require('./db');

const KINDS = ['invoice', 'deposit', 'renumber', 'void'];
const BACKOFF_MIN = [1, 5, 15, 60, 180, 360, 720];
const LEASE_MIN = 15;
const WAIT_MIN = 15;
const workerId = `${require('os').hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;

const qbo = () => require('./qbo');

// Adds a job (in the caller's transaction when db is given). A job of that kind already
// waiting for the order is reused, and runs now.
async function enqueue(db, orderId, kind, { payload = null, reason = null, by = null } = {}) {
  if (!KINDS.includes(kind)) throw new Error(`Unknown QuickBooks job ${kind}`);
  const { rows: [j] } = await (db || { query }).query(`
    INSERT INTO qbo_jobs (order_id, kind, payload, reason, created_by)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (order_id, kind) WHERE status = 'pending'
    DO UPDATE SET payload = COALESCE(EXCLUDED.payload, qbo_jobs.payload), run_after = now(),
      reason = COALESCE(EXCLUDED.reason, qbo_jobs.reason), created_by = COALESCE(EXCLUDED.created_by, qbo_jobs.created_by)
    RETURNING job_id, op_id`, [orderId, kind, payload, reason, by]);
  return j;
}

// A cancelled order's waiting jobs go with it (a void an Admin asked for stays).
async function cancelForOrder(db, orderId, why = 'Order cancelled') {
  await (db || { query }).query(`UPDATE qbo_jobs SET status = 'cancelled', finished_at = now(), result = $2
    WHERE order_id = $1 AND status = 'pending' AND kind <> 'void'`, [orderId, why]);
}

// Jobs a stopped app left running go back in the queue once their lease is up.
async function recover() {
  await query(`UPDATE qbo_jobs SET locked_by = NULL, locked_at = NULL, run_after = now(),
      status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
      finished_at = CASE WHEN attempts >= max_attempts THEN now() END,
      last_error = 'Stopped part way (the app restarted or lost QuickBooks). '
        || CASE WHEN attempts >= max_attempts THEN 'Out of tries.' ELSE 'Trying again.' END
    WHERE status = 'running' AND locked_at < now() - make_interval(mins => $1)
      AND NOT EXISTS (SELECT 1 FROM qbo_jobs p WHERE p.order_id = qbo_jobs.order_id AND p.kind = qbo_jobs.kind
        AND p.status = 'pending' AND attempts < max_attempts)`, [LEASE_MIN]);
  // A newer job of the same kind is already waiting: it does the same work.
  await query(`UPDATE qbo_jobs SET status = 'cancelled', finished_at = now(), locked_by = NULL,
      result = 'Stopped part way; a newer job does the same work'
    WHERE status = 'running' AND locked_at < now() - make_interval(mins => $1)`, [LEASE_MIN]);
}

// The next job that's due, for an order no other worker is on. Null when none.
async function claim(worker = workerId) {
  for (let i = 0; i < 5; i += 1) {
    try {
      const { rows: [j] } = await query(`
        UPDATE qbo_jobs SET status = 'running', locked_by = $1, locked_at = now(), attempts = attempts + 1, waiting = NULL
        WHERE job_id = (
          SELECT p.job_id FROM qbo_jobs p
          WHERE p.status = 'pending' AND p.run_after <= now()
            AND NOT EXISTS (SELECT 1 FROM qbo_jobs r WHERE r.order_id = p.order_id AND r.status = 'running')
          ORDER BY p.run_after, p.job_id
          FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING *`, [worker]);
      return j || null;
    } catch (err) {
      // Another worker took a job for the same order at the same moment: pick another.
      if (err.code !== '23505') throw err;
    }
  }
  return null;
}

// Which kind of trouble: wait for a connection, try again later, or stop for a person.
function classify(err) {
  const msg = String(err && err.message || '');
  if (err && err.waitForConnection) return 'wait';
  if (/not connected|connected again|invalid_grant/i.test(msg) || (err && err.body && err.body.error === 'invalid_grant')) return 'wait';
  const status = err && err.status;
  if (status === 401) return 'wait';
  if (status === 408 || status === 429 || status >= 500) return 'retry';
  if (/stale object|syncToken|throttl|timed? ?out|aborted|ECONN|ETIMEDOUT|EAI_AGAIN|socket|fetch failed|network/i.test(msg)) return 'retry';
  if (!status && !(err instanceof qbo().QboError)) return 'retry'; // lost on the way (no answer)
  return 'fail';
}

async function finish(j, fields) {
  const sets = Object.keys(fields).map((k, i) => `${k} = $${i + 2}`);
  await query(`UPDATE qbo_jobs SET ${sets.join(', ')}, locked_by = NULL, locked_at = NULL WHERE job_id = $1`,
    [j.job_id, ...Object.values(fields)]);
}

// Runs one claimed job to the end; never throws.
async function run(j) {
  const Q = qbo();
  try {
    if (!Q.configured()) {
      await finish(j, { status: 'skipped', finished_at: new Date(), result: 'QuickBooks isn\'t set up on this site' });
      return;
    }
    if (!(await Q.connected())) {
      const e = new Error('QuickBooks is not connected'); e.waitForConnection = true; throw e;
    }
    const op = { opId: j.op_id };
    let result;
    if (j.kind === 'invoice') {
      const id = await Q.pushInvoice(j.order_id, op);
      result = id ? `Invoice ${id}` : 'Nothing to send (not Ready yet, or cancelled)';
    } else if (j.kind === 'deposit') {
      const p = j.payload || {};
      const id = await Q.pushDeposit(j.order_id, p.pct ?? null, p.dollars ?? null, op);
      result = id ? `Deposit invoice ${id}` : 'Nothing to send';
    } else if (j.kind === 'renumber') {
      const n = await Q.renumberOrder(j.order_id);
      if (n) await Q.pushInvoice(j.order_id, op);
      result = n ? `Now ${n}` : 'Already has an invoice';
    } else if (j.kind === 'void') {
      result = await Q.voidInvoice(j.order_id);
    }
    await finish(j, { status: 'done', finished_at: new Date(), result, last_error: null });
  } catch (err) {
    const how = classify(err);
    const msg = String(err.message || err).slice(0, 1000);
    if (how === 'wait') {
      // Doesn't use up a try: it runs as soon as QuickBooks is connected again.
      await finish(j, { status: 'pending', attempts: Math.max(0, j.attempts - 1), waiting: 'QuickBooks needs to be connected',
        run_after: new Date(Date.now() + WAIT_MIN * 60000), last_error: msg });
      await noteOrder(j, 'pending', 'Waiting for QuickBooks to be connected again.');
    } else if (how === 'retry' && j.attempts < j.max_attempts) {
      const mins = BACKOFF_MIN[Math.min(j.attempts - 1, BACKOFF_MIN.length - 1)];
      await finish(j, { status: 'pending', run_after: new Date(Date.now() + mins * 60000), last_error: msg });
      await noteOrder(j, 'pending', `QuickBooks didn't answer properly (${msg}). Trying again automatically.`);
    } else {
      await finish(j, { status: 'failed', finished_at: new Date(), last_error: msg });
      await noteOrder(j, 'error', msg);
      const { rows: [o] } = await query('SELECT order_number FROM orders WHERE order_id = $1', [j.order_id]);
      const what = { invoice: 'invoice', deposit: 'deposit invoice', renumber: 'invoice', void: 'void of the invoice' }[j.kind];
      require('./alerts').alert(`invoice:${j.order_id}`, `${what} for ${o ? o.order_number : `order ${j.order_id}`} didn't go to QuickBooks`, [
        `The ${what} for order ${o ? o.order_number : j.order_id} couldn't be sent to QuickBooks.`, '', `QuickBooks said: ${msg}`, '',
        `Open the order to fix it and press Send again: ${(process.env.PUBLIC_URL || 'https://www.hpcmcrm.net').replace(/\/$/, '')}/orders/${j.order_id}`,
        `All invoice problems: ${(process.env.PUBLIC_URL || 'https://www.hpcmcrm.net').replace(/\/$/, '')}/admin/quickbooks/invoices`]);
    }
  }
}

// What the order page shows while a job waits or after it fails.
async function noteOrder(j, state, msg) {
  if (j.kind === 'deposit') {
    await query('UPDATE orders SET deposit_error = $1 WHERE order_id = $2', [state === 'error' ? msg : `Not sent yet: ${msg}`, j.order_id]);
  } else if (j.kind !== 'void') {
    await query('UPDATE orders SET qbo_sync_status = $1::qbo_sync_status, qbo_last_error = $2 WHERE order_id = $3', [state, msg, j.order_id]);
  }
}

// Runs every due job, one after another, each inside QuickBooks' one-at-a-time line.
let draining = null;
let again = false;
async function drainAll() {
  do {
    again = false;
    await recover();
    for (let n = 0; n < 500; n += 1) {
      const j = await claim();
      if (!j) break;
      await qbo().later(() => run(j));
    }
  } while (again);
}
function kick() {
  if (draining) { again = true; return draining; }
  draining = drainAll().catch((err) => console.error('QuickBooks queue:', err.message)).finally(() => { draining = null; });
  return draining;
}
// Until nothing is due and nothing is running here (the tests use it).
async function idle() {
  for (let i = 0; i < 20; i += 1) {
    await kick();
    await qbo().idleChain();
    const { rows: [d] } = await query(`SELECT count(*)::int AS n FROM qbo_jobs
      WHERE status = 'pending' AND run_after <= now()
        AND NOT EXISTS (SELECT 1 FROM qbo_jobs r WHERE r.order_id = qbo_jobs.order_id AND r.status = 'running')`);
    if (!d.n && !draining) return;
  }
}

// Connected again: everything waiting on the connection runs now.
async function connectionBack() {
  await query("UPDATE qbo_jobs SET run_after = now(), waiting = NULL WHERE status = 'pending' AND waiting IS NOT NULL");
  kick();
}

// ---- checking against QuickBooks ---------------------------------------------------------
// What the CRM expects the invoice total to be: the order with tax, less a deposit invoice.
const EXPECTED_TOTAL = `(t.grand_total - CASE WHEN o.qbo_deposit_invoice_id IS NOT NULL THEN COALESCE(o.deposit_invoice_amount, 0) ELSE 0 END)`;

// Compares every invoice with QuickBooks, records what's off, and queues orders that were
// Ready since the queue started but never got an invoice. Runs on the regular check (at most
// hourly) and from the check page.
let lastReconcile = 0;
async function reconcile({ force = false } = {}) {
  if (!force && Date.now() - lastReconcile < 55 * 60000) return null;
  lastReconcile = Date.now();
  const Q = qbo();
  // Missed: Ready or later since the queue started, no invoice, nothing queued or failed.
  const { rows: missed } = await query(`
    SELECT o.order_id FROM orders o
    WHERE o.status IN ('ready', 'completed') AND o.qbo_invoice_id IS NULL
      AND COALESCE(o.ready_at, o.completed_at) >= (SELECT value::timestamptz FROM app_settings WHERE key = 'qbo_queue_since')
      AND NOT EXISTS (SELECT 1 FROM qbo_jobs j WHERE j.order_id = o.order_id AND j.kind IN ('invoice', 'renumber')
        AND (j.status IN ('pending', 'running', 'failed') OR (j.status = 'done' AND j.finished_at > now() - interval '10 minutes')))`);
  for (const r of missed) await enqueue(null, r.order_id, 'invoice', { reason: 'Found missing by the check', by: 'Check' });

  const { rows } = await query(`
    SELECT o.order_id, o.status, o.qbo_invoice_id, o.qbo_doc_number, o.order_number, c.qbo_customer_id,
      round(${EXPECTED_TOTAL}, 2) AS crm_total, o.qbo_sync_status
    FROM orders o JOIN customers c USING (customer_id) JOIN v_order_totals t USING (order_id)
    WHERE o.qbo_invoice_id IS NOT NULL AND o.status <> 'quote' AND o.updated_at > now() - interval '400 days'
      AND NOT EXISTS (SELECT 1 FROM qbo_jobs j WHERE j.order_id = o.order_id AND j.status IN ('pending', 'running'))
    ORDER BY o.order_id DESC LIMIT 900`);
  let problems = 0;
  for (let i = 0; i < rows.length; i += 30) {
    const batch = rows.slice(i, i + 30);
    const ids = batch.map((r) => `'${String(r.qbo_invoice_id).replace(/'/g, '')}'`).join(', ');
    const found = await Q.selectInvoices(`select Id, DocNumber, TotalAmt, Balance, CustomerRef, PrivateNote from Invoice where Id in (${ids}) maxresults 30`);
    for (const r of batch) {
      const inv = found.find((x) => String(x.Id) === String(r.qbo_invoice_id));
      const voided = inv && Number(inv.TotalAmt) === 0 && /voided/i.test(inv.PrivateNote || '');
      let problem = null;
      if (!inv) problem = r.qbo_sync_status === 'voided' ? null : 'Not in QuickBooks any more (deleted there?)';
      else if (r.status === 'cancelled' && !voided) {
        const paid = Number(inv.TotalAmt) - Number(inv.Balance);
        problem = paid > 0.004 ? `Order cancelled, but the customer has paid $${paid.toFixed(2)} on this invoice: refund or credit them in QuickBooks`
          : 'Order cancelled, but the invoice is still open in QuickBooks';
      } else if (voided && r.status !== 'cancelled') problem = 'Voided in QuickBooks, but the order isn\'t cancelled';
      else if (!voided && inv.DocNumber && inv.DocNumber !== (r.qbo_doc_number || r.order_number)) problem = `Number is ${inv.DocNumber} in QuickBooks, ${r.qbo_doc_number || r.order_number} here`;
      else if (!voided && r.qbo_customer_id && String(inv.CustomerRef?.value) !== String(r.qbo_customer_id)) problem = `For ${inv.CustomerRef?.name || 'a different customer'} in QuickBooks`;
      else if (!voided && Math.abs(Number(inv.TotalAmt) - Number(r.crm_total)) > 0.05) {
        problem = `Total is $${Number(inv.TotalAmt).toFixed(2)} in QuickBooks, $${Number(r.crm_total).toFixed(2)} here`;
      }
      if (problem) problems += 1;
      await query(`INSERT INTO qbo_invoice_checks (order_id, checked_at, qbo_doc, qbo_total, qbo_balance, crm_total, problem)
        VALUES ($1, now(), $2, $3, $4, $5, $6)
        ON CONFLICT (order_id) DO UPDATE SET checked_at = now(), qbo_doc = EXCLUDED.qbo_doc, qbo_total = EXCLUDED.qbo_total,
          qbo_balance = EXCLUDED.qbo_balance, crm_total = EXCLUDED.crm_total, problem = EXCLUDED.problem`,
      [r.order_id, inv ? inv.DocNumber : null, inv ? Number(inv.TotalAmt) : null, inv ? Number(inv.Balance) : null, r.crm_total, problem]);
      // Payments, part payments and adjustments: the order page reads the balance.
      if (inv && Number.isFinite(Number(inv.Balance)) && !voided) {
        await query(`UPDATE orders SET invoice_balance = $1::numeric,
            invoice_paid_at = CASE WHEN $1::numeric <= 0 THEN COALESCE(invoice_paid_at, now()) END WHERE order_id = $2`, [Number(inv.Balance), r.order_id]);
      }
    }
  }
  // An order whose invoice went away (sent back to a quote and so on) drops off the list.
  await query(`DELETE FROM qbo_invoice_checks k USING orders o WHERE o.order_id = k.order_id
    AND (o.qbo_invoice_id IS NULL OR o.status = 'quote')`);
  if (missed.length) kick();
  return { checked: rows.length, problems, queued: missed.length };
}

let timer = null;
function start() {
  if (timer) return;
  setTimeout(() => kick(), 5000).unref();
  timer = setInterval(() => kick(), 30 * 1000);
  timer.unref();
}

module.exports = { enqueue, cancelForOrder, claim, run, recover, kick, idle, connectionBack, reconcile, classify, start, workerId, EXPECTED_TOTAL };
