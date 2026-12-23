# Changelog

Version numbers follow the work phases (0.10.6 = Phase 10.6). Dates are America/Denver.
"Tested" means automated tests on a fresh database; "on test site" means deployed to
hpcm-crm-test; "live" means deployed to www.hpcmcrm.net with Tyler's approval.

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
