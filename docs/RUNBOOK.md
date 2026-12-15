# Runbook

## Daily rhythm (Gulf time)

| Time | What happens | Who |
|---|---|---|
| Every 15 minutes (`SYNC_INTERVAL_MINUTES`, GitHub Actions → `/api/cron/tick`) | Syncs Shopify ME, Shopify KSA, then carriers within ~50 s, then reconciles; retries failed messages to ALEX; unfinished work continues on the next tick | automatic |
| Through the day | Keep the **Board** (`/`) moving and the **Funnel** at zero stuck. Send *Ready to process* orders to ALEX; create task cards (e.g. FOC AWBs) | Operations Specialist, Admin |
| Through the day | Confirm the SKUs of new KSA AWBs on **KSA AWB check** | Logistics |
| 10:00 Mon–Sat, 15:00 Mon–Fri | SMSA runs | Warehouse, Logistics |
| 16:00 Mon–Fri (Sat 13:00) | Handover cutoff. Anything not scanned by then is late. | — |
| 03:00 | Pruning: old sessions and finished jobs; task-card recipients and ALEX's files 30 days after the work closed | automatic |

## Pages and who uses them

| Page | Path | Who sees it |
|---|---|---|
| Board | `/` | everyone (`queue.view`); task cards only with `openclaw.view` (not Logistics) |
| Funnel | `/funnel` | everyone |
| Pre-orders | `/preorders` | everyone can see; Admin and Operations Specialist add / edit / release (`preorder.release`) |
| KSA AWB check | `/awb-check` | Logistics, Operations Specialist, Admin (`awb.contents`) |
| Chat with ALEX | `/chat` | Operations Specialist, Admin (`openclaw.send`) |
| POD export | `/pod` | Warehouse, Logistics, Operations Specialist, Admin (`docs.download`) |
| Settings | `/settings` | Admin (everything); Operations Specialist (Sync now; no admin sections) |
| Order | `/orders/[id]` | from a board card or ALEX's message: lines, parcels and tracking, Update AWB, Send to ALEX, files from ALEX |

## Common situations

**A source shows Stale or Coverage incomplete**

1. Open **Settings → Connections**. The latest sync run shows the error and the record counts.
2. Auth errors (401/403) are not retried. Check the credentials in the server environment.
3. Throttling and 5xx errors are retried automatically. A failed run never advances the watermark, so nothing is skipped.
4. **Sync now** (Admin, Operations Specialist) runs the source at once for up to ~35 s. If it says "continuing on the next sync", press the button again (it says **Continue sync** while a Shopify import is part-way) or leave it to the 15-minute schedule — it picks up where it stopped. Orders listed as "could not be read completely" are re-read on their own; check them in Shopify if they stay listed.
5. Until the source recovers, the header warns that figures may be incomplete. Treat counts as a lower bound.

**A card is stuck**

The card says why (e.g. "With ALEX for 6 h – no AWB yet"). Thresholds: New / Ready > 24 h,
Sent to ALEX > 4 h, AWB created > 48 h without pickup, Picked up > 2 days, In transit > 5 days;
Exception always; Pre-order hold always (amber: waiting on stock). Open the card, fix the cause,
and the card moves by itself once Shopify, the carrier, ALEX or the team records something.

**ALEX did not get the message**

The card or chat shows "not delivered" with the reason. Fix the named `OPENCLAW_*` setting
(docs/DEPLOY.md §5) and press **Retry sending**; busy / rate-limit / gateway errors are retried
automatically (≤ 5 tries within 24 h). Without a hook, ALEX collects the work with its token.

**ALEX reported failed on a task card**

The card is in **Exception** with ALEX's note. Send it to ALEX again from the card (ALEX gets
a new message), or cancel it.

**Pre-order stock arrived**

On **Pre-orders**, **Release** the SKU. Its held orders move back to *Ready to process*
(release runs a reconcile).

**KSA AWB contents**

KSA AWBs come from GeoHaul through Shopify. On **KSA AWB check**, confirm the SKU × qty in
each AWB (prefilled from the Shopify fulfilment); quantities cannot exceed what is still owed.

**POD file**

On **POD export**, pick a date range inside the last 60 days, the store and the basis
(fulfilled or delivered date), then download `POD_<from>_<to>.xlsx`
(AWB | Quantity | SKU | Order ID).

**Unmapped carrier code**

An admin maps the code under **Settings → Status mappings**, and marks it verified only once
the carrier confirms its meaning.

## Operations

| Task | How |
|---|---|
| Health | `GET /api/health` (liveness), `GET /api/ready` (DB + migrations) |
| Logs | JSON lines on stdout (`LOG_LEVEL`). No secrets or personal data are logged. |
| Migrations | Applied on web start by `scripts/start.mjs`, or run `npm run db:migrate`. After a schema change run `npm run db:generate` and commit the SQL. CI fails on drift. |
| Backups | Standard Postgres backups (`pg_dump`, or the managed service's snapshots). The app holds no state outside Postgres. |
| Users | Settings → Users: create, change role or store scope, deactivate. Deactivation ends that user's sessions. |
| Agent tokens | Settings → Agent tokens (ALEX). The token is shown once. Revoke from the same page. |
| Worker stuck | Jobs that fail retry with backoff (attempts² minutes). Restart the worker; jobs are claimed with `SKIP LOCKED`, so a second worker is safe. |
| Rotate secrets | Change the environment variable and restart web and worker. Shopify client-credential tokens refresh by themselves. |

## Security notes

- Sessions are httpOnly, SameSite=Lax cookies; Secure in production.
- Passwords are hashed with bcrypt.
- Responses carry CSP with a per-request nonce, HSTS in production, frame-ancestors none, nosniff and a strict referrer policy.
- Every server action checks role and store scope. The UI hides what a role cannot do, but that is not the protection.
- The app's only external write is **Update AWB** → Shopify tracking (off unless `SHOPIFY_TRACKING_WRITE_ENABLED=true`). It never writes to SMSA, GeoHaul or the Google Sheet; ALEX books AWBs with its own tools.
- Task-card recipients are encrypted at rest and wiped 30 days after the task closes; ALEX's files are deleted on the same schedule.
