# HPCM CRM backup and recovery

Written for Phase 10.6 (2026-12-23). Never restore over the live database to "try" something:
restore into a new database first, check it, then switch.

## 0. Know what is running

- `https://www.hpcmcrm.net/healthz` answers `ok <commit>`: the code the live site runs.
- The live site follows the git branch `live`; the test site follows `claude/crm-web-app-x8xkgk`.
- Admin > Outside services shows whether this server may send to QuickBooks and email.

## 1. Roll the application back (bad code, database fine)

1. Find the last good commit (`git log live`, or the previous `healthz` answer).
2. Point `live` back at it: `git push origin <good-commit>:refs/heads/live --force-with-lease`
   (or in Render: the service > Events > the earlier deploy > "Rollback").
3. Wait for the deploy, then check `/healthz` shows the good commit.
4. Database changes are only ever *added* (new tables and columns), so older code still runs
   on the newer database. If a release notes say otherwise, follow section 3 instead.

## 2. Restore the database (data lost or damaged)

1. In Render, open **hpcm-db** > Recovery. Pick point-in-time recovery to just before the problem
   (paid plans only) or a saved export. Restore **into a new database**, never over hpcm-db.
2. Check the new database (section 7) from a copy of the app with
   `HPCM_INSTANCE` set to something other than `live` (for example `restore-check`). That copy
   cannot reach QuickBooks or email: the restored database still says it belongs to `live`.
3. When it's right, point the live service's `DATABASE_URL` at the restored database and deploy.
   The live service is named `live`, so QuickBooks and email work again as before.
4. If the restored database must be used under a different name, an Admin claims it on
   Admin > Outside services (tick the box, "Claim this database").

## 3. A migration failed during deploy

- Each file in `db/migrations` runs in its own transaction: a failure undoes that file and the
  deploy stops (`npm run db:setup` exits with the file name and error). The site keeps running
  the previous deploy on Render, because the new one never became healthy.
- Only one server applies migrations at a time (a Postgres advisory lock), so two starting
  together can't both apply one.
- Fix: correct the migration in a new commit and deploy again; or roll the code back (section 1).
  Never edit a migration that already ran on live; add a new one.
- A first install on an empty database is all-or-nothing too.

## 4. Render deployment recovery

- Deploy stuck or failing: Render > hpcm-crm > Events shows the build and start log.
  `npm ci` failures are package problems; `db:setup` failures are section 3.
- Site down after deploy: Rollback (section 1). Health check path is `/healthz`.
- Lost Render service: recreate from `render.yaml` (New > Blueprint), set the secret values
  from docs/CONFIGURATION.md, attach the existing database.

## 5. QuickBooks reconnection

- When QuickBooks says the sign-in expired, Admins get an email and Admin > QuickBooks says so.
  An Admin presses Connect and signs in to the HPCM company.
- If `QBO_CLIENT_SECRET` changed, the saved sign-in can't be read: reconnect.
- Only one server refreshes the sign-in at a time; others use the new token.
- After reconnecting, the invoice queue retries waiting jobs on its own (Admin > QuickBooks > queue).

## 6. Background jobs

- QuickBooks invoice jobs are saved in the database (`qbo_jobs`); a restart picks them up.
  A job that was in progress when the server stopped is checked against QuickBooks before it is
  sent again (no duplicate invoices).
- The 10-minute QuickBooks check, hourly profit refresh, weekly summary email and start-up
  catch-ups each run on one server at a time; a second server skips that round.
- To stop all sending in an emergency: remove `quickbooks` and `email` from `HPCM_OUTBOUND`
  on Render and redeploy. Held emails are logged as not sent with the reason.
- One-time data fixes (`src/maintenance.js`) are recorded in `maintenance_jobs`; a finished
  one never runs again. If one failed (its `error` column says why), fix the cause and restart:
  it runs again. To force a re-run, delete its row (only after reading what the job does).
- Schedule estimates and "first seen" exceptions are refreshed every 10 minutes in the
  background, not when a page is opened. After a restore they catch up within 10 minutes.
- After restoring, open Admin > Data review (read-only) to see records that may need a decision.

## 7. Checks after any restore

1. `/healthz` answers `ok <commit>`.
2. Row counts match what you expect: orders, order lines, customers, coils, production runs,
   and `schema_migrations` (one row per file in `db/migrations`).
3. Open a recent order, a customer and the Coils page.
4. Admin > Outside services: on the live site all three are On; anywhere else QuickBooks and
   email are Off.
5. Admin > QuickBooks: connected, no errors; the invoice queue has no stuck jobs.

## Verified 2026-12-23 (local, isolated)

The development database was exported (`pg_dump -Fc`, 10.9 MB) and restored into a new
database `hpcm_restore_check`, marked as belonging to `live`. `db:setup` found nothing to do;
counts matched the source exactly (3,670 orders, 4,434 lines, 2,666 customers, 337 coils,
166 runs, 105 migrations). A server started on it as `restore-check` with every switch on
answered `/healthz`, and reported QuickBooks and email **off** ("this database belongs to live").
The restore database was then dropped. Not verified: a restore on Render itself (needs Tyler's
Render account; do it once with the test database).

Found during the check: starting the app on the restored copy wrote "Rev 1" records for
671 orders (a start-up catch-up; review finding 27, fixed in Phase 10.8).
