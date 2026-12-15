# ALEX (powered by OpenClaw)

**ALEX** is the owner's own OpenClaw agent. Dispatch Control hands it work (orders and task
cards), the team chats with it on **Chat with ALEX**, and ALEX calls the app back with AWBs,
results and files through the agent API. In code, the database, env and permissions this side
is always called `openclaw`; in the UI it is "ALEX".

The app itself never books or cancels AWBs, fulfils Shopify orders, changes stock, refunds or
messages customers. ALEX does the work with **its own** carrier and Shopify tools, under its
owner's rules. The app only records requests, results, files and chat messages.

> The old in-app assistant **Ask Alex** (Anthropic API, `/alex`, briefs, SOP insights, memory)
> has been removed. `ANTHROPIC_API_KEY`, `ALEX_MODEL`, `ALEX_ENABLED`, every other `ALEX_*`
> variable and `TDAI_MEMORY_URL` / `TDAI_API_KEY` are no longer read: delete them from
> Vercel. The old tables (`alex_*`, `sop_experiments`) stay in the database untouched.

Setup (gateway, hook token, agent token): [docs/DEPLOY.md §5](DEPLOY.md#5-connecting-alex-openclaw).
ALEX's side of the API: [integrations/openclaw/bb-dispatch/SKILL.md](../integrations/openclaw/bb-dispatch/SKILL.md).

## Who can do what

| | Admin / Owner | Operations Specialist | Warehouse | Customer Service | Logistics |
|---|:-:|:-:|:-:|:-:|:-:|
| See task cards, ALEX's status on orders, download ALEX's files (`openclaw.view`) | ✓ | ✓ | ✓ | ✓ | |
| Send orders to ALEX, create / send / cancel task cards, Chat with ALEX (`openclaw.send`) | ✓ | ✓ | | | |

Logistics has no access to ALEX (owner's decision). Only the **ALEX agent (service account)**
role holds `openclaw.report`; it cannot sign in and is used only through its agent token.

## Three flows

### 1. Orders: "Send to ALEX"

On the board (`/`), orders in **Ready to process** have **Send to ALEX** (also on the order
page). The app saves a processing request and, when the hook is configured, POSTs one short
message to ALEX's gateway (`name: "BB Dispatch: process orders"`, idempotency key
`bbd-process-<requestId>`). The message carries store, order number, Shopify order ID, SKU ×
qty still owed, the order link and the request ID; never customer data. The card moves to
**Sent to ALEX** and, once the AWB shows up in Shopify or carrier data, to **AWB created**.

ALEX reports per order: `POST process-requests/{id}/items/{orderId}/result` and can attach
files with `POST process-requests/{id}/items/{orderId}/documents`.

### 2. Task cards (e.g. "create AWB for FOCs")

For work that is not a Shopify order, an Admin or Operations Specialist presses **New task
card** on the board: store, type (`Create AWB for a free item (FOC)` or `Other task`), title
(≤ 120), SKU lines (≤ 20, qty ≤ 999), an instruction for ALEX (≤ 2,000), an optional carrier
hint (SMSA / GeoHaul) and the recipient (name, phone, address, city, country).

- The recipient is stored only encrypted (AES-256-GCM, key `TOKEN_ENCRYPTION_KEY`, or derived
  from `SHOPIFY_CLIENT_SECRET` when that is unset). Without either, a card with a recipient
  cannot be saved.
- **Send to ALEX** posts `name: "BB Dispatch: task"`, idempotency key `bbd-task-{id}` (a
  re-send after a failure gets a new key). The message has the task code (`T-12`), store,
  type, title, SKU lines, the team's instruction and the URLs to read the task and report
  back. **No recipient details**: ALEX reads them with its token from `GET tasks/{id}`, and
  every such read is audited.
- ALEX reports `POST tasks/{id}/result` with
  `{"status":"acknowledged"|"processed"|"failed","awb"?,"carrier"?:"smsa"|"geohaul","note"?}`
  (`awb` / `carrier` only with `processed`; note ≤ 280 characters):
  - `acknowledged` – stays in **Sent to ALEX**;
  - `processed` with an AWB – **AWB created**. An SMSA AWB is added to tracking as an
    order-less parcel, so the card then follows its scans (Picked up → In transit →
    Delivered). GeoHaul AWBs are saved on the card but not tracked (no GeoHaul API); the team
    marks those cards done;
  - `processed` without an AWB – closed as done;
  - `failed` – **Exception**, until the team sends it again.
- ALEX uploads the label / invoice with `POST tasks/{id}/documents`.
- The team can **Mark done** or **Cancel** a card; closed cards leave the board.

### 3. Chat with ALEX (`/chat`)

Each person has their own threads. Sending saves the message and, when the hook is
configured, POSTs `name: "BB Dispatch: chat"`, idempotency key `bbd-chat-{messageId}`, with
the thread code (`C-7F3A`), the sender's first name, the last 10 messages of the thread and
the reply URL. At most 10 messages per person per minute; 4,000 characters per message.

ALEX replies with `POST chat/{threadId}/messages` `{"text":"…"}`; the open page polls every
few seconds. Replies are shown as plain text (never HTML or markdown). Without a hook,
messages are saved and ALEX collects them from `GET chat/pending` (unanswered threads of the
last 7 days).

## Agent API endpoints for ALEX (process scope)

All under `/api/agent/v1/`, `Authorization: Bearer bbd_…`, token with the **process** scope
whose user has the role ALEX agent. Rate-limited per token (`AGENT_RATE_LIMIT_PER_MINUTE`),
strict JSON bodies, audited. `GET /api/agent/v1/` lists every endpoint.

| Method | Path | |
|---|---|---|
| GET | `process-requests?status=open\|all&store=&limit=` | Processing requests |
| GET | `process-requests/{id}` | One request with its orders |
| POST | `process-requests/{id}/items/{orderId}/result` | Result for one order (JSON, ≤ 4 KB) |
| POST | `process-requests/{id}/items/{orderId}/documents?kind=&filename=` | File for one order |
| GET | `tasks?status=open\|all&store=&limit=` | Task cards sent to ALEX, without recipients |
| GET | `tasks/{id}` | One task card **with** its recipient (audited) |
| POST | `tasks/{id}/result` | Result for a task card (JSON, ≤ 4 KB) |
| POST | `tasks/{id}/documents?kind=&filename=` | File for a task card |
| GET | `chat/pending?limit=` | Threads waiting for a reply, with their last 10 messages |
| POST | `chat/{threadId}/messages` | Reply in a thread |

**Files**: raw body (not JSON or multipart), `Content-Type` `application/pdf`, `image/png`
or `image/jpeg`, matching the file's first bytes; `kind` = `awb_label`, `invoice` or `other`
(default); ≤ 4 MB; ≤ 10 per task or order item; the same file again returns the same
document (`"created": false`). The team downloads them from the task card or the order page
(`GET /api/files/{id}`: signed in, `openclaw.view` and the file's store; always an
attachment, never shown inline).

The read endpoints (`summary`, `queue`, `skus`, `orders/{n}`, `cases`, `washers`, `weekly`,
`awb/{awb}`) work with any token.

## Privacy and retention

- Hook messages never contain customer details. Task recipients are never logged, never in
  audit values and never in exports.
- 30 days after a task card closes (done / cancelled) or its tracked parcel is delivered,
  the recipient is wiped (`pii_purged_at` is set) and its files are deleted. Files of an
  order hand-off item are deleted 30 days after the item closes. Anything created before
  the 60-day window is purged too. This runs in the nightly prune job (queued between 03:00
and 04:00 Gulf time).
- After that, uploads for that task or item are refused with `409`.

## When the hook is not set or fails

Without `OPENCLAW_HOOK_URL` / `OPENCLAW_HOOK_TOKEN`, everything is still saved and the UI
says "ALEX is not connected yet"; ALEX can collect the work with its token. In demo mode
nothing is sent unless `OPENCLAW_ALLOW_IN_DEMO=true`. A failed POST (busy, rate limit,
gateway error) is retried by the worker (≤ 5 tries within 24 h), or with **Retry sending**.
The error messages and fixes are listed in [docs/DEPLOY.md §5](DEPLOY.md#5-connecting-alex-openclaw).
