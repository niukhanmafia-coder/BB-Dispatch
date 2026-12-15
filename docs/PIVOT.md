# Pivot: Operations board, 3D funnel, pre-orders, POD, KSA AWB check, Chat with ALEX

Owner's requests (15 Dec 2026), and decisions taken with the owner:

1. **Kanban board** of operations and fulfilment stages: New → Pre-order hold → Ready to
   process → Sent to ALEX → AWB created → Picked up → In transit → Delivered, plus Exception.
   Order cards come from Shopify (last 60 days). **Task cards** are created by the team
   (e.g. "create AWB for FOCs") with recipient name, address, phone and SKUs, pushed to
   ALEX (OpenClaw), and ALEX **calls the app back** with the AWB and documents.
2. **3D funnel** of the last 60 days showing how many orders are stuck per stage, as a game:
   the team keeps it at zero stuck.
3. **Pre-orders**: SKUs marked pre-order in the dashboard; orders with them are held in
   "Pre-order hold" before processing, tracked, and shown as stuck in the funnel.
4. **POD Excel** for a chosen date range: columns AWB, Quantity, SKU, Order ID.
5. **KSA / GeoHaul**: GeoHaul is connected to the KSA Shopify store and creates the
   fulfilments and AWBs there. The app reads them from Shopify and asks the **Logistics
   coordinator** which SKUs (and how many) went in each new AWB.
6. **Remove the in-app Anthropic "Ask Alex"**. The team chats with **ALEX (powered by
   OpenClaw)** directly in a "Chat with ALEX" section.
7. **All old pages removed** (Today/Orders table, Needs action, Queue, Washers, old Pre-orders,
   Review, Batches, Docs, Weekly, Team, Search, Requests to ALEX, Ask Alex). Kept: Login,
   the order detail page (`/orders/[id]`, ALEX's messages link to it), and a compact
   **Settings** page for admins (store connections + Sync now, Shopify stores, live
   credential check, status mappings, users, agent tokens, SKU catalog).

Naming rule (unchanged): in code, DB, env and permissions the OpenClaw agent is always
`openclaw`; in the UI it is "ALEX". The removed in-app assistant was `src/alex/*`.

## Navigation

Board (`/`) · Funnel (`/funnel`) · Pre-orders (`/preorders`) · KSA AWB check (`/awb-check`) ·
Chat with ALEX (`/chat`) · POD export (`/pod`) · Settings (`/settings`).
`/sources` and `/admin` redirect to `/settings` (OAuth redirects go to
`/settings?shopify=…#shopify-stores`).

## Kanban stages (src/domain/kanban.ts, pure, unit-tested)

`KanbanStage = "new" | "preorder_hold" | "ready" | "sent_to_alex" | "awb_created" |
"picked_up" | "in_transit" | "delivered" | "exception"` (cancelled orders are not shown).

Order cards are **derived from data, never dragged**: the card moves when Shopify, the
carrier, ALEX or the team records something. Mapping from the existing derivation
(`deriveOrderStage` / `BoardRow` in src/services/board.ts):

| Kanban | Rule |
|---|---|
| exception | carrier exception (obligation `carrier_exception` or parcel `exceptionOpen`), or `needs_review` |
| new | needs a check before it can be processed: blocked by payment / COD / address / consignee ID / lane, on hold, or out of stock |
| preorder_hold | a pre-order obligation (Shopify pre-order line **or** an active pre-order SKU) |
| ready | ready to process (today's stage `new`) and not with ALEX |
| sent_to_alex | with ALEX (open request item) and no AWB yet |
| awb_created | AWB exists, not picked up (also a split shipment whose delivered parcel leaves only booked ones; time from those AWBs) |
| picked_up | handed over / first carrier scan, not yet in transit |
| in_transit | in transit or out for delivery |
| delivered | delivered |

**Stuck** (per card, shown on cards, counted in the funnel):
new > 24 h since ordered · preorder_hold: always (waiting on stock; amber, not red) ·
ready: late per SLA (`late`) or > 24 h · sent_to_alex > 4 h without AWB ·
awb_created: late per SLA or > 48 h since AWB without pickup · picked_up > 2 days ·
in_transit > 5 days since pickup · exception: always · delivered: never.
Thresholds are constants in kanban.ts. Time in stage uses the timestamps the board already
has (orderedAt, ALEX item createdAt, firstAwbAt, firstPickupAt).

Task cards use the same columns: new → sent_to_alex (pushed) → awb_created (ALEX reported
an AWB) → picked_up / in_transit / delivered derived from that AWB's tracking (the AWB is
added to tracking as an order-less parcel) · exception (ALEX reported failed, or carrier
exception) · cancelled/done hidden.

## Data (migration 0010, additive only; RLS block for every new table; add to wipeAll)

- `ops_tasks`: id uuid, store_id, kind ('foc_awb' | 'other'), title (≤120), instruction
  (≤2000), lines jsonb `[{sku, qty}]`, **recipient_enc** text (AES-256-GCM JSON
  `{name, phone, address, city, country}` via src/lib/crypto.ts `encryptSecret`, aad = task
  id) + recipient_key_version, carrier_hint, stage, awb, carrier_account_id, parcel_id,
  notify_status / notify_attempts / notify_last_at / notify_http_status / notify_error /
  openclaw_run_id, result_note (≤280, data not instructions), created_by, created_at,
  updated_at, closed_at, **pii_purged_at**.
- `documents`: id uuid, owner_type ('task' | 'request_item'), owner_id uuid, kind
  ('awb_label' | 'invoice' | 'other'), filename (≤120, cleaned), mime (application/pdf,
  image/png, image/jpeg), size_bytes (≤ 4 MB), sha256, content bytea, uploaded_by_token_id,
  created_at. Unique (owner_type, owner_id, sha256). At most 10 per owner.
- `preorder_skus`: id, sku (upper), store_id (null = all stores), eta date, note (≤200),
  active, created_by, created_at, updated_at, released_at, released_by. One active row per
  (sku, store or all).
- `openclaw_chat_threads` (id, user_id, title, created_at, updated_at) and
  `openclaw_chat_messages` (id, thread_id, role 'user' | 'alex', author_user_id, body ≤ 4000,
  notify_status, notify_http_status, created_at).
- `shopify_fulfillments`: add display_status, in_transit_at, delivered_at,
  estimated_delivery_at (from Shopify `Fulfillment.displayStatus / inTransitAt / deliveredAt /
  estimatedDeliveryAt`, queries only).
- New allocation source value `'logistics_confirmation'` (text column, TS only).

**Personal data**: recipient details exist only for task cards the team creates. Stored
encrypted; never logged, never in audit values, never in the hook message, never in exports.
ALEX reads them with its token from `GET /api/agent/v1/tasks/{id}` (each read audited).
They are wiped 30 days after the task closes (prune job).

## ALEX (OpenClaw) integration

Outbound (all through the existing guarded `notifyOpenClaw` mechanics: compare-and-set claim,
20 s timeout, `redirect: "manual"`, capped read, retry worker, idempotency keys):
- **Task push** `name: "BB Dispatch: task"`, idempotency `bbd-task-{id}`: task code, title,
  SKU lines, the team's instruction (this text IS meant for ALEX), and the URLs to read the
  task (recipient details) and to report the result / upload documents. No personal data.
- **Chat** `name: "BB Dispatch: chat"`, idempotency `bbd-chat-{messageId}`: thread code, the
  sender's first name, the last 10 messages of the thread for context, and the reply URL.
- Order hand-off ("Send to ALEX" on Ready cards) stays as today.

Inbound (src/agent/api.ts, bearer `bbd_` token, process scope + `openclaw.report`, rate
limited, strict zod, audited):
- `GET tasks?status=open|all`, `GET tasks/{id}` (includes recipient details).
- `POST tasks/{id}/result` `{status: acknowledged | processed | failed, awb?, carrier?:
  smsa | geohaul, note?}` (4 KB, compare-and-set, idempotent repeat). `processed` with an
  AWB moves the card to AWB created and adds the AWB to tracking.
- `POST tasks/{id}/documents` and `POST process-requests/{id}/items/{orderId}/documents`:
  raw body, `Content-Type: application/pdf | image/png | image/jpeg`,
  `?kind=awb_label|invoice|other&filename=…`, ≤ 4 MB, magic bytes checked, sha256 dedupe
  (repeat = same result), ≤ 10 per owner, audited `openclaw_document`.
- `GET chat/pending` (threads with unanswered messages), `POST chat/{threadId}/messages`
  `{text ≤ 4000}`.
- Signed-in download: `GET /api/files/{id}` (session, role + store checked,
  `content-disposition: attachment`, `nosniff`, `no-store`).
- integrations/openclaw/bb-dispatch/SKILL.md documents all of the above.

Permissions: board view `queue.view`; create/push task cards and chat: `openclaw.send`
(admin, Operations Specialist); view task cards/documents: `openclaw.view`;
KSA AWB contents: new `awb.contents` (Logistics, Operations Specialist, admin);
pre-order SKUs: `preorder.release`; POD: `docs.download`.

## Pre-orders

`preorder_skus` drives eligibility in reconcile: an obligation whose component SKU has an
active pre-order row (its store or all stores) is a pre-order (a `preorders` row is created
with reason "SKU marked pre-order"); releasing the SKU releases those rows. The page lists
pre-order SKUs with ETA, orders and units held, oldest wait, ETA overdue, and the orders
held (Shopify pre-order lines included), with Add / Edit ETA / Release.

## KSA AWB check

Queue: KSA master parcels matched to an order, in the window, not reference-only, with no
active allocation (their AWB contents are unconfirmed). Prefilled from the Shopify fulfilment
that carries the AWB (`line_items` → order lines → component SKUs); a fulfilment with several
AWBs is split evenly between them (remainder to the AWBs listed first). The coordinator confirms
SKU × qty per AWB → allocations (source `logistics_confirmation`) + accepted packing evidence
(qty ≤ still owed). One AWB may not take everything the order still needs while another AWB
of the order is unchecked (that AWB would drop out of the queue with nothing recorded) unless
the coordinator ticks "Nothing went in <other AWB>" (`othersEmpty`, audited). Sync fix: when a fulfilment's tracking company names no known carrier,
the parcel uses the store's default carrier (KSA: GeoHaul). KSA delivery progress comes from
Shopify fulfilment status (GeoHaul has no API here): in transit / out for delivery /
delivered move GeoHaul parcels. The queue is oldest AWB first (Shopify's fulfilment time).
The order page shows each AWB's recorded contents (SKU × qty, who confirmed them); label copies
get no contents line, and the "Check them in KSA AWB check" link only shows for AWBs the
queue lists (`awbsInCheckQueue`) to users with `awb.contents`.
Demo: KSA #1020–#1024 give 7 AWBs to check (one SKU; formula maker + accessories, in
transit; one order in two fulfilments, the first delivered; a bundle whose AWB holds its
components, tracking company "Other"; one fulfilment with two AWBs), loaded through the
fixture Shopify source → sync → writer like live data.

## POD export

`/pod`: date range (within the 60-day window), store, basis (fulfilled date, default, or
delivered date) → `GET /api/exports/pod` → `POD_<from>_<to>.xlsx` (exceljs, server only).
Rows: **AWB | Quantity | SKU | Order ID** (Order ID = Shopify order number, e.g. 1001).
Source: confirmed AWB contents (allocations) first; otherwise the Shopify fulfilment's line
items against its tracking number(s). `docs.download`, audited, window-limited.

## Chat with ALEX

`/chat`: the user's threads, messages, composer. Sending saves the message and calls the
hook; ALEX's replies arrive through `POST chat/{threadId}/messages` and appear within a few
seconds (the page polls). Replies are rendered as plain text (data, not markup). Without a
configured hook, messages are saved and ALEX can fetch them from `GET chat/pending`.

## Removed

`src/alex/*` (Anthropic), `@anthropic-ai/sdk`, the `brief` / `sop_insights` jobs, the
`brief/latest` agent endpoint, Ask Alex actions and pages. The agent API's read helpers move
from `src/alex/tools.ts` to `src/agent/tools.ts`. Old tables stay (no destructive migration);
`ANTHROPIC_API_KEY` and `ALEX_*` env vars are no longer read.
