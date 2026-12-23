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

| # | Severity | Finding | Files | Correction | Regression test | Status |
|---|---|---|---|---|---|---|
| 1 | High | Credit memo tax divided by 1+5 | src/job-cost.js:112 | | | Open |
| 2 | High | Missing costs counted as $0 in profit totals | src/job-cost.js:265-276, exec, profit | | | Open |
| 3 | High | Exec "Invoiced in QuickBooks" low by every deposit | src/exec.js:107-110 | | | Open |
| 4 | Medium | Two estimated margins | src/controls.js, src/job-cost.js | | | Open |
| 5 | Medium | Exec credit exposure differs from order credit check | src/exec.js:168-175, src/controls.js:47-68 | | | Open |
| 6 | Medium | $0 delivery charge not kept | routes/orders.js:491, public/order-form.js:502 | | | Open |
| 7 | Medium | Credit suggestions count cancelled quotes | src/credit-suggest.js:131 | | | Open |
| 8 | Medium | UTC days in profit and dispatch reports | routes/profit.js, routes/dispatch.js | | | Open |
| 9 | Medium | Printed balance ignores deposit invoice | src/quote-pdf.js:158, routes/orders.js:1220 | | | Open |
| 10 | Low | Exec skips partly received POs | src/exec.js:195, 689 | | | Open |
| 11 | Low | Exec ignores slow-moving and scrap settings | src/exec.js:552, 726 | | | Open |
| 12 | Low | Exec available coil includes quarantine | src/exec.js:184-200 | | | Open |
| 13 | High | Deposit received bypasses credit permission | src/revisions.js:21 | | | Open |
| 14 | High | Status box runs side effects on invoiced orders | routes/orders.js:837, 899-929 | | | Open |
| 15 | High | PO coil receivable/cancellable from Coils page | routes/inventory.js:60-72, src/reservations.js:367-406 | | | Open |
| 16 | Medium | Quarantine reject keeps footage; runs on non-stock coils | src/purchasing.js:569-583, routes/orders.js:2279 | | | Open |
| 17 | Medium | Stock runs and shearing skip coil protections | routes/inventory.js:479-500, routes/flatsheets.js:118 | | | Open |
| 18 | Medium | Change orders skip spec rules | src/change-orders.js:283-345 | | | Open |
| 19 | Medium | Picked up / Delivered weaker than status box | routes/labels.js:483 | | | Open |
| 20 | Medium | Customer OK survives change-order edits | src/change-orders.js:179-215 | | | Open |
| 21 | Medium | Stale edit page saves over approved order | routes/orders.js:516, 747 | | | Open |
| 22 | Low | Pick 0 starts work order | src/work-orders.js:262-271 | | | Open |
| 23 | Low | Costs shown with prices permission | routes/supplies.js, routes/inventory.js, dispatch | | | Open |

## Phase 10.8 — findings 24–29, M3, M4

| # | Severity | Finding | Files | Correction | Regression test | Status |
|---|---|---|---|---|---|---|
| 24 | High | Run undo deletes history | src/production.js:23-33 | | | Open |
| 25 | Medium | Correction deletes delivery records | routes/orders.js:613-615 | | | Open |
| 26 | Low | Proof photo delete unrecorded | routes/orders.js:1813 | | | Open |
| 27 | Medium | Backfills repeat; pages write on view | work-orders.js, reservations.js, revisions.js, exec, schedule | | | Open |
| 28 | Medium | Open work orders on finished orders | src/work-orders.js | | | Open |
| 29 | Low | Shared filter variable on exec page | routes/exec.js:93 | | | Open |
| M3 | — | Work order lifecycle undecided | src/work-orders.js, src/order-status.js | | | Open |
| M4 | — | Two meanings of "done" | src/reservations.js, src/work-orders.js | | | Open |
