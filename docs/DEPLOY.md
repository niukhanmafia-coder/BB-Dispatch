# Deploying on Vercel + Supabase

The app runs as a Next.js project on Vercel (region `bom1`, Mumbai) with Postgres on
Supabase (project `bb-dispatch`, `ap-south-1`, Mumbai). Supabase is used only as a
Postgres database: the app never uses the Supabase Data API, and every Dispatch table has
row-level security on with no policies, so the public anon key can read nothing.

## 1. Database connection (Supabase)

In the Supabase dashboard open **Connect → Connection string → Transaction pooler** and
copy the URI. It looks like:

```
postgresql://postgres.ctfyqygmepfutmikxuxk:[YOUR-PASSWORD]@aws-<n>-ap-south-1.pooler.supabase.com:6543/postgres
```

Use the pooler (IPv4). The direct `db.<ref>.supabase.co` host is IPv6-only on the free
plan and Vercel cannot reach it.

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

| Variable | Value | Notes |
|---|---|---|
| `DATABASE_URL` | the pooler URI above | **secret** — mark Sensitive |
| `DEMO_PASSWORD` | 12+ characters | **secret**; password for the demo accounts |
| `CRON_SECRET` | 16+ random characters | **secret**; Vercel Cron sends it to `/api/cron/tick`. Add the same value as a **GitHub Actions repository secret** for the 15-minute sync (§3) |
| `SYNC_TIME_BUDGET_MS` | default `40000` | optional; how long one sync run may work (clamped 5 000–50 000). Keeps every run inside Vercel's 60 s function limit; unfinished work continues on the next run |
| `OPS_WINDOW_DAYS` | default `60` | optional; the operations window in days (clamped 30–90). The board, funnel and POD cover the last 60 days (docs/PIVOT.md); leave it unset or `60`. Dispatch imports, tracks and shows only orders placed in this many days (UAE time); older orders are kept but hidden and not tracked. (`SYNC_INITIAL_DAYS` is no longer read.) |
| `SYNC_INTERVAL_MINUTES` | default `15` | optional; how often a full sync is queued (match the scheduler) |
| `DEMO_MODE` | `true` | already set |
| `ALLOW_DEMO_IN_PRODUCTION` | `true` | already set; demo data is synthetic and labelled |
| `APP_BASE_URL` | `https://bb-dispatch.vercel.app` | links in messages to ALEX (OpenClaw) and in agent API answers |
| `TOKEN_ENCRYPTION_KEY` | output of `openssl rand -base64 32` | **secret** — mark Sensitive; Production only. Encrypts the Shopify tokens saved by **Connect store** (docs/SHOPIFY_CONNECT.md) and the recipient details of task cards. Optional: without it the key is derived from `SHOPIFY_CLIENT_SECRET` (reconnect the stores if that secret is ever rotated). Never change it without the rotation steps in that doc |
| `SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET` | the Dev Dashboard app's client ID and secret | secret is **secret**; needed for Connect store (and for the client-credentials fallback) |
| `SHOPIFY_OAUTH_REDIRECT_URI` | default `APP_BASE_URL` + `/api/shopify/callback` | optional; must equal the app's Allowed redirection URL |
| `OPENCLAW_HOOK_URL` | `https://<your-gateway>` or `https://<your-gateway>/hooks/agent` | optional; see §5. https only, no query string; a bare gateway address gets `/hooks/agent` added |
| `OPENCLAW_HOOK_TOKEN` | the gateway's `hooks.token` | **secret** — mark Sensitive; optional, see §5 |
| `OPENCLAW_AGENT_ID` / `OPENCLAW_DELIVER` / `OPENCLAW_TIMEOUT_SECONDS` | e.g. `alex` / `false` / `900` | optional |
| `GEOHAUL_PUBLIC_TRACK_URL` | default `https://app.geohaulexpress.com/public/track?awb=` | optional override (https only) for the "Track on GeoHaul" link |
| `SMSA_PUBLIC_TRACK_URL` | SMSA's public tracking page, AWB appended | optional; no default – without it SMSA parcels get no tracking link |

Never create `NEXT_PUBLIC_` variables for OpenClaw: the hook token is read only on the
server, inside one function, right before the POST.

**No longer used — delete them from Vercel:** `ANTHROPIC_API_KEY`, `ALEX_ENABLED`,
`ALEX_MODEL`, every other `ALEX_*` variable (budgets, effort, max tokens, tool rounds) and
`TDAI_MEMORY_URL` / `TDAI_API_KEY`. The in-app Anthropic assistant ("Ask Alex") was removed
(docs/PIVOT.md); nothing reads them any more. ALEX is now the owner's OpenClaw agent (§5).

Then **Deployments → … → Redeploy**. The build (`npm run vercel-build`) applies the
migrations and, because the database is empty and demo mode is allowed, loads the demo
data once. Later builds never reload or wipe data.

## Preview without a database

To browse the demo before `DATABASE_URL` exists, set `DEMO_EMBEDDED_DB=true` (together with
`DEMO_MODE=true` and `ALLOW_DEMO_IN_PRODUCTION=true`). Each server instance then starts an
in-memory PGlite database, applies the migrations and loads the synthetic demo data. The
first request on a cold instance waits a few seconds for this.

- Every instance has its own copy: data and login sessions reset on a cold start and can
  differ between instances (you may be asked to sign in again).
- Vercel also splits the app into separate functions, each with its own copy: the pages and
  form actions in one, the route handlers (`/api/*`: agent API, `/api/ready`,
  `/api/health`, `/api/exports/pod`, `/api/files/*`, `/api/chat/*`) in another, and the cron
  tick in a third. So agent API tokens created in Settings do not work, `/api/ready` reports
  the API function's copy, and `/api/*` never sees the pages' data or sessions (the POD
  download, ALEX's files and chat polling do not work on an embedded demo).
- Demo accounts use `DEMO_PASSWORD`. If it is unset they use the password published in the
  README, so anyone with the URL who has read the README can sign in (a warning is logged).
  Set `DEMO_PASSWORD` to keep the preview private.
- Demo data is synthetic, but the server's real Shopify/SMSA credentials can be exercised
  by **Check live credentials** (below) once you opt in with `LIVE_CREDENTIAL_CHECK=true`.
  Without that flag a demo deployment never calls Shopify or SMSA.
- It only applies inside the web server and only while none of `DATABASE_URL`,
  `POSTGRES_URL`, `DIRECT_URL` or `POSTGRES_URL_NON_POOLING` is set; a real database always
  wins (a warning is logged). The build and the worker never create the embedded database.
- "Send to ALEX" requests, task cards, chat messages, agent tokens and ALEX's results live
  in the instance that handled them: the pages and the agent API use **different databases**, so on an embedded
  demo they do not persist or connect. Nothing is sent to a real ALEX in demo mode
  (`OPENCLAW_ALLOW_IN_DEMO` stays false); the button saves the request and says
  "demo – not sent". Real use needs `DATABASE_URL` (Supabase) and `DEMO_MODE=false`.
- Remove `DEMO_EMBEDDED_DB` once `DATABASE_URL` is set.

## Check live credentials

Settings → **Live credentials** → **Check live credentials** (admin only) proves the Shopify
and SMSA credentials saved in Vercel work, even while the app runs on demo data (demo
connections never use them). It builds the live adapters straight from the environment and
makes only the read-only calls their connection checks use, in parallel, each capped at
about 20 seconds:

- Shopify, every store: the token the app would use — a static `SHOPIFY_{ME,KSA}_ACCESS_TOKEN`,
  else the token saved by **Connect store** (refreshed first when it is about to expire;
  reported as "OAuth (connected <date>)"), else `POST https://{shop}/admin/oauth/access_token`
  (client-credentials grant) — and the Admin GraphQL identity query (shop name, domain,
  currency, timezone, granted scopes). A store that needs reconnecting is reported plainly
  without calling Shopify.
- SMSA UAE / KSA: `GET {base}/api/track/statuslookup` (status-code catalogue).
- GeoHaul: no API yet, reported as not configured; no call.

Each source gets Pass, Pass · limited (for example `read_all_orders` not granted, so only
~60 days of orders are readable), Fail with plain-English guidance (app not installed on
the store or store outside the app's organization, wrong client secret, IP allowlist,
SMSA key for the wrong environment, …), or Not configured with the missing setting names.
Nothing is changed in Shopify or SMSA. Results, the audit entry (`live_credential_check`)
and the one log line per source (`"msg":"live_credential_check"` in Vercel runtime logs)
never contain secrets, tokens or response bodies. Redirects are not followed (reported as a
failure), so credentials are only ever sent to the configured store or SMSA address. One run
per 30 seconds per server instance. The agent API cannot run it.

**On a demo deployment** (`DEMO_MODE=true`) the demo accounts are shared, so the check is
off by default and the card says what to set. To run it:

1. Set `LIVE_CREDENTIAL_CHECK=true`. On an embedded demo (`DEMO_EMBEDDED_DB=true`) also set
   a private `DEMO_PASSWORD` of 12+ characters; without it the demo admin
   (`lead@demo.local`) uses the password published in the README and the check stays off.
2. Redeploy, sign in as the demo admin, run the check.
3. Remove `LIVE_CREDENTIAL_CHECK` and redeploy. While it is set, anyone who can sign in as
   the demo admin can make these read-only calls and see the store names, scopes and
   whether each key works (never the secrets). On an embedded demo the audit entry is lost
   on a cold start; the Vercel log line remains.

Outside demo mode only admins can run it and no flag is needed.

## 3. Scheduled work

`vercel.json` runs `/api/cron/tick?daily=1` once a day (06:00 UTC, 10:00 GST): source
sync, ALEX hand-off retries and housekeeping. Vercel Hobby allows only one cron
run per day, so the **15-minute sync runs from GitHub Actions**:
`.github/workflows/sync.yml` calls `GET https://bb-dispatch.vercel.app/api/cron/tick` with
`Authorization: Bearer $CRON_SECRET` every 15 minutes (and on demand: Actions → "Sync
(every 15 minutes)" → Run workflow).

- **Setup:** GitHub → the repository → Settings → Secrets and variables → Actions → New
  repository secret → name `CRON_SECRET`, value = the same `CRON_SECRET` as in Vercel
  (Production). Without it the workflow does nothing and says so in a notice.
- The workflow never prints the secret. A wrong secret fails the run with `401`.
- GitHub can delay scheduled runs by some minutes at busy times; the next run catches up.
- **GitHub turns off scheduled workflows in a public repository after 60 days without
  any repository activity** (no commits). The 15-minute sync then quietly falls back to
  Vercel's once-a-day cron and the stores show **Stale** on Settings → Connections. If
  that happens: GitHub → Actions → "Sync (every 15 minutes)" → **Enable workflow** (GitHub
  also emails the repository owner before it disables it). Making the repository private
  avoids this. The run log shows the tick's reply, which only ever contains job names and
  counts — never secrets or customer data.
- Other schedulers work the same way (Vercel Pro cron, Supabase `pg_cron` + `pg_net`), or
  run the long-lived worker (`npm run worker`) on a small server.

**Time limits.** One tick works for at most ~50 s (the function limit is 60 s): Shopify ME,
then Shopify KSA, then the carriers, each with a fair share of the time, then one
reconcile. Every call to Shopify or SMSA (including the token and connection check) is cut
to the time left, and no retry starts that could not finish in time. A source that runs
out of time saves its place (the Shopify page cursor, the date window, the counts and the
page size that worked are stored on the source connection) and the **next tick continues
from there** — it never starts again from the beginning. Sources not reached in a tick are
skipped with a note. While a Shopify import is part-way through, every tick continues it,
not only once per `SYNC_INTERVAL_MINUTES`. A job that cannot finish in the time left is not
started; it runs first on the next tick. Only one sync of a
source runs at a time (a second one — a button press during a tick — is skipped).

SMSA tracking works in **rounds**: every parcel still to track is asked once per round,
least recently checked first; a round may take several ticks and then completes (the
source's "Last success" moves), and the next round starts.

**Operations window.** Dispatch imports, tracks and shows only orders placed in the last
60 days (`OPS_WINDOW_DAYS`, default 60, at most 90: today and the 59 days before it, from
00:00 UAE time, so no order older than 60 days is ever shown; a sync that continues on a
later day always uses that day's window); older orders are kept in the
database but hidden everywhere (board, funnel, POD, exports, ALEX, agent API) and
not tracked. Opening an older order by its link shows "This order is older than 60 days and
is no longer tracked here."

**First import.** A store with no completed sync imports every order **placed** in the
last 60 days, using the Shopify order search `created_at:>='<date>'`. Later syncs read
orders updated since the last sync (`created_at:>='<window start>' updated_at:>='<date>'`)
and skip any order placed before the window. Carrier tracking skips parcels whose order is
older than the window, and pushing tracking to Shopify is refused for such orders. On a
large store the first import takes several ticks; Settings → Connections shows "Importing
… N orders so far — continuing on the next sync" until the store shows **Live** with a
recent "Last success". Coverage then reads "First Shopify import: orders placed since
<date> (last 60 days)." The Orders CSV import also skips orders placed before the window.

**Migrations of the pivot.** `0010_ops_board_pivot` is additive only: new tables
`ops_tasks` (task cards; recipient encrypted), `documents` (ALEX's files), `preorder_skus`,
`openclaw_chat_threads` / `openclaw_chat_messages`, and new Shopify fulfilment status columns,
each with RLS on and no policies. Old tables (`alex_*`, `sop_experiments`, …) are kept; nothing
is dropped.

**One-time re-read (migration 0011).** The release with the KSA AWB check reads every order
of the window once more, so orders synced earlier get the new rules (a fulfilment with an
unknown tracking company is tracked on the store's default carrier, KSA: GeoHaul; Shopify's
fulfilment status moves GeoHaul parcels). The migration only starts that pass on each Shopify
store that has finished a sync; the normal sync ticks continue it ("Importing full order
history") until it completes, then incremental syncs resume.

An order that cannot be read completely (a schema change, or more than 50 line items or
fulfillment lines) does not stop the import: it is saved as far as it was read, put on the
source's **re-read list**, re-read on its own on the next syncs, and listed on Settings →
Connections ("N order(s) could not be read completely …"); the store shows **Coverage
incomplete** until the list is empty. Check those orders in Shopify.

## 4. Going live

Set `DEMO_MODE=false`, remove `ALLOW_DEMO_IN_PRODUCTION`, use a fresh database, set
`BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` and run `npm run db:seed -- --live`
once (the Vercel build does this on an empty live database), then add the read-only
Shopify and carrier credentials (see docs/CONNECTORS.md) — or, for Shopify, set
`SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET` (and optionally `TOKEN_ENCRYPTION_KEY`) and press
**Connect store** for each store on Settings → Shopify stores (docs/SHOPIFY_CONNECT.md; the Admin /
Owner can add more stores there later). Then, in this order:

1. **First sign-in.** Open https://bb-dispatch.vercel.app and sign in as
   `BOOTSTRAP_ADMIN_EMAIL` with `BOOTSTRAP_ADMIN_PASSWORD`. Change the password if asked.
2. **Remove `BOOTSTRAP_ADMIN_PASSWORD`** from Vercel (Settings → Environment Variables)
   and redeploy. It is only needed for the very first sign-in.
3. **Turn on the 15-minute sync.** Add `CRON_SECRET` (same value as in Vercel) as a GitHub
   Actions repository secret (§3). Check Actions → "Sync (every 15 minutes)" → Run
   workflow: it should finish green with `{"ok":true,…}`.
4. **First sync.** Open **Settings → Connections**. Every source whose credentials are set
   on the server has a **Sync now** button (also while it still says "Not connected").
   Press **Sync now** for Shopify ME and Shopify KSA, then SMSA UAE and SMSA KSA. Each press
   works for about 35 seconds and reports what it did; only orders placed in the last 60
   days are imported. While a store's first import is still running the button says **Continue sync**
   — press it again (or let the 15-minute sync carry on) until each source shows **Live**
   with a recent "Last success" (the press itself reports "Up to date").
5. **Create the team.** Settings → Users: create the **Logistics** user(s) and the
   **Operations Specialist** (stores ME + KSA). Give each their own sign-in; never share
   the admin account.
6. **Pre-order SKUs.** On **Pre-orders**, mark the SKUs that are on pre-order (with an ETA)
   so their orders wait in **Pre-order hold** instead of Ready.

## 5. Connecting ALEX (OpenClaw)

ALEX is the owner's own OpenClaw agent (docs/ALEX.md). The team gives it work in three ways:
**Send to ALEX** on orders in *Ready to process* (board or order page), **task cards** on the
board (e.g. "create AWB for FOCs"), and **Chat with ALEX** (`/chat`). Only the Admin / Owner
and the Operations Specialist can do these (`openclaw.send`); Logistics has no access to ALEX.
The app itself still never books or cancels AWBs, fulfils Shopify orders, changes stock,
refunds or messages customers. It only:

1. saves the processing request, task card or chat message (audited) and shows it on the
   board / chat;
2. if `OPENCLAW_HOOK_URL` and `OPENCLAW_HOOK_TOKEN` are set, POSTs one short message to
   ALEX's gateway (`/hooks/agent`) so ALEX does the work with **its own** carrier/Shopify
   tools; ALEX then calls back through the agent API with results, AWBs, files (labels,
   invoices) and chat replies.

What each message contains:

- **Orders** (`BB Dispatch: process orders`, key `bbd-process-<requestId>`): store, order
  number, numeric Shopify order ID, SKU × quantity still owed, the order link and the request
  ID. An order already in an open request is not sent again; requests with no answer in 24
  hours expire and the order can be sent again.
- **Task cards** (`BB Dispatch: task`, key `bbd-task-<id>`): task code, store, type, title,
  SKU lines, the team's instruction and the URLs to read the task and report back. The
  recipient (name, phone, address) is **not** in the message: ALEX reads it with its token
  from `GET tasks/{id}` (every read audited).
- **Chat** (`BB Dispatch: chat`, key `bbd-chat-<messageId>`): thread code, the sender's first
  name, the last 10 messages of the thread and the reply URL.

Never customer names, phones, emails, addresses, prices, payment data, consignee IDs or
secrets. Without the two settings, everything is still saved and the UI says "ALEX is not
connected yet"; ALEX can collect the work with its token (`process-requests`, `tasks`,
`chat/pending`).

### On the OpenClaw side (owner)

1. In `~/.openclaw/openclaw.json` enable hooks with a **dedicated** long random token
   (different from the gateway token):
   ```json5
   hooks: { enabled: true, token: "<long random hooks token>", path: "/hooks",
            allowedAgentIds: ["<alex agent id>"], allowRequestSessionKey: false }
   ```
2. `openclaw config validate && openclaw gateway restart`.
3. Expose **only** `/hooks/*` over public HTTPS — for example Tailscale Funnel (OpenClaw
   requires password auth on the gateway for Funnel) or a reverse proxy. The loopback
   address `127.0.0.1:18789` is not reachable from Vercel.
4. Smoke-test from outside (token from your shell environment, never pasted in chat):
   ```bash
   curl -sS -X POST "$OPENCLAW_HOOK_URL" -H "Authorization: Bearer $OPENCLAW_HOOK_TOKEN" \
     -H 'Content-Type: application/json' \
     -d '{"message":"BB Dispatch connection test - reply OK, do nothing else","name":"BB Dispatch test","wakeMode":"now","deliver":false}'
   ```
   Expect `200` with `{"ok":true,...}`.
5. In Dispatch Control → **Settings → Users**: create a user **"ALEX (OpenClaw)"** with the
   role **ALEX agent (service account)** and both stores (it cannot sign in). Then under
   **Settings → Agent tokens (ALEX)** create a token that acts as that user with **"Let ALEX
   work on task cards and orders and report results (process scope)"** ticked. The token is
   shown once. Put the token in ALEX's skill config:
   `skills.entries["bb-dispatch"].apiKey` and `env.BBD_BASE_URL=https://bb-dispatch.vercel.app`
   (see `integrations/openclaw/bb-dispatch/SKILL.md`).
6. Confirm ALEX's agent id (`OPENCLAW_AGENT_ID`) and that ALEX has its own AWB and Shopify
   tools — this app does not provide them.

### In Vercel

Set `OPENCLAW_HOOK_URL` (the gateway address, or the full URL ending in `/hooks/agent`; any
other path is shown as "settings need fixing" before anything is sent), `OPENCLAW_HOOK_TOKEN`
(Sensitive), optionally `OPENCLAW_AGENT_ID`, `OPENCLAW_DELIVER`, `OPENCLAW_TIMEOUT_SECONDS`,
and `APP_BASE_URL`. Task cards with a recipient also need `TOKEN_ENCRYPTION_KEY` (or
`SHOPIFY_CLIENT_SECRET`, from which a key is derived). Redeploy. Migrations (including
`0010_ops_board_pivot` and `0011_reread_shopify_window`) are applied by `vercel-build` (and
by the embedded demo at instance start).

| What you see on a card / in the chat | Meaning / fix |
|---|---|
| Wrong ALEX hook token | `OPENCLAW_HOOK_TOKEN` ≠ the gateway's `hooks.token` |
| ALEX hooks are not enabled, or the URL path is wrong | hooks disabled or URL not `/hooks/agent` |
| ALEX rejected the request format | agent id not in `allowedAgentIds`, or old gateway |
| OpenClaw redirected – check the URL | the URL redirects (redirects are never followed) |
| ALEX is busy / rate-limiting / gateway error | retried automatically by the worker (≤ 5 tries, 24 h); or "Retry sending" |
| Could not reach ALEX | gateway not publicly reachable over HTTPS |
| ALEX settings are not valid: … | fix the named `OPENCLAW_*` setting |

One POST per click, 20-second timeout, an `Idempotency-Key` per request, task or chat message
(also in the body), so a retry does not create a second run.

### Not verified yet (stated plainly)

- No live call to a real OpenClaw gateway was made while building this; the request shape
  follows the OpenClaw hooks documentation and is covered by tests with a fake gateway.
- Tailscale Funnel / reverse-proxy routing to `/hooks/*` must be smoke-tested by the owner (step 4).
- SMSA live tracking stays unverified until `SMSA_ENDPOINT_VERIFIED=true` and the status
  mappings are verified. Until then live orders show "AWB created" with the carrier's own
  words in quotes.

### Security checklist (reviewers)

- The hook token is read only inside `postOpenClawHook` (`src/services/openclaw.ts`, used by
  orders, task cards and chat); it is
  never logged, stored, put in a URL or sent to the browser. No `NEXT_PUBLIC_` OpenClaw vars.
- Redirects are not followed (`redirect: "manual"`); error bodies are never read or stored.
- One open item per order: partial unique index `openclaw_items_one_open_per_order_uq`.
- RLS is enabled (no policies) on `openclaw_requests` and `openclaw_request_items`.
- RLS is enabled (no policies) on `ops_tasks`, `documents`, `preorder_skus`,
  `openclaw_chat_threads` and `openclaw_chat_messages` too.
- The agent API accepts POST only on the result, document and chat-reply paths
  (`process-requests/{id}/items/{orderId}/result|documents`, `tasks/{id}/result|documents`,
  `chat/{threadId}/messages`), only for tokens with the `process` scope whose user has the
  ALEX agent role (`openclaw.report`). JSON bodies: strict Zod, `application/json`, 4 KB
  (results) / ~16 KB (chat). Files: raw PDF / PNG / JPEG checked by magic bytes, ≤ 4 MB,
  ≤ 10 per owner, sha256 dedupe. Every other write returns 405. Read-only tokens stay
  read-only (`["read"]`).
- Task recipients are AES-256-GCM encrypted, never logged, audited or exported, and wiped
  30 days after the task closes; ALEX's files are deleted on the same schedule (prune job).
- Downloads (`/api/files/{id}`): signed-in session, `openclaw.view` and the file's store,
  `content-disposition: attachment`, `nosniff`, `no-store`.
- Audit rows: `openclaw_request`, `openclaw_notify`, `openclaw_result`, `openclaw_cancel`,
  `openclaw_auto_close`, `ops_task_push`, `ops_task_notify`, `openclaw_task_read`,
  `openclaw_task_result`, `openclaw_document`, `openclaw_chat_reply`, `ops_task_pii_purge`,
  `document_purge`.
- Tests prove the outbound messages have no customer data (`tests/openclaw.test.ts`,
  `tests/ops-tasks.test.ts`, `tests/openclaw-chat.test.ts`).
