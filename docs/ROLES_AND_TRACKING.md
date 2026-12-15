# Roles (Operations Specialist / Logistics) and "Update AWB" → Shopify tracking

> **Updated by docs/PIVOT.md (15 Dec 2026).** The roles, permissions and the "Update AWB" →
> Shopify tracking write below are still current (`src/auth/rbac.ts`; the pivot added
> `awb.contents` for KSA AWB check: Logistics, Operations Specialist, Admin). The pages named
> here other than the order page (Orders, Needs action, Team, Requests to ALEX) and the
> in-app assistant **Ask Alex** (and its permission `alex.use`) were removed; "access to ALEX" now means
> Send to ALEX, task cards and Chat with ALEX (`openclaw.send`), which Logistics does not get.

Status: **design spec, not implemented yet.** It was written while another workflow is editing
`rbac.ts`, `actions.ts`, `schema.ts`, the order page, `shell.tsx`, `demo.ts`, `seed.ts` and
migration `0004`. Build this on top of those changes once they land. Line numbers come from
the tree on 2026-12-14 and may have moved. Migration numbers are never hard-coded here: `drizzle/0005_obligation_hold_indexes.sql`
already exists, so the new migration takes the next free index (§D.2).

The owner's request, verbatim:

> inside this program there will be 2 users who will be using it. one is the logistics and other one is the operation specialist -
> 1. only operation specialist should have the authority to create AWB from Alex
> 2. logistics doesnt need to have the access for ALEX or any creation of AWB
> 3. logistics should have the access to update the orders AWB and it should automatically update the tracking number of SMSA or geohaul on the shopify and notify customers as well

How this spec reads the request:
- "Create AWB from Alex" means the existing **Send to ALEX** hand-off (`openclaw.send`), where the owner's OpenClaw agent ALEX books AWBs with its own tools.
- "Access for ALEX" covers that hand-off and the in-app assistant page **Alex** (`alex.use`). Logistics gets **neither**.
- "Update the orders AWB" means recording an AWB that already exists. It does **not** mean booking one at the carrier. The app records the AWB on the order and pushes it to Shopify as tracking, and Shopify emails the customer.

---

## 0. Hard rules

1. **One Shopify write is allowed, nothing else.** The write sets or updates tracking (AWB number, carrier name and, for GeoHaul, the tracking URL) on a Shopify order, with `notifyCustomer: true`. It is done with exactly two mutations: `fulfillmentCreate` and `fulfillmentTrackingInfoUpdate`.
   - The app still never cancels, refunds, edits orders, changes inventory, releases holds, opens scheduled fulfillment orders, moves fulfillment orders, or books, cancels or changes anything at SMSA or GeoHaul.
   - It still never sends customers messages itself. Shopify sends the email, using the store's own template.
2. **The write module is a closed allowlist.** `src/adapters/shopify/tracking-write.ts` exposes only three operations: one read query and the two mutations, each sent as a fixed document string. There is no generic GraphQL passthrough. A test checks that no other file sends a Shopify `mutation`, and the read adapter refuses mutations at runtime (`ShopifyGraphqlSource.gql`, §C.1).
3. **Never in demo or embedded mode.** A real write needs *every* condition below. If any one fails, the AWB is saved in the app only, with status **Saved in app**, and the UI shows the reason.
   - `SHOPIFY_TRACKING_WRITE_ENABLED=true`. This is the kill switch; it defaults to false. It is set only in the Vercel **Production** scope (§H.1).
   - `process.env.VERCEL_ENV` is unset or `"production"`. A Preview or Development deployment never writes, even if it was built with Production-like env vars (code `not_production`).
   - `isDemoMode()` is false and `isEmbeddedDemoDb()` is false.
   - If `SHOPIFY_TRACKING_WRITE_TRIAL_ORDERS` is set (a comma list such as `ME#1234,KSA#5678`, only for the owner's first live test, §H.1 step 6), the order must be on that list (code `trial_only`). Unset in normal use.
   - `source_connections` row `shopify-{storeId}` has `mode = "live"`.
   - `orders.importedVia === "api"`. Fixture and CSV orders are never pushed.
   - `orders.test === false`, unless `SHOPIFY_TRACKING_WRITE_ALLOW_TEST_ORDERS=true`, which is only for the owner's first live test.
   - `orders.shopifyOrderId` matches `^gid://shopify/Order/[0-9]{1,20}$`.
   - The store's shop domain is configured and valid. The existing regex in `adapter.ts:39` applies.
   - The token's granted scopes include `write_merchant_managed_fulfillment_orders` (see §C.8).
4. **Permissions and store scope are checked server-side in every entry point**: service functions, server actions, page loaders and the agent API. Hiding something in the UI is only a convenience. Every service function starts with `requireCan(actor, …)` and `requireStore(actor, order.storeId)`.
5. **Audit everything.** Each step writes an `audit_log` row (§D.3): AWB saved, push attempt, push result (sent, no-op, failed, blocked or needs check), retry, and any role change.
   - The audit row for the AWB save is written in the same transaction as the save.
   - Push outcomes are written after the HTTP call, as `auditNotify` does in `openclaw.ts:253`.
6. **Idempotent by construction.**
   - There is a unique row per `(order_id, awb)` and at most one push "sending" per order.
   - The app re-reads Shopify before every write and before any retry.
   - Mutations are never retried blindly (`maxRetries: 0`). The one exception is a GraphQL `THROTTLED` response, which means Shopify did not run the mutation.
7. **Minimum data.**
   - The read query never asks for `destination`, customer, email, phone, address or price fields.
   - Requests, logs and audit rows hold only store, order number and GID, fulfillment-order and fulfillment GIDs, carrier, AWB, location name and line counts.
8. **No secrets in logs or the client.**
   - The token is read only inside the adapter.
   - Logs record the operation name (`OrderFulfillmentState`, `PushAwbCreate` or `PushAwbUpdate`), the HTTP status, result GIDs and cost. They never record the token, the client secret or the full response body.
   - `SourceHttpError.bodySnippet` (`src/adapters/http.ts`, up to 300 characters of the response body) is never logged, stored in `last_error` or audited by the tracking writer; only the mapped code and message are kept.
   - Shopify's `userErrors[].message` is treated as **data**: it is trimmed to 200 characters, stripped of control characters, and stored and displayed as plain text.
9. **Treat carrier and Shopify text as data.** AWB, hold reasons, location names and error messages are never interpreted as instructions, and never put into HTML without escaping. React escapes them by default; do not use `dangerouslySetInnerHTML`.
10. **The in-app Alex assistant and the ALEX agent API cannot trigger the Shopify write.** The push is not in Alex's action catalogue (`src/alex/actions.ts`) and has no agent API route (see §E).

---

## A. Roles

### A.1 Decision: relabel two roles, add one service role

| Role id (DB) | New label | Who | Change |
|---|---|---|---|
| `ops_manager` | **Operations Specialist** | the person who creates AWBs via ALEX | relabel; loses `openclaw.report`; gains `tracking.update` |
| `dispatch` | **Logistics** | the person who updates AWBs and Shopify tracking | relabel; loses `alex.use`, `openclaw.view`, `openclaw.report`; gains `tracking.update` |
| `admin` | **Admin / Owner** (was "Logistics Lead / Admin") | setup account | relabelled so it is not confused with "Logistics"; loses `openclaw.send` and `openclaw.report` (strict, see Deviations); gains `tracking.update` |
| `warehouse` | Warehouse | unchanged | no change |
| `customer_service` | Customer Service | unchanged | no change |
| `openclaw_agent` (**new**) | **ALEX agent (service account)** | the user that ALEX's process token acts as | new role: `queue.view`, `openclaw.report` only; it cannot sign in |

Why relabel rather than add new roles:
- `users.role` is plain text with no CHECK constraint (`schema.ts:59`), so no data migration is needed.
- Existing users, demo data, case owners (`reconcile/cases.ts:15-26`, owner role `dispatch`) and tests keep working.

Why add `openclaw_agent`: today ALEX's token user has role `dispatch` (`services/demo.ts:37`), and it needs `openclaw.report`. If Logistics loses every `openclaw.*` permission, ALEX would break. Making ALEX an `ops_manager` would also give it `openclaw.send`, `alex.use`, imports and more. The new role holds only what ALEX's agent token needs.

`Role` in `src/db/schema.ts:41` becomes:
`"warehouse" | "dispatch" | "customer_service" | "ops_manager" | "admin" | "openclaw_agent"`.

### A.2 New permission

`tracking.update` lets a user save an AWB on an order and push it to Shopify as tracking, including retry. It is store-scoped like every other permission.

### A.3 Permission matrix (every Permission)

✓ = granted. Changes from today are in **bold** (**✓** newly granted, **✗** removed).

| Permission | admin (Admin / Owner) | ops_manager (Operations Specialist) | dispatch (Logistics) | warehouse | customer_service | openclaw_agent (ALEX) |
|---|---|---|---|---|---|---|
| queue.view | ✓ | ✓ | ✓ | ✓ | ✓ | **✓** |
| queue.assign | ✓ | ✓ | ✓ | ✓ | ✓ | |
| evidence.packing | ✓ | ✓ | | ✓ | | |
| evidence.handover.submit | ✓ | ✓ | ✓ | | | |
| evidence.review | ✓ | ✓ | | | | |
| evidence.closure.submit | ✓ | ✓ | | | ✓ | |
| hold.place | ✓ | ✓ | ✓ | ✓ | ✓ | |
| hold.confirm | ✓ | ✓ | | | | |
| hold.release | ✓ | ✓ | | | | |
| stock.notice | ✓ | ✓ | | ✓ | | |
| restock.decide | ✓ | ✓ | | | | |
| preorder.eta | ✓ | ✓ | | | ✓ | |
| preorder.release | ✓ | ✓ | | | | |
| split.record | ✓ | ✓ | ✓ | ✓ | | |
| split.approve | ✓ | ✓ | | | | |
| case.resolve | ✓ | ✓ | ✓ | ✓ | ✓ | |
| case.assign | ✓ | ✓ | ✓ | | | |
| sync.retry | ✓ | ✓ | | | | |
| import.ledger | ✓ | ✓ | | ✓ | | |
| import.manifest | ✓ | ✓ | ✓ | ✓ | | |
| import.orders | ✓ | ✓ | | | | |
| admin.users | ✓ | | | | | |
| admin.calendars | ✓ | | | | | |
| admin.mappings | ✓ | | | | | |
| admin.components | ✓ | | | | | |
| admin.tokens | ✓ | | | | | |
| admin.credentials | ✓ | | | | | |
| sop.approve | ✓ | | | | | |
| docs.download | ✓ | ✓ | ✓ | ✓ | | |
| alex.use | ✓ | ✓ | **✗** | ✓ | ✓ | |
| parcel.match | ✓ | ✓ | ✓ | | | |
| openclaw.view | ✓ | ✓ | **✗** | ✓ | ✓ | |
| openclaw.send | **✗** | ✓ | | | | |
| openclaw.report | **✗** | **✗** | **✗** | | | **✓** |
| kpi.team | ✓ | ✓ | ✓ | ✓ | ✓ | |
| kpi.people | ✓ | ✓ | | | | |
| tracking.update (new) | **✓** | **✓** | **✓** | | | |

Code shape for `src/auth/rbac.ts`:
```ts
const LEAD_ONLY = [/* unchanged */];
const AGENT_ONLY: Permission[] = ["openclaw.report"];          // only the ALEX service user reports
const OPS_SPECIALIST_ONLY: Permission[] = ["openclaw.send"];   // only the Operations Specialist sends to ALEX
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  admin: ALL.filter((p) => !AGENT_ONLY.includes(p) && !OPS_SPECIALIST_ONLY.includes(p)),
  ops_manager: ALL.filter((p) => !LEAD_ONLY.includes(p) && !AGENT_ONLY.includes(p)),
  warehouse: [/* unchanged */],
  dispatch: ["queue.view","queue.assign","evidence.handover.submit","hold.place","split.record","case.resolve","case.assign",
             "docs.download","parcel.match","import.manifest","kpi.team","tracking.update"],
  customer_service: [/* unchanged */],
  openclaw_agent: ["queue.view","openclaw.report"],
};
export const ROLE_LABEL = { admin: "Admin / Owner", ops_manager: "Operations Specialist", warehouse: "Warehouse",
  dispatch: "Logistics", customer_service: "Customer Service", openclaw_agent: "ALEX agent (service account)" };
/** Roles a person can sign in with (openclaw_agent is token-only). */
export const SIGN_IN_ROLES: Role[] = ["admin","ops_manager","dispatch","warehouse","customer_service"];
```
`ALL` gains `"tracking.update"`. Update the role comment block at the top of `rbac.ts`.

Logistics keeps `parcel.match`, `import.manifest`, `split.record` and `evidence.handover.submit`. These record AWBs that already exist and the carrier handover. They do not create AWBs at a carrier.

### A.4 Server-side enforcement points

| Where | Change |
|---|---|
| `src/auth/session.ts` `login()` (line ~62) | refuse sign-in for any role not in `SIGN_IN_ROLES`, using the normal "Wrong email or password" message so it does not reveal that the account exists |
| `src/auth/session.ts` `loadUserScope` / `getCurrentUser` / `requireUser` | also return `null` (so `requireUser` redirects to `/login`) when the user's current role is not in `SIGN_IN_ROLES`. The role is re-read on every request, so an existing session of a user changed to `openclaw_agent` stops working at once. The agent API (bearer tokens) does not use these functions and is unaffected |
| `src/services/actions.ts` `updateUser` | when the role becomes `openclaw_agent`, delete that user's rows in `sessions` in the same transaction |
| `src/alex/alex.ts` `listConversations` (150), `getConversation` (156), `deleteConversation` (165), `briefPayload` (350), `recentBriefs` (481), `recentActivity` (477) | add `requireCan(actor,"alex.use")`. `recentBriefs` and `recentActivity` take no actor today: add an `actor` parameter and update callers |
| `src/alex/actions.ts` `executeAction` (278), `cancelAction` (305) | `requireCan(actor,"alex.use")` before the claim. A Logistics user cannot confirm proposals that were pending before the change |
| `src/alex/memory.ts` `listNotes` (54), `forgetNote` (63), `saveNote` (45) | `requireCan(actor,"alex.use")` |
| `src/app/actions.ts` `alexDecideAction` (~447), `forgetNoteAction` (~470), every Alex chat action | covered by the service checks above. Also call `requireCan` in the action before any DB work |
| `src/agent/api.ts` `brief` case (~174) | require `can(actor.role,"alex.use") \|\| can(actor.role,"openclaw.report")`. ALEX's skill reads `brief/latest` (`integrations/openclaw/bb-dispatch/SKILL.md:30`) and keeps it; Logistics read tokens lose it |
| `src/agent/api.ts` `requireProcessScope` (97-100) | unchanged (checks `openclaw.report`). Only `openclaw_agent` users pass now |
| `src/services/actions.ts` `createApiToken` (~590) | a `"process"` scope is allowed only when the token's user has `openclaw.report`. Otherwise `ValidationError("Only the ALEX agent (service account) user can get a process token")` |
| `src/services/actions.ts` `createUser`/`updateUser` (558, 571) | the role list comes from `Object.keys(ROLE_LABEL)`, so it includes `openclaw_agent`. A password is still required, but nobody can sign in with it. Generate a random password server-side when the role is `openclaw_agent` |
| `src/services/openclaw.ts` | no code change: `openclaw.send` and `openclaw.view` checks already exist (94, 159, 469, 520, 541). Update the header comment (lines 1-17): "the app writes tracking to Shopify only through `tracking-write.ts`; ALEX reports never push" |
| `src/services/tracking.ts` (new) | every function: `requireCan(actor,"tracking.update")` and `requireStore` (§B, §C) |
| Pages: `src/app/(app)/alex/page.tsx`, `alex/c/[id]/page.tsx`, `alex/briefs/page.tsx` | loader: `if (!can(actor.role,"alex.use")) return <Forbidden/>` before any query. `alex/c/[id]` currently has no check (lines 17-21) |
| `src/app/(app)/openclaw/page.tsx` (23) | already checks `openclaw.view`. Logistics now gets Forbidden |
| `src/services/queries.ts` `overview()` (~245) | today it loads the latest `alex_briefs` row with no permission check and no store filter (this also leaks across stores now). Load it only when `can(actor.role,"alex.use")`, and only a brief whose `scopeStores ⊆ actor.storeIds`; otherwise `brief: null` |
| `src/app/(app)/overview/page.tsx` (111-140) | wrap the **whole** "Alex brief" `<section>`, including its `/alex` heading link, the AI badge and the "Generate brief" button, in `can(user.role,"alex.use")`. Today only the button is gated |
| `src/services/board.ts` (`withAlex`/`reported` ~331-338, `openclaw: latest` ~363) | unless `can(actor.role,"openclaw.view")`: return `row.openclaw = null`, do not use ALEX's result note or "ALEX has it" in `reason`/`nextStep` (use the plain stage reason and the Logistics next step, §A.5), and ignore the `withOpenClaw` (`alex=1`) and `alexState` filters. The server drops the data; hiding it in the table is not enough |
| `src/agent/api.ts` order payloads (`orders/{n}`, lists) | omit every `openclaw*` field for a token whose user lacks `openclaw.view` (Logistics read tokens) |
| `src/app/(app)/layout.tsx` (25) | `canChat` already uses `alex.use`. Keep it |
| `src/app/(app)/page.tsx` (35-36, 61), `needs-action/page.tsx` (26, 42) | without `openclaw.send`, do not render `OpenClawProvider`, `SendPendingButton` or the ALEX copy. Change the copy to "Only the Operations Specialist can send orders to ALEX." Show that copy only to roles with `openclaw.view` |
| `src/app/(app)/orders/[id]/page.tsx` (42) | ALEX block only with `openclaw.view`. The "Update AWB" card shows with `tracking.update` (§B) |
| `src/app/(app)/page.tsx` (~98), `needs-action/page.tsx` (~42) `AlexPill` | render only with `openclaw.view` |
| `src/app/(app)/team/page.tsx` (111-130) | the "Sent to ALEX" and "Processed by ALEX" columns (header and cells) only with `openclaw.view`; do not compute them otherwise |

### A.5 Navigation and UI visibility for Logistics

Logistics **never sees**:
- the "Ask Alex (assistant)" nav item (`shell.tsx:52`, already `alex.use`);
- "Requests to ALEX" (`shell.tsx:61`, already `openclaw.view`);
- the Send-to-ALEX checkboxes and buttons (`send-to-openclaw.tsx` with `canSend=false`);
- the ALEX block on the order summary (`order-summary.tsx:36-58`);
- the brief on Overview, including its "Alex · latest brief" heading link (§A.4);
- the Alex chat drawer or list (`layout.tsx`);
- the mobile header "New chat" link to `/alex` (`shell.tsx:~177`): render it only when `chats !== null` (or pass `canChat`);
- the "Alex mode" status chip in the footer (`shell.tsx:~224`): hide it without `alex.use`;
- ALEX badges and notes on board rows (`orders-table.tsx` ~26, ~183-191, ~223-232 `OpenClawBadge`) and the "ALEX" filter select in `orders-filters.tsx` (~80-86): hide without `openclaw.view` (the server already sends `openclaw: null`, §A.4);
- `AlexPill` on the Orders and Needs-action pages, and the ALEX columns on Team (§A.4).

When a New order has no AWB, Logistics sees the next step **"Waiting for the Operations Specialist to create the AWB – add it here when it exists"** instead of `NEXT_STEP.newOrder` (`order-stage.ts:~149`, "Operations Manager: send it to ALEX, or create the AWB in the carrier portal") and the matching line in `components/orders/what-to-do.tsx:~14`. The stage code returns a role-neutral key; the board picks the text per role.

Logistics **sees** the Orders board, Needs action, order detail with the **Update AWB** card, Sources (add AWBs to tracking), Review cases and Team (team-level KPIs).

In the Orders table and Needs-action list (`orders-table.tsx` `ActionCell` 71-78, `needs-action-list.tsx:31-32`):
- users with `openclaw.send` see `SendOneButton` (as today);
- users with `tracking.update` but not `openclaw.send` see an **"Add AWB"** link to `/orders/{id}#update-awb` when the order has no AWB on Shopify, and "Open" otherwise.

Pass `canSend` and `canTrack` booleans from the page; the tables do not decide permissions.

Role labels: the code reads `ROLE_LABEL` everywhere, so these places need no other change (`shell.tsx:6,134`, `admin/page.tsx:37`, team page 126, review pages). Hard-coded lists that must change:
- `admin/page.tsx:14` `ROLES` becomes `SIGN_IN_ROLES` plus `openclaw_agent`, shown as "ALEX agent (service account – cannot sign in)".
- `review/page.tsx:74-75`: the role filter adds `ops_manager` and uses `ROLE_LABEL`.
- `domain/splits.ts:87`: copy becomes "Only Logistics or the Operations Specialist can record this split".
- `components/ui.tsx:245`: Forbidden copy becomes "Ask the Admin / Owner…".
- Every other hard-coded role name in `src/` (today: `page.tsx`, `needs-action/page.tsx`, `alex/page.tsx`, `team/page.tsx`, `services/actions.ts` ~93/~427, `app/actions.ts` ~215, `(app)/error.tsx` ~9, `weekly/page.tsx` ~100, `washers/page.tsx` ~133, `order-stage.ts` 141-150, `splits.ts` 13/84/87, `what-to-do.tsx`, `demo.ts`, `rbac.ts` comments, and `alex/alex.ts` ~29 (the system prompt) and ~443): "Operations Manager" becomes "Operations Specialist", "Logistics Lead" becomes "Admin / Owner" where it means the admin role, and "(Dispatch)" becomes "(Logistics)".
- **Done means:** `grep -rn 'Logistics Lead\|Operations Manager\|(Dispatch)' src` returns nothing. This is also a test (§F). Do not maintain a line list.

### A.6 Demo users (`src/services/demo.ts:28-38`, `scripts/seed.ts:43`)

| Email | Name | Role | Stores | Purpose |
|---|---|---|---|---|
| `ops@demo.local` | **Maya (Operations Specialist)** | ops_manager | me, ksa | sends orders to ALEX; can also update AWBs |
| `dispatch@demo.local` | **Priya (Logistics)** | dispatch | me, ksa | updates AWBs and Shopify tracking; no ALEX or Alex |
| `lead@demo.local` | **Lena (Admin / Owner)** | admin | all | setup; ALEX settings and tokens; cannot send to ALEX |
| `alex.openclaw@demo.local` | ALEX (OpenClaw) | **openclaw_agent** | me, ksa | token only; cannot sign in |
| warehouse.me@, warehouse.ksa@, cs@, cs.ksa@ | unchanged | | | |

- Keep the emails as they are. Docs, tests and bookmarks use them.
- The demo history in `demo.ts` (dispatch actor for manifests, splits and `track_awbs`, 87-142) stays on Priya. `maya` and `alexUser` (195-240) stay.
- Add 2 demo `shopify_tracking_updates` rows (§D):
  - ME, status `saved`, reason "Demo – not sent to Shopify";
  - KSA GeoHaul, status `saved`.
  - Never `sent`, because no demo row may claim it reached Shopify.
- `seed.ts:43` console line becomes "ops@demo.local (Operations Specialist) · dispatch@demo.local (Logistics)".
- The live seed (seed.ts:50-51) names the first admin "Admin / Owner".

Existing live databases (none yet; production runs the embedded demo DB):
- No automatic data migration of users.
- If a live ALEX user exists with role `dispatch`, the admin must change it to "ALEX agent (service account)" on the Admin page.
- The Admin page shows a warning when a process-scope token belongs to a user without `openclaw.report`: "This token can no longer report results – change its user's role to ALEX agent".

---

## B. "Update AWB" (Logistics, Operations Specialist, Admin)

### B.1 Where it appears
- **Order detail** (`src/app/(app)/orders/[id]/page.tsx`): a new card **"AWB & Shopify tracking"** with `id="update-awb"`. Render it right after `OrderSummaryPanel` (line 64), only when `can(actor.role,"tracking.update")`. The component is `src/components/orders/update-awb.tsx` (client).
- **Orders table and Needs action**: an "Add AWB" link (§A.5). There is no inline dialog in the table in v1.

### B.2 The card shows
1. **Current Shopify tracking**, from `shopify_fulfillments` for the order: carrier, AWB(s) and a "Track on GeoHaul ↗" link via `publicTrackingUrl`. If there are none, it says "No AWB on Shopify yet".
2. **The latest tracking update** with its status badge (§B.5) and, for failed or blocked rows, the plain-language reason.
3. The **form**:
   - **Carrier**: a radio with two options, "GeoHaul" and "SMSA".
     - The default comes from the order's lane (`orders.laneId` → `lanes.carrierAccountId` → `carrier_accounts.carrier`).
     - If there is no lane: KSA defaults to GeoHaul and ME to SMSA.
   - **Carrier account** (hidden select). It is resolved server-side from the carrier and the store:
     - It is the account of that carrier whose `storeIds` includes the order's store, preferring the order lane's account.
     - ME + SMSA gives `smsa-uae`, unless the lane is `smsa-ksa:SA`, which gives `smsa-ksa`.
     - KSA + SMSA gives `smsa-ksa`. KSA + GeoHaul gives `geohaul-ksa`.
     - ME + GeoHaul has no account: the GeoHaul option is disabled with the note "GeoHaul is only used for KSA orders".
     - The select is shown only if more than one account matches.
   - **AWB number**: a text input with `inputMode="text"`, `autoComplete="off"` and `maxLength=40`. It is trimmed and upper-cased. Validation, on the client for convenience and on the server authoritatively:
     - `AWB_RE = /^[A-Z0-9][A-Z0-9-]{4,38}[A-Z0-9]$/`: 6–40 characters, letters, digits and inner hyphens.
     - It must not equal the order number without "#".
     - Messages: "Enter the AWB exactly as on the label: 6–40 letters, digits or '-'."
   - The button **"Review & send to Shopify"** opens the confirm dialog. In demo or app-only mode it reads **"Review & save"**.
4. **History**: a table of all `shopify_tracking_updates` rows for the order, newest first. Columns: when, who, carrier, AWB, what happened (Created shipment / Updated tracking / Already on Shopify / Saved in app / Failed / Blocked / Replaced), customer emailed (yes/no), and attempts.

### B.3 Confirm dialog (native `<dialog>`, same pattern as `send-to-openclaw.tsx` `SendDialog`)
On open, it calls `previewTrackingUpdateAction({orderId, carrier, carrierAccountId, awb})` **once**. That action does the live Shopify read when the gate is live (§C.4 steps 1-6, with no write). The dialog then shows one of these texts, built from the preview plan:

| Plan | Dialog text (example) |
|---|---|
| `create` | "Shopify will mark **order #1234** as shipped with **GeoHaul** AWB **GH12345678** and **email the customer** a shipping confirmation with this tracking number and link. Items: BRZ0103 ×1, FDM-0001 ×2 (from *Riyadh warehouse*). An email cannot be unsent." |
| `create` (partly shipped before) | Adds: "Earlier shipment(s) on Shopify: SMSA 2900123… This AWB is for the **items still to ship**." It also offers the choice "This AWB replaces the tracking on the earlier shipment instead" (switches to `update`) |
| `update` | "Order #1234 already shows **SMSA 290012345678** on Shopify. Shopify will **replace** it with **SMSA 290099999999** and **email the customer a shipping update**." If there are several fulfillments, a radio picks which shipment (default: the one without tracking, else the newest) |
| `create` on an archived order (`closed: true`) | Adds: "This order is archived in Shopify." The plan is kept, unless the §H.1 step-6 test shows Shopify refuses it; then the plan is `blocked`, `archived` |
| `noop` | "Shopify already shows AWB GH12345678 for this order. Nothing will be sent and the customer will not be emailed again." The button becomes "Save in app" |
| `noop` with a different carrier | Adds: "Carrier on Shopify is “{company}”." (shown as data). The app never re-pushes on its own to fix the carrier, so the customer gets no second email; a person can fix it in Shopify admin |
| `blocked` | the reason in plain words (§C.6), with no send button. "Save in app only" stays available |
| `app_only` | "**Demo – nothing is sent to Shopify.** The AWB is saved in the app only." Other reasons for this mode: "Shopify tracking updates are switched off", "Shopify hasn't approved fulfillment access for KSA yet", "This is a Shopify test order", "This order was imported from a file, not from Shopify" |

- The footer shows a mode line: Live (orange "This changes the real Shopify order"), Off or Demo (grey).
- Pressing **Send** posts `{orderId, carrier, carrierAccountId, awb, plan, targetFulfillmentId?, planToken}` to `pushTrackingUpdateAction`.
- `planToken` is a state fingerprint: `sha256(orderId|awb|carrierAccountId|plan|targetFulfillmentId|reopen|sorted fulfillmentOrderIds|sorted fulfillment ids + tracking numbers)`, hex, the first 32 characters (`reopen`, §C.4 step 2). It needs no secret: it grants nothing, and the server always recomputes it from a fresh read and compares. Permissions and the store are checked again on send. The app has no general app secret today (only `CRON_SECRET`), so do not add an HMAC.
- On send, the server repeats the read. If the newly computed plan doesn't match the token, the server returns *"Shopify changed since you looked – please review again"* and writes nothing.
- There is **no "don't notify" option** in v1, because the owner asked that customers are notified. The `noop` plan is the only case without an email.

### B.4 Server actions (`src/app/actions.ts`)
- `previewTrackingUpdateAction(input)` calls `previewTrackingUpdate(db, actor, input)`.
- `pushTrackingUpdateAction(prev, fd)` calls `pushTrackingUpdate(db, actor, input)`, wrapped in `run(fn, TRACKING_PATHS)`.
- `retryTrackingUpdateAction(fd)` posts `{updateId, plan, planToken, targetFulfillmentId?}` (from the confirm dialog, which Retry always opens first) and calls `retryTrackingUpdate(db, actor, { updateId, plan, planToken, targetFulfillmentId })`.
- `TRACKING_PATHS = ["/", "/needs-action", "/orders/[id]"]`.
- Every page whose actions call Shopify sets `export const maxDuration = 60`. The order page already does (line 17). One push must finish inside a 50 s deadline (§C.3), well within that limit.

### B.5 States (column `status`) and their UI badges

| status | Badge | Meaning |
|---|---|---|
| `saved` | grey "Saved in app" | AWB recorded in the app. Not sent, because the gate is off or in demo, or the user chose "Save in app only" |
| `sending` | blue "Sending to Shopify…" | a push is in progress (`locked_until` = claim + 120 s). A `sending` row whose lock has expired is treated exactly like `needs_check` (claim, retry and the cron sweep, §C.4) |
| `sent` | green "Sent to Shopify · customer emailed" or "Already on Shopify" (result `already_on_shopify`, notified = false) | done |
| `failed` | red "Shopify failed – retry" | Shopify refused (userErrors, 4xx, ACCESS_DENIED, throttled twice) or the mutation was never sent, so it is known that nothing was written. A mutation timeout or 5xx is **never** `failed` |
| `needs_check` | amber "Not sure it reached Shopify – check" | mutation timeout, network error or 5xx, and the follow-up read did not show the AWB (or was skipped or failed). Retry is allowed only 60 s or more after `last_attempt_at`, and always re-reads first |
| `blocked` | amber "Can't send – see reason" | a pre-check refused (hold, cancelled, pickup, two locations, …). A retry is allowed after the cause is fixed in Shopify |
| `superseded` | grey "Replaced by a later AWB" | an earlier `sent` row whose tracking was replaced by a later `update` |

The **Retry** button appears for `failed`, `needs_check`, expired `sending`, `blocked` and `saved` (the last becomes "Send to Shopify" once the gate is live). For `needs_check` and expired `sending` it is disabled until 60 s after `last_attempt_at`. Retry always opens the same confirm dialog first (a fresh preview) and runs the full algorithm from the re-read (§C.4).

### B.6 Effect inside the app (in the same transaction as the save)
- `ensureParcel(tx, {carrierAccountId, carrier, awb})`, so carrier sync tracks the AWB. Then bind it to the order with `matchStatus "matched"` and `matchBasis "logistics_update"`, the same way `manualMatchParcel` binds.
- If the parcel is already matched to a **different** order, refuse with `awb_in_use`. The message names `#Y` only when `actor.storeIds` includes that order's store; otherwise it says "AWB X is already linked to another order". Write nothing and do not call Shopify.
- **Saving an AWB moves the stage.** A New order with a matched parcel that no item is allocated to becomes **"AWB {awb} created – packing not confirmed in the app"** (`order-stage.ts:225-254`, the `coveredByAwb` branch). This happens on save, also in demo or app-only mode, and again when the §B.6 upsert of `shopify_fulfillments` lands after a push. This is the chosen default: the AWB physically exists, and the stage change stops the Operations Specialist from sending the order to ALEX again (duplicate AWB). The alternative, "bind only after `sent`", is listed in §H.3.
- After a successful push, upsert `shopify_fulfillments` from the mutation response (Shopify's own data): `shopifyFulfillmentId`, `status`, `trackingCompany`, `trackingNumbers`, `lineItems` from `fulfillmentLineItems`. The order page then shows the tracking straight away, and the next sync confirms it.
- When a row becomes `superseded` (an `update` replaced AWB A with B): if parcel A's `matchBasis` is `logistics_update` and it has no handover or delivery scan, unbind it (`matchStatus` back to unmatched, order link cleared) and audit `tracking_parcel_unbound`. If parcel A already has carrier scans, keep it bound and show "AWB A has carrier scans – check with the carrier" on the card, because a parcel in transit must not disappear from carrier sync.
- `refreshOpenClawItems` will then auto-close a matching open ALEX item, as it does today when a matched parcel appears.

---

## C. Shopify write path

### C.1 Modules
- `src/adapters/shopify/token.ts` (new, extracted from `adapter.ts:46-61`): `getShopifyToken(shop, creds): Promise<{ token: string; scopes: string[] }>`.
  - It uses a module-level cache keyed by shop and refreshes 5 minutes before `expires_in`.
  - It parses the `scope` field of the token response; for a static access token, scopes are read from `currentAppInstallation.accessScopes`.
  - `ShopifyGraphqlSource` uses it, so behaviour stays the same.
  - `invalidateShopifyToken(shop)` is called once on HTTP 401.
  - After the owner approves new scopes, a warm server can keep an old token without them for up to 24 h. So when the gate would return `scope_missing` and the cached token is more than 5 minutes old, `trackingWriteGate` invalidates it and fetches one new token (once per call) before deciding.
- `src/adapters/shopify/adapter.ts` `ShopifyGraphqlSource.gql` (~63): throws before posting if the document matches `/\bmutation\b/i` anywhere. This is stricter than `^\s*mutation`, which a leading `#` comment would bypass. The read adapter can then never send a write, whatever the grep test sees.
- `src/adapters/http.ts`: `HttpOptions` gains `redirect?: RequestRedirect`, passed to `fetch` (§C.3 needs `"manual"`). Default stays `"follow"` for existing callers.
- `src/adapters/shopify/tracking-write.ts` (new). It is the **only** module allowed to send a Shopify mutation, and it exports only:
  ```ts
  export const TRACKING_WRITE_SCOPES = ["write_merchant_managed_fulfillment_orders"] as const;
  export const TRACKING_READ_SCOPES = ["read_merchant_managed_fulfillment_orders"] as const; // implied by write_
  export function trackingWriterFor(storeId: "me" | "ksa"): ShopifyTrackingWriter; // uses liveShopifySource config, refuses in demo
  export class ShopifyTrackingWriter {
    readState(orderGid: string): Promise<FulfillmentState>;                   // OrderFulfillmentState
    createFulfillment(p: { fulfillmentOrderIds: string[]; tracking: TrackingInput }): Promise<MutationOutcome>; // PushAwbCreate
    updateTracking(p: { fulfillmentId: string; tracking: TrackingInput }): Promise<MutationOutcome>;          // PushAwbUpdate
    grantedScopes(): Promise<string[]>;
  }
  ```
  - Internally, `const OPS = { OrderFulfillmentState: READ_DOC, PushAwbCreate: CREATE_DOC, PushAwbUpdate: UPDATE_DOC } as const`.
  - `private send(op: keyof typeof OPS, variables)` posts `{ query: OPS[op], variables }`. There is no other way to post.
  - `trackingWriterFor` throws `TrackingWriteBlocked("demo")` when `isDemoMode() || isEmbeddedDemoDb()`. This is defence in depth on top of the service gate.
  - The fixture source never gets a writer.
  - `notifyCustomer` is hard-coded `true` inside the module, so callers cannot change it.
  - GIDs are validated before sending: `^gid://shopify/(Order|FulfillmentOrder|Fulfillment)/[0-9]{1,20}$`.
- `src/lib/tracking-links.ts` (exists): reuse `publicTrackingUrl({carrier, storeId, awb})` for both carriers. It already returns an SMSA link only when `SMSA_PUBLIC_TRACK_URL` is https, and a GeoHaul link from `GEOHAUL_PUBLIC_TRACK_URL` or the default. No new helper.
- `src/services/tracking.ts` (new): `previewTrackingUpdate`, `pushTrackingUpdate`, `retryTrackingUpdate`, `listTrackingUpdates(db, actor, orderId)`, `trackingWriteGate(db, order)` and `sweepExpiredTrackingLocks(db, now)`.
- `src/worker/jobs.ts`: the cron tick (`schedule()`, called from `src/app/api/cron/tick/route.ts`) runs `sweepExpiredTrackingLocks`: every `sending` row with `locked_until < now()` becomes `needs_check` with `last_error_code = unknown_outcome`, audited as `shopify_tracking_failed` with `{ code: "lock_expired" }`. It never calls Shopify.

### C.2 GraphQL documents (API version `env.SHOPIFY_API_VERSION`, default 2026-10)

```graphql
query OrderFulfillmentState($id: ID!) {
  order(id: $id) {
    id name test cancelledAt closed closedAt displayFulfillmentStatus
    lineItems(first: 50) {
      pageInfo { hasNextPage }
      nodes { id unfulfilledQuantity requiresShipping }
    }
    fulfillmentOrders(first: 10, displayable: true) {
      pageInfo { hasNextPage }
      nodes {
        id status requestStatus
        assignedLocation { name location { id } }
        deliveryMethod { methodType }
        fulfillmentHolds { reason displayReason }
        supportedActions { action }
        lineItems(first: 50) {
          pageInfo { hasNextPage }
          nodes { id remainingQuantity totalQuantity requiresShipping sku lineItem { id } }
        }
      }
    }
    fulfillments(first: 20) {
      id status createdAt location { id }
      trackingInfo(first: 5) { company number url }
    }
  }
}
```

```graphql
mutation PushAwbCreate($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) {
    fulfillment {
      id status createdAt
      trackingInfo(first: 5) { company number url }
      fulfillmentLineItems(first: 50) { nodes { quantity lineItem { id } } }
    }
    userErrors { field message }
  }
}
```
Variables: `{ fulfillment: { lineItemsByFulfillmentOrder: [{ fulfillmentOrderId }…], trackingInfo: { company, number, url? }, notifyCustomer: true } }`.
- `fulfillmentOrderLineItems` is **omitted**, which means all remaining lines of each listed fulfillment order are fulfilled (§C.4 explains why only whole fulfillment orders).
- `originAddress` and `message` are never sent.

```graphql
mutation PushAwbUpdate($fulfillmentId: ID!, $trackingInfoInput: FulfillmentTrackingInput!, $notifyCustomer: Boolean) {
  fulfillmentTrackingInfoUpdate(fulfillmentId: $fulfillmentId, trackingInfoInput: $trackingInfoInput, notifyCustomer: $notifyCustomer) {
    fulfillment { id status trackingInfo(first: 5) { company number url } fulfillmentLineItems(first: 50) { nodes { quantity lineItem { id } } } }
    userErrors { field message }
  }
}
```
Variables: `{ fulfillmentId, trackingInfoInput: { company, number, url? }, notifyCustomer: true }`.
- Always send the single `number` (and `url`), never `numbers`/`urls`, so the AWB replaces the tracking. Whether it replaces or appends is UNVERIFIED; the dev-store test in §H checks it.

All responses are parsed with zod schemas in `src/adapters/shopify/schema.ts`, extended with `FulfillmentStateSchema` and `MutationOutcomeSchema`. Unknown enum values parse as `"UNKNOWN"`, which is treated as not fulfillable.

`Order.lineItems` needs only `read_orders`. It is the full list of the order's lines, including lines on fulfillment orders the app cannot see (3PL or app locations), and is used for the `not_all_visible` check (§C.4 step 6). `Order.fulfillments` is a list, not a connection, so it has no `pageInfo`; 20 is far above any real order.

Request cost: about 10 + 50 + 10×(1 + 50) + 20×5, roughly 650 requested points for the read, and 10 for each mutation. That is trivial at one order at a time. Log `extensions.cost.actualQueryCost`.

### C.3 HTTP settings
- **One deadline per push: 50 s** from the claim (the function limit is 60 s and the lock is 120 s, so a push never outlives its lock). Every HTTP call gets `timeoutMs = min(its own limit, time left − 1 s)`.
- Token fetch and reads: `httpJson({ maxRetries: 1, timeoutMs: 8_000 })`. Reads are safe to retry.
- Mutations: `httpJson({ maxRetries: 0, timeoutMs: 15_000 })`. **Never** retried by the HTTP layer.
- A mutation is **not started** when fewer than 17 s remain. The row is then `failed`, `shopify_slow` ("Shopify is slow – nothing was sent, try again"), which is safe because nothing was posted.
- The reconcile re-read after a mutation timeout (§C.4 step 9) is skipped when fewer than 10 s remain; the row goes straight to `needs_check`.
- Worst case: token 2×8 s, read 2×8 s, one mutation 15 s, then the reconcile read only if ≥ 10 s remain. That fits in 50 s.
- `redirect: "manual"`. A 3xx response counts as a failure.
- GraphQL top-level `errors`:
  - `THROTTLED` (Shopify did not run the mutation): wait `min(2s, (requested − available)/restoreRate)`, then retry the same mutation **once**, only if 17 s still remain. If it is throttled again, or there is no time left, the status is `failed` with "Shopify is busy – try again in a minute".
  - `ACCESS_DENIED`, or a message mentioning "access scope": `failed`, `missing_scope`.
  - Any other top-level error: `failed`, `shopify_error`.
- HTTP 401: invalidate the token, fetch a new one, and resend once (a mutation only if 17 s still remain). A 401 means Shopify did not execute the request.
- HTTP 402, 403 or 423 (store frozen or locked): `failed`, "Shopify refused access for this store".
- Network error, timeout or 5xx on a **mutation**: the outcome is unknown, so go to reconcile (§C.4 step 9). It always ends as `sent` (AWB seen) or `needs_check`, never `failed`.

### C.4 Algorithm: `pushTrackingUpdate(db, actor, input)`

```
input: { orderId, carrier: "smsa"|"geohaul", carrierAccountId, awb, plan, targetFulfillmentId?, planToken, reopen?: boolean, saveOnly?: boolean }
```
1. **Authorize and validate.**
   - `requireCan(actor,"tracking.update")`, then zod-validate the input (uuid, enum, `AWB_RE` after `trim().toUpperCase()`).
   - Load the order and call `requireStore(actor, order.storeId)`.
   - The carrier account must be allowed for the order's store (§B.2), otherwise `ValidationError`.
   - A cancelled order is refused with "This order is cancelled".
2. **Save the AWB locally (one transaction).**
   - Look for another order that already uses this AWB, either as a parcel matched to it or as a `shopify_tracking_updates` row with this AWB that is not `superseded`. If one exists, `ValidationError` `awb_in_use`: "AWB X is already linked to order #Y" when `actor.storeIds` includes that order's store, otherwise "AWB X is already linked to another order".
   - Upsert `shopify_tracking_updates` on unique `(order_id, awb)`:
     - New row: status `saved`, `created_by` = actor.
     - Existing row with status `sent` and no `reopen` in the input: **return it unchanged**. This is the idempotent repeat of a double click; no Shopify call is made.
     - Existing row with status `superseded`, or `sent` with `reopen` (the preview's fresh read did not find this AWB on Shopify any more, e.g. it was replaced by another AWB or Shopify cancelled that fulfillment): set it back to `saved` (keep `attempts`, clear `result`, `shopify_fulfillment_id` and `customer_notified`), audit `tracking_update_reopened` with the previous status, and continue with the normal plan. If step 6 then finds the AWB on Shopify after all, the fresh plan (`noop`) differs from the posted one, so step 6 returns `plan_changed`, puts the row back to `sent` and sends nothing.
     - Existing row with status `sending` and `locked_until > now`: return "Already being sent – wait a moment".
   - `ensureParcel` and bind (§B.6).
   - Audit `tracking_update_saved`.
3. **Gate.** Run `trackingWriteGate(db, order)` (§0.3). If it is not live, or `saveOnly` is set, keep status `saved`, store `last_error_code` = the gate reason (e.g. `demo`, `disabled`, `not_production`, `trial_only`, `scope_missing`, `test_order`, `not_api_order`, `connection_not_live`), and return.
4. **Claim.** In one transaction:
   - First set every `sending` row **of this order** whose `locked_until < now()` to `needs_check` (`unknown_outcome`, audited), so an expired lock of another AWB never blocks the partial unique index.
   - Then compare-and-set: `UPDATE … SET status='sending', attempts=attempts+1, last_attempt_at=now, locked_until=now+120s WHERE id=? AND (status IN ('saved','failed','blocked') OR (status='needs_check' AND last_attempt_at < now()-60s) OR (status='sending' AND locked_until < now() AND last_attempt_at < now()-60s))`.
   - The partial unique index `(order_id) WHERE status='sending'` makes this fail when another AWB for the same order is already sending. The message is "Another AWB for this order is being sent".
   - A `needs_check` row less than 60 s after its last attempt returns "Shopify may still be working on the last attempt – wait a minute, then retry".
   - If no row was updated, re-read the row and return it.
5. **Read Shopify state.** Call `readState(order.shopifyOrderId)` (within the 50 s deadline, §C.3).
   - If `order` is null: `failed`, `not_found`, "Shopify can't find this order, or the app has no access to it (orders older than 60 days need read_all_orders)".
   - If `order.cancelledAt` is set: `blocked`, `cancelled`. No mutation.
   - If `order.test` is true and test orders are not allowed: `blocked`, `test_order`.
   - If `fulfillmentOrders.pageInfo.hasNextPage`, `lineItems.pageInfo.hasNextPage` on the order, or on any fulfillment order, is true: `blocked`, `too_large` ("This order has too many lines or shipments for the app – fulfil it in Shopify admin"). The plan never works from a partial read.
   - `closed`/`closedAt` (archived) never blocks `update` or `noop`. Shopify auto-archives fulfilled, paid orders by default, so most corrections hit archived orders. For `create` it only adds the dialog warning (§B.3), unless the §H.1 step-6 test shows Shopify refuses it; then `blocked`, `archived`.
6. **Plan** (a pure function `planTrackingPush(state, awb, carrier, choice)` in `src/domain/tracking-plan.ts`, unit-tested):
   - `fulfillments` = those with `status === "SUCCESS"`.
   - **No-op:** if any fulfillment has `trackingInfo.number` equal to the AWB (case-insensitive, trimmed), the plan is `noop` with that `fulfillmentId`. If that tracking's `company` is not `CARRIER_COMPANY[carrier]` (case-insensitive), the plan is still `noop`, with `carrierNote: company` for the dialog ("Carrier on Shopify is “X”"). Never re-push to fix it.
   - `candidates` = fulfillment orders where:
     - `status ∈ {OPEN, IN_PROGRESS}`;
     - `supportedActions` includes `CREATE_FULFILLMENT`;
     - `deliveryMethod?.methodType ∈ {SHIPPING, null}`;
     - and there is at least one line with `remainingQuantity > 0 && requiresShipping`.
   - Fulfillment orders that block:
     - any `ON_HOLD` gives `blocked`, `on_hold`, with the hold `displayReason` as data;
     - any `SCHEDULED` gives `blocked`, `scheduled`;
     - any `INCOMPLETE` gives `blocked`, `incomplete` (its own message, §C.6; not `nothing_to_ship`);
     - `methodType ∈ {PICK_UP, PICKUP_POINT, LOCAL, RETAIL}` gives `blocked`, `pickup`;
     - `methodType = NONE` (nothing to deliver) does not block; such a fulfillment order is just not a candidate, so an order with only those gives `nothing_to_ship`.
     - These block **only when they would be part of this shipment**: they hold unfulfilled shippable lines, and the user has not chosen `update`. A hold on a fulfillment order that holds no remaining shippable lines does not block.
   - **Create:** when `candidates` is non-empty and the user did not choose `update`.
     - **Everything must be visible.** `visibleRemaining` = the sum of `remainingQuantity` over lines with `requiresShipping` on **all** returned fulfillment orders that are not `CLOSED` or `CANCELLED`. `orderUnfulfilled` = the sum of `unfulfilledQuantity` over `order.lineItems` with `requiresShipping`. If they differ: `blocked`, `not_all_visible`. Fulfillment orders at a 3PL or app location are invisible without the third-party scopes and would otherwise give a partial "shipped" email. A mismatch from any other cause (for example refunded but unfulfilled lines) also blocks, which is the safe direction.
     - If any candidate has `assignedLocation.location === null`: `blocked`, `location_unknown`. The message uses `assignedLocation.name`.
     - Group the candidates by `assignedLocation.location.id`.
     - **More than one location: `blocked`, `multi_location`.** Decision: one physical AWB comes from one warehouse, and two fulfillments would send the customer two emails with the same AWB. The message names the locations and says "Fulfil this order in Shopify admin, or ask the Operations Specialist".
     - **Split or backorder in the app:**
       - When the app knows some items ship later, the plan is `blocked`, `partial_shipment`, with "Part of this order ships later. Mark the shipped items in Shopify admin for now."
       - The app knows this when the order has a `fulfillment_splits` row with `status ≠ voided` and a non-empty `deferred`, or an obligation that is an unreleased preorder.
       - Reason: v1 fulfils whole fulfillment orders and never guesses per-line quantities (see §H).
     - Otherwise the plan is `create` with `fulfillmentOrderIds` (one location), an item summary (sku × remainingQuantity) for the dialog, and `archived: closed`.
   - **Update:** when there are no candidates and `fulfillments` is non-empty, or the user chose "replace earlier tracking".
     - Exactly one fulfillment: target it.
     - More than one: the target is `targetFulfillmentId`, which the dialog requires. It must be one of the fulfillments.
     - The plan is `update`, with `oldTracking` for the dialog and the audit.
   - **Otherwise:** `blocked`, `nothing_to_ship`, "Nothing left to ship on Shopify for this order".
   - Compare with the posted `plan`/`planToken`. If they differ: return status `plan_changed` with "Shopify changed since you looked – please review again", set the row back to its status before the claim (`saved`, or `sent` for a reopened row whose AWB is present), release the lock, and write nothing to Shopify.
7. **Build tracking.**
   - `company = CARRIER_COMPANY[carrier]` (§C.5).
   - `url = publicTrackingUrl({ carrier, storeId: order.storeId, awb })?.url` for both carriers (`src/lib/tracking-links.ts`). For SMSA it is `undefined` unless `SMSA_PUBLIC_TRACK_URL` is set and https.
   - Omit `url` when it is undefined.
8. **Write.**
   - For `create`: `createFulfillment`. For `update`: `updateTracking`. For `noop`: no call.
   - Audit `shopify_tracking_send` before the call, and the result after it.
9. **Outcome.**
   - Success means a `fulfillment` was returned and `userErrors` is empty:
     - status `sent`, `result` `created` or `updated`, `customer_notified = true`, `shopify_fulfillment_id`, `pushed_at`, `pushed_by`;
     - upsert `shopify_fulfillments` (§B.6);
     - for `update`, mark earlier `sent` rows for the same `shopify_fulfillment_id` as `superseded`, and unbind their parcels as §B.6 says;
     - audit `shopify_tracking_sent`.
   - `noop` gives `sent`, `result` `already_on_shopify`, `customer_notified = false`, and audit `shopify_tracking_noop`.
   - `userErrors` non-empty: map the error (§C.6). If the message suggests the order is already fulfilled or closed, run `readState` once more (if 10 s remain) and, if the AWB is now present, mark the row `sent`. Otherwise `failed` and audit `shopify_tracking_failed`.
   - Network error, timeout or 5xx on the mutation: if at least 10 s remain, wait 3 s, then `readState` once.
     - If a fulfillment with this AWB exists: `sent` (`customer_notified = true` for create; `update` likewise).
     - In every other case (no AWB seen, read failed, or read skipped): `needs_check`, `unknown_outcome`. A read that shows "no change" is **not** proof: Shopify may still be running the mutation.
     - **Never resend automatically.**
   - Always clear `locked_until`.
   - If the process dies, the `sending` row keeps its lock until `locked_until` (claim + 120 s). After that, the cron sweep (§C.1) sets it to `needs_check`, and the claim and Retry accept it even before the sweep runs. Retry re-reads first.

`retryTrackingUpdate(db, actor, { updateId, plan, planToken, targetFulfillmentId? })`:
- loads the row and checks `tracking.update` and the store;
- requires status `∈ {saved, failed, blocked}`, or `needs_check` / expired `sending` with `last_attempt_at` at least 60 s ago;
- audits `shopify_tracking_retry`;
- runs steps 3-9 with the posted `plan`/`planToken` from the confirm dialog (a fresh preview that the UI always opens first). Step 6 compares them with the fresh read; on a mismatch it returns `plan_changed` and writes nothing.

`previewTrackingUpdate` runs steps 1 (validation only), 3, 5 and 6 and returns `{ mode, plan, reopen, text facts, planToken }`. `reopen` is true when the row for this AWB is `superseded`, or `sent` but the fresh read does not show the AWB. It writes nothing. Logistics may run it any number of times; each run is one cheap read.

### C.5 Carrier names sent to Shopify
- Neither SMSA nor GeoHaul is on Shopify's supported tracking-company lists (2026-10 `FulfillmentTrackingInfo`, global and country lists; there is no UAE or SA list), so Shopify will not build a URL for either.
- `CARRIER_COMPANY = { smsa: "SMSA Express", geohaul: "GeoHaul Express" }`. Both strings match the read-back regexes in `src/sync/writer.ts:67-72` (`/smsa/i`, `/geo\s*haul/i`), so the next sync maps them back to parcels.
- **GeoHaul:** `url = https://app.geohaulexpress.com/public/track?awb=<encodeURIComponent(AWB)>`, from `publicTrackingUrl` (env `GEOHAUL_PUBLIC_TRACK_URL`; https only).
- **SMSA:** **no url** by default. Never guess one. `SMSA_PUBLIC_TRACK_URL` (optional, https only, the AWB is appended URL-encoded) lets the owner add the official link later without a code change. Without it, the customer email shows the AWB, possibly unlinked. Shopify may guess a link from the number format; that is Shopify's behaviour, not ours.
- If Shopify later adds SMSA to its list, switch `company` to Shopify's exact string and drop the url. That is a one-line change.

### C.6 Messages users see (no raw stack traces; Shopify text is shown as quoted data)

| code | When | Message |
|---|---|---|
| `demo` | gate | "Demo – nothing is sent to Shopify. The AWB is saved in the app." |
| `disabled` | kill switch | "Shopify tracking updates are switched off. The AWB is saved in the app." |
| `not_production` | gate | "Only the production app sends tracking to Shopify. The AWB is saved in the app." |
| `trial_only` | gate | "During the first live test only the listed test orders are sent to Shopify." |
| `connection_not_live` | connection mode | "The {store} Shopify connection is not live." |
| `scope_missing` | token scopes | "Shopify hasn't approved fulfillment access for {store} yet (Admin / Owner: see setup steps)." |
| `not_api_order` / `test_order` | order | "This order didn't come from Shopify's API" / "This is a Shopify test order" |
| `not_found` | read | "Shopify can't find this order, or the app has no access to it." |
| `cancelled` | read | "This order is cancelled on Shopify." |
| `too_large` | read | "This order has too many lines or shipments for the app – fulfil it in Shopify admin." |
| `archived` | read (only if the §H.1 step-6 test shows Shopify refuses `create` on archived orders) | "This order is archived in Shopify. Unarchive it in Shopify admin, then retry." |
| `on_hold` | plan | "Shopify has this order on hold: “{displayReason}”. Release the hold in Shopify admin, then retry." |
| `scheduled` | plan | "This order is scheduled for later fulfilment in Shopify." |
| `pickup` | plan | "This order is a pickup/local delivery – a courier AWB can't be added." |
| `incomplete` | plan | "Shopify marks part of this order as incomplete – check it in Shopify admin." |
| `not_all_visible` | plan | "Some items are handled by another fulfilment app – fulfil in Shopify admin." |
| `location_unknown` | plan | "Shopify doesn't say which location ships “{name}” – fulfil in Shopify admin." |
| `multi_location` | plan | "This order ships from {n} Shopify locations ({names}). One AWB can't cover both." |
| `partial_shipment` | plan | "Part of this order ships later. Mark the shipped items in Shopify admin for now." |
| `nothing_to_ship` | plan | "Nothing left to ship on Shopify for this order." |
| `plan_changed` | plan | "Shopify changed since you looked – please review again." |
| `throttled` | HTTP/GraphQL | "Shopify is busy – try again in a minute." |
| `shopify_slow` | deadline, before the mutation | "Shopify is slow – nothing was sent, try again." |
| `missing_scope` | ACCESS_DENIED | "The app is missing Shopify fulfillment access for {store}." |
| `user_error` | userErrors | "Shopify refused the change: “{message}”." (message trimmed to 200 chars, shown as text) |
| `unknown_outcome` | reconcile, expired lock | "Shopify didn't respond and we couldn't confirm. Check the order in Shopify; Retry is possible after a minute and checks Shopify first." |
| `awb_in_use` | local | "AWB {awb} is already linked to order #{n}." if the user can see that order's store, else "AWB {awb} is already linked to another order." |

There is no userError code enum (`UserError` has only `field` and `message`). Messages are matched only as a hint for the extra re-read, using `/fulfill|closed/i`. Every decision comes from the pre-checks, never from parsing messages.

### C.7 Rate limits
- Writes are manual and one order at a time, so the leaky bucket (100 points per second on Standard) is never close.
- Do not add bulk push in v1.
- Log the cost and `throttleStatus` from `extensions.cost` at debug level.

### C.8 Scopes and owner steps (Dev Dashboard app, client-credentials grant)

**Required new scopes:**
- `write_merchant_managed_fulfillment_orders` (this also allows reading). Add `read_merchant_managed_fulfillment_orders` too, to make it explicit.
- Both are added as **required** scopes of the app version, not optional ones: approving a version grants only its required scopes.
- Keep `read_orders` and `read_all_orders`. Do **not** add `write_orders`, `write_fulfillments` or the third-party or assigned variants.
- Add `write_third_party_fulfillment_orders` only if §H.1 step 7 shows fulfillment orders at a 3PL or fulfillment-service location. Without the matching read scope, such fulfillment orders are silently invisible; the `not_all_visible` check (§C.4 step 6) blocks those orders instead of sending a partial shipment.

**Code:**
- `checkConnection` (`adapter.ts:79-103`) also reports `TRACKING_WRITE_SCOPES` as "Tracking updates: allowed / missing".
- `trackingWriteGate` refuses with `scope_missing` when the token's granted scopes (`token.ts`) lack them, so no write is attempted without the scope.
- `REQUIRED_SCOPES` stays `["read_orders"]`, so read sync never breaks because of this feature.

Owner steps are in §H.

---

## D. Data model and migration `<next>_shopify_tracking_updates`

### D.1 Table `shopify_tracking_updates` (`src/db/schema.ts`)
```ts
export type TrackingUpdateStatus = "saved" | "sending" | "sent" | "failed" | "needs_check" | "blocked" | "superseded";
export const shopifyTrackingUpdates = pgTable("shopify_tracking_updates", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  storeId: text("store_id").notNull().references(() => stores.id),
  carrier: text("carrier").$type<Carrier>().notNull(),
  carrierAccountId: text("carrier_account_id").notNull().references(() => carrierAccounts.id),
  awb: text("awb").notNull(),                                   // upper-case, AWB_RE
  trackingCompany: text("tracking_company").notNull(),          // "SMSA Express" | "GeoHaul Express"
  trackingUrl: text("tracking_url"),
  status: text("status").$type<TrackingUpdateStatus>().notNull().default("saved"),
  plan: text("plan").$type<"create" | "update" | "noop" | null>(),
  result: text("result").$type<"created" | "updated" | "already_on_shopify" | null>(),
  targetFulfillmentId: text("target_fulfillment_id"),           // Shopify GID for update
  fulfillmentOrderIds: jsonb("fulfillment_order_ids").$type<string[]>().notNull().default([]),
  shopifyFulfillmentId: text("shopify_fulfillment_id"),
  oldTrackingNumbers: jsonb("old_tracking_numbers").$type<string[]>().notNull().default([]),
  customerNotified: boolean("customer_notified").notNull().default(false),
  attempts: integer("attempts").notNull().default(0),
  lastAttemptAt: ts("last_attempt_at"),
  lockedUntil: ts("locked_until"),
  lastErrorCode: text("last_error_code"),
  lastError: text("last_error"),                                // mapped message ≤200 chars, never a raw body
  source: text("source").$type<"user" | "alex_report">().notNull().default("user"),
  openclawItemId: uuid("openclaw_item_id").references(() => openclawRequestItems.id, { onDelete: "set null" }),
  createdBy: uuid("created_by").references(() => users.id),
  createdByName: text("created_by_name").notNull(),
  pushedAt: ts("pushed_at"),
  pushedBy: uuid("pushed_by").references(() => users.id),
  pushedByName: text("pushed_by_name"),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("tracking_updates_order_awb_uq").on(t.orderId, t.awb),
  uniqueIndex("tracking_updates_one_sending_per_order_uq").on(t.orderId).where(sql`${t.status} = 'sending'`),
  index("tracking_updates_store_status_idx").on(t.storeId, t.status),
  index("tracking_updates_awb_idx").on(t.awb),
]);
```
- The `(order_id, awb)` key is the store + order + AWB idempotency key, because `order_id` already implies the store.
- `parcels.source` gains no new value: use `"manual"`.
- `parcels.matchBasis` is free text, so `"logistics_update"` needs no migration.
- `Role` gains `openclaw_agent`. That is a TypeScript change only; there is no DB constraint.

### D.2 Migration
- Run `npm run db:generate` after all pending migrations have landed, and use the next free index it produces. Today `0005_obligation_hold_indexes` (journal idx 5) is the latest, so it is `drizzle/0006_shopify_tracking_updates.sql`, `drizzle/meta/0006_snapshot.json` and journal idx 6, with a `when` later than the previous entry. **Never hard-code the number** in code or tests; tests find the file by the `_shopify_tracking_updates.sql` suffix.
- Append the RLS DO-block, as in `0004` (line 53), for `['shopify_tracking_updates']`: enable RLS, and revoke from `anon`/`authenticated` when those roles exist. `tests/deploy.test.ts` enforces this.
- Add `shopify_tracking_updates` to the explicit list in `wipeAll` (`src/services/bootstrap.ts:30-40`).
- There is no data backfill.

### D.3 Audit entries (`audit(db, …)`; `entityType "order"`, `entityId` = order id, `storeId`; actor label = the user's name)

| action | When | newValue (no customer data) |
|---|---|---|
| `tracking_update_saved` | step 2 (same tx) | `{ updateId, carrier, carrierAccountId, awb }` |
| `shopify_tracking_send` | before mutation | `{ updateId, plan, fulfillmentOrderIds \| targetFulfillmentId, company, hasUrl }`; oldValue `{ trackingNumbers }` for update |
| `shopify_tracking_sent` | success | `{ updateId, result, shopifyFulfillmentId, customerNotified: true }` |
| `shopify_tracking_noop` | already present | `{ updateId, shopifyFulfillmentId }` |
| `shopify_tracking_failed` | failed/needs_check, including the cron sweep of expired locks (`code: "lock_expired"`) | `{ updateId, code, status }`; reason = mapped message |
| `shopify_tracking_blocked` | blocked/app-only | `{ updateId, code }` |
| `shopify_tracking_retry` | retry | `{ updateId, attempt }` |
| `tracking_update_reopened` | step 2, a `superseded` or `sent` row is used again | `{ updateId, from }` |
| `tracking_parcel_unbound` | §B.6, parcel of a superseded AWB unbound | `{ updateId, parcelId, awb }` |
| `user_role_change` (existing user update path) | role edits | `{ from, to }` (if not already audited) |

---

## E. Agent API and ALEX

- **The Operations Specialist is the only person who can hand orders to ALEX** (`openclaw.send`). ALEX books the AWB with its own tools and reports it through `POST process-requests/{id}/items/{orderId}/result` with `awb`. That stays a **record only** (`openclaw_request_items.resultAwb`).
- **ALEX books the AWB only. It must not fulfil the order or notify the customer in Shopify; the app does that** (owner decision, §H.3, default chosen here). Otherwise ALEX's fulfilment plus a Logistics push would email the customer twice or replace the tracking. Today `integrations/openclaw/bb-dispatch/SKILL.md:9` says "Booking AWBs and fulfilling orders happens only through your own carrier/Shopify tools"; it and `docs/ALEX.md` change to say ALEX books AWBs with the carrier and reports them, and never creates Shopify fulfillments or tracking. If ALEX fulfils anyway with the same AWB, the plan is `noop` and no second email is sent.
- **v1 decision: ALEX's report never pushes to Shopify by itself.** Reasons:
  - The report is external agent data, and the push emails a real customer.
  - The owner gave the Shopify update to **Logistics**.
  - A human check of "the AWB on the label equals the AWB in the app" catches agent mistakes before the customer sees them.
- Instead, the order's Update AWB card shows **"ALEX reported AWB X on {date} – not on Shopify yet"** with **"Use this AWB"**. This prefills the form (carrier from the lane, the AWB), and the user then goes through the normal confirm dialog.
  - **This is a deliberate, narrow exception to the hiding rules** (Logistics has no `openclaw.view`). `listTrackingUpdates(db, actor, orderId)`, checked against `tracking.update` and the order's store, returns only `{ alexReportedAwb, reportedAt }` for that one order. It never returns the request, its note, the requester's name, the item status or any other `openclaw_request_items` data, and Logistics never gets openclaw items anywhere else.
  - The resulting row gets `source = "alex_report"` and `openclaw_item_id`.
  - The Needs-action list may show "AWB from ALEX waiting for Shopify" as a reason (rank just below "New"); users without `openclaw.view` see "AWB waiting for Shopify".
- **Optional phase 2, not built in v1.** Phase 2 adds `SHOPIFY_TRACKING_AUTOPUSH_FROM_ALEX=true` (default false). `agentReportResult` with `status: "processed"` and an `awb` would then enqueue (not run inline) a push, using the `jobs` table with `dedupeKey = tracking:<orderId>:<awb>`, **only if all** of these hold:
  1. The request's `requestedBy` user currently has `openclaw.send` (an Operations Specialist).
  2. The token user has `openclaw.report` and the order is in the token's stores.
  3. The gate (§0.3) is live.
  4. The plan is `create` with exactly one location, no existing fulfillments and no app-side split, so it never `update`s or replaces automatically.
  5. The carrier equals the order lane's carrier.
  The actor label is "ALEX (OpenClaw) for {requester name}". Everything else (any `update`, `blocked` or mismatch) falls back to the manual "Use this AWB" path.
- **The agent API gains no new write routes.** `WRITES` stays a single entry. Order payloads may add a read-only `shopifyTracking: { status, awb, carrier } | null` for the latest row, plus `trackingUrl` as in §J. Order payloads carry no `openclaw*` fields for a token whose user lacks `openclaw.view` (§A.4).
- The in-app Alex assistant (`alex.use`) gets **no** action kind for tracking or Shopify.

---

## F. Tests (vitest, PGlite via `tests/helpers.ts`, mocked `fetchImpl`; no network)

New `tests/roles.test.ts`:
- **RBAC matrix:** `can(role,p)` equals the §A.3 table for every role and permission. Generate the cases from a literal copy of the table in the test, so any change to the table is deliberate.
- Logistics (Priya):
  - `previewOpenClaw`, `sendOrdersToOpenClaw`, `retryOpenClawNotify`, `cancelOpenClawItem` and `listOpenClawRequests` throw `ForbiddenError`.
  - So do `chatWithAlex`, `listConversations`, `getConversation`, `executeAction`, `cancelAction`, `listNotes`, `forgetNote`, `generateBrief` and `briefPayload`.
  - Through the server actions, not only the services: `alexChatAction` (and every other Alex chat action), `alexDecideAction`, `briefAction` and `forgetNoteAction` return the Forbidden result for Priya.
  - `overview()` returns `brief: null` for Priya; for Maya it returns only a brief whose `scopeStores` are in her stores.
  - A Logistics board row has `openclaw: null`, no ALEX text in `reason`/`nextStep`, and the `alex=1` / `alexState` filters are ignored.
  - The agent API `orders/{n}` for a Logistics read token carries no `openclaw*` fields.
  - The New-order next step for Priya is "Waiting for the Operations Specialist to create the AWB – add it here when it exists".
- Admin (Lena) cannot `sendOrdersToOpenClaw` or preview, but can `listOpenClawRequests` and create tokens. `previewOpenClawAction` and `sendToOpenClawAction` return Forbidden for Lena through the server action, not only the service.
- Operations Specialist (Maya) can send and preview, and cannot report (`agentReportResult` is Forbidden).
- Agent API:
  - a Logistics read token gets 403 on `brief/latest`;
  - the ALEX agent token (openclaw_agent) gets 200 on `brief/latest` and on `process-requests`;
  - `createApiToken` with `process` for a Logistics user throws `ValidationError`.
- `login()` refuses `alex.openclaw@demo.local`.
- Session refusal: a signed-in user whose role is changed to `openclaw_agent` gets `null` from `getCurrentUser` on the next request, and `updateUser` deleted their `sessions` rows. Their process token still works on the agent API.
- Copy: `grep -rn 'Logistics Lead\|Operations Manager\|(Dispatch)' src` returns nothing (run in the test over the `src` tree).
- Page loaders: render `alex/c/[id]`, `alex/briefs` and `openclaw` for Priya and get Forbidden. Use the same approach other page tests use; if there are none, test the loader helper functions.

New `tests/tracking-plan.test.ts` (pure `planTrackingPush`):
- one OPEN fulfillment order with no fulfillments gives `create`;
- an existing fulfillment with a different AWB and no remaining lines gives `update`;
- the same AWB present (with a lowercase or whitespace variant) gives `noop`;
- two locations give `multi_location`;
- ON_HOLD gives `on_hold`, with the reason as data;
- SCHEDULED gives `scheduled`; PICK_UP gives `pickup`;
- CLOSED with no fulfillments gives `nothing_to_ship`;
- a remaining line with `requiresShipping:false` only gives `nothing_to_ship`;
- a fulfillment order without `CREATE_FULFILLMENT` is excluded;
- several fulfillments without a choice is an error; with a choice it gives `update` on that one;
- `cancelledAt` set gives `blocked`/`cancelled` (and in the service test: zero mutations); a null `order` gives `not_found`;
- a hold only on a fulfillment order that is not part of this shipment (no remaining shippable lines) does not block;
- `methodType: NONE` only gives `nothing_to_ship`;
- `INCOMPLETE` gives `incomplete`, not `nothing_to_ship`;
- order `lineItems` unfulfilled shippable quantity greater than the visible fulfillment orders' remaining quantity gives `not_all_visible`;
- `pageInfo.hasNextPage` true on `fulfillmentOrders`, the order's `lineItems` or a fulfillment order's `lineItems` gives `too_large`;
- a candidate with `assignedLocation.location: null` gives `location_unknown`;
- `closed: true` + an existing fulfillment with another AWB gives `update`; `closed: true` + an open fulfillment order gives `create` with `archived: true` (the dialog warning);
- same AWB with `company: "SMSA"` while the carrier is SMSA gives `noop` with `carrierNote: "SMSA"`.

New `tests/tracking-write.test.ts` (live gate forced by setting the connection to `live`, the env flag on, and an order `importedVia:"api"` with a real-looking GID; `fetchImpl` mocked per operation name):
- **Create happy path:**
  - exact request body: query === `CREATE_DOC`, `notifyCustomer:true`, `company:"GeoHaul Express"`, `url` = the GeoHaul link with the AWB URL-encoded, no `fulfillmentOrderLineItems`, no `originAddress`/`message`;
  - row `sent` / `created` / `customerNotified`;
  - `shopify_fulfillments` upserted, parcel bound with `logistics_update`, and the audit rows in order.
- **SMSA create:** `company:"SMSA Express"` and **no `url` key**. With `SMSA_PUBLIC_TRACK_URL=https://x.test/t?n=`, the url is set; with `http://…` it is ignored.
- **Update happy path:** `UPDATE_DOC`, `notifyCustomer:true`, oldValue has the old number, and earlier rows are marked `superseded`.
- **No-op:** no mutation is sent, the result is `already_on_shopify`, and `customerNotified:false`.
- **Multi-location:** `blocked`, and no mutation is sent.
- **userErrors:** `failed`/`user_error` with the message stored ≤200 characters. A message containing `<script>` is stored as plain text.
- **THROTTLED** once and then OK: two mutation calls and `sent`. Throttled twice: `failed`/`throttled`.
- **Timeout or 5xx on the mutation:**
  - if the re-read shows the AWB: `sent`, with exactly **one** mutation call;
  - if the re-read is unchanged: `needs_check`/`unknown_outcome` (never `failed`);
  - if the re-read fails, or fewer than 10 s remain (fake clock): `needs_check`;
  - Retry within 60 s of `last_attempt_at` is refused; after 60 s it re-reads before any mutation.
- **Deadline:** with a fake clock and slow mocked reads, a mutation is not started when fewer than 17 s remain (`failed`/`shopify_slow`, zero mutation calls), and the whole push never exceeds 50 s; `locked_until` is claim + 120 s.
- **Crash after claim:** claim, then stop (simulate the process dying: no outcome written), advance the clock past `locked_until`. The cron sweep sets the row to `needs_check`; separately, without the sweep, Retry accepts the expired `sending` row. Either way Retry re-reads first and sends at most one mutation in total. A second AWB for the same order can be claimed after the lock expired.
- **Retry with a stale plan:** `retryTrackingUpdate` with a `planToken` from state A while the mock returns state B returns `plan_changed` and sends no mutation.
- **Reopen:** (a) A sent, then B replaces A via `update`: A's row is `superseded` and parcel A (matchBasis `logistics_update`, no scans) is unbound; parcel A with a handover scan stays bound. (b) Re-entering A after it was superseded runs a normal plan (`update`) instead of returning the old row. (c) A `sent` row whose fulfillment Shopify cancelled (AWB missing from the read) previews with `reopen: true` and pushes `create`.
- **Stage:** saving an AWB in app-only mode on a New order with ready items moves the board stage to `awb_created` ("AWB X created – packing not confirmed in the app").
- **Preview deployment:** `VERCEL_ENV=preview` with everything else live gives `saved`/`not_production` and zero fetch calls.
- **Trial list:** with `SHOPIFY_TRACKING_WRITE_TRIAL_ORDERS=KSA#1001`, order KSA#1001 is pushed and KSA#1002 gives `saved`/`trial_only` with zero fetch calls.
- **Scope refresh:** a cached token older than 5 minutes without the scope is refreshed once (two token POSTs); a fresh token is not.
- **401:** the token is refreshed once, then the request is resent.
- **Demo-mode block:** with `DEMO_MODE=true`, or the embedded DB, or a fixture order, or `test:true`, the status is `saved` with the matching code, and **zero fetch calls** are made.
- **Kill switch:** `SHOPIFY_TRACKING_WRITE_ENABLED` unset gives `saved`/`disabled` and zero fetch calls.
- **Scope missing:** the token response `scope:"read_orders,read_all_orders"` gives `saved`/`scope_missing` with no GraphQL call (only the token POST).
- **Idempotency and double click:**
  - two concurrent `pushTrackingUpdate` calls with the same AWB (`Promise.all`) make exactly one mutation call; the second returns "Already being sent" or the `sent` row;
  - a repeat after `sent` makes no fetch call;
  - a second, different AWB while the first is sending is refused.
- **Plan changed:** the preview token from state A, then a send while the mock returns state B, writes nothing.
- **Store scoping:** Noura (CS KSA) is forbidden by permission; a Logistics user limited to `["me"]` (created in the test) gets Forbidden on a KSA order, for preview and for push.
- **AWB validation:** `"12 34"`, `"<x>"`, `"-ABC123"`, a 41-character value and the order number are rejected server-side.
- **AWB in use** on another order: refused, with no fetch call. An ME-only Logistics user entering an AWB used on a KSA order gets "already linked to another order" without the KSA order number; a user with both stores sees `#Y`.
- **Allowlist:**
  - a grep-style test over `src/` finds the string `mutation ` only in `src/adapters/shopify/tracking-write.ts`, `src/alex/**` and test files. Adjust the pattern to the real code. The writer refuses any operation that is not in `OPS`;
  - the same test fails on `\b(fulfillmentCreate|fulfillmentTrackingInfoUpdate|orderCancel|refundCreate|orderEdit\w*|inventory(Adjust|Set|Move|Activate|Deactivate)\w*)\b` anywhere in `src/` outside `tracking-write.ts` (word boundaries, so existing names such as `orderCanceled` or the word "inventory" do not match);
  - `ShopifyGraphqlSource.gql` throws on a document containing `mutation`, including one that starts with a `#` comment, and makes no fetch call.

Updates to existing tests:
- `tests/openclaw.test.ts:94-109`: dispatch is now Forbidden on `listOpenClawRequests`; "Lead and Operations Specialist can send" becomes "only the Operations Specialist can send; the Admin cannot". Names on lines 230, 237 and 267 become "Maya (Operations Specialist)".
- `tests/agent-process.test.ts`: the ALEX user is `openclaw_agent`; a process token for a Logistics user is refused; Priya's read token still works for the read endpoints except `brief/latest`.
- `tests/team-kpi.test.ts:80-90`: the names "Priya (Logistics)" and "Maya (Operations Specialist)".
- `tests/credential-check.test.ts:119`: still exactly the same endpoints. The credential check never calls the tracking writer.
- `tests/deploy.test.ts`: RLS on the new table (automatic).
- `tests/tracking-links.test.ts` (if present): unchanged; the tracking writer reuses `publicTrackingUrl`.

---

## G. File plan

**Add**
- `src/adapters/shopify/token.ts`: shared token fetch and cache, plus granted scopes.
- `src/adapters/shopify/tracking-write.ts`: the allowlisted writer (§C.1, §C.2).
- `src/domain/tracking-plan.ts`: the pure `planTrackingPush`, `AWB_RE`, `CARRIER_COMPANY` and `planToken` payload.
- `src/services/tracking.ts`: gate, preview, push, retry, list and the expired-lock sweep (§C.1, §C.4).
- `src/components/orders/update-awb.tsx`: card, form, confirm dialog and history (§B).
- `drizzle/<next>_shopify_tracking_updates.sql` and `drizzle/meta/<next>_snapshot.json`, from `npm run db:generate` (today `0006`; §D.2).
- `tests/roles.test.ts`, `tests/tracking-plan.test.ts`, `tests/tracking-write.test.ts`.

**Modify**
- `src/auth/rbac.ts`: the matrix, labels, `SIGN_IN_ROLES` and the header comment.
- `src/db/schema.ts`: `Role` adds `openclaw_agent`; the new table and types.
- `drizzle/meta/_journal.json`: the next idx (generated).
- `src/auth/session.ts`: login refuses non-sign-in roles, and `loadUserScope`/`getCurrentUser` return `null` for them.
- `src/services/actions.ts`: process-token rule, a random password for `openclaw_agent`, `updateUser` deletes sessions on a change to `openclaw_agent`, and role copy.
- `src/services/queries.ts`: `overview()` loads the brief only with `alex.use` and within the actor's stores.
- `src/services/board.ts`: `openclaw: null`, neutral reason/next step and ignored ALEX filters without `openclaw.view`; per-role New next step.
- `src/worker/jobs.ts`: the expired-lock sweep in the cron tick.
- `src/adapters/http.ts`: `redirect` option.
- `src/services/demo.ts`: names, ALEX role, demo tracking rows. `scripts/seed.ts`: console and labels.
- `src/services/bootstrap.ts`: `wipeAll` adds the table.
- `src/alex/alex.ts`, `src/alex/actions.ts`, `src/alex/memory.ts`: `alex.use` checks, and an actor parameter for `recentBriefs`/`recentActivity`.
- `src/agent/api.ts`: the `brief` check, the read-only `shopifyTracking` field, and no `openclaw*` fields without `openclaw.view`.
- `src/app/actions.ts`: the three tracking actions and the extra `alex.use` checks.
- Pages and components:
  - `src/app/(app)/orders/[id]/page.tsx`: card and ALEX block gating.
  - `src/app/(app)/page.tsx`, `needs-action/page.tsx`: gating and copy, `canTrack`, `AlexPill` only with `openclaw.view`.
  - `src/app/(app)/team/page.tsx`: ALEX columns only with `openclaw.view`.
  - `src/components/shell.tsx`: mobile "New chat" link and "Alex mode" chip only with `alex.use`.
  - `src/components/orders/orders-filters.tsx`: ALEX filter only with `openclaw.view`.
  - `src/components/orders/what-to-do.tsx`, `src/domain/order-stage.ts`: role-neutral New next step and role copy.
  - `src/app/(app)/alex/page.tsx`, `alex/c/[id]/page.tsx`, `alex/briefs/page.tsx`: Forbidden without `alex.use`.
  - `src/app/(app)/overview/page.tsx`: the whole brief section gated.
  - `src/app/(app)/admin/page.tsx`: role list, process-token warning, and a "Shopify tracking updates" status line (ME/KSA: Off, Demo, Live – scopes OK, or scope missing).
  - `src/app/(app)/review/page.tsx`: role filter.
  - `src/components/orders/orders-table.tsx`, `needs-action-list.tsx`, `order-summary.tsx`: Add AWB link, ALEX block and badge gating.
  - `src/components/ui.tsx`: Forbidden copy.
  - `src/domain/splits.ts`, `src/app/actions.ts`, `(app)/error.tsx`, `weekly/page.tsx`, `washers/page.tsx`, `alex/page.tsx`, `src/alex/alex.ts` (system prompt and copy), `src/services/demo.ts`: role copy until the §A.5 grep is clean.
- `src/adapters/shopify/adapter.ts`: use `token.ts`, report tracking scopes in `checkConnection`, and `gql` refuses mutations. `src/adapters/shopify/schema.ts`: new zod schemas.
- `src/lib/env.ts`: `SHOPIFY_TRACKING_WRITE_ENABLED` (bool), `SHOPIFY_TRACKING_WRITE_ALLOW_TEST_ORDERS` (bool), `SHOPIFY_TRACKING_WRITE_TRIAL_ORDERS` (optional list), `SMSA_PUBLIC_TRACK_URL` (optional https), and `GEOHAUL_PUBLIC_TRACK_URL` if it is not there yet. `VERCEL_ENV` is read as-is. `.env.example` gets the same, commented.
- `src/services/openclaw.ts`: header comment only.
- Docs:
  - `README.md`, `docs/CONNECTORS.md` (scopes, the one write), `docs/DEPLOY.md` (env, Production-only scope), `docs/HANDOVER.md`.
  - `docs/ALEX.md` and `integrations/openclaw/bb-dispatch/SKILL.md`: ALEX's service role, **and** "ALEX books AWBs with the carrier and reports them; it never creates Shopify fulfillments or tracking and never notifies customers – the app does that" (replaces `SKILL.md:9` "Booking AWBs and fulfilling orders happens only through your own carrier/Shopify tools").
  - Replace every "no Shopify writes" statement with "one Shopify write: tracking on fulfilment (see ROLES_AND_TRACKING.md)". This includes the comments in `adapter.ts:2`, `adapters/types.ts:4`, `services/actions.ts:6-7` and `openclaw.ts:10-12`.
- Tests: §F updates.

---

## H. Owner steps, deviations and open decisions

### H.1 Owner steps
1. **Shopify app scopes, once.**
   - In the Shopify Dev Dashboard, open the app and create a new **version**.
   - Add `read_merchant_managed_fulfillment_orders` and `write_merchant_managed_fulfillment_orders` as **required** scopes, not optional ones (approving a version grants only its required scopes). Keep `read_orders` and `read_all_orders`. Then **Release** the version.
2. **Approve on both stores.** On **babybrezzaae.myshopify.com** and **baby-brezza-saudi-arabia.myshopify.com**, go to Settings → Apps → the app → "New access requested" → Review access → **Update**.
   - The staff member doing this needs "Manage and install apps and channels", "Develop apps" and "View or manage fulfillment orders".
   - No reinstall is needed and the client ID and secret stay the same.
   - A warm server may hold an old token for up to 24 hours; the app refreshes it by itself when it sees the scope missing on a token older than 5 minutes (§C.1). A redeploy also picks it up at once.
3. **Check.** Admin → "Check live credentials" / connection status should show "Tracking updates: allowed" for ME and KSA.
4. **Switch off other apps that fulfil or email tracking.** In both stores, check Settings → Apps for any SMSA, GeoHaul, AfterShip-style or other shipping app that auto-fulfils orders or sends its own tracking emails, and switch that behaviour off (or uninstall the app). Otherwise customers get two emails or the tracking is overwritten. Also confirm with ALEX's operator that ALEX only books AWBs and never fulfils or notifies in Shopify (§E, §H.3).
5. **Vercel env.**
   - `DATABASE_URL`: real Postgres. Writes are impossible on the embedded demo DB.
   - `DEMO_MODE` and `DEMO_EMBEDDED_DB` unset or false.
   - Set the `SHOPIFY_TRACKING_WRITE_*` variables **only in the "Production" environment scope** in Vercel, never in Preview or Development. (The code also refuses to write when `VERCEL_ENV` is not `production`.)
   - Keep `SHOPIFY_TRACKING_WRITE_ENABLED=false` until step 6. To switch the feature off instantly at any time, set it back to `false` and redeploy.
   - Optional: `SMSA_PUBLIC_TRACK_URL`, once SMSA gives the official link.
6. **First live test (trial).**
   - Make one test order per store that goes to **your own email**. Either:
     - a Shopify **test order**, if the store has a payment test mode available; or
     - a **draft order** for your own email and address, then "Mark as paid". This is a real (non-test) order: tell the warehouse to ignore it.
   - Wait for the next sync (or press **Sync** on Sources) so it arrives in the app from the API (`importedVia: "api"`). Note its order numbers, e.g. `KSA#1001`, `ME#2001`.
   - In Vercel Production set, together: `SHOPIFY_TRACKING_WRITE_ENABLED=true`, `SHOPIFY_TRACKING_WRITE_TRIAL_ORDERS=KSA#1001,ME#2001` (only these orders can be pushed) and, only if you used Shopify test orders, `SHOPIFY_TRACKING_WRITE_ALLOW_TEST_ORDERS=true`. Redeploy.
   - Push a GeoHaul AWB (KSA) and an SMSA AWB (ME). Check the customer email, the tracking link, and that a correction (`update`) **replaces** the number rather than adding to it. Also try one `create` on an archived order if possible (§C.4 step 5).
   - Afterwards: remove `SHOPIFY_TRACKING_WRITE_TRIAL_ORDERS`, set `SHOPIFY_TRACKING_WRITE_ALLOW_TEST_ORDERS=false`, keep `SHOPIFY_TRACKING_WRITE_ENABLED=true`, and redeploy. In Shopify admin, cancel (draft-order route: refund and cancel) and archive the test orders yourself; the app never does that.
7. **Check fulfillment locations.** If any real order shows "Some items are handled by another fulfilment app" (`not_all_visible`), or the order page's Shopify card shows a 3PL or app location, tell the developer: `read_/write_third_party_fulfillment_orders` is then needed.
8. **Sign-in accounts** (Admin → Users):
   - create the Operations Specialist (role "Operations Specialist", stores ME + KSA);
   - create the Logistics user (role "Logistics", stores ME + KSA);
   - create or change the ALEX user to "ALEX agent (service account)", and issue its **process** token there.
   - Demo sign-ins: `ops@demo.local` and `dispatch@demo.local`.

### H.2 Deviations the owner should know
- **Admin cannot "Send to ALEX".** The owner said *only* the operation specialist. The Admin / Owner account still configures ALEX (hook settings, tokens) and can see requests. If the owner wants Admin to send too, it is a one-line change in `rbac.ts`.
- **Admin is renamed "Admin / Owner"** (it was "Logistics Lead / Admin"), so it is not confused with the new "Logistics" role.
- **New service role "ALEX agent".** ALEX's token no longer acts as a Logistics user.
- **The app now makes one kind of Shopify write.** It adds or changes tracking, and Shopify emails the customer. Everything else stays read-only. The original spec forbade all writes; this exception exists because the owner asked for it.
- **Logistics also loses the in-app Alex assistant** (chat, briefs, memory) and the ALEX request pages. The owner said "doesn't need access for ALEX", and this spec reads that as both.
- **ALEX's reported AWB does not reach Shopify on its own.** Logistics confirms it with one click ("Use this AWB"). Auto-push is an optional, off-by-default phase 2.
- **SMSA emails have no tracking link** until the owner provides SMSA's official public tracking URL.
- **ALEX must not fulfil or notify in Shopify any more** (§E). ALEX books the AWB and reports it; the app creates the Shopify fulfillment and Shopify emails the customer once.
- **Saving an AWB moves a New order to "AWB created – packing not confirmed"**, even before it reaches Shopify (§B.6).
- **Archived Shopify orders can still be corrected.** Most `update`s hit orders Shopify archived automatically.

### H.3 Open decisions (defaults chosen in this spec; the owner can change them)
1. Display names sent to customers: "SMSA Express" and "GeoHaul Express". Both must keep "SMSA" or "GeoHaul" in the name for the read-back.
2. The official SMSA public tracking URL, for the UAE and KSA/"Middle East" accounts. In code those accounts are `smsa-uae` and `smsa-ksa`, and the owner calls them "UAE" and "Middle East". Do the names match?
3. Should one AWB be allowed to cover items at two Shopify locations? The default is to **block**.
4. Split shipments and preorders, where part of the order ships later. The default is to **block** in v1. Phase 2 would map packed allocations to fulfillment-order line quantities.
5. On-hold and scheduled orders. The default is to **refuse**, because releasing a hold is a different write that the owner has not authorised.
6. Shopify test orders. The default is to **exclude** them, except with the temporary test flag during the trial (§H.1 step 6).
7. **Stage:** the bind on save (§B.6) moves a New order to "AWB created – packing not confirmed in the app" at once, also in demo or app-only mode. The default is to **keep this**: the AWB exists, and the stage change stops the order from being sent to ALEX again. The alternative is "bind only after `sent`" (the parcel is created and bound in the outcome step, not on save); then a Saved-in-app AWB does not move the stage. The §F stage test follows whichever is chosen.
8. "Don't email the customer" option for corrections. The default is to always notify, as the owner asked.
9. Warehouse and Customer Service keep `alex.use` and `openclaw.view`, which is unchanged. Should they lose them as well?
10. **Who fulfils in Shopify:** the default is "ALEX books the AWB only and must not fulfil or notify in Shopify; the app does it" (§E). If the owner prefers ALEX to fulfil, Logistics' push must then be limited to `update` corrections, and this spec changes.
11. UNVERIFIED, to check in the §H.1 step-6 test:
    - whether `fulfillmentTrackingInfoUpdate` replaces or appends tracking;
    - the exact userError texts;
    - whether a client-credentials token is exempt from the `fulfill_and_ship_orders` staff-permission line;
    - whether the 60-day order window also applies to fulfillment orders;
    - Shopify email or SMS behaviour per store template, including Arabic for KSA;
    - whether `fulfillmentCreate` is accepted on an archived (`closed`) order.

---

## Review notes

The 22-item critique of 2026-12-14 was applied to this file. No item was rejected outright. These parts were not taken as written, or were changed:

- **Item 6, part 4 (group by `location?.id ?? "name:" + name`).** Not adopted as a grouping rule. The same item says a null location blocks with `location_unknown`, so a fallback group key would never be used. The name is used only in the message.
- **Item 6, part 2 (compare against candidates).** Compared against the remaining quantity of **all** visible open fulfillment orders, not only the candidates. Otherwise an on-hold, scheduled or pickup fulfillment order would wrongly show `not_all_visible` instead of its own reason.
- **Item 10(a) (always unbind parcel A).** Narrowed. Parcel A is unbound only when it has no carrier handover or delivery scan. A parcel already moving at the carrier stays bound and is flagged, so carrier sync does not lose a real parcel.
- **Item 10(b) (reset any `sent` row whose AWB is missing).** Adopted through the preview's fresh read (`reopen` flag in the plan token). A plain repeat of a `sent` row with no `reopen` flag still returns without a Shopify call, so the double-click guarantee and its test stay.
- **Item 16(a) (`SHOPIFY_TRACKING_WRITE_TEST_ORDERS_ONLY`).** Replaced by `SHOPIFY_TRACKING_WRITE_TRIAL_ORDERS`, a list of order numbers. Item 16(b)'s draft-order route produces real, non-test orders, so a "test orders only" gate would refuse exactly the orders the owner is told to use. The list covers both routes and is narrower.
- **Item 18 (`/^\s*mutation\b/i` and a plain word list).** Both were tightened. The runtime check matches `\bmutation\b` anywhere, because a leading `#` comment bypasses `^\s*`. The grep test uses word-bounded Shopify mutation names: `src/` already contains `orderCanceled` and the word "inventory" in six files, so the literal list would fail on day one.
- **Item 19 (`SourceHttpError.body`).** The field is really `bodySnippet` (`src/adapters/http.ts:10`). The rule uses that name.
- **Item 3 (budget numbers).** Adopted, and extended: the token fetch and the THROTTLED or 401 resend also count against the 50 s deadline, and a mutation is not started with less than 17 s left (`shopify_slow`, which is safe because nothing was posted).
- **Item 9 (choose a stage rule).** The default chosen is to keep the bind on save, which moves the stage, because it prevents a second Send to ALEX. "Bind only after `sent`" stays as the owner's alternative in §H.3.
- **Line numbers in items 11 and 17.** Some had moved: for example, `AlexPill` is at `page.tsx:~98`, not 59. This spec cites them as approximate and uses the grep in §A.5 as the completion check instead of a line list.

---

## I. Owner decisions (2026-12-14) — these OVERRIDE anything above that conflicts

The owner answered the open decisions. Where this section conflicts with §0–§H or the Review notes, this section wins.

1. **ALEX (OpenClaw agent) pushes its own AWBs to Shopify, including the tracking link.** The app does NOT push ALEX-created AWBs and does NOT add a "Use this AWB" step for them. An AWB that ALEX reports through the agent API is recorded in the app (record only, as today) and is NOT queued for a Shopify write by the app. §E "phase 2 auto-push" is dropped. The double-email guard still applies: when Logistics later enters an AWB that Shopify already shows on the order, the plan is `noop` (no write, no email).
2. **Admin / Owner keeps `openclaw.send`** (Send to ALEX). So `openclaw.send` = `admin` + `ops_manager`. Logistics (`dispatch`) still has no `openclaw.*` and no `alex.use`. Remove the "strict admin" deviation.
3. **No refusals: the team must be able to put an AWB on every order.** The plan must turn each former "blocked" case into a write the app performs, and show the extra effect in the confirm dialog in plain words, instead of refusing:
   - `multi_location`: create one fulfillment per location group (each with the same tracking). `notifyCustomer: true` on each (Shopify sends one shipping email per fulfillment; the dialog says "the customer may get N emails").
   - `partial_shipment` / split / preorder recorded in the app: fulfil all remaining shippable quantity of the open fulfillment orders (the AWB covers everything still unshipped). The dialog lists the items being marked shipped.
   - `on_hold`: release the hold first with `fulfillmentOrderReleaseHold` (same `write_merchant_managed_fulfillment_orders` scope; add it to the allowlist), then fulfil. Dialog: "This order is on hold in Shopify (reason: …). Sending will release the hold." Audit the release.
   - `scheduled` (future fulfill_at): open it with `fulfillmentOrderOpen`, then fulfil. Dialog says so. Audit it.
   - `pickup` / local delivery / `NONE` delivery: still attempt `fulfillmentCreate`; if Shopify returns userErrors, show them as data with Retry. The app itself does not refuse.
   - `not_all_visible` / third-party locations: request the third-party scopes too (below) so those fulfillment orders are visible and can be fulfilled.
   - `incomplete`, `location_unknown`, `too_large`: attempt with what is visible (paginate connections fully instead of refusing on `hasNextPage`).
   - test orders and draft-to-paid orders: allowed (drop the test-order gate, `SHOPIFY_TRACKING_WRITE_ALLOW_TEST_ORDERS` and `SHOPIFY_TRACKING_WRITE_TRIAL_ORDERS`).
   - Only genuine impossibilities stay as messages, never as silent skips: order cancelled in Shopify, order not found in Shopify, and the app-level safety gates (kill switch off, demo/embedded DB, store not connected, scope missing). Each shows a plain next step. The AWB is always still saved in the app.
   - Already fully fulfilled with different tracking → `update` (unchanged). Mixed fulfilled + unfulfilled → create for the unfulfilled part AND update the existing fulfillment(s) to the new AWB, in one push.
4. **Tracking link:** the app does not need to build SMSA links (ALEX manages links for its own AWBs). For a Logistics push: company "SMSA Express" with no url (unless the optional `SMSA_PUBLIC_TRACK_URL` is set), and "GeoHaul Express" with the GeoHaul public link. No SMSA URL is ever guessed.
5. **Scopes (replaces §C.8 list):** `read_orders`, `read_all_orders`, `read_merchant_managed_fulfillment_orders`, `write_merchant_managed_fulfillment_orders`, `read_third_party_fulfillment_orders`, `write_third_party_fulfillment_orders`. Still never `write_orders`, `write_fulfillments`, inventory, refunds or cancel scopes. The mutation allowlist is exactly: `fulfillmentCreate`, `fulfillmentTrackingInfoUpdate`, `fulfillmentOrderReleaseHold`, `fulfillmentOrderOpen`.
6. Everything else in §0 stays: kill switch `SHOPIFY_TRACKING_WRITE_ENABLED` default false, no writes in demo/embedded mode, server-side permission + store scoping, audit, idempotency (one push per order+AWB, double click = no second call), `notifyCustomer: true`, minimum data, no secrets in logs.
