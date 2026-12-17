# Baby Brezza Dispatch Control

A private operations app for the Baby Brezza **ME** and **KSA** teams. It shows every order of
the last 60 days on a **Kanban board** of operations and fulfilment stages, turns the stuck
ones into a **3D funnel** game (keep it at zero stuck), holds **pre-orders**, checks **KSA
AWB contents**, exports the **POD** Excel file, and hands work to **ALEX**, the owner's own
OpenClaw agent, which calls the app back with AWBs and documents. The design of this version
is in [docs/PIVOT.md](docs/PIVOT.md).

The app reads Shopify (ME and KSA), SMSA and the warehouse records **read-only** and
reconciles them per store + order + line + physical SKU. It never books or cancels AWBs,
changes inventory, refunds or messages anyone: ALEX does the booking with its own tools.

There is **one Shopify write**: when Logistics (or the Operations Specialist / Admin / Owner) enters an AWB that already exists on an order's **AWB & Shopify tracking** card, the app marks the order shipped on Shopify with that tracking (or replaces the tracking), and Shopify emails the customer. It is off by default (`SHOPIFY_TRACKING_WRITE_ENABLED`), never runs in demo mode, and always shows a confirm dialog first. ALEX's own AWBs are pushed to Shopify by ALEX, not by the app. Details: [docs/ROLES_AND_TRACKING.md](docs/ROLES_AND_TRACKING.md).

| | |
|---|---|
| Stack | Next.js 15 (App Router), React 19, TypeScript strict, Tailwind v4, three.js (funnel), exceljs (POD), PostgreSQL 16 + Drizzle, zod |
| Background work | A Postgres job queue (`FOR UPDATE SKIP LOCKED`) run by a worker process, or by `/api/cron/tick` on Vercel |
| ALEX | The owner's OpenClaw agent (optional hook + agent API). There is no AI model inside the app |
| Tests | vitest on in-process Postgres (PGlite); `npm test` |

The handover note (what is simulated, source-verified or blocked) is in [`docs/HANDOVER.md`](docs/HANDOVER.md). The screenshots in [`docs/screenshots/`](docs/screenshots) show the pre-pivot pages.

---

## Quick start (demo mode)

Demo mode loads synthetic orders, parcels and scans. A yellow banner on every page labels it. No live credentials are used, and nothing is sent to a real ALEX.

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

Run the worker in a second terminal (sync, reconcile, retries, pruning):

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
| `ops@demo.local` | Operations Specialist (Maya) | ME + KSA | Sends orders and task cards to ALEX, chats with ALEX, manages pre-order SKUs; can also update AWBs |
| `dispatch@demo.local` | Logistics (Priya) | ME + KSA | Confirms KSA AWB contents, updates an order's AWB (tracking on Shopify); no access to ALEX |
| `lead@demo.local` | Admin / Owner (Lena) | ME + KSA | Settings: stores, users, agent tokens, mappings; can do everything above |
| `warehouse.me@demo.local` | Warehouse | ME | Board, funnel, POD export |
| `warehouse.ksa@demo.local` | Warehouse | KSA | Board, funnel, POD export |
| `cs@demo.local` | Customer Service | ME + KSA | Board, funnel, pre-orders (read) |
| `cs.ksa@demo.local` | Customer Service | KSA | Same, KSA only |
| `alex.openclaw@demo.local` | ALEX agent (service account) | ME + KSA | **Cannot sign in.** The account ALEX's process token belongs to |

In demo mode an AWB is saved in the app only; Shopify is never updated.

---

## Pages

The sidebar shows each page only to the roles that hold its permission (`src/lib/nav.ts`); every page and action checks the same permission on the server.

| Page | Path | What it is for | Who sees it |
|---|---|---|---|
| Board | `/` | Kanban: New → Pre-order hold → Ready to process → Sent to ALEX → AWB created → Picked up → In transit → Delivered, plus Exception. Order cards come from Shopify (last 60 days) and move by themselves when Shopify, the carrier, ALEX or the team records something; stuck cards say why. **Send to ALEX** on Ready cards; **New task card** for work like "create AWB for FOCs" | Everyone. Task cards: all but Logistics. Send / New task card: Admin, Operations Specialist |
| Funnel | `/funnel` | The same cards as a 3D funnel (flat fallback without WebGL or with reduced motion): how many are stuck per stage, a score and levels | Everyone |
| Pre-orders | `/preorders` | SKUs marked pre-order (per store or all) with ETA; their orders wait in *Pre-order hold*; Add / Edit ETA / Release | Everyone reads; Admin and Operations Specialist change (`preorder.release`) |
| KSA AWB check | `/awb-check` | GeoHaul creates the KSA fulfilments and AWBs in Shopify; confirm which SKUs (and how many) went in each new AWB. Prefilled from the fulfilment | Logistics, Operations Specialist, Admin (`awb.contents`) |
| Chat with ALEX | `/chat` | Your own threads with ALEX (OpenClaw); replies arrive through the agent API within seconds | Admin, Operations Specialist (`openclaw.send`) |
| POD export | `/pod` | `POD_<from>_<to>.xlsx` for a date range in the last 60 days, a store, and fulfilled or delivered date: **AWB, Quantity, SKU, Order ID** | Warehouse, Logistics, Operations Specialist, Admin (`docs.download`) |
| Settings | `/settings` | Connections and **Sync now**, Shopify stores (Connect store), live credential check, status mappings, users, agent tokens, SKU catalog | Admin; the Operations Specialist sees it for Sync now |
| Order | `/orders/[id]` | One order: board stage, lines, parcels and tracking, **Update AWB**, **Send to ALEX**, files from ALEX. ALEX's messages link here | From the board |
| Login | `/login` | | |

`/sources` and `/admin` redirect to `/settings`; `/orders` redirects to the board. The old pages (Queue, Needs action, Washers, Review, Runs & documents, Weekly, Team, Search, Requests to ALEX) and the in-app **Ask Alex** assistant were removed. The **All / ME / KSA** switch scopes every page; users limited to one store see only that store.

### Roles

| Capability | Warehouse | Logistics | Customer Service | Operations Specialist | Admin / Owner |
|---|:-:|:-:|:-:|:-:|:-:|
| Board, funnel, pre-orders (read) | ✓ | ✓ | ✓ | ✓ | ✓ |
| See task cards, ALEX's status, download ALEX's files | ✓ |  | ✓ | ✓ | ✓ |
| Send to ALEX, create / send task cards, Chat with ALEX |  |  |  | ✓ | ✓ |
| Mark / edit / release pre-order SKUs |  |  |  | ✓ | ✓ |
| KSA AWB check |  | ✓ |  | ✓ | ✓ |
| Update AWB → Shopify tracking (Shopify emails the customer) |  | ✓ |  | ✓ | ✓ |
| POD export | ✓ | ✓ |  | ✓ | ✓ |
| Sync now |  |  |  | ✓ | ✓ |
| Stores, users, agent tokens, credentials, mappings, SKU catalog |  |  |  |  | ✓ |

The table mirrors `ROLE_PERMISSIONS` in `src/auth/rbac.ts`. Only the ALEX agent service account (it cannot sign in) reports ALEX's results, uploads files and replies in chat.

---

## ALEX (OpenClaw)

Details: [docs/ALEX.md](docs/ALEX.md). Setup: [docs/DEPLOY.md §5](docs/DEPLOY.md#5-connecting-alex-openclaw). ALEX's skill: [`integrations/openclaw/bb-dispatch/SKILL.md`](integrations/openclaw/bb-dispatch/SKILL.md).

- **Orders**: "Send to ALEX" saves a processing request and, when `OPENCLAW_HOOK_URL` / `OPENCLAW_HOOK_TOKEN` are set, posts a short message (store, order number, SKU × qty, links; no customer data) to ALEX's gateway.
- **Task cards**: the team enters title, SKU lines, an instruction and the recipient (stored encrypted). The message to ALEX has no recipient; ALEX reads it with its token from `GET /api/agent/v1/tasks/{id}` (audited), books the shipment with its own tools and calls back `POST tasks/{id}/result` (`acknowledged` / `processed` with the AWB and carrier / `failed`). An SMSA AWB is added to tracking, so the card follows its scans to Delivered.
- **Documents**: ALEX uploads AWB labels and invoices (`POST tasks/{id}/documents`, `POST process-requests/{id}/items/{orderId}/documents`; raw PDF / PNG / JPEG, ≤ 4 MB, ≤ 10 per card). The team downloads them from the card or the order page.
- **Chat**: `/chat` messages go to ALEX the same way; ALEX replies with `POST chat/{threadId}/messages` (or collects unanswered ones from `GET chat/pending`).
- **Retention**: a task's recipient details and the files ALEX uploaded are deleted 30 days after the task (or hand-off item) closes, by the nightly prune job.

## Agent API

`/api/agent/v1/...` with `Authorization: Bearer bbd_…`. The Admin / Owner creates tokens under **Settings → Agent tokens (ALEX)**; they are stored hashed, scoped to the stores of their user, rate-limited (`AGENT_RATE_LIMIT_PER_MINUTE`) and revocable. Read endpoints (`summary`, `queue`, `skus`, `orders/{n}`, `cases`, `washers`, `weekly`, `awb/{awb}`) return minimised data. Tokens with the **process** scope, for the ALEX agent account, can also use the `process-requests`, `tasks` and `chat` endpoints above. Every other write returns 405. `GET /api/agent/v1/` lists all endpoints.

---

## Reconciliation in one paragraph

Each Shopify line is expanded into **obligations**, one per physical SKU (bundle map × quantity). Its current quantity already has refunds and removals subtracted, once. Carrier parcels are matched to orders only by **exact identifiers**: store-prefixed reference, Shopify tracking number, or a manifest. A bare number that exists in both stores goes to review and is never guessed. Allocations hold units per parcel, and a master AWB plus its pieces never count twice. Handover is the **earliest verified possession scan**; a label, a Shopify fulfilment or a GeoHaul consignment is not proof. The deadline is the cutoff of the **next working day** after the item became eligible, from the carrier's versioned calendar in Asia/Dubai time. The board and the funnel read the same derived stages (`src/domain/kanban.ts`), so their numbers always agree. Pre-order SKUs are applied here too: a still-owed item of an active pre-order SKU is held as a pre-order. More detail is in [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md).

## Configuration

Copy `.env.example` to `.env`. Secrets are read only on the server: they are never sent to the browser, never logged and never written to exports. **Never paste credentials into chat, tickets or the repository.**

| Group | Variables | Notes |
|---|---|---|
| Core | `DATABASE_URL`, `DB_POOL_MAX`, `APP_BASE_URL`, `LOG_LEVEL`, `INSECURE_COOKIES` | Leave `INSECURE_COOKIES=false` in production |
| Demo | `DEMO_MODE`, `DEMO_PASSWORD`, `ALLOW_DEMO_IN_PRODUCTION`, `LIVE_CREDENTIAL_CHECK` | Demo is refused under `NODE_ENV=production` unless explicitly allowed |
| First admin | `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` | Used once by `db:seed -- --live` |
| Shopify | `SHOPIFY_API_VERSION`, `SHOPIFY_{ME,KSA}_SHOP_DOMAIN` plus **either** `_ACCESS_TOKEN` **or** `_CLIENT_ID` + `_CLIENT_SECRET` (or the shared `SHOPIFY_CLIENT_ID` / `_SECRET` with **Connect store**, docs/SHOPIFY_CONNECT.md); `SHOPIFY_COD_APPROVED_TAG` | Scopes: `read_orders`, `read_all_orders`, `read_products` |
| Shopify tracking (Update AWB) | `SHOPIFY_TRACKING_WRITE_ENABLED` (default `false`), `SMSA_PUBLIC_TRACK_URL`, `GEOHAUL_PUBLIC_TRACK_URL` | Extra scopes: `read_/write_merchant_managed_fulfillment_orders`, `read_/write_third_party_fulfillment_orders`. Production scope only; never writes in demo. See docs/HANDOVER.md |
| SMSA | `SMSA_{UAE,KSA}_BASE_URL`, `SMSA_{UAE,KSA}_API_KEY`, `SMSA_ENDPOINT_VERIFIED` | Coverage stays incomplete until the endpoint and scan codes are verified |
| GeoHaul | `GEOHAUL_PUBLIC_TRACK_URL` (optional) | No API: KSA AWBs and their progress come from the KSA Shopify store, where GeoHaul creates the fulfilments |
| ALEX (OpenClaw) | `OPENCLAW_HOOK_URL`, `OPENCLAW_HOOK_TOKEN`, `OPENCLAW_AGENT_ID`, `OPENCLAW_DELIVER`, `OPENCLAW_TIMEOUT_SECONDS`, `OPENCLAW_ALLOW_IN_DEMO` | Optional; without the hook, work is saved and ALEX collects it with its token. docs/ALEX.md, docs/DEPLOY.md §5 |
| Encryption | `TOKEN_ENCRYPTION_KEY` (+ `_PREVIOUS`, `_VERSION`) | Shopify tokens from Connect store and task-card recipients; falls back to a key derived from `SHOPIFY_CLIENT_SECRET` |
| Removed | `ANTHROPIC_API_KEY`, `ALEX_ENABLED`, `ALEX_MODEL`, other `ALEX_*`, `TDAI_*` | **No longer read** (Ask Alex was removed). Delete them from Vercel |
| Worker | `SYNC_INTERVAL_MINUTES` (default 15), `SYNC_TIME_BUDGET_MS` (default 40000), `OPS_WINDOW_DAYS` (default 60, clamped 30–90: only orders placed in this many days are imported, tracked and shown; the board, funnel and POD cover the last 60 days), `WORKER_CONCURRENCY`, `AGENT_RATE_LIMIT_PER_MINUTE` | Syncs are time-budgeted and resumable (docs/DEPLOY.md §3) |

The connector set-up for each source is in [`docs/CONNECTORS.md`](docs/CONNECTORS.md).

### Live install

```bash
# .env: DEMO_MODE=false, BOOTSTRAP_ADMIN_EMAIL/PASSWORD set, store credentials set
npm run db:migrate
npm run db:seed -- --live      # stores, warehouses, lanes, calendars, SKU catalogue, first admin
npm run build && npm run start:prod
npm run worker                 # separate process
```

Sign in as the bootstrap admin, create the team's users under **Settings → Users**, then clear `BOOTSTRAP_ADMIN_PASSWORD` from the environment.

---

## Vercel + Supabase

See [docs/DEPLOY.md](docs/DEPLOY.md): Next.js on Vercel (bom1) with Supabase Postgres through the transaction pooler; the build applies migrations, `/api/cron/tick` runs scheduled jobs, called every 5 minutes by Supabase `pg_cron` + `pg_net` with a scheduler key kept in Supabase Vault (DEPLOY.md §3).

Migrations of this version: `0010_ops_board_pivot` adds the task-card, document, pre-order SKU and chat tables (additive only, RLS on); `0011_reread_shopify_window` re-reads every Shopify order of the window once, so earlier orders get the KSA / GeoHaul rules. Nothing is dropped. After deploying, delete `ANTHROPIC_API_KEY`, `ALEX_ENABLED`, `ALEX_MODEL` and the other `ALEX_*` / `TDAI_*` variables from Vercel.

## Docker

One image runs both roles:

```bash
docker compose up --build      # db + web (:3000) + worker
```

- **web** runs `node scripts/start.mjs`: it applies pending migrations, then starts Next.js. The container healthcheck hits `/api/ready`.
- **worker** runs `tsx src/worker/index.ts` (sync, reconcile, retries of messages to ALEX, nightly prune) and stops cleanly on SIGTERM.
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
| `npm run screenshots` | Re-capture `docs/screenshots/` against a running demo on :3000 (the committed images predate the pivot) |

CI (`.github/workflows/ci.yml`) runs typecheck, tests, a migration drift check and a production build.

---

## Repository layout

```
src/
  adapters/   shopify · smsa · geohaul (one adapter per source; fixture and live modes)
  sync/       backfill + incremental sync engine, idempotent writer, watermarks
  reconcile/  obligation build, matching, allocation, handover, pre-order SKUs, case detection
  domain/     pure rules: kanban stages, funnel game, window, retention, SLA, quantities, …
  services/   actor-checked services (board, kanban, ops-tasks, openclaw, openclaw-chat,
              documents, preorder-skus, awb-contents, pod, tracking, settings, …)
  exports/    Orders CSV and document helpers
  agent/      agent API (reads; ALEX's results, files and chat replies) and its read tools
  worker/     job queue, scheduler, worker loop
  app/        Next.js pages, server actions, API routes
  components/ board, funnel, chat, pre-orders, awb-check, pod, orders, shell, ui
  db/         Drizzle schema, client, migrator
drizzle/      SQL migrations (0010 pivot tables, 0011 one-time Shopify re-read)
tests/        domain, scenario and workflow tests
docs/         pivot, ALEX, deploy, connectors, data model, runbook, handover
```
