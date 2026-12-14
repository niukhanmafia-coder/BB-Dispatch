# Runbook

## Daily rhythm (Gulf time)

| Time | What happens | Who |
|---|---|---|
| Every 15 minutes (`SYNC_INTERVAL_MINUTES`, GitHub Actions → `/api/cron/tick`) | Syncs Shopify ME, Shopify KSA, then carriers within ~50 s, then reconciles; unfinished work continues on the next tick | automatic |
| 09:30 Mon–Sat | Morning brief: overdue, due today, 10:00 run, booked/no pickup, washers, stale sources | Alex → Dispatch, Lead |
| 10:00 Mon–Sat | SMSA run. Pack and book from **Queue → Due today / Overdue**; print the packing list from **Runs & documents** | Warehouse, Dispatch |
| 14:30 Mon–Fri | Afternoon brief: what will miss the 15:00 run / 16:00 cutoff | Alex |
| 15:00 Mon–Fri | SMSA run | Warehouse, Dispatch |
| 16:00 Mon–Fri (Sat 13:00) | Handover cutoff. Anything not scanned by then is late. | — |
| 18:00 | SOP insights proposed from recurring case causes (Lead approves or rejects in **Weekly review**) | automatic → Lead |
| 03:00 | Pruning of old sessions and finished jobs | automatic |

## Common situations

**A source shows Stale or Coverage incomplete**

1. Open **Carrier health & sources**. The latest sync run shows the error and the record counts.
2. Auth errors (401/403) are not retried. Check the credentials in the server environment.
3. Throttling and 5xx errors are retried automatically. A failed run never advances the watermark, so nothing is skipped.
4. **Sync now** (Lead/Admin) runs the source at once for up to ~35 s. If it says "continuing on the next sync", press the button again (it says **Continue sync** while a Shopify import is part-way) or leave it to the 15-minute schedule — it picks up where it stopped. Orders listed as "could not be read completely" are re-read on their own; check them in Shopify if they stay listed.
5. Until the source recovers, the header warns that figures may be incomplete. Treat counts as a lower bound.

**Booked, no pickup**

- The AWB exists but there is no verified possession scan. Chase the carrier, or rebook the collection.
- A Shopify fulfillment does not clear it.
- If the carrier collected but never scanned, Dispatch submits handover proof (signed pickup sheet). A Lead reviews it.

**Review case**

Each case has an owner role, a due time and a next action.

| Case type | What to do |
|---|---|
| Ambiguous reference | Use **Manual match** on the case and pick the exact order. |
| Duplicate AWB / orphan parcel | Confirm with the carrier, then match or close with a reason. |
| Unmapped code | An admin maps the code under Settings → Status mappings, and marks it verified only once the carrier confirms its meaning. |
| Declared-value mismatch | Correct the declared value on the AWB with the carrier before collection. |

**Washer out of stock**

1. Record a stock notice (Washer recovery → Stock notices).
2. When stock arrives, record the restock and **Propose releases**.
3. A Lead approves the oldest-first proposals. Approved items move to *Release needed*.

**Bundle that must ship in parts**

On the order, open **Split fulfilment**. Choose the components shipping now, the reason and the AWB.

- FPA + washer is pre-approved; the standalone FPA value must be declared.
- Other bundles need Lead approval.
- The deferred component stays owed until it has its own verified handover.

**Kuwait shipment**

**Runs & documents → Kuwait invoices** generates the commercial invoice:

- values in KWD, 3 decimals;
- HS code and origin (China) from the SKU catalogue.

Missing HS codes are listed. Fix them in Settings → SKU catalogue before printing.

## Operations

| Task | How |
|---|---|
| Health | `GET /api/health` (liveness), `GET /api/ready` (DB + migrations) |
| Logs | JSON lines on stdout (`LOG_LEVEL`). No secrets or personal data are logged. |
| Migrations | Applied on web start by `scripts/start.mjs`, or run `npm run db:migrate`. After a schema change run `npm run db:generate` and commit the SQL. CI fails on drift. |
| Backups | Standard Postgres backups (`pg_dump`, or the managed service's snapshots). The app holds no state outside Postgres. |
| Users | Settings → Users: create, change role or store scope, deactivate. Deactivation ends that user's sessions. |
| Agent tokens | Settings → API tokens. The token is shown once. Revoke from the same page. |
| Calendars | Settings → Calendars: add a new version with an effective date; past deadlines keep the version they used. |
| Worker stuck | Jobs that fail retry with backoff (attempts² minutes). Restart the worker; jobs are claimed with `SKIP LOCKED`, so a second worker is safe. |
| Rotate secrets | Change the environment variable and restart web and worker. Shopify client-credential tokens refresh by themselves. |

## Security notes

- Sessions are httpOnly, SameSite=Lax cookies; Secure in production.
- Passwords are hashed with bcrypt.
- Responses carry CSP with a per-request nonce, HSTS in production, frame-ancestors none, nosniff and a strict referrer policy.
- Every server action checks role and store scope. The UI hides what a role cannot do, but that is not the protection.
- The app has no write path to Shopify, SMSA, GeoHaul or the Google Sheet.
