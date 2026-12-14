# Alex — operations assistant

Alex is a chat assistant inside Dispatch Control (sidebar → Chats, or `/alex`), shown as
**Ask Alex**. It is not **ALEX (OpenClaw)**, the owner's own OpenClaw agent that books AWBs
with its own tools when the operations team presses "Send to ALEX" (docs/DEPLOY.md §5).

## What it does

- **Reads** live dispatch data through tools: queue counts and items, orders and AWBs,
  review cases, washers, weekly KPIs, team, pending decisions and source health.
- **Proposes changes inside Dispatch**: assign owners, assign/resolve review cases,
  place/confirm/release internal holds, update preorder ETAs, release preorders, decide
  restock proposals, review evidence, decide SOP trials, retry a read-only source sync.
  Each proposal appears as a card; nothing happens until the user who asked clicks
  **Confirm**. It then runs through the same service as the screens, with that user's
  role and store scope, and the audit log records it as "<name> via Alex". Proposals
  expire after 30 minutes.
- **Never**: books or cancels AWBs, fulfills Shopify orders, changes inventory, refunds,
  messages customers or carriers, manages users or tokens, or records physical evidence.

## Model and budget (Claude Sonnet only)

- `ALEX_MODEL` must be a Claude Sonnet id; anything else is ignored and
  `claude-sonnet-5-5` is used ($2 / $10 per million input / output tokens).
- Every call's tokens and cost are stored in `alex_usage`. When a cap is reached, Alex
  answers rule-based until the window resets:
  `ALEX_MONTHLY_BUDGET_USD` (default 80), `ALEX_DAILY_BUDGET_USD` (8),
  `ALEX_USER_DAILY_BUDGET_USD` (3). The default leaves $20 of a $100 account free for
  briefs from other tools or the memory stack's own model calls.
- Cost controls: prompt caching on the system prompt and tools, effort `medium`
  (`ALEX_EFFORT`), `ALEX_MAX_TOKENS=4000`, at most `ALEX_MAX_TOOL_ROUNDS=6` tool rounds.
- Spend and limits are on **Alex → Briefs, memory & usage**. Also set a monthly spend
  limit in the Anthropic Console: it is the only cap that covers the key everywhere.

## Memory

1. **Built in (always on).** Every chat is stored in Postgres. Before answering, Alex
   searches the user's earlier chats and saved notes (full-text search) and reads the
   latest notes. Users can say "remember that…" to save a note; Leads can save team
   notes. Notes can be removed on the Briefs & memory page. Email addresses and
   international phone numbers are masked before storage.
2. **TencentDB Agent Memory (optional).** Set `TDAI_MEMORY_URL` (Memory Core, port 8420
   behind HTTPS) and `TDAI_API_KEY`. Each finished turn is written to
   `/v3/conversation/add` (session = conversation, user = internal user id), and Alex
   recalls from `/v3/atomic/search` and `/v3/core/read`. Memory Core distils chats into
   facts (L1), scenarios (L2) and a persona (L3) using its own model
   (`MEMORY_LLM_*` in its `.env`).

### Hosting TencentDB Agent Memory

It is a Docker stack (Memory Core, Panel, Knowledge, Proxy) and cannot run on Vercel.
Run it on a small VM (2 vCPU / 4 GB is enough to start) from
`github.com/TencentCloud/tencentdb-agent-memory` → `deploy/global-images/start-all.sh`,
put Memory Core behind HTTPS (e.g. Caddy), create a service and API key with its
init-admin step, and set the two variables above in Vercel. Vercel functions have no
fixed IP, so protect Memory Core with its API key and HTTPS, not an IP allowlist.
To keep the whole system on Sonnet, set `MEMORY_LLM_PROTOCOL=anthropic`,
`MEMORY_LLM_MODEL=claude-sonnet-5-5` in its `.env`; those calls are billed to that key
but are not counted by Alex's budget, so lower `ALEX_MONTHLY_BUDGET_USD` accordingly.
Alex calls Anthropic directly, so the Memory Proxy (port 8096) is not needed.
