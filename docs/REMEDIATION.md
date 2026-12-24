# Remediation register

Source: "HPCM CRM review of Priorities 1–10: findings and fix plan" (2026-12-23).
Phases authorized by Tyler 2026-12-23: 10.6 protection, 10.7 findings 1–23, 10.8 findings 24–29 + M3/M4.

Status words: **Open** · **Fixed** (code written) · **Tested** (automated test passes on a fresh
database) · **On test site** · **Live** · **Verified** (checked independently, not by the author).
Nothing in this register is Live or Verified yet.

## Baseline (before Phase 10.6)

- Code: commit d17b679 (also what www.hpcmcrm.net runs), package version 0.1.0.
- Database: 105 migrations (001–105), all applied cleanly to a fresh database.
- Tests: 88 of 88 passed on a fresh database (hpcm_review, 2026-12-23).

## Phase 10.6 — development and data protection

| # | Item | Files | Correction | Regression tests | Status |
|---|---|---|---|---|---|
| 10.6-1 | Tests could run against any database, including live | test/guard.js, scripts/test-db.js, package.json | `npm test` makes a fresh database marked with a per-run token; guard refuses anything else, production hosts, databases with a live QuickBooks connection or a real owner | guard.test.js (3 tests) | Tested |
| 10.6-2 | No switch to stop QuickBooks; a copied/restored database would send invoices | src/outbound.js, src/qbo.js, routes/admin.js | `HPCM_OUTBOUND` + `HPCM_INSTANCE` + database owner claim; Admin > Outside services | outbound.test.js "outside services"; app.test.js "outside services page" | Tested |
| 10.6-3 | Same for email, notices, supplier emails, maps | src/mail.js, src/delivery.js | All email goes through mail.send, now held (and logged) when blocked; map look-ups need the switch | outbound.test.js | Tested |
| 10.6-4 | Migrations had no lock; first install not all-or-nothing | scripts/setup-db.js | Advisory lock; first install in one transaction | outbound.test.js "migrations" | Tested |
| 10.6-5 | QuickBooks sign-in refresh and scheduled jobs not coordinated across servers | src/qbo.js, src/single.js, src/server.js | Row lock + re-read on refresh; each background job runs on one server at a time | outbound.test.js "QuickBooks sign-in", "background jobs" | Tested |
| 10.6-6 | No recovery documentation | docs/RECOVERY.md | Rollback, restore, failed migrations, Render, QuickBooks, jobs, checks | — | Written |
| 10.6-7 | Restore never verified | docs/RECOVERY.md | Local isolated restore verified; Render restore not done (needs Tyler) | manual, recorded in RECOVERY.md | Verified locally only |
| 10.6-8 | Hosting/config Tyler must do | docs/CONFIGURATION.md, render.yaml | Listed; switches in render.yaml | — | Waiting on Tyler |
| 10.6-9 | Baseline | this file, CHANGELOG.md | Recorded above | — | Done |

## Phase 10.7 — findings 1–23

All 23 have a regression test. The 17 new "finding N" tests in test/app.test.js were also run
against the Phase 10.6 code (commit 1c1cc35): **all 17 failed there**, so each would have caught its
problem. Findings 1, 3 and 19 are covered by corrected existing tests (noted below).

| # | Severity | Finding | Files | Correction | Regression test | Status |
|---|---|---|---|---|---|---|
| 1 | High | Credit memo tax divided by 1+5 | src/job-cost.js | Divides by 1 + rate/100, and by 1 when the order is tax exempt | "job costing" test: expected values worked out by hand ($22.05 memo at 5% = $21; $105 = $100; exempt = full amount). Old code gave $3.68 | Tested |
| 2 | High | Missing costs counted as $0 in profit totals | src/job-cost.js, src/exec.js, routes/profit.js, routes/exec.js | Profit and margin are worked out only over orders with complete costs; sales with missing costs are shown separately on every page and CSV; cache version 2 refreshes old rows | "executive" test (margin over complete orders only, uncosted sales $400); "finding 2 + 4" | Tested |
| 3 | High | Exec "Invoiced in QuickBooks" low by every deposit | src/exec.js | Deposit invoices (-D) count in the QuickBooks total and are shown on their own | "executive" test: $1,430 with $500 in deposit invoices | Tested |
| 4 | Medium | Two estimated margins | src/controls.js, routes/controls.js, routes/exec.js | Credit and margin uses the job-costing estimate; three named measures (selling margin, estimated manufacturing margin, actual gross margin) defined on the Definitions page | "credit and margin" test (10%); "finding 2 + 4" | Tested |
| 5 | Medium | Exec credit exposure differs from order credit check | src/controls.js, src/exec.js | One SQL definition (`EXPOSURE_SQL`) used by both | "finding 5" | Tested |
| 6 | Medium | $0 delivery charge not kept | migration 106, routes/orders.js, public/order-form.js | `delivery_charge_manual`: a typed amount (including 0) is kept; blank is figured | "finding 6" | Tested |
| 7 | Medium | Credit suggestions count cancelled quotes | src/credit-suggest.js | Only orders cancelled after approval count | "finding 7" | Tested |
| 8 | Medium | UTC days in profit and dispatch reports | src/db.js, routes/profit.js | Every database connection runs in America/Denver; report defaults use the Denver date | "finding 8" | Tested |
| 9 | Medium | Printed balance ignores deposit invoice | src/balance.js (new), src/quote-pdf.js, routes/orders.js, src/controls.js | One deposits-paid calculation for the deposit check, order page and PDF | "finding 9" | Tested |
| 10 | Low | Exec skips partly received POs | src/exec.js | Status name corrected to `partial` | "finding 10-12" | Tested |
| 11 | Low | Exec ignores slow-moving and scrap settings | src/exec.js, routes/exec.js | Uses the purchasing slow-days setting and the job-costing scrap alert | "finding 10-12" | Tested |
| 12 | Low | Exec available coil includes quarantine | src/exec.js, routes/exec.js | Available = usable coil less reserved; quarantine shown separately | "finding 10-12" | Tested |
| 13 | High | Deposit received bypasses credit permission | migration 106, routes/orders.js, src/revisions.js, public/order-form.js | Field removed from the edit form; deposits recorded one at a time (credit permission, method, date, reference for check/card/ACH, note for corrections) in a table that can't be edited or deleted; existing amounts carried over as one row each | "finding 13" | Tested |
| 14 | High | Status box runs side effects on invoiced orders | routes/orders.js | Refused inside the locked save when invoiced, when the order changed since the page opened, or when it's already that status | "finding 14" | Tested |
| 15 | High | PO coil receivable/cancellable from Coils page | src/reservations.js, src/purchasing.js, routes/inventory.js | PO coil is received only on the PO; Coils page links there | "finding 15" | Tested |
| 16 | Medium | Quarantine reject keeps footage; runs on non-stock coils | src/purchasing.js, migration 106 | Reject records a return-to-supplier transaction for the footage, releases reservations, puts the footage back on the PO as coming; runs refused on returned or scrapped coil | "finding 16" | Tested |
| 17 | Medium | Stock runs and shearing skip coil protections | src/production.js, routes/orders.js, routes/inventory.js, routes/flatsheets.js, migration 106 | One coil check (`Production.protect`) for order runs, stock runs and shearing; shearing is now a production run (cost and usage recorded); stock trim footage uses pieces across the coil | "finding 17" | Tested |
| 18 | Medium | Change orders skip spec rules | src/specs.js (new), routes/orders.js, routes/portal.js, src/change-orders.js, src/work-orders.js, src/schedule.js | One spec list (pitch, rib, size, drawing) for all four places | "finding 18"; "run on site" test now needs the rib on its change | Tested |
| 19 | Medium | Picked up / Delivered weaker than status box | src/order-status.js, routes/labels.js, routes/orders.js, src/dispatch.js | Completed, picked up and delivered all need every bundle checked and the length photos; "send without checking" removed; same permission as the status box | "handoff" test rewritten; QuickBooks and "one set of rules" tests updated | Tested |
| 20 | Medium | Customer OK survives change-order edits | src/change-orders.js, migration 106 | Adding or removing a drawing on an open change order clears the customer OK and shop sign-off; the cleared sign-offs are kept in `change_order_events` | "finding 20" | Tested |
| 21 | Medium | Stale edit page saves over approved order | migration 106, routes/orders.js, src/change-orders.js, routes/portal.js | `orders.edit_version`; a save from an older page is refused | "finding 21" | Tested |
| 22 | Low | Pick 0 starts work order | src/work-orders.js | 0 starts nothing; no picking on done or cancelled work orders | "finding 22" | Tested |
| 23 | Low | Costs shown with prices permission | routes/supplies.js, routes/inventory.js, routes/reports.js, routes/dispatch.js | Costs need the `costs` permission | "finding 23" | Tested |

Behaviour changes people will notice (management decisions recorded in the final report):
- Marking an order Completed on the order page now needs Pack & check done, like Picked up / Delivered.
- Deposits are no longer typed on the edit form; they're recorded under "Deposits received" on the order page.
- A change order can't be approved while the order is missing a pitch, rib finish, size or drawing.

## Phase 10.8 — findings 24–29, M3, M4

| # | Severity | Finding | Files | Correction | Regression test | Status |
|---|---|---|---|---|---|---|
| 24 | High | Run undo deletes history | src/production.js, routes/inventory.js, migration 107 | `reverseRun`: reason required; original run and its ledger rows archived in `production_run_reversals` (rows can't be edited); original coil transactions kept and marked `reversed_run_id`; a `run_reversal` transaction puts footage back; finished goods and flat sheets get matching negative entries. Runs on completed, invoiced or cancelled orders need an Admin or Manager. Two simultaneous take-backs: one wins. | "finding 24" | Tested |
| 25 | Medium | Correction deletes delivery records | routes/orders.js, migration 107 | Bundles on a shipment can't be unpacked or deleted by an edit or correction; the database refuses it too (`ON DELETE RESTRICT`). An order with a pickup or delivery record can't be deleted. Corrections need an Admin or Manager (decision 2, `canCorrect`). | "finding 25", QuickBooks test | Tested |
| 26 | Low | Proof photo delete unrecorded | routes/orders.js, proof.js, shop.js | Proof photos are retired, not deleted: Admin or Manager only, reason required, who and when kept. | photos test | Tested |
| 27 | Medium | Backfills repeat; pages write on view | src/maintenance.js, server.js, routes/orders.js, routes/schedule.js, exec.js, profit.js, change-orders.js, labels.js | Backfills are named one-time jobs recorded in `maintenance_jobs` (skip once finished, one server at a time). Order, schedule and exception pages no longer write; the order page has "Check QuickBooks now"; schedule estimates and "first seen" exceptions are refreshed by a 10-minute background job. | "finding 27" | Tested |
| 28 | Medium | Open work orders on finished orders | src/work-orders.js, order-status.js, routes/work-orders.js, routes/orders.js, migration 107 | Every closed work order records how: made and passed QC, made (ticked Done), filled from stock, not needed (waived), superseded, order cancelled, with who and why. New "Filled from stock" (Admin/Manager, reason). Empty open work orders become superseded (kept, off the schedule). Old records are not changed: see the data review. | "finding 28" | Tested |
| 29 | Low | Shared filter variable on exec page | routes/exec.js | Each request keeps its own filters (AsyncLocalStorage). | "finding 29" | Tested |
| M3 | — | Work order lifecycle undecided | as 28 | One lifecycle: planned → in progress ↔ on hold → QC → done, or cancelled. Ready needs every work order done or resolved (already enforced by finishChecks), plus Pack & check. | "finding 28" | Tested |
| M4 | — | Two meanings of "done" | order-status.js, routes/orders.js, dispatch.js | Ready = made, picked, QC passed, packed, length photos. Completed = the customer has all of it: marking Completed on the order page now records a picked-up or delivered shipment with every remaining bundle, and is refused while a shipment is still open. Cancelled = open shipments called off, work orders closed as "order cancelled", coil holds released; history kept. | "finding 28", "decision 14" | Tested |

Decision 14 (concurrency): two people finishing the same shipment at once (one hand-over, one
invoice) and two people taking back the same run at once (footage back once) are tested.
The shipment test also passes on the code before 10.8: that path was already safe.
Reservation changes at the same time were covered by the existing coil reservation test
("two orders at once"), which still passes.

Behaviour changes people will notice:
- Ready now also needs Pack & check (it used to be needed only when material left).
- Marking Completed on the order page records a pickup or delivery; it's refused while a shipment is open.
- An order that was picked up or delivered can't be deleted.
- Taking back a run asks why; on finished orders only an Admin or Manager can.
- Only an Admin or Manager can correct a finished order or take a proof photo off.
- The order page no longer checks QuickBooks on every view: use "Check QuickBooks now" (the 10-minute check still runs).

Regression check: the seven Phase 10.8 tests were run against the Phase 10.7 code (940e042);
six fail there as they should. The shipment concurrency test passes there (already safe).

Migration 107 on a copy of the development database (3,670 orders, 961 work orders):
applied cleanly, run twice (second run: nothing to do), coil transactions, shipment bundles and
attachments unchanged in count and total, no existing work order given a resolution.

## Historical data review

Admin > Data review (and `node scripts/data-review.js`) lists older records the corrections may
affect, read-only. On the development copy: 6 carried-over deposits without payment details,
86 open work orders on finished orders, 324 completed orders without a pickup/delivery record,
418 finished orders whose profit is missing costs; 0 coil holds on finished orders, 0 coil
footage mismatches, 0 runs on returned/scrapped coils, 0 suspicious $0 delivery charges,
0 customer approvals given before a later change. The live database has not been reviewed:
that needs the page on the live site or the script run against it.

## Decision 11 — financial status separate from fulfillment (assessment only, not changed)

Today one `status` holds both: quote → confirmed (Ordered) → in production → ready → completed
→ invoiced, plus cancelled. A Completed order becomes Invoiced when its invoice is saved in the
real QuickBooks company (src/qbo.js, pushInvoice); payment is tracked separately in
`invoice_balance` / `invoice_paid_at`. About 100 places read `invoiced` (orders, reports, exec,
job costing, credit exposure, portal, QuickBooks sync, status-box rules).

Proposed plan, if approved:
1. Add `orders.billing_status` (not_invoiced, invoiced, partly_paid, paid, credited) filled from
   the QuickBooks invoice and payments already stored; no change to `status`.
2. Move every report and screen that means "money" to `billing_status`, one module at a time,
   with tests comparing old and new totals on a data copy.
3. Stop setting `status = 'invoiced'`; existing invoiced orders become `completed` +
   `billing_status = invoiced` (or paid), in a reversible migration that keeps the old value.
4. Remove `invoiced` from the status box last.
Risk: medium (many readers); no QuickBooks change needed. Not started: waiting on approval.
