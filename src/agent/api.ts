/**
 * Agent API (for the owner's OpenClaw agent ALEX or any other agent runtime).
 *
 *   Authorization: Bearer bbd_…   (created in Settings → Agent API tokens; only the hash is stored)
 *
 * A token acts with its user's role and store scope. Read endpoints are GET and return the
 * same minimised payloads Alex uses: no customer contact data, addresses, payment details
 * or consignee ID values. Tokens with the "process" scope may also collect processing
 * requests ("Send to ALEX") and POST the result of work the agent did with its own tools —
 * the only write, and it records a result; it never books, fulfils or changes anything
 * outside this app. Requests are rate-limited per token and logged without secrets.
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { hashToken, loadUserScope } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import type { Actor } from "@/services/actor";
import { latestVisibleBrief, parseStoreFilter, type Bucket, type StoreFilter } from "@/services/queries";
import * as T from "@/alex/tools";
import { agentListProcessRequests, agentReportResult, OpenClawApiError } from "@/services/openclaw";

const BUCKETS = new Set(["open", "overdue", "due_today", "due_later", "booked_no_pickup", "blocked", "on_hold", "needs_review", "carrier_exception", "preorder", "handed_over_today"]);
const WINDOW_MS = 60_000;
const LIMIT = Number(process.env.AGENT_RATE_LIMIT_PER_MINUTE ?? 60);

/**
 * Fixed one-minute window per token, counted in Postgres so the limit holds across
 * serverless instances.
 */
async function hit(db: DB, tokenId: string, now: number) {
  const windowStart = new Date(Math.floor(now / WINDOW_MS) * WINDOW_MS);
  const [r] = await db
    .insert(s.apiRateLimits)
    .values({ tokenId, windowStart, hits: 1 })
    .onConflictDoUpdate({ target: [s.apiRateLimits.tokenId, s.apiRateLimits.windowStart], set: { hits: sql`${s.apiRateLimits.hits} + 1` } })
    .returning({ hits: s.apiRateLimits.hits });
  return r.hits;
}

export class AgentError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface AgentAuth {
  actor: Actor;
  tokenId: string;
  scopes: s.ApiTokenScope[];
}

export async function authenticate(db: DB, header: string | null): Promise<AgentAuth> {
  const m = /^Bearer\s+(bbd_[A-Za-z0-9_-]{20,})$/.exec(header ?? "");
  if (!m) throw new AgentError(401, "Missing or malformed bearer token");
  const [t] = await db.select().from(s.apiTokens).where(and(eq(s.apiTokens.tokenHash, hashToken(m[1])), isNull(s.apiTokens.revokedAt)));
  if (!t) throw new AgentError(401, "Invalid or revoked token");
  const user = await loadUserScope(t.userId);
  if (!user) throw new AgentError(401, "Token user is inactive");
  const now = Date.now();
  if ((await hit(db, t.id, now)) > LIMIT) throw new AgentError(429, "Rate limit exceeded");
  if (!t.lastUsedAt || now - t.lastUsedAt.getTime() > 60_000) await db.update(s.apiTokens).set({ lastUsedAt: new Date() }).where(eq(s.apiTokens.id, t.id));
  const actor = toActor(user);
  if (!can(actor.role, "queue.view")) throw new AgentError(403, "Token user cannot view the queue");
  const scopes = (Array.isArray(t.scopes) ? t.scopes : ["read"]).filter((x): x is s.ApiTokenScope => x === "read" || x === "process");
  return { actor, tokenId: t.id, scopes: scopes.length ? scopes : ["read"] };
}

const store = (v: string | null): StoreFilter => parseStoreFilter(v);
const limit = (v: string | null) => Math.max(1, Math.min(50, Number(v) || 20));

export const ENDPOINTS = [
  { path: "summary", description: "Queue counts per bucket, open cases, today's runs, source freshness. ?store=all|me|ksa" },
  { path: "queue", description: "Items in a bucket. ?bucket=overdue|due_today|… &store= &sku= &limit=" },
  { path: "skus", description: "Owed units per physical SKU (bundles expanded). ?store=" },
  { path: "orders/{number}", description: "One order by number or AWB. ?store=me|ksa when the number exists in both stores" },
  { path: "cases", description: "Open review cases. ?store= &type= &limit=" },
  { path: "washers", description: "Washer recovery buckets. ?store=" },
  { path: "weekly", description: "On-time handover KPIs and causes. ?store=" },
  { path: "awb/{awb}", description: "Carrier scan history for one AWB" },
  { path: "brief/latest", description: "Most recent Alex brief within the token's stores" },
  { path: "process-requests", description: "Processing requests sent to ALEX (process scope). ?status=open|all &store= &limit≤50" },
  { path: "process-requests/{id}", description: "One processing request with its orders (process scope)" },
  { path: "process-requests/{id}/items/{orderId}/result", method: "POST", description: 'Report the result of your own work on one order (process scope). JSON {"status":"acknowledged"|"processed"|"failed","awb"?,"note"?}' },
];

export const WRITES = ["process-requests/{id}/items/{orderId}/result (process scope)"];
export const RESULT_BODY_MAX = 4096;
const RESULT_PATH = /^process-requests\/([^/]+)\/items\/([^/]+)\/result$/;

/** True for the only path that accepts POST. */
export function isResultPath(path: string[]) {
  return RESULT_PATH.test(path.join("/"));
}

function requireProcessScope(auth: { scopes: s.ApiTokenScope[] }, actor: Actor) {
  if (!auth.scopes.includes("process")) throw new AgentError(403, "This token does not have the process scope");
  if (!can(actor.role, "openclaw.report")) throw new AgentError(403, "Token user cannot report processing results");
}

/** Drops every openclaw* field for a token whose user cannot see ALEX requests (e.g. Logistics). */
export function withoutOpenClaw<T extends Record<string, unknown>>(payload: T, actor: Actor): T {
  if (can(actor.role, "openclaw.view")) return payload;
  return Object.fromEntries(Object.entries(payload).filter(([k]) => !/^openclaw/i.test(k))) as T;
}

const mapOpenClawError = (e: unknown) => (e instanceof OpenClawApiError ? new AgentError(e.status, e.message) : e);

/**
 * POST process-requests/{id}/items/{orderId}/result. The route passes the raw body (read
 * with a size cap) so validation is the same in tests and in production.
 */
export async function handlePost(
  db: DB,
  auth: AgentAuth,
  path: string[],
  req: { contentType: string | null; contentLength: string | null; bodyText: string },
): Promise<unknown> {
  const m = RESULT_PATH.exec(path.join("/"));
  if (!m) throw new AgentError(405, "This API is read-only except process-request results");
  requireProcessScope(auth, auth.actor);
  if (!/^application\/json(\s*;.*)?$/i.test((req.contentType ?? "").trim())) throw new AgentError(415, "Content-Type must be application/json");
  const declared = Number(req.contentLength ?? 0);
  if ((Number.isFinite(declared) && declared > RESULT_BODY_MAX) || Buffer.byteLength(req.bodyText, "utf8") > RESULT_BODY_MAX) throw new AgentError(413, `Body must be at most ${RESULT_BODY_MAX} bytes`);
  let body: unknown;
  try {
    body = JSON.parse(req.bodyText);
  } catch {
    throw new AgentError(400, "Body must be valid JSON");
  }
  try {
    return await agentReportResult(db, auth.actor, auth.tokenId, { requestId: m[1], orderId: m[2], body });
  } catch (e) {
    throw mapOpenClawError(e);
  }
}

export async function handle(db: DB, actor: Actor, path: string[], q: URLSearchParams, auth: { scopes: s.ApiTokenScope[] } = { scopes: ["read"] }): Promise<unknown> {
  const [head, arg, ...rest] = path;
  if (head === "process-requests") {
    if (rest.length) throw new AgentError(404, "Not found");
    requireProcessScope(auth, actor);
    const st = q.get("status") ?? "open";
    if (st !== "open" && st !== "all") throw new AgentError(400, "status must be open or all");
    try {
      const out = await agentListProcessRequests(db, actor, { status: st, store: store(q.get("store")), limit: limit(q.get("limit")), id: arg });
      if (out === null) throw new AgentError(404, "Unknown processing request");
      return out;
    } catch (e) {
      throw mapOpenClawError(e);
    }
  }
  if (rest.length) throw new AgentError(404, "Not found");
  switch (head) {
    case undefined:
    case "":
      return { name: "Baby Brezza Dispatch Control agent API", version: "v1", readOnly: false, writes: WRITES, scopes: auth.scopes, endpoints: ENDPOINTS };
    case "summary":
      return T.toolQueueSummary(db, actor, store(q.get("store")));
    case "queue": {
      const b = q.get("bucket") ?? "open";
      if (!BUCKETS.has(b)) throw new AgentError(400, `Unknown bucket ${b}`);
      return T.toolListQueue(db, actor, { bucket: b as Bucket, store: store(q.get("store")), sku: q.get("sku") ?? undefined, limit: limit(q.get("limit")) });
    }
    case "skus":
      return T.toolSkuSummary(db, actor, { store: store(q.get("store")) });
    case "orders": {
      if (!arg || arg.length > 40) throw new AgentError(400, "Order number required");
      // A store the caller cannot see is kept as asked (so nothing is found), never widened.
      const st = parseStoreFilter(q.get("store"));
      const r = await T.toolGetOrder(db, actor, { orderNumber: arg, store: st === "all" ? undefined : st });
      const out: Record<string, unknown> = { ...r };
      // Read-only: the latest Shopify tracking update the app recorded for this order.
      if (r.found && "orderId" in r && typeof r.orderId === "string") {
        const [u] = await db
          .select({ status: s.shopifyTrackingUpdates.status, awb: s.shopifyTrackingUpdates.awb, carrier: s.shopifyTrackingUpdates.carrier })
          .from(s.shopifyTrackingUpdates)
          .where(eq(s.shopifyTrackingUpdates.orderId, r.orderId))
          .orderBy(desc(s.shopifyTrackingUpdates.createdAt))
          .limit(1);
        out.shopifyTracking = u ?? null;
      }
      return withoutOpenClaw(out, actor);
    }
    case "cases":
      return T.toolReviewCases(db, actor, { store: store(q.get("store")), type: q.get("type") ?? undefined, limit: limit(q.get("limit")) });
    case "washers":
      return T.toolWashers(db, actor, { store: store(q.get("store")) });
    case "weekly":
      return T.toolWeekly(db, actor, { store: store(q.get("store")) });
    case "awb":
      if (!arg || arg.length < 4 || arg.length > 40) throw new AgentError(400, "AWB required");
      return T.toolAwb(db, actor, { awb: arg });
    case "brief": {
      if (arg !== "latest") throw new AgentError(404, "Not found");
      // Briefs belong to Alex: roles with Alex, and the ALEX agent service account.
      if (!can(actor.role, "alex.use") && !can(actor.role, "openclaw.report")) throw new AgentError(403, "Token user cannot read Alex briefs");
      const rows = await db.select().from(s.alexBriefs).orderBy(desc(s.alexBriefs.generatedAt)).limit(20);
      const b = latestVisibleBrief(rows, actor.storeIds);
      return b ? { generatedAt: b.generatedAt, slot: b.runSlot, mode: b.mode, stores: b.scopeStores, summary: b.summary } : { brief: null };
    }
    default:
      throw new AgentError(404, "Not found");
  }
}
