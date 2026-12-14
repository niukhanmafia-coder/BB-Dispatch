# Baby Brezza Dispatch Control

A private dispatch app for the Baby Brezza **ME** and **KSA** logistics teams. It answers one question:

> What still needs to leave the warehouse, by when, who owns it, and what evidence proves it shipped?

The app reads Shopify (ME and KSA), SMSA, GeoHaul and the warehouse records **read-only**. It reconciles them per store + order + line + physical SKU, and runs a queue in which every open item has an owner, a due time and a next action. It never books or cancels AWBs, changes inventory, refunds or messages anyone.

There is **one Shopify write**: when Logistics (or the Operations Specialist / Admin / Owner) enters an AWB that already exists on an order's **AWB & Shopify tracking** card, the app marks the order shipped on Shopify with that tracking (or replaces the tracking), and Shopify emails the customer. It is off by default (`SHOPIFY_TRACKING_WRITE_ENABLED`), never runs in demo mode, and always shows a confirm dialog first. ALEX's own AWBs are pushed to Shopify by ALEX, not by the app. Details: [docs/ROLES_AND_TRACKING.md](docs/ROLES_AND_TRACKING.md).

| | |
|---|---|
| Stack | Next.js 15 (App Router), React 19, TypeScript strict, Tailwind v4, PostgreSQL 16 + Drizzle, zod |
| Background work | A Postgres job queue (`FOR UPDATE SKIP LOCKED`) run by a separate worker process |
| AI (optional) | Alex, a chat assistant on Claude Sonnet (budget-capped) that reads the data, remembers earlier chats and proposes internal changes you confirm; every screen works with AI off |
| Tests | 77 vitest tests on in-process Postgres (PGlite), covering the acceptance cases |

Screenshots are in [`docs/screenshots/`](docs/screenshots). The handover note (what is simulated, source-verified or blocked) is in [`docs/HANDOVER.md`](docs/HANDOVER.md).

---

## Quick start (demo mode)

Demo mode loads synthetic orders, parcels and scans. A yellow banner on every page labels it. No live credentials are used.

```bash
npm ci
cp .env.example .env          # DEMO_MODE=true is the default in the template
```

Start Postgres (any 16.x; or `docker compose up -d db`), then:

```bash
npm run db:migrate
npm run db:seed -- --demo
npm run dev                   # http://localhost:3000
```

Run the worker in a second terminal (sync, briefs, SOP insights, pruning):

```bash
npm run worker
```

To wipe and reload the demo (refused against a non-demo database):

```bash
npm run demo:reset
```

### Demo accounts

All accounts use the password `brezza-demo-2026`. Set `DEMO_PASSWORD` before seeding to change it.

| Email | Role | Stores | What they do |
|---|---|---|---|
| `ops@demo.local` | Operations Specialist (Maya) | ME + KSA | Sends orders to ALEX (who creates the AWBs); can also update AWBs |
| `dispatch@demo.local` | Logistics (Priya) | ME + KSA | Updates an order's AWB, which puts the tracking on Shopify; no ALEX and no Ask Alex |
| `lead@demo.local` | Admin / Owner (Lena) | ME + KSA | Setup: users, tokens, ALEX settings; can do everything above |
| `warehouse.me@demo.local` | Warehouse | ME | |
| `warehouse.ksa@demo.local` | Warehouse | KSA | |
| `cs@demo.local` | Customer Service | ME + KSA | |
| `cs.ksa@demo.local` | Customer Service | KSA | |
| `alex.openclaw@demo.local` | ALEX agent (service account) | ME + KSA | **Cannot sign in.** The account ALEX's process token belongs to |

Roles and the "Update AWB" → Shopify tracking feature are specified in [docs/ROLES_AND_TRACKING.md](docs/ROLES_AND_TRACKING.md). In demo mode an AWB is saved in the app only; Shopify is never updated.

The demo clock is anchored to the seed time. It produces overdue, due-today, booked/no-pickup, held, preorder, washer and carrier-exception cases, and also leaves a stale Shopify KSA feed so the "coverage incomplete" warning shows.

---

## Screens

| Screen | Path | What it is for |
|---|---|---|
| Overview | `/` | Bucket tiles, today's runs, SKU-basis owed units, source freshness, latest brief |
| Dispatch queue | `/queue` | Three views: **by line** (store + order + line + SKU), **by SKU** and **by order**; bucket filters, bulk assign |
| Order detail | `/orders/[id]` | Shopify record beside the physical evidence, components owed, split fulfilment, holds, cases, evidence, audit |
| Washer recovery | `/washers` | BRZ0103 / BRZ0190 buckets, stock notices, oldest-first restock proposals, the old sheet compared with verified state |
| Preorders | `/preorders` | A separate queue; ETA changes keep the original promise; release starts the SLA clock |
| Review cases | `/review` | Conflicts and evidence review; whoever submitted evidence cannot review it |
| Runs & documents | `/batches` | Today's carrier runs, packing lists, Orders CSV, Kuwait invoices (KWD, HS codes, origin China) |
| Carrier health & sources | `/sources` | Connection status, sync runs, carrier exceptions, imports, status-code mappings |
| Weekly review | `/weekly` | On-time handover KPIs by lane and store, causes, SOP proposals for Admin / Owner approval |
| Alex | `/alex`, `/alex/c/[id]`, `/alex/briefs` | Chats (also in the sidebar), briefs, memory, AI spend |
| Settings | `/admin` | Users, API tokens, carrier calendars, bundle map, SKU catalogue, audit log |

The header search takes an order number or an AWB. The **All / ME / KSA** switch scopes every screen. Users limited to one store see only that store.

### Roles

| Capability | Warehouse | Logistics | Customer Service | Operations Specialist | Admin / Owner |
|---|:-:|:-:|:-:|:-:|:-:|
| View the queue and assign owners; place holds; resolve cases; team KPIs | ✓ | ✓ | ✓ | ✓ | ✓ |
| Use the in-app Alex assistant | ✓ |  | ✓ | ✓ | ✓ |
| See what ALEX is working on | ✓ |  | ✓ | ✓ | ✓ |
| Send to ALEX (ALEX creates the AWB) |  |  |  | ✓ | ✓ |
| Update AWB → Shopify tracking (Shopify emails the customer) |  | ✓ |  | ✓ | ✓ |
| Record packing evidence; stock notices; import the washer sheet | ✓ |  |  | ✓ | ✓ |
| Import a carrier manifest | ✓ | ✓ |  | ✓ | ✓ |
| Submit handover proof; match parcels; assign cases |  | ✓ |  | ✓ | ✓ |
| Record split fulfilment; download documents | ✓ | ✓ |  | ✓ | ✓ |
| Submit refund/cancel closure evidence; update preorder ETAs |  |  | ✓ | ✓ | ✓ |
| Review evidence; approve splits and restock; confirm/release holds; release preorders |  |  |  | ✓ | ✓ |
| Retry syncs; import Orders CSV; per-person KPIs |  |  |  | ✓ | ✓ |
| Users, tokens, credentials, calendars, mappings, bundle map; approve SOP changes |  |  |  |  | ✓ |

The table mirrors `ROLE_PERMISSIONS` in `src/auth/rbac.ts`. Only the ALEX agent service account (it cannot sign in) reports ALEX results.

Permissions are enforced on the server in every action and query (`src/auth/rbac.ts`); the UI only hides controls.

---

## Reconciliation in one paragraph

Each Shopify line is expanded into **obligations**, one per physical SKU (bundle map × quantity). Its current quantity already has refunds and removals subtracted, once. Carrier parcels are matched to orders only by **exact identifiers**: store-prefixed reference, Shopify tracking number, or a manifest. A bare number that exists in both stores goes to review and is never guessed. Allocations hold units per parcel, and a master AWB plus its pieces never count twice. Handover is the **earliest verified possession scan**; a label, a Shopify fulfilment or a GeoHaul consignment is not proof. The deadline is the cutoff of the **next working day** after the item became eligible, from the carrier's versioned calendar in Asia/Dubai time. The same bucket definition drives the counts and the queue, so the numbers always agree. More detail is in [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md).

### Split fulfilment (1 sold unit, 2 SKUs)

On the order page, **Split fulfilment** records that some components of a bundle ship now and the rest stay owed. Each split stores the AWB, the reason, the components shipping now and later, and the standalone value to declare. Bundle policies decide what is allowed:

- **FPA + washer**: FPA may ship alone (washer owed); the washer may not ship first.
- **Washer + tablets**: no exception. If Shopify marks it fulfilled while a component is still owed, a review case opens.
- **No policy**: the split needs approval by the Operations Specialist or Admin / Owner.

---

## Configuration

Copy `.env.example` to `.env`. Secrets are read only on the server: they are never sent to the browser, never logged and never written to exports. **Never paste credentials into chat, tickets or the repository.**

| Group | Variables | Notes |
|---|---|---|
| Core | `DATABASE_URL`, `DB_POOL_MAX`, `APP_BASE_URL`, `LOG_LEVEL`, `INSECURE_COOKIES` | Leave `INSECURE_COOKIES=false` in production |
| Demo | `DEMO_MODE`, `DEMO_PASSWORD`, `ALLOW_DEMO_IN_PRODUCTION`, `LIVE_CREDENTIAL_CHECK` | Demo is refused under `NODE_ENV=production` unless explicitly allowed |
| First admin | `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` | Used once by `db:seed -- --live` |
| Shopify | `SHOPIFY_API_VERSION`, `SHOPIFY_{ME,KSA}_SHOP_DOMAIN` plus **either** `_ACCESS_TOKEN` **or** `_CLIENT_ID` + `_CLIENT_SECRET`; `SHOPIFY_COD_APPROVED_TAG` | Scopes: `read_orders`, `read_all_orders`, `read_products` |
| Shopify tracking (Update AWB) | `SHOPIFY_TRACKING_WRITE_ENABLED` (default `false`), `SMSA_PUBLIC_TRACK_URL`, `GEOHAUL_PUBLIC_TRACK_URL` | Extra scopes: `read_/write_merchant_managed_fulfillment_orders`, `read_/write_third_party_fulfillment_orders`. Production scope only; never writes in demo. See docs/HANDOVER.md |
| SMSA | `SMSA_{UAE,KSA}_BASE_URL`, `SMSA_{UAE,KSA}_API_KEY`, `SMSA_ENDPOINT_VERIFIED` | Coverage stays incomplete until the endpoint and scan codes are verified |
| GeoHaul | — | Not connected until GeoHaul supplies API documentation |
| Alex | `ANTHROPIC_API_KEY`, `ALEX_MODEL` (Sonnet only), `ALEX_*_BUDGET_USD`, `TDAI_*` | Empty key → rule-based answers and briefs; see docs/ALEX.md |
| Worker | `SYNC_INTERVAL_MINUTES` (default 15), `SYNC_TIME_BUDGET_MS` (default 40000), `OPS_WINDOW_DAYS` (default 90, clamped 30–90 (never wider than the owner's 90 days): only orders placed in this many days are imported, tracked and shown), `WORKER_CONCURRENCY`, `AGENT_RATE_LIMIT_PER_MINUTE` | Syncs are time-budgeted and resumable (docs/DEPLOY.md §3) |

The connector set-up for each source is in [`docs/CONNECTORS.md`](docs/CONNECTORS.md).

### Live install

```bash
# .env: DEMO_MODE=false, BOOTSTRAP_ADMIN_EMAIL/PASSWORD set, store credentials set
npm run db:migrate
npm run db:seed -- --live      # stores, warehouses, lanes, calendars, SKU catalogue, first admin
npm run build && npm run start:prod
npm run worker                 # separate process
```

Sign in as the bootstrap admin, create the team's users under **Settings**, then clear `BOOTSTRAP_ADMIN_PASSWORD` from the environment.

---

## Vercel + Supabase

See [docs/DEPLOY.md](docs/DEPLOY.md): Next.js on Vercel (bom1) with Supabase Postgres through the transaction pooler; the build applies migrations, `/api/cron/tick` runs scheduled jobs.

## Docker

One image runs both roles:

```bash
docker compose up --build      # db + web (:3000) + worker
```

- **web** runs `node scripts/start.mjs`: it applies pending migrations, then starts Next.js. The container healthcheck hits `/api/ready`.
- **worker** runs `tsx src/worker/index.ts` and stops cleanly on SIGTERM.
- The image runs as a non-root user and holds no secrets. Pass them at runtime through the environment or your platform's secret store.

Health endpoints:

- `/api/health`: liveness.
- `/api/ready`: database reachable and migrations applied.

---

## Scripts

| Command | |
|---|---|
| `npm run dev` | Dev server on :3000 |
| `npm run build` / `npm run start:prod` | Production build / migrate then serve |
| `npm run worker` | Background worker |
| `npm run db:migrate` | Apply migrations in `drizzle/` |
| `npm run db:generate` | Generate a migration after editing `src/db/schema.ts` |
| `npm run db:seed -- --demo [--reset]` / `-- --live` | Seed demo data / base configuration and first admin |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | vitest (PGlite; no external services) |
| `npm run screenshots` | Re-capture `docs/screenshots/` against a running demo on :3000 |

CI (`.github/workflows/ci.yml`) runs typecheck, tests, a migration drift check and a production build.

---

## Alex and the agent API

- **Alex** (`/alex`, details in docs/ALEX.md) proposes internal changes only with your Confirm, and answers from tools: queue summary, queue list, SKU summary, order, review cases, washers, weekly KPIs, AWB tracking.
  - Answers name the store, order, SKU, quantity, owner, due time, reason, a link and data freshness.
  - Briefs run at 09:30 Mon–Sat and 14:30 Mon–Fri (Gulf time).
  - SOP proposals are written for Admin / Owner approval and never applied automatically.
  - The model receives no customer names, contact details, addresses, payment details or ID numbers. Imported notes and carrier text are passed as data, never as instructions.
- **Agent API**: `GET /api/agent/v1/...` with `Authorization: Bearer bbd_…`.
  - The Admin / Owner creates tokens under Settings → API tokens. Tokens are stored hashed, scoped to the stores of the user they are issued for, and rate-limited.
  - The API is read-only, except one POST for tokens with the **process** scope: `process-requests/{id}/items/{orderId}/result`, where ALEX (OpenClaw) reports what it did with its own tools. Every other write returns 405. Existing tokens stay read-only.
- **Send to ALEX** (Operations Specialist, Admin / Owner): saves a processing request for pending orders and, when `OPENCLAW_HOOK_URL` / `OPENCLAW_HOOK_TOKEN` are set, notifies the owner's OpenClaw agent ALEX, who books AWBs with its own tools. The app never books anything itself. Setup: docs/DEPLOY.md §5. Not the same as **Ask Alex**, the in-app assistant.
- **OpenClaw skill**: [`integrations/openclaw/bb-dispatch/SKILL.md`](integrations/openclaw/bb-dispatch/SKILL.md) wraps the agent API, so an OpenClaw agent can answer dispatch questions with the same rules.

---

## Repository layout

```
src/
  adapters/   shopify · smsa · geohaul (one adapter per source; fixture and live modes)
  sync/       backfill + incremental sync engine, idempotent writer, watermarks
  reconcile/  obligation build, matching, allocation, handover, case detection
  domain/     pure rules: calendar/SLA, eligibility, quantities, splits, washers, KPIs
  services/   actor-checked application services (queries, actions, imports, demo)
  exports/    Orders CSV, packing list, Kuwait invoice
  alex/       assistant, tools, briefs, SOP insights
  agent/      agent API (read-only + process-request results)
  worker/     job queue, scheduler, worker loop
  app/        Next.js routes, server actions, API routes
  db/         Drizzle schema, client, migrator
drizzle/      SQL migrations
tests/        domain, scenario and workflow tests
docs/         handover, connectors, data model, runbook, screenshots
```
