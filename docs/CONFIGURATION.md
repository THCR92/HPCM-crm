# HPCM CRM configuration

Everything the CRM reads from its host (Render "Environment" settings), what each one does,
and what it costs. Settings changed inside the CRM (prices, rates, switches on admin pages)
are listed at the end.

## Environment variables

| Name | Live site | Test site | What it does |
|---|---|---|---|
| `DATABASE_URL` | from hpcm-db | from hpcm-test-db | The Postgres database. Set by the Blueprint. |
| `DATABASE_SSL` | as set | as set | `true` when the database host requires SSL. |
| `APP_PASSWORD` | set once | set once | Only used to create the first Admin account. |
| `HPCM_OUTBOUND` | `quickbooks,email,maps` | `maps` | **New (0.10.6).** What this server may contact. Unset = nothing. `all` = everything. |
| `HPCM_INSTANCE` | `live` | `test` | **New (0.10.6).** This deployment's name. The database remembers the first name that started on it; QuickBooks and email only work when the names match. |
| `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET` | set | **never** | Intuit app keys. The secret also encrypts the saved QuickBooks sign-in, so changing it means reconnecting. |
| `QBO_ENVIRONMENT` | `production` | unset | `production` = the real company; anything else = Intuit sandbox. |
| `QBO_WEBHOOK_TOKEN` | set | unset | Verifier token for QuickBooks change notices. |
| `QBO_REDIRECT_URI` | unset | unset | Overrides the sign-in return address (default `https://www.hpcmcrm.net/qbo/callback` on Render). |
| `SMTP_USER`, `SMTP_PASS` | orders@ + app password | **never** | Email sending account. |
| `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM` | optional | — | Mail server overrides (default Gmail). |
| `RELAY_HOST`, `RELAY_PORT` | optional | — | Google Workspace SMTP relay for "send as the person". |
| `QUOTE_INBOX` | optional | — | Where portal quote notices go (default info@highplainscustommetal.com). |
| `PUBLIC_URL` | unset | test URL | The site's own address in emails and links. |
| `SITE_LABEL` | unset | `TEST SITE` | Orange banner on every page. |
| `NODE_VERSION` | 22 | 22 | Node version on Render. |
| `PORT`, `RENDER`, `RENDER_GIT_COMMIT` | set by Render | set by Render | `/healthz` shows the commit. |

Test-only (never on Render): `TEST_DATABASE_URL`, `HPCM_TEST_TOKEN` (written by `npm test`),
`TEST_ADMIN_DATABASE_URL` (a Postgres login that may create databases), `KEEP_TEST_DB=1`.

## What Tyler has to do on Render (not done by code)

1. **Before the next push to live:** on the `hpcm-crm` service add `HPCM_OUTBOUND = quickbooks,email,maps`
   and `HPCM_INSTANCE = live`. Without them the live site stops sending invoices and emails
   (on purpose: it fails closed). Admin > Outside services shows the state after deploy.
2. On `hpcm-crm-test` add `HPCM_OUTBOUND = maps` and `HPCM_INSTANCE = test`, and make sure it has
   **no** `QBO_*` or `SMTP_*` values.
3. Confirm the live database's backup plan on Render (Database > Backups / Recovery):
   point-in-time recovery is only on paid database plans; check how many days it covers.
4. Keep a copy of a database export somewhere off Render (Render keeps dashboard exports 7 days).
5. Write down where the Intuit developer app keys and the Google app password are kept,
   so a reconnect doesn't depend on one person.

## Outside services and cost

| Service | Used for | Cost |
|---|---|---|
| Render web services (2) + Postgres (2) | live and test sites | Render monthly plan (unchanged by 0.10.6) |
| QuickBooks Online API | invoices, customers, payments | included with QuickBooks; no per-call fee |
| Google Workspace SMTP | email | included with Workspace |
| US Census geocoder, OSRM demo server | delivery miles and routes | free public services, no key, no guarantee of uptime |

## Settings inside the CRM

Kept in `app_settings` and changed on admin pages: machine setup fee, credit and margin rules,
schedule buffer days, delivery notices, weekly executive email, inventory aging, scrap alert,
and others. 0.10.6 adds `outbound_instance` / `outbound_claimed_by` (Admin > Outside services).
