# Changelog

Version numbers follow the work phases (0.10.6 = Phase 10.6). Dates are America/Denver.
"Tested" means automated tests on a fresh database; "on test site" means deployed to
hpcm-crm-test; "live" means deployed to www.hpcmcrm.net with Tyler's approval.

## 0.10.8 — 2026-12-24 — History and the manufacturing lifecycle (not live)

Findings 24–29, M3 and M4 of the 2026-12-23 review; details in docs/REMEDIATION.md.
Migration 107 (adds columns, tables and a stricter foreign key; no existing rows changed).
120 of 120 tests pass on a fresh database.

- Taking back a production run keeps the original and records a reversal with a reason;
  finished orders need an Admin or Manager.
- Shipped bundles, signatures and delivery records survive edits and corrections; orders that
  were picked up or delivered can't be deleted. Proof photos are retired with a reason, not deleted.
- Corrections to finished work need an Admin or Manager with the status permission.
- One-time data fixes run once and are recorded; opening the order, schedule and exception
  pages no longer changes records ("Check QuickBooks now" button on the order page).
- Work orders record how they closed; new "Filled from stock"; empty ones are superseded.
- Ready needs Pack & check; Completed records the hand-over; Cancel calls off open shipments,
  closes work orders and releases coil.
- Executive report filters no longer leak between people.
- Admin > Data review: read-only list of older records that may need a decision.

 — 2026-12-24 — Financial and business rule corrections (not live)

Findings 1–23 of the 2026-12-23 review; details and tests per finding in docs/REMEDIATION.md.
Migration 106 (adds columns and tables only; existing deposit amounts are copied as one
"carried over" deposit each, nothing else is rewritten). 113 of 113 tests pass on a fresh database.

- Money: credit memo tax fixed; profit and margins leave out jobs with missing costs and show
  those sales separately; QuickBooks invoiced totals include deposit invoices; one estimate for
  margin checks; one credit exposure; one deposits-paid figure on screens and PDFs; reports in
  Denver time; $0 delivery kept.
- Deposits are recorded one at a time on the order page (credit permission, method, date,
  reference) in a record that can't be edited; the edit form no longer sets them.
- Status box: nothing happens on invoiced orders, stale pages or repeat clicks.
- Coil: purchase order coil only received on its PO; rejected quarantine returns the footage
  to the supplier and back on the PO; stock runs and shearing get the same coil checks as order
  runs, and shearing is a recorded production run.
- One spec list (pitch, rib, size, drawing) for approving, the portal, change orders and work
  orders. Completed, picked up and delivered all need Pack & check and length photos.
- Change orders lose sign-offs when changed afterwards (history kept). Edit pages opened before
  another save can't overwrite it. Picking 0 doesn't start work. Costs need the cost permission.

## 0.10.6 — 2026-12-23 — Development and data protection (not live)

Baseline before this phase: commit d17b679 (live), 105 migrations, 88 of 88 tests passing
on a fresh database, package version 0.1.0.

- Tests only run on a database made for the run (`npm test` → scripts/test-db.js) and marked
  with that run's authorization token; test/guard.js refuses anything else, refuses production
  hosts, refuses databases with a live QuickBooks connection or a real owner, and swaps the real
  QuickBooks, email and map calls for refusals.
- Outside-service switches (src/outbound.js): `HPCM_OUTBOUND` and `HPCM_INSTANCE`. The database
  remembers which deployment owns it, so a copied or restored database can't send invoices or
  emails from another server. Held emails are logged as not sent. Admin > Outside services
  shows the state and lets an Admin claim a restored database.
- Database updates take a lock: only one server applies migrations at a time. The first install
  is all-or-nothing.
- QuickBooks sign-in refresh is coordinated across servers (row lock, re-read, one refresh).
- Background jobs (QuickBooks checks, profit refresh, weekly email, start-up catch-ups) run on
  one server at a time (src/single.js).
- render.yaml sets the switches for both sites. **Tyler must add them on Render before the
  next live push** (docs/CONFIGURATION.md).
- New docs: docs/RECOVERY.md, docs/CONFIGURATION.md, docs/REMEDIATION.md, this changelog.
- Tests: 96 of 96 on a fresh database (8 new).

## 0.1.0 — through 2026-12-23 — Priorities 1–10

Everything built before the review (quotes, orders, QuickBooks, portal, coils, work orders,
scheduling, job costing, dispatch, executive pages). See README.md.
