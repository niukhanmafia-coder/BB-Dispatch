/**
 * Agent API (for the owner's OpenClaw agent ALEX or any other agent runtime).
 *
 *   Authorization: Bearer bbd_…   (created in Settings → Agent API tokens; only the hash is stored)
 *
 * A token acts with its user's role and store scope. Read endpoints are GET and return
 * minimised payloads (src/agent/tools.ts): no customer contact data, addresses, payment
 * details or consignee ID values. Tokens with the "process" scope (and openclaw.report) may
 * also (docs/PIVOT.md "Inbound"):
 *   - collect processing requests ("Send to ALEX") and task cards, and POST the result of work
 *     the agent did with its own tools;
 *   - read one task card WITH its recipient details (GET tasks/{id}; every read audited);
 *   - upload AWB labels / invoices (raw PDF, PNG or JPEG body, ≤ 4 MB);
 *   - read chat messages waiting for a reply and post replies.
 * Writes only record results, files and replies in this app; nothing books, fulfils or
 * changes anything outside it. Requests are rate-limited per token and logged without secrets.
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { hashToken, loadUserScope } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import type { Actor } from "@/services/actor";
import { parseStoreFilter, type Bucket, type StoreFilter } from "@/services/queries";
import * as T from "./tools";
import { agentListProcessRequests, agentReportResult, OpenClawApiError } from "@/services/openclaw";
import { agentGetTask, agentListTasks, recordTaskResult } from "@/services/ops-tasks";
import { agentUploadItemDocument, agentUploadTaskDocument } from "@/services/documents";
import { agentPendingChat, agentReplyChat, CHAT_MESSAGE_MAX } from "@/services/openclaw-chat";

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
  { path: "process-requests", description: "Processing requests sent to ALEX (process scope). ?status=open|all &store= &limit≤50" },
  { path: "process-requests/{id}", description: "One processing request with its orders (process scope)" },
  { path: "process-requests/{id}/items/{orderId}/result", method: "POST", description: 'Report the result of your own work on one order (process scope). JSON {"status":"acknowledged"|"processed"|"failed","awb"?,"note"?}' },
  { path: "process-requests/{id}/items/{orderId}/documents", method: "POST", description: "Upload a file for one order (process scope). Raw body, Content-Type application/pdf|image/png|image/jpeg, ≤ 4 MB. ?kind=awb_label|invoice|other &filename=" },
  { path: "tasks", description: "Task cards sent to ALEX, without recipient details (process scope). ?status=open|all &store= &limit≤50" },
  { path: "tasks/{id}", description: "One task card WITH the recipient's details (process scope; every read is recorded)" },
  { path: "tasks/{id}/result", method: "POST", description: 'Report the result of a task (process scope). JSON {"status":"acknowledged"|"processed"|"failed","awb"?,"carrier"?:"smsa"|"geohaul","note"?}' },
  { path: "tasks/{id}/documents", method: "POST", description: "Upload the AWB label / invoice for a task (process scope). Raw body, Content-Type application/pdf|image/png|image/jpeg, ≤ 4 MB. ?kind=awb_label|invoice|other &filename=" },
  { path: "chat/pending", description: "Chat threads waiting for your reply, with their last 10 messages (process scope). ?limit≤50" },
  { path: "chat/{threadId}/messages", method: "POST", description: `Reply in a chat thread (process scope). JSON {"text":"≤ ${CHAT_MESSAGE_MAX} characters"}` },
];

export const WRITES = [
  "process-requests/{id}/items/{orderId}/result (process scope)",
  "process-requests/{id}/items/{orderId}/documents (process scope)",
  "tasks/{id}/result (process scope)",
  "tasks/{id}/documents (process scope)",
  "chat/{threadId}/messages (process scope)",
];
/** JSON result bodies (process-request and task results). */
export const RESULT_BODY_MAX = 4096;
/** Chat replies: 4,000 characters (up to 4 bytes each in UTF-8) plus the JSON around them. */
export const CHAT_BODY_MAX = CHAT_MESSAGE_MAX * 4 + 512;
/** Uploaded files (raw body). */
export const UPLOAD_BODY_MAX = s.DOCUMENT_MAX_BYTES;

type PostRoute =
  | { kind: "item_result"; requestId: string; orderId: string }
  | { kind: "item_document"; requestId: string; orderId: string }
  | { kind: "task_result"; taskId: string }
  | { kind: "task_document"; taskId: string }
  | { kind: "chat_reply"; threadId: string };

const POST_ROUTES: { re: RegExp; make: (m: RegExpExecArray) => PostRoute; template: string }[] = [
  { re: /^process-requests\/([^/]+)\/items\/([^/]+)\/result$/, make: (m) => ({ kind: "item_result", requestId: m[1], orderId: m[2] }), template: "process-requests/:id/items/:orderId/result" },
  { re: /^process-requests\/([^/]+)\/items\/([^/]+)\/documents$/, make: (m) => ({ kind: "item_document", requestId: m[1], orderId: m[2] }), template: "process-requests/:id/items/:orderId/documents" },
  { re: /^tasks\/([^/]+)\/result$/, make: (m) => ({ kind: "task_result", taskId: m[1] }), template: "tasks/:id/result" },
  { re: /^tasks\/([^/]+)\/documents$/, make: (m) => ({ kind: "task_document", taskId: m[1] }), template: "tasks/:id/documents" },
  { re: /^chat\/([^/]+)\/messages$/, make: (m) => ({ kind: "chat_reply", threadId: m[1] }), template: "chat/:threadId/messages" },
];

function postRoute(path: string[]): { route: PostRoute; template: string } | null {
  const p = path.join("/");
  for (const r of POST_ROUTES) {
    const m = r.re.exec(p);
    if (m) return { route: r.make(m), template: r.template };
  }
  return null;
}

/** True for the paths that accept POST. */
export function isPostPath(path: string[]) {
  return postRoute(path) !== null;
}
/** @deprecated use isPostPath (kept for older callers). */
export const isResultPath = isPostPath;

/** How the route reads a POST body: the byte cap, whether it is a raw file, and a log-safe path. */
export function postBodySpec(path: string[]): { max: number; raw: boolean; template: string } | null {
  const r = postRoute(path);
  if (!r) return null;
  const raw = r.route.kind === "item_document" || r.route.kind === "task_document";
  return { max: raw ? UPLOAD_BODY_MAX : r.route.kind === "chat_reply" ? CHAT_BODY_MAX : RESULT_BODY_MAX, raw, template: r.template };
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

export interface PostRequest {
  contentType: string | null;
  contentLength: string | null;
  /** JSON endpoints: the body as text (read with a size cap). */
  bodyText?: string;
  /** Upload endpoints: the raw bytes (read with a size cap). */
  body?: Uint8Array;
  /** Query string (uploads: kind, filename). */
  query?: URLSearchParams;
}

function checkSize(req: PostRequest, max: number, size: number) {
  const declared = Number(req.contentLength ?? 0);
  if ((Number.isFinite(declared) && declared > max) || size > max) throw new AgentError(413, max >= 1024 * 1024 ? `The file must be at most ${max / 1024 / 1024} MB` : `Body must be at most ${max} bytes`);
}

function jsonBody(req: PostRequest, max: number): unknown {
  if (!/^application\/json(\s*;.*)?$/i.test((req.contentType ?? "").trim())) throw new AgentError(415, "Content-Type must be application/json");
  const text = req.bodyText ?? (req.body ? new TextDecoder().decode(req.body) : "");
  checkSize(req, max, Buffer.byteLength(text, "utf8"));
  try {
    return JSON.parse(text);
  } catch {
    throw new AgentError(400, "Body must be valid JSON");
  }
}

function uploadOf(req: PostRequest) {
  const bytes = req.body ?? new TextEncoder().encode(req.bodyText ?? "");
  checkSize(req, UPLOAD_BODY_MAX, bytes.byteLength);
  const q = req.query ?? new URLSearchParams();
  const filename = q.get("filename");
  if (filename && filename.length > 200) throw new AgentError(400, "filename must be at most 200 characters");
  return { kind: q.get("kind"), filename, contentType: req.contentType, bytes };
}

/**
 * POST endpoints (all process scope). The route passes the body read with a size cap, so
 * validation is the same in tests and in production.
 */
export async function handlePost(db: DB, auth: AgentAuth, path: string[], req: PostRequest): Promise<unknown> {
  const r = postRoute(path);
  if (!r) throw new AgentError(405, "This path does not accept POST");
  requireProcessScope(auth, auth.actor);
  const route = r.route;
  try {
    switch (route.kind) {
      case "item_result":
        return await agentReportResult(db, auth.actor, auth.tokenId, { requestId: route.requestId, orderId: route.orderId, body: jsonBody(req, RESULT_BODY_MAX) });
      case "task_result":
        return await recordTaskResult(db, auth.actor, auth.tokenId, { taskId: route.taskId, body: jsonBody(req, RESULT_BODY_MAX) });
      case "chat_reply":
        return await agentReplyChat(db, auth.actor, auth.tokenId, { threadId: route.threadId, body: jsonBody(req, CHAT_BODY_MAX) });
      case "task_document": {
        const out = await agentUploadTaskDocument(db, auth.actor, auth.tokenId, route.taskId, uploadOf(req));
        return { document: uploadShape(out.document), created: out.created };
      }
      case "item_document": {
        const out = await agentUploadItemDocument(db, auth.actor, auth.tokenId, { requestId: route.requestId, orderId: route.orderId }, uploadOf(req));
        return { document: uploadShape(out.document), created: out.created };
      }
    }
  } catch (e) {
    throw mapOpenClawError(e);
  }
}

const uploadShape = (d: { id: string; kind: string; filename: string; mime: string; sizeBytes: number; createdAt: Date }) => ({ id: d.id, kind: d.kind, filename: d.filename, mime: d.mime, sizeBytes: d.sizeBytes, createdAt: d.createdAt });

export async function handle(db: DB, actor: Actor, path: string[], q: URLSearchParams, auth: { scopes: s.ApiTokenScope[]; tokenId?: string } = { scopes: ["read"] }): Promise<unknown> {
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
  if (head === "tasks") {
    if (rest.length) throw new AgentError(404, "Not found");
    requireProcessScope(auth, actor);
    try {
      if (arg) return await agentGetTask(db, actor, auth.tokenId ?? null, arg);
      const st = q.get("status") ?? "open";
      if (st !== "open" && st !== "all") throw new AgentError(400, "status must be open or all");
      return await agentListTasks(db, actor, { status: st, store: store(q.get("store")), limit: limit(q.get("limit")) });
    } catch (e) {
      throw mapOpenClawError(e);
    }
  }
  if (head === "chat") {
    if (arg !== "pending" || rest.length) throw new AgentError(404, "Not found");
    requireProcessScope(auth, actor);
    return agentPendingChat(db, actor, { limit: limit(q.get("limit")) });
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
    default:
      throw new AgentError(404, "Not found");
  }
}
