# Handover note

Date: 9 December 2026
Branch: `claude/awesome-franklin-8hjw9u`

> **Update, 15 December 2026 — pivot (docs/PIVOT.md).** The old pages (Today / Orders
> table, Needs action, Queue, Washers, Review, Batches / Runs & documents, Weekly, Team,
> Search, Requests to ALEX) and the in-app Anthropic assistant **Ask Alex** were removed.
> The app is now: **Board** (`/`, Kanban of order and task cards), **Funnel** (`/funnel`,
> 3D), **Pre-orders**, **KSA AWB check**, **Chat with ALEX** (`/chat`), **POD export**,
> **Settings**, plus the order page and login. ALEX is the owner's OpenClaw agent: task
> cards, chat and the document callback are in docs/ALEX.md. Migrations 0010 (new tables)
> and 0011 (one re-read of the Shopify window) are applied by the build.
> `ANTHROPIC_API_KEY`, `ALEX_ENABLED`, `ALEX_MODEL` and the other `ALEX_*` / `TDAI_*`
> variables are no longer used: delete them from Vercel. Where the text below names a
> removed page, the status of the underlying logic is unchanged.

Baby Brezza Dispatch Control is a working application:

- database and migrations;
- sign-in with roles (Admin / Owner, Operations Specialist, Logistics, Warehouse, Customer Service) and store scope; the ALEX agent is a token-only service account;
- "Update AWB" on the order page: Logistics records an existing AWB and the app puts it on the Shopify order as tracking (Shopify emails the customer). Off until the owner switches it on (below, §1b);
- queue, order, washer, preorder, review, documents, carrier-health, weekly and Alex screens;
- background worker;
- agent API (read-only, plus process-request results for process-scope tokens) and OpenClaw skill;
- plain-language Orders dashboard, Needs action, Team performance and "Send to ALEX" (docs/OPS_DASHBOARD.md);
- 77 automated tests;
- a Docker image verified to migrate, serve and run the worker.

It has **not** been deployed and **no live credentials** have been used. The status of each part is below.

## Status legend

| Status | Meaning |
|---|---|
| **Simulated** | Runs end-to-end on synthetic fixtures (demo mode, tests). Logic is real; the data is not. |
| **Source-verified** | Built against the source's published documentation or schema. Not yet run against the live account. |
| **Blocked** | Cannot be completed without something from a third party. The app shows *Not connected* or *Coverage incomplete* instead of guessing. |

## Status by area

| Area | Status | Notes |
|---|---|---|
| Shopify ME / KSA order sync | **Source-verified** | Admin GraphQL orders query, refunds, fulfillments, throttle handling, client-credentials and access-token auth, all checked against the documented schema. Needs the store credentials in `.env` (see below). |
| Shopify Orders CSV import (historical) | **Simulated** | Tested on synthetic CSV; never overwrites API data. Check with a real export. |
| SMSA tracking (UAE, KSA) | **Source-verified / coverage incomplete** | Built to SMSA's published tracking API shape. Base URL, auth and scan codes are not confirmed by SMSA. Handover cannot be established from SMSA scans until the pickup code is mapped and verified. |
| SMSA AWB label PDFs | **Blocked** | No verified read-only label endpoint, and the app must not create AWBs. Labels stay in the SMSA portal; AWB numbers are tracked by paste or manifest import. |
| GeoHaul | **Blocked** | No API documentation. Shows *Not connected*; consignment creation is never treated as pickup. Handover via reviewed evidence only (Operations Specialist or Admin / Owner). GeoHaul calendar is a labelled placeholder. |
| Warehouse packing manifest | **Simulated** | CSV import with row-level errors and idempotent re-import. Map the column names to the real manifest. |
| Washer sheet comparison | **Simulated** | Reference-only import with typo/stale-row reporting. Never written back. |
| Reconciliation (line, SKU, order bases) | **Simulated** | Exercised by the scenario tests and the demo dataset. |
| Split fulfilment for 1-unit/2-SKU bundles | **Simulated** | FPA + washer pre-approved; washer + tablets has no exception; other bundles need approval by the Operations Specialist or Admin / Owner. |
| SLA calendars | **Simulated** | SMSA SOP times encoded and versioned. **Saturday cutoff is assumed 13:00. Confirm it.** |
| Documents | **Simulated** | Orders CSV, packing list and Kuwait invoice (KWD, HS codes, origin China). HS codes and SKUs in the catalogue are placeholders. |
| Ask Alex (in-app AI) | **Removed** | Removed in the pivot. Its env vars are no longer read; its tables are kept, unused. |
| Task cards, Chat with ALEX, ALEX's files | **Simulated** | Encrypted recipient, hook messages without personal data, result / document / chat callbacks, 30-day purge. Tested with a fake gateway; no live OpenClaw call. |
| Board, funnel, pre-order SKUs, KSA AWB check, POD export | **Simulated** | Tested on the demo data (`kanban*`, `funnel`, `preorder-skus`, `ksa-awb`, `awb-check-page`, `preorders-pod-pages` tests). |
| Agent API + OpenClaw skill | **Simulated** | Hashed bearer tokens, store scope, rate limit, GET only except the process-scope result POST. Tested in-process. |
| Send to ALEX (OpenClaw hook) | **Simulated** | Requests saved and audited; outbound `/hooks/agent` POST tested against a fake gateway only. No live OpenClaw gateway was called. |
| Auth, RBAC, audit | **Simulated** | Enforced server-side; tested. |
| Docker / CI | **Verified locally** | The image was built and run: migrations applied, `/api/ready` ready, worker synced and shut down cleanly. The CI workflow was not run on GitHub. |

## Acceptance cases → tests

All tests live in `tests/`; `npm test` runs the 77 of them.

| Requirement | Test(s) |
|---|---|
| Stores never merge; store-scoped users | `scenarios › stores never merge` (3 tests) |
| Exact matching only; ambiguous → review | `domain › exact-identifier matching`; `scenarios › conflicts go to review` |
| No master/piece double counting | `domain › quantities › master + piece …`; `scenarios › master AWB with pieces …` |
| Refunds subtracted once | `domain › partial refund is subtracted once`; `scenarios › one of two washers refunded …` |
| Handover = verified possession scan; label ≠ pickup; GeoHaul creation ≠ pickup | `domain › handover evidence …`; `scenarios › carrier evidence` |
| SLA in Asia/Dubai, next working day, versioned calendars, Sunday closed | `domain › SLA deadlines` (8 tests) |
| Every item has owner, due time/reason, next action | `scenarios › every open item has an owner role …` |
| Counts equal the queue on line, SKU and order basis | `scenarios › counts match the queue` |
| Washer FPA exception; washer + tablets none; restock oldest-first | `domain › bundle split rules`, `domain › washers`; `scenarios › washer recovery & bundles` |
| Split fulfilment on a bundle | `workflows › split fulfillment on a 1-unit, 2-SKU bundle …` |
| Preorders separate; release starts SLA | `scenarios › preorders stay out of the SLA queue …`; `workflows › preorder …` |
| Oman consignee ID status only | `domain › Oman consignee ID`; `scenarios › Oman consignee ID …` |
| COD approval | `scenarios › COD not approved is blocked …` |
| Sync: idempotent, bounded retries, failed run keeps watermark | `scenarios › sync resilience`, `HTTP retries are bounded` |
| Ledger is reference only | `scenarios › ledger is reference only` |
| Imports report bad rows, idempotent | `workflows › imports` |
| RBAC; submitter cannot review own evidence | `workflows › RBAC and store scope` |
| Holds audited | `workflows › hold → on hold; release …` |
| Alex read-only, works without AI, minimal data, links resolve | `workflows › Alex …` (3 tests) |
| Agent API auth and scope | `workflows › agent API` |
| Worker scheduling, dedupe, backoff | `workflows › worker` |
| Order stages, late rules (plain language) | `order-stage` |
| Orders board: every stage in both stores, tile counts = rows, scope, search, no PII | `ops-board` |
| Team performance KPIs and per-person table | `team-kpi` |
| Send to ALEX: permissions, eligibility, never twice, 24 h expiry, hook shape, no PII, token never stored | `openclaw` |
| ALEX result reporting via agent API (scopes, 400/403/404/409/413/415, idempotent) | `agent-process` |

Screenshots (pre-pivot pages) are in `docs/screenshots/`. A smoke run (before the pivot) over every page for three roles returned 200 with no browser errors and no horizontal overflow at phone width.

## What is needed to go live

### 0. Going live on Vercel (first day)

Full steps: docs/DEPLOY.md §3–§4. In short:

1. **First sign-in** as the bootstrap admin (`BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD`).
2. **Remove `BOOTSTRAP_ADMIN_PASSWORD`** from Vercel and redeploy.
3. **Automatic sync (every 5 minutes):** run the Supabase SQL in docs/DEPLOY.md §3a once. It enables `pg_cron` + `pg_net`, creates a scheduler key inside Postgres (kept only in Supabase Vault; the app stores its SHA-256 in `scheduler_keys`) and calls `/api/cron/tick` every 5 minutes. Vercel's own cron still runs once a day as a backstop; the GitHub Actions workflow is optional (`CRON_SECRET` repository secret). Settings → Connections shows "Last automatic sync" and warns when none ran in the last 30 minutes; docs/DEPLOY.md §3c lists what to check then.
4. **Settings → Connections → Sync now** for Shopify ME, Shopify KSA, SMSA UAE and SMSA KSA. The first Shopify import reads orders placed in the last 60 days only (`OPS_WINDOW_DAYS`, default 60); Dispatch imports, tracks and shows only those orders, and older ones are kept but hidden and not tracked. It saves its place every page, so a large store takes several presses or ticks: the button says **Continue sync** and the row shows "Importing … N orders so far" until each source shows **Live** with a recent "Last success". Orders that could not be read completely are listed on the row and re-read on their own.
5. **Create the Logistics and Operations Specialist users** in Settings → Users (stores ME + KSA).

### 1. Shopify, per store

- A custom-app Admin API access token, **or** the client ID and secret of a Dev Dashboard app installed on the store.
- Scopes: `read_orders`, `read_all_orders`, `read_products`, plus the four fulfillment scopes in §1b for "Update AWB".
- Put them in the server's `.env` or secret store as `SHOPIFY_ME_*` / `SHOPIFY_KSA_*`. **Do not send them by chat or email.**
- Confirm the COD-approved order tag.

### 1b. Switching on "Update AWB" → Shopify tracking (owner steps)

Until these steps are done, an AWB entered on an order is **saved in the app only** and the card says why. Full design: docs/ROLES_AND_TRACKING.md (§I has the owner decisions).

1. **Add the scopes, once.** In the Shopify Dev Dashboard open the app, create a new **version**, and add these as **required** scopes (not optional – approving a version grants only its required scopes):
   - `read_merchant_managed_fulfillment_orders`, `write_merchant_managed_fulfillment_orders`
   - `read_third_party_fulfillment_orders`, `write_third_party_fulfillment_orders`
   - keep `read_orders`, `read_all_orders`, `read_products`. Never add `write_orders`, `write_fulfillments`, inventory, refund or cancel scopes.
   Then **Release** the version.
2. **Approve on both stores.** On the ME and the KSA store: Settings → Apps → the app → "New access requested" → Review access → **Update**. No reinstall; the client ID and secret stay the same. A redeploy picks up the new token at once (otherwise the app refreshes it by itself within minutes).
3. **Check.** Settings → "Check live credentials" should say *Tracking updates: allowed* for ME and KSA. Settings also shows a "Shopify tracking updates" line per store.
4. **Avoid double emails.** Switch off any other app (SMSA, GeoHaul, AfterShip-style) that fulfils orders or sends its own tracking emails. ALEX pushes its own AWBs to Shopify; the app never re-sends an AWB that Shopify already shows, so the customer is not emailed twice.
5. **Vercel env (Production scope only).**
   - `DATABASE_URL` set to the real Postgres; `DEMO_MODE` and `DEMO_EMBEDDED_DB` unset or `false` (the app never writes in demo or on the embedded demo database).
   - `SHOPIFY_TRACKING_WRITE_ENABLED=true` – set it **only in the Production environment scope**, never Preview or Development (the app also refuses on a non-production deployment). Redeploy.
   - Optional: `SMSA_PUBLIC_TRACK_URL` (https) once SMSA gives an official tracking link. Without it SMSA tracking goes to Shopify with no link; GeoHaul always gets its public link.
   - **To switch it off instantly:** set `SHOPIFY_TRACKING_WRITE_ENABLED=false` and redeploy.
6. **First live test.** Make one order per store to your own email, wait for it to sync, then enter an AWB on it as the Logistics user. Check the customer email, the tracking link, and that a correction replaces the number.
7. **Accounts.** In Settings → Users: create the Operations Specialist and the Logistics user (stores ME + KSA). Change the ALEX user to "ALEX agent (service account)" and issue its **process** token there (a process token on any other role shows a warning and can no longer report results).

What the team sees: the order page (opened from a board card) has the order's **AWB & Shopify tracking** card. "Review & send to Shopify" opens a dialog that says in plain words what Shopify will do (items marked shipped, a hold released, a scheduled order opened, how many emails the customer may get) before anything is sent. Every attempt is in the card's History with its status; failed or unconfirmed sends have **Retry**, which checks Shopify again first.

### 2. SMSA

- Base URL, auth header and status-code list for the UAE and KSA accounts, in writing.
- The scan codes seen in live tracking are mapped and verified from SMSA's own descriptions
  (release 0012, `src/domain/smsa-status-codes.ts`). Still to confirm: "RTOPS" (Collected from
  Retail, left unverified) and any new code that raises an "Unmapped carrier status" check.
- A mapping saved in Settings → Status mappings re-maps every stored scan of that carrier at
  once; a mapping changed any other way (SQL) reaches the stored scans on the next carrier sync.

### 3. GeoHaul

- API documentation: consignments, tracking events, auth, codes, history window.
- Confirmed pickup days and cutoff.

### 4. Catalogue

- Real SKUs, the bundle map, HS codes and declared values. The demo uses placeholder SKUs such as FPA-0001.

### 5. Calendars

- Confirm the Saturday cutoff and the 2027 public holidays for UAE and KSA.

### 6. Hosting

- Managed Postgres 16, one web container and one worker container, TLS in front.
- Set `APP_BASE_URL`, `DEMO_MODE=false`, and the bootstrap admin for the first sign-in.

## Suggested pilot (2 weeks)

1. **Week 1, read-only shadow.**
   - Connect Shopify ME and KSA.
   - Import the daily SMSA manifest; keep the current sheet process running.
   - Each afternoon, compare the app's Overdue / Booked-no-pickup lists with the sheet.
   - Log every difference as a review case with a cause.
2. **Verify carrier codes.** Once SMSA confirms the codes, mark pickup codes verified. Handover then flows from scans instead of manual proof.
3. **Week 2, the app leads.**
   - Warehouse and Logistics work from the queue and packing list.
   - CS uses order detail for customer questions.
   - The Operations Specialist or Admin / Owner reviews evidence and restock proposals daily.
4. **Exit criteria:**
   - counts match the sheet, or every difference is explained;
   - no open item without an owner;
   - on-time handover rate reported weekly from verified scans;
   - the washer backlog is tracked only in the app.

## Known limitations

- Saturday SMSA cutoff (13:00) and the GeoHaul calendar are assumptions until confirmed.
- SKU codes, bundle map, HS codes and prices in the demo are placeholders.
- The Orders CSV import cannot reconstruct fulfillment line detail; the batch notes say so.
- No live OpenClaw gateway has been called; ALEX's hand-off, task cards and chat are tested against a fake gateway.
- The agent API rate limit is counted in Postgres (`api_rate_limits`), so it holds across instances.
- The screenshots in `docs/screenshots/` show the pre-pivot pages.
