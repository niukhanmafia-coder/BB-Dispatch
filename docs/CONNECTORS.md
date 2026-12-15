# Connectors

Every source has its own adapter in `src/adapters/`, in one of two modes:

- **live**: calls the real API with server-side credentials.
- **fixture**: synthetic data, used in demo mode and tests.

Adapters only read; none of them calls a write endpoint. When a source is missing, misconfigured or unverified, the UI says so:

| Label | Meaning |
|---|---|
| **Not connected** | No credentials or no documented API. No data is read. |
| **Coverage incomplete** | Data is read, but something is missing: an unverified endpoint, unmapped status codes, or a partial run. Figures may undercount. |
| **Stale** | The last successful sync is older than the connection's `staleAfterMinutes`. |
| **Connected** | The last sync was complete and recent. |

## Sync rules (all sources)

- **Backfill**, then **incremental** by watermark: Shopify uses `updated_at`, carriers use the last-scan cursor.
- Writes are **idempotent**: upserts are keyed by the source ID, so re-running a backfill creates no duplicates.
- HTTP retries are **bounded**:
  - 429 and 5xx are retried with backoff and honour `Retry-After`; `maxRetries` caps the attempts.
  - Auth failures (401/403) are never retried.
- A run that fails or stops part-way keeps what it already wrote but **does not advance the watermark**, so the next run picks up the same window.
- Records that fail schema validation are rejected and counted. The run is marked `partial` and coverage incomplete.
- Every run is recorded in `sync_runs` and shown under **Settings → Connections**. The Admin / Owner and the Operations Specialist (`sync.retry`) can press **Sync now** there.
- Only orders placed in the operations window (`OPS_WINDOW_DAYS`, default 60 days) are imported and tracked.
- To test the saved Shopify/SMSA credentials without syncing (also in demo mode), an admin uses **Settings → Live credentials → Check live credentials**; see docs/DEPLOY.md, "Check live credentials".

---

## Shopify (ME and KSA)

**Status: adapter built and tested against the documented Admin GraphQL schema. Not yet run against the live stores.**

- API: Admin GraphQL, version `SHOPIFY_API_VERSION` (template default `2026-10`).
- Query: `orders(first, after, query: "updated_at:>='…'", sortKey: UPDATED_AT)` returns:
  - lines and current quantities;
  - refunds (`refundLineItems`, `restockType`);
  - fulfillments with tracking numbers and fulfilled line items;
  - financial and fulfillment status, tags (for COD approval), test flag, cancellation;
  - shipping country.
- Throttling: the adapter reads `extensions.cost.throttleStatus` and waits for the restore rate before the next page.
- Data minimisation: the adapter does not store customer names, emails, phone numbers or street addresses. Only the shipping country, city and whether the address is valid are stored. The Oman consignee ID is reduced to a status (present / missing / invalid / unverified); the value is never stored.

### Credentials (one set per store)

Use **one** of these per store:

1. **Custom app Admin API access token**: set `SHOPIFY_ME_ACCESS_TOKEN` / `SHOPIFY_KSA_ACCESS_TOKEN`.
2. **Dev Dashboard app installed on the store** (client credentials grant): set `SHOPIFY_*_CLIENT_ID` and `SHOPIFY_*_CLIENT_SECRET`. The adapter calls `POST https://{shop}/admin/oauth/access_token` with `grant_type=client_credentials` and refreshes the token before it expires.

If one app is installed on both stores (both in the app's organization), set the shared `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` instead; per-store values override them. Each store still gets its own token.

Also set `SHOPIFY_*_SHOP_DOMAIN` (e.g. `example-me.myshopify.com`).

Required access scopes:

| Scope | Why |
|---|---|
| `read_orders` | Orders, lines, refunds, fulfillments |
| `read_all_orders` | Orders older than 60 days, for backfill and the weekly review. Shopify must grant it for the app. |
| `read_products` | SKU and variant lookups for the bundle map |

No other write scope is needed. The only write scopes are the fulfillment-order scopes for **Update AWB** (docs/ROLES_AND_TRACKING.md); grant nothing else.

`SHOPIFY_COD_APPROVED_TAG` (default `cod-approved`) is the order tag that marks a cash-on-delivery order as cleared for dispatch. Confirm the tag the CS team actually uses.

### Fulfilment status and the KSA / GeoHaul AWBs

The sync also reads each fulfilment's `displayStatus`, `inTransitAt`, `deliveredAt` and
`estimatedDeliveryAt` (migration 0010). GeoHaul is connected to the KSA Shopify store and
creates the KSA fulfilments and AWBs there, so:

- a fulfilment whose tracking company names no known carrier ("Other", empty) gets a parcel on
  the store's default carrier (KSA: GeoHaul);
- Shopify's fulfilment status (in transit / out for delivery / delivered) moves GeoHaul
  parcels on the board, because GeoHaul has no API here;
- the **Logistics** coordinator confirms which SKUs (and how many) went in each new KSA AWB on
  **KSA AWB check** (`/awb-check`).

Migration `0011_reread_shopify_window` re-reads every order of the window once so orders
synced earlier get these rules (docs/DEPLOY.md §3).

### Historical orders without API access

The Shopify Orders CSV import (`src/services/imports.ts`) fills gaps only and never
overwrites an order already synced from the API. It has no page in the app since the pivot
(docs/PIVOT.md).

---

## SMSA Express (UAE and KSA accounts)

**Status: adapter built against SMSA's published tracking API shape. The endpoint, auth and scan codes are NOT verified with SMSA, so the connection reports *Coverage incomplete*.**

- Calls (read-only):
  - `GET {base}/api/track/single/{awb}`
  - `POST {base}/api/track/bulk/` (a tracking query; it creates nothing)
  - `GET {base}/api/track/statuslookup` (scan-code catalogue)
- Scan times arrive as local time plus `ScanTimeZone`. The adapter converts them to UTC; a scan without a zone uses the account's default zone and is flagged.
- **Handover** counts only scan codes that an admin has mapped **and verified** under Settings → Status mappings. Until the pickup code is verified, no SMSA scan can establish handover. Booked/no-pickup items stay open, which is the safe direction.
- Env: `SMSA_{UAE,KSA}_BASE_URL`, `SMSA_{UAE,KSA}_API_KEY`, `SMSA_ENDPOINT_VERIFIED`.

To complete it:

1. Get the base URL, auth header and the status-code list from SMSA in writing.
2. Set the env vars and `SMSA_ENDPOINT_VERIFIED=true`.
3. Under Settings → Status mappings, map the pickup/possession codes and mark them verified.

**AWB label PDFs**: no verified read-only label endpoint exists, and the app must not create AWBs. Labels stay in the SMSA portal. AWB numbers reach tracking from Shopify fulfilments, from **Update AWB** on the order page, or from ALEX's task-card results.

---

## GeoHaul (KSA)

**Status: Not connected.**

GeoHaul has not supplied API documentation, and endpoints are not guessed. The adapter (`src/adapters/geohaul/adapter.ts`) reports *Not connected* and lists what is needed:

- consignment list endpoint;
- tracking / event history;
- auth method;
- status-code list;
- history window.

Consignment creation is **never** treated as pickup. The GeoHaul calendar is a labelled placeholder until GeoHaul confirms pickup days and cutoff.

Until then, KSA progress comes from the Shopify fulfilment status that GeoHaul's Shopify app sets (above).

**Public tracking link (for people).** KSA parcels show a "Track on GeoHaul ↗" link to
`https://app.geohaulexpress.com/public/track?awb=<AWB>` (override with `GEOHAUL_PUBLIC_TRACK_URL`,
https only). The app never fetches or scrapes that page; the in-app stage still comes only from
data the app has. The agent API order payload includes `trackingUrl` per parcel. SMSA parcels get
a "Track on SMSA ↗" link only when `SMSA_PUBLIC_TRACK_URL` is set (no default; none is guessed).

---

## Warehouse records

The packing-manifest, washer-sheet and stock-notice imports (`src/services/imports.ts`) and
their rules are unchanged, but since the pivot they have no page in the app (docs/PIVOT.md).
Packing per AWB in KSA is now confirmed on **KSA AWB check** (allocations with source
`logistics_confirmation`).

---

## Agent API

`GET /api/agent/v1/{summary|queue|skus|orders/{n}|cases|washers|weekly|awb/{awb}}`
(`GET /api/agent/v1/` lists every endpoint with a description).

- Auth: `Authorization: Bearer bbd_…`.
- Tokens are created by the Admin / Owner under **Settings → Agent tokens (ALEX)**, stored as SHA-256 hashes and scoped to the stores of the user they are issued for. They can be revoked.
- Rate limit: `AGENT_RATE_LIMIT_PER_MINUTE` per token.
- Tokens with the **process** scope ("Let ALEX work on task cards and orders and report results"), whose user has the role **ALEX agent (service account)**, can also use:
  - `GET process-requests`, `GET process-requests/{id}`, `POST process-requests/{id}/items/{orderId}/result`, `POST process-requests/{id}/items/{orderId}/documents`;
  - `GET tasks`, `GET tasks/{id}` (with the recipient; audited), `POST tasks/{id}/result`, `POST tasks/{id}/documents`;
  - `GET chat/pending`, `POST chat/{threadId}/messages`.
- Every other write returns 405. Read-only tokens stay read-only. Details: docs/ALEX.md and integrations/openclaw/bb-dispatch/SKILL.md.

## ALEX (OpenClaw)

ALEX is the owner's own OpenClaw agent. It processes orders and task cards (AWBs, labels, invoices) with its own tools and chats with the team on **Chat with ALEX**. The app saves the work and, when `OPENCLAW_HOOK_URL` and `OPENCLAW_HOOK_TOKEN` are set, POSTs a short message (no customer data) to ALEX's gateway `/hooks/agent`; ALEX calls back through the agent API. In code, DB tables, permissions and env this side is called `openclaw`. Details: docs/ALEX.md; setup: docs/DEPLOY.md §5.

The in-app Anthropic assistant "Ask Alex" was removed; `ANTHROPIC_API_KEY` and `ALEX_*` are no longer read.
