/**
 * "Update AWB" → Shopify tracking (docs/ROLES_AND_TRACKING.md §B–§D, owner decisions §I).
 *
 * Logistics, the Operations Specialist and the Admin / Owner record an AWB that already
 * exists on an order. The app saves it (always), binds it to the order for carrier tracking,
 * and — only when every safety gate passes — pushes it to Shopify as fulfilment tracking with
 * `notifyCustomer: true`, so Shopify emails the customer. AWBs that ALEX reports are never
 * pushed by the app (ALEX updates Shopify itself, §I.1).
 *
 * Every entry point checks `tracking.update` and the order's store here, whatever calls it.
 *
 * Push algorithm (§C.4): authorize + validate → save locally (one transaction, idempotent on
 * (order, AWB)) → gate → claim (compare-and-set, at most one "sending" per order) → fresh read
 * of Shopify → pure plan (src/domain/tracking-plan.ts) compared with the confirmed plan token →
 * write (release holds, open scheduled, create per location, replace earlier tracking) →
 * settle (sent / failed / needs_check / blocked) → audit. A mutation whose outcome is unknown
 * is never resent automatically; Retry re-reads Shopify first.
 *
 * Minimum data: rows, logs and audit entries carry store, order number and GID, fulfillment
 * order and fulfillment GIDs, carrier, AWB, location names and counts. Never customer data,
 * tokens or response bodies.
 */
import { inOpsWindow, tooOldMessage } from "@/domain/window";
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB, Executor } from "@/db/client";
import * as s from "@/db/schema";
import { isDemoMode, isEmbeddedDemoDb } from "@/lib/demo";
import { trackingWriteEnabled } from "@/lib/env";
import { log } from "@/lib/log";
import { publicTrackingUrl } from "@/lib/tracking-links";
import { ensureParcel } from "@/sync/writer";
import { reconcile } from "@/reconcile/engine";
import {
  awbProblem,
  CARRIER_COMPANY,
  normalizeAwb,
  planFingerprintParts,
  planTrackingPush,
  type FulfillmentState,
  type TrackingCarrier,
  type TrackingPushPlan,
} from "@/domain/tracking-plan";
import {
  makeDeadline,
  RECONCILE_MIN_MS,
  ShopifyTrackingWriter,
  timeLeft,
  TrackingReadError,
  TrackingWriteBlocked,
  TRACKING_WRITE_SCOPES,
  type Deadline,
  type MutationOutcome,
  type TrackingInput,
} from "@/adapters/shopify/tracking-write";
import { resolveTrackingWriter } from "@/adapters/registry";
import { audit } from "./audit";
import { requireCan, requireStore, ValidationError, type Actor } from "./actor";

export const TRACKING_LOCK_MS = 120_000;
export const PUSH_DEADLINE_MS = 50_000;
export const RETRY_AFTER_MS = 60_000;
const SCOPE_REFRESH_AFTER_MS = 5 * 60_000;
const ORDER_GID_RE = /^gid:\/\/shopify\/Order\/[0-9]{1,20}$/;

/** Injection points for tests (mocked fetch, fake clock). Production passes nothing. */
export interface TrackingDeps {
  writerFor?: (storeId: string) => ShopifyTrackingWriter | Promise<ShopifyTrackingWriter>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Skip the reconcile run after a save/push (tests that only look at rows). */
  skipReconcile?: boolean;
}

export type GateCode = "demo" | "disabled" | "not_production" | "connection_not_live" | "needs_reconnect" | "not_api_order" | "scope_missing" | "shopify_unreachable";
export type TrackingMode = "live" | "off" | "demo";

const STORE_NAME = (storeId: string) => storeId.toUpperCase();

export function gateMessage(code: GateCode, storeId: string): string {
  switch (code) {
    case "demo":
      return "Demo – nothing is sent to Shopify. The AWB is saved in the app.";
    case "disabled":
      return "Shopify tracking updates are switched off. The AWB is saved in the app.";
    case "not_production":
      return "Only the production app sends tracking to Shopify. The AWB is saved in the app.";
    case "connection_not_live":
      return `The ${STORE_NAME(storeId)} Shopify store is not connected live. The AWB is saved in the app.`;
    case "needs_reconnect":
      return `Shopify ${STORE_NAME(storeId)} needs to be reconnected by the Admin / Owner before tracking can be sent. The AWB is saved in the app.`;
    case "not_api_order":
      return "This order was imported from a file, not from Shopify's API, so it can't be updated in Shopify. The AWB is saved in the app.";
    case "scope_missing":
      return `Shopify hasn't approved fulfillment access for ${STORE_NAME(storeId)} yet (Admin / Owner: see setup steps). The AWB is saved in the app.`;
    case "shopify_unreachable":
      return `Couldn't reach Shopify ${STORE_NAME(storeId)} to check access – try again in a minute. The AWB is saved in the app.`;
  }
}

export const UNKNOWN_OUTCOME_MESSAGE = "Shopify didn't respond and we couldn't confirm. Check the order in Shopify; Retry is possible after a minute and checks Shopify first.";
export const PLAN_CHANGED_MESSAGE = "Shopify changed since you looked – please review again.";

type Order = typeof s.orders.$inferSelect;
type Row = typeof s.shopifyTrackingUpdates.$inferSelect;

export type Gate = { live: true; writer: ShopifyTrackingWriter } | { live: false; code: GateCode; message: string };

/** Checks that need no network (also used for the page's mode line). */
export async function staticGate(db: Executor, order: Pick<Order, "storeId" | "importedVia" | "shopifyOrderId">): Promise<{ live: true } | { live: false; code: GateCode; message: string }> {
  const no = (code: GateCode) => ({ live: false as const, code, message: gateMessage(code, order.storeId) });
  if (isDemoMode() || isEmbeddedDemoDb()) return no("demo");
  if (!trackingWriteEnabled()) return no("disabled");
  const vercelEnv = process.env.VERCEL_ENV?.trim();
  if (vercelEnv && vercelEnv !== "production") return no("not_production");
  const [conn] = await db.select({ mode: s.sourceConnections.mode }).from(s.sourceConnections).where(eq(s.sourceConnections.id, `shopify-${order.storeId}`));
  if (!conn || conn.mode !== "live") return no("connection_not_live");
  if (order.importedVia !== "api" || !ORDER_GID_RE.test(order.shopifyOrderId)) return no("not_api_order");
  return { live: true };
}

/**
 * §0.3 gate: every condition must pass for a real write. The last check fetches the token's
 * granted scopes; a cached token older than 5 minutes without the scope is refreshed once.
 */
export async function trackingWriteGate(db: Executor, order: Pick<Order, "storeId" | "importedVia" | "shopifyOrderId">, deps: TrackingDeps = {}, d?: Deadline): Promise<Gate> {
  const st = await staticGate(db, order);
  if (!st.live) return st;
  const no = (code: GateCode) => ({ live: false as const, code, message: gateMessage(code, order.storeId) });
  let writer: ShopifyTrackingWriter;
  try {
    // The order's own store only: its saved "Connect store" token, or ME/KSA env credentials.
    writer = deps.writerFor ? await deps.writerFor(order.storeId) : await resolveTrackingWriter(db, order.storeId, { sleep: deps.sleep });
  } catch (e) {
    if (e instanceof TrackingWriteBlocked) return no(e.code === "demo" ? "demo" : e.code === "needs_reconnect" ? "needs_reconnect" : "connection_not_live");
    return no("connection_not_live");
  }
  const deadline = d ?? makeDeadline(20_000, deps.now);
  try {
    let t = await writer.tokenScopes(deadline);
    const has = (scopes: string[]) => TRACKING_WRITE_SCOPES.every((x) => scopes.includes(x));
    if (!has(t.scopes) && t.ageMs > SCOPE_REFRESH_AFTER_MS) t = await writer.tokenScopes(deadline, { refresh: true });
    if (!has(t.scopes)) return no("scope_missing");
  } catch {
    return no("shopify_unreachable");
  }
  return { live: true, writer };
}

// ------------------------------------------------------------------ input

const carrierSchema = z.enum(["smsa", "geohaul"]);
const planKindSchema = z.enum(["create", "update", "create_update", "noop", "blocked"]);
const gidList = z.array(z.string().regex(/^gid:\/\/shopify\/Fulfillment\/[0-9]{1,20}$/)).max(50);

const baseInput = z.object({
  orderId: z.string().uuid(),
  carrier: carrierSchema,
  carrierAccountId: z.string().trim().max(40).optional().or(z.literal("").transform(() => undefined)),
  awb: z.string().max(80),
  targetFulfillmentIds: gidList.optional(),
});
export type PreviewInput = z.input<typeof baseInput>;

const pushInput = baseInput.extend({
  plan: planKindSchema.optional(),
  planToken: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  reopen: z.boolean().optional(),
  saveOnly: z.boolean().optional(),
});
export type PushInput = z.input<typeof pushInput>;

const retryInput = z.object({
  updateId: z.string().uuid(),
  plan: planKindSchema.optional(),
  planToken: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  targetFulfillmentIds: gidList.optional(),
});
export type RetryInput = z.input<typeof retryInput>;

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const r = schema.safeParse(input);
  if (!r.success) {
    const issue = r.error.issues[0];
    if (issue?.path[0] === "awb") throw new ValidationError("Enter the AWB exactly as on the label: 6–40 letters, digits or '-'.");
    throw new ValidationError("Invalid request");
  }
  return r.data;
}

/** The carrier account for this carrier and store (§B.2): the lane's account first. */
export async function resolveCarrierAccount(db: Executor, order: Pick<Order, "storeId" | "laneId">, carrier: TrackingCarrier, requested?: string) {
  const accounts = (await db.select().from(s.carrierAccounts).where(eq(s.carrierAccounts.carrier, carrier))).filter((a) => a.storeIds.includes(order.storeId));
  if (!accounts.length) throw new ValidationError(carrier === "geohaul" ? "GeoHaul does not ship for this store's orders" : "No SMSA account ships for this store");
  if (requested) {
    const a = accounts.find((x) => x.id === requested);
    if (!a) throw new ValidationError("That carrier account does not ship for this store");
    return a;
  }
  let laneAccount: string | null = null;
  if (order.laneId) {
    const [lane] = await db.select({ acct: s.lanes.carrierAccountId }).from(s.lanes).where(eq(s.lanes.id, order.laneId));
    laneAccount = lane?.acct ?? null;
  }
  return accounts.find((a) => a.id === laneAccount) ?? accounts.find((a) => a.storeIds[0] === order.storeId) ?? accounts[0];
}

/**
 * The order, in the actor's stores and inside the operations window (owner's rule: tracking of
 * orders placed more than 90 days ago is not updated). Checked before any Shopify call.
 */
async function loadOrder(db: Executor, actor: Actor, orderId: string, now: Date) {
  const [o] = await db.select().from(s.orders).where(eq(s.orders.id, orderId));
  if (!o) throw new ValidationError("Order not found");
  requireStore(actor, o.storeId);
  if (!inOpsWindow(o.sourceCreatedAt, now)) throw new ValidationError(tooOldMessage());
  return o;
}
const clockOf = (deps: TrackingDeps) => new Date(deps.now ? deps.now() : Date.now());

/** Another order already uses this AWB (§C.4 step 2). The order number only when the actor can see that store. */
async function awbInUse(db: Executor, actor: Actor, orderId: string, awb: string): Promise<string | null> {
  const parcel = await db
    .select({ orderId: s.parcels.orderId })
    .from(s.parcels)
    .where(and(sql`upper(${s.parcels.awb}) = ${awb}`, eq(s.parcels.matchStatus, "matched"), ne(s.parcels.orderId, orderId)))
    .limit(1);
  const row = parcel[0]?.orderId
    ? parcel[0]
    : (await db.select({ orderId: s.shopifyTrackingUpdates.orderId }).from(s.shopifyTrackingUpdates).where(and(eq(s.shopifyTrackingUpdates.awb, awb), ne(s.shopifyTrackingUpdates.orderId, orderId), ne(s.shopifyTrackingUpdates.status, "superseded"))).limit(1))[0];
  if (!row?.orderId) return null;
  const [other] = await db.select({ storeId: s.orders.storeId, orderNumber: s.orders.orderNumber }).from(s.orders).where(eq(s.orders.id, row.orderId));
  if (other && actor.storeIds.includes(other.storeId)) return `AWB ${awb} is already linked to ${other.storeId.toUpperCase()} order ${other.orderNumber}.`;
  return `AWB ${awb} is already linked to another order.`;
}

function trackingFor(carrier: TrackingCarrier, storeId: string, awb: string): TrackingInput {
  const link = publicTrackingUrl({ carrier, storeId, awb });
  // SMSA: no url unless SMSA_PUBLIC_TRACK_URL is set (https). Never guessed.
  return { company: CARRIER_COMPANY[carrier], number: awb, ...(link?.url ? { url: link.url } : {}) };
}

const planToken = (parts: string) => createHash("sha256").update(parts).digest("hex").slice(0, 32);

/** App-side facts the dialog should mention (split / pre-order recorded in the app). */
async function appNotes(db: Executor, orderId: string): Promise<string[]> {
  const splits = await db.select({ deferred: s.fulfillmentSplits.deferred, status: s.fulfillmentSplits.status }).from(s.fulfillmentSplits).where(eq(s.fulfillmentSplits.orderId, orderId));
  const preorders = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(s.obligations)
    .where(and(eq(s.obligations.orderId, orderId), eq(s.obligations.status, "preorder")));
  const later = splits.some((x) => x.status !== "voided" && Array.isArray(x.deferred) && x.deferred.length > 0) || (preorders[0]?.n ?? 0) > 0;
  return later ? ["Part of this order is recorded in the app as shipping later. This AWB marks everything still unshipped on Shopify as shipped."] : [];
}

// ------------------------------------------------------------------ preview

export interface PlanView {
  kind: TrackingPushPlan["kind"];
  blocked: { code: string; message: string } | null;
  creates: { locationName: string | null; items: { sku: string; qty: number }[]; fulfillmentOrderCount: number }[];
  updates: { fulfillmentId: string; oldTracking: { company: string | null; number: string | null }[] }[];
  updatable: { fulfillmentId: string; oldTracking: { company: string | null; number: string | null }[] }[];
  holdReasons: string[];
  opens: number;
  notes: string[];
  emails: number;
  archived: boolean;
  carrierNote: string | null;
}

export interface TrackingPreview {
  mode: TrackingMode;
  /** Gate reason when not live (e.g. demo, disabled, scope_missing). */
  gate: { code: GateCode; message: string } | null;
  /** A Shopify read that failed (nothing to plan). */
  readError: { code: string; message: string } | null;
  orderNumber: string;
  storeId: string;
  carrier: TrackingCarrier;
  carrierAccountId: string;
  awb: string;
  company: string;
  trackingUrl: string | null;
  plan: PlanView | null;
  reopen: boolean;
  planToken: string | null;
  existing: { id: string; status: s.TrackingUpdateStatus } | null;
  /** "This AWB is already linked to …" — saving would be refused. */
  inUse: string | null;
}

function planView(plan: TrackingPushPlan): PlanView {
  const empty = { creates: [], updates: [], updatable: [], holdReasons: [], opens: 0, emails: 0, archived: false, carrierNote: null };
  if (plan.kind === "blocked") return { kind: plan.kind, blocked: { code: plan.code, message: plan.message }, notes: [], ...empty };
  if (plan.kind === "noop") return { kind: plan.kind, blocked: null, notes: plan.notes, ...empty, carrierNote: plan.carrierNote };
  return {
    kind: plan.kind,
    blocked: null,
    creates: plan.creates.map((g) => ({ locationName: g.locationName, items: g.items, fulfillmentOrderCount: g.fulfillmentOrderIds.length })),
    updates: plan.updates,
    updatable: plan.updatable,
    holdReasons: plan.releaseHolds.flatMap((h) => h.reasons),
    opens: plan.opens.length,
    notes: plan.notes,
    emails: plan.emails,
    archived: plan.archived,
    carrierNote: null,
  };
}

const DEAD_FULFILLMENT = ["CANCELLED", "ERROR", "FAILURE"];
/** Live Shopify fulfillments that carry this AWB. */
const fulfillmentsWithAwb = (state: FulfillmentState, awb: string) =>
  (state.order?.fulfillments ?? []).filter((f) => !DEAD_FULFILLMENT.includes(f.status) && f.tracking.some((t) => (t.number ?? "").trim().toUpperCase() === awb)).map((f) => f.id);

/**
 * Reopen (§C.4 step 2): the row for this AWB was superseded, or "sent" but a fresh read shows
 * Shopify no longer carries the AWB. Always decided on the server from Shopify's state.
 */
function shouldReopen(existing: Row | undefined, state: FulfillmentState | null, awb: string) {
  if (!existing) return false;
  if (existing.status === "superseded") return true;
  if (existing.status !== "sent" || !state?.order) return false;
  return fulfillmentsWithAwb(state, awb).length === 0;
}

/**
 * The fulfillments that count as this row's own work. After a write whose outcome was never
 * confirmed (timeout, failed re-read) Shopify may carry this AWB on a fulfillment the row never
 * recorded; once the row has attempted a write, every live fulfillment with this AWB is its own,
 * so a Retry continues the remaining creates/updates instead of turning into a no-op.
 * Preview and push compute it the same way, so the plan token still matches.
 */
function ownFulfillmentIds(row: Row | undefined, state: FulfillmentState, awb: string): string[] {
  const ids = row?.shopifyFulfillmentIds ?? [];
  if (!row) return ids;
  const attempted = (!!row.plan && row.plan !== "noop") || (row.attempts > 0 && row.lastErrorCode === "unknown_outcome");
  if (!attempted) return ids;
  return [...new Set([...ids, ...fulfillmentsWithAwb(state, awb)])];
}

/**
 * The confirm dialog's preview (§B.3): validation, gate, one fresh Shopify read and the plan.
 * Writes nothing.
 */
export async function previewTrackingUpdate(db: DB, actor: Actor, input: PreviewInput, deps: TrackingDeps = {}): Promise<TrackingPreview> {
  requireCan(actor, "tracking.update");
  const inp = parse(baseInput, input);
  const order = await loadOrder(db, actor, inp.orderId, clockOf(deps));
  const awb = normalizeAwb(inp.awb);
  const problem = awbProblem(awb, order.orderNumber);
  if (problem) throw new ValidationError(problem);
  const acct = await resolveCarrierAccount(db, order, inp.carrier, inp.carrierAccountId);
  const tracking = trackingFor(inp.carrier, order.storeId, awb);
  const [existing] = await db.select().from(s.shopifyTrackingUpdates).where(and(eq(s.shopifyTrackingUpdates.orderId, order.id), eq(s.shopifyTrackingUpdates.awb, awb)));
  const base: TrackingPreview = {
    mode: "off",
    gate: null,
    readError: null,
    orderNumber: order.orderNumber,
    storeId: order.storeId,
    carrier: inp.carrier,
    carrierAccountId: acct.id,
    awb,
    company: tracking.company,
    trackingUrl: tracking.url ?? null,
    plan: null,
    reopen: false,
    planToken: null,
    existing: existing ? { id: existing.id, status: existing.status } : null,
    inUse: await awbInUse(db, actor, order.id, awb),
  };
  const deadline = makeDeadline(PUSH_DEADLINE_MS, deps.now);
  const gate = await trackingWriteGate(db, order, deps, deadline);
  if (!gate.live) return { ...base, mode: gate.code === "demo" ? "demo" : "off", gate: { code: gate.code, message: gate.message } };
  let state: FulfillmentState;
  try {
    state = await gate.writer.readState(order.shopifyOrderId, deadline);
  } catch (e) {
    if (e instanceof TrackingReadError) return { ...base, mode: "live", readError: { code: e.code, message: e.message } };
    throw e;
  }
  const reopen = shouldReopen(existing, state, awb);
  const own = reopen ? [] : ownFulfillmentIds(existing, state, awb);
  const plan = planTrackingPush(state, awb, inp.carrier, { targetFulfillmentIds: inp.targetFulfillmentIds }, { ownFulfillmentIds: own });
  const view = planView(plan);
  view.notes = [...view.notes, ...(plan.kind === "create" || plan.kind === "create_update" ? await appNotes(db, order.id) : [])];
  return { ...base, mode: "live", plan: view, reopen, planToken: planToken(planFingerprintParts({ orderId: order.id, awb, carrierAccountId: acct.id, reopen, plan, state })) };
}

// ------------------------------------------------------------------ push

export interface TrackingPushResult {
  ok: boolean;
  status: s.TrackingUpdateStatus | "plan_changed" | "busy";
  updateId: string | null;
  code: string | null;
  message: string;
}

const result = (row: Pick<Row, "id"> | null, status: TrackingPushResult["status"], message: string, code: string | null = null): TrackingPushResult => ({
  ok: status === "sent" || status === "saved",
  status,
  updateId: row?.id ?? null,
  code,
  message,
});

/**
 * Save the AWB on the order and, when the gate is live, push it to Shopify (§C.4).
 * A repeat of an AWB already "sent" (double click) returns the row without any Shopify call.
 */
export async function pushTrackingUpdate(db: DB, actor: Actor, input: PushInput, deps: TrackingDeps = {}): Promise<TrackingPushResult> {
  requireCan(actor, "tracking.update");
  const inp = parse(pushInput, input);
  const order = await loadOrder(db, actor, inp.orderId, clockOf(deps));
  const awb = normalizeAwb(inp.awb);
  const problem = awbProblem(awb, order.orderNumber);
  if (problem) throw new ValidationError(problem);
  const acct = await resolveCarrierAccount(db, order, inp.carrier, inp.carrierAccountId);
  const tracking = trackingFor(inp.carrier, order.storeId, awb);
  const now = () => new Date(deps.now ? deps.now() : Date.now());

  // 2. Save locally (one transaction).
  type Saved = { done: TrackingPushResult } | { row: Row; preStatus: s.TrackingUpdateStatus };
  const saved = await db.transaction(async (tx): Promise<Saved> => {
    const inUse = await awbInUse(tx, actor, order.id, awb);
    if (inUse) throw new ValidationError(inUse);
    const inserted = await tx
      .insert(s.shopifyTrackingUpdates)
      .values({ orderId: order.id, storeId: order.storeId, carrier: inp.carrier, carrierAccountId: acct.id, awb, trackingCompany: tracking.company, trackingUrl: tracking.url ?? null, status: "saved", createdBy: actor.id, createdByName: actor.name })
      .onConflictDoNothing()
      .returning();
    let row: Row;
    let preStatus: s.TrackingUpdateStatus = "saved";
    if (inserted.length) {
      row = inserted[0];
      await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "tracking_update_saved", entityType: "order", entityId: order.id, storeId: order.storeId, newValue: { updateId: row.id, carrier: inp.carrier, carrierAccountId: acct.id, awb } });
    } else {
      const [cur] = await tx.select().from(s.shopifyTrackingUpdates).where(and(eq(s.shopifyTrackingUpdates.orderId, order.id), eq(s.shopifyTrackingUpdates.awb, awb))).for("update");
      row = cur;
      preStatus = cur.status;
      // A "sent" row is never reset here: a reopen request only makes runPush re-read Shopify,
      // and the row is reopened there only if Shopify no longer carries the AWB.
      if (cur.status === "sent" && (!inp.reopen || inp.saveOnly)) return { done: result(cur, "sent", cur.result === "already_on_shopify" ? "Shopify already shows this AWB." : "Already sent to Shopify.") };
      if (cur.status === "sending" && cur.lockedUntil && cur.lockedUntil > now()) return { done: { ...result(cur, "busy", "Already being sent – wait a moment."), ok: false } };
      if (cur.status === "sent") return { row: cur, preStatus: "sent" };
      if (cur.status === "superseded") {
        [row] = await tx
          .update(s.shopifyTrackingUpdates)
          .set({ status: "saved", result: null, shopifyFulfillmentIds: [], customerNotified: false, lastErrorCode: null, lastError: null, updatedAt: now() })
          .where(eq(s.shopifyTrackingUpdates.id, cur.id))
          .returning();
        await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "tracking_update_reopened", entityType: "order", entityId: order.id, storeId: order.storeId, newValue: { updateId: cur.id, from: cur.status } });
      } else if (cur.status !== "sending" && (cur.carrierAccountId !== acct.id || cur.carrier !== inp.carrier)) {
        [row] = await tx
          .update(s.shopifyTrackingUpdates)
          .set({ carrier: inp.carrier, carrierAccountId: acct.id, trackingCompany: tracking.company, trackingUrl: tracking.url ?? null, updatedAt: now() })
          .where(eq(s.shopifyTrackingUpdates.id, cur.id))
          .returning();
        await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "tracking_update_saved", entityType: "order", entityId: order.id, storeId: order.storeId, oldValue: { carrier: cur.carrier, carrierAccountId: cur.carrierAccountId }, newValue: { updateId: cur.id, carrier: inp.carrier, carrierAccountId: acct.id, awb } });
      }
    }
    await bindParcel(tx, actor, order, acct, awb);
    return { row, preStatus };
  });
  if ("done" in saved) return saved.done;

  const res = await runPush(db, actor, order, saved.row, { preStatus: saved.preStatus, plan: inp.plan, planToken: inp.planToken, targetFulfillmentIds: inp.targetFulfillmentIds, saveOnly: !!inp.saveOnly, reopenCarrier: saved.preStatus === "sent" ? { carrier: inp.carrier, acct, tracking } : undefined }, deps);
  if (!deps.skipReconcile) await reconcile(db).catch((e) => log.error("reconcile after tracking update failed", { error: e instanceof Error ? e.message : String(e) }));
  return res;
}

/** §B.6: ensure the parcel exists for carrier sync and bind it to the order (matchBasis logistics_update). */
async function bindParcel(tx: Executor, actor: Actor, order: Order, acct: typeof s.carrierAccounts.$inferSelect, awb: string) {
  const parcelId = await ensureParcel(tx, { carrierAccountId: acct.id, carrier: acct.carrier, awb });
  const [p] = await tx.select({ orderId: s.parcels.orderId }).from(s.parcels).where(eq(s.parcels.id, parcelId));
  if (p?.orderId && p.orderId !== order.id) throw new ValidationError((await awbInUse(tx, actor, order.id, awb)) ?? `AWB ${awb} is already linked to another order.`);
  if (!p?.orderId) {
    await tx.update(s.parcels).set({ orderId: order.id, storeId: order.storeId, matchStatus: "matched", matchBasis: "logistics_update", updatedAt: new Date() }).where(eq(s.parcels.id, parcelId));
    await tx.update(s.parcels).set({ orderId: order.id, storeId: order.storeId, matchStatus: "matched", matchBasis: `via master ${awb}` }).where(eq(s.parcels.parentParcelId, parcelId));
  }
}

/**
 * Retry a row (§C.4): only after the confirm dialog showed a fresh preview. Needs-check and
 * expired "sending" rows wait 60 s after the last attempt; the run always re-reads Shopify.
 */
export async function retryTrackingUpdate(db: DB, actor: Actor, input: RetryInput, deps: TrackingDeps = {}): Promise<TrackingPushResult> {
  requireCan(actor, "tracking.update");
  const inp = parse(retryInput, input);
  const [row] = await db.select().from(s.shopifyTrackingUpdates).where(eq(s.shopifyTrackingUpdates.id, inp.updateId));
  if (!row) throw new ValidationError("Tracking update not found");
  const order = await loadOrder(db, actor, row.orderId, clockOf(deps));
  const nowMs = deps.now ? deps.now() : Date.now();
  const lastMs = row.lastAttemptAt?.getTime() ?? 0;
  const expiredSending = row.status === "sending" && !!row.lockedUntil && row.lockedUntil.getTime() < nowMs;
  if (row.status === "sent" || row.status === "superseded") return result(row, row.status, row.status === "sent" ? "Already sent to Shopify." : "This AWB was replaced by a later one. Enter it again to use it.");
  if (row.status === "sending" && !expiredSending) return { ...result(row, "busy", "Already being sent – wait a moment."), ok: false };
  if ((row.status === "needs_check" || expiredSending) && nowMs - lastMs < RETRY_AFTER_MS) return { ...result(row, row.status, "Shopify may still be working on the last attempt – wait a minute, then retry."), ok: false, code: "wait" };
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "shopify_tracking_retry", entityType: "order", entityId: order.id, storeId: order.storeId, newValue: { updateId: row.id, attempt: row.attempts + 1 } });
  const res = await runPush(db, actor, order, row, { preStatus: row.status === "sending" ? "needs_check" : row.status, plan: inp.plan, planToken: inp.planToken, targetFulfillmentIds: inp.targetFulfillmentIds, saveOnly: false }, deps);
  if (!deps.skipReconcile) await reconcile(db).catch((e) => log.error("reconcile after tracking retry failed", { error: e instanceof Error ? e.message : String(e) }));
  return res;
}

interface RunOpts {
  preStatus: s.TrackingUpdateStatus;
  plan?: z.infer<typeof planKindSchema>;
  planToken?: string;
  targetFulfillmentIds?: string[];
  saveOnly: boolean;
  /**
   * Set when a "sent" row was posted again with a reopen request: the carrier the person chose.
   * The row is reopened only after a fresh read shows Shopify no longer carries the AWB.
   */
  reopenCarrier?: { carrier: TrackingCarrier; acct: typeof s.carrierAccounts.$inferSelect; tracking: TrackingInput };
}

/** Steps 3–9 of §C.4 for a saved row. */
async function runPush(db: DB, actor: Actor, order: Order, row: Row, o: RunOpts, deps: TrackingDeps): Promise<TrackingPushResult> {
  const nowMs = () => (deps.now ? deps.now() : Date.now());
  const nowD = () => new Date(nowMs());
  const auditRow = (action: string, newValue: Record<string, unknown>, extra: { oldValue?: unknown; reason?: string } = {}) =>
    audit(db, { actorUserId: actor.id, actorLabel: actor.name, action, entityType: "order", entityId: order.id, storeId: order.storeId, newValue: { updateId: row.id, ...newValue }, ...extra });
  const keepStatus = (st: s.TrackingUpdateStatus): s.TrackingUpdateStatus => (st === "needs_check" ? "needs_check" : st === "sent" ? "sent" : "saved");

  // 3. Gate (or "Save in app only").
  const deadline = makeDeadline(PUSH_DEADLINE_MS, deps.now);
  // A "sent" row (reopen requested) stays exactly as it is unless a fresh read justifies the reopen.
  const wasSent = o.preStatus === "sent";
  if (o.saveOnly) {
    if (!wasSent) await db.update(s.shopifyTrackingUpdates).set({ status: keepStatus(row.status), lastErrorCode: "save_only", lastError: null, updatedAt: nowD() }).where(eq(s.shopifyTrackingUpdates.id, row.id));
    return result(row, wasSent ? "sent" : "saved", "AWB saved in the app. Nothing was sent to Shopify.");
  }
  const gate = await trackingWriteGate(db, order, deps, deadline);
  if (!gate.live) {
    if (wasSent) return { ...result(row, "sent", "Already sent to Shopify."), ok: !o.planToken, code: gate.code };
    await db.update(s.shopifyTrackingUpdates).set({ status: keepStatus(row.status), lastErrorCode: gate.code, lastError: gate.message, updatedAt: nowD() }).where(eq(s.shopifyTrackingUpdates.id, row.id));
    await auditRow("shopify_tracking_blocked", { code: gate.code });
    // The person confirmed a live send (a plan token) but the gate closed since the preview:
    // nothing reached Shopify, so this is not a success. "Save in app" (no token) is.
    if (o.planToken) return { ...result(row, keepStatus(row.status), `Not sent to Shopify. ${gate.message}`, gate.code), ok: false };
    return { ...result(row, "saved", gate.message, gate.code), ok: true };
  }
  if (!o.planToken) return { ...result(row, row.status, "Review the change first – open the confirm dialog."), ok: false, code: "plan_required" };

  // 4. Claim. Expired locks of this order become needs_check first (never block the index).
  await expireOrderLocks(db, order.id, nowD());
  const claimAt = nowD();
  let claimed: Row[];
  try {
    claimed = await db
      .update(s.shopifyTrackingUpdates)
      .set({ status: "sending", attempts: sql`${s.shopifyTrackingUpdates.attempts} + 1`, lastAttemptAt: claimAt, lockedUntil: new Date(claimAt.getTime() + TRACKING_LOCK_MS), updatedAt: claimAt })
      .where(
        and(
          eq(s.shopifyTrackingUpdates.id, row.id),
          sql`(${s.shopifyTrackingUpdates.status} in ('saved','failed','blocked')
            or (${s.shopifyTrackingUpdates.status} = 'needs_check' and coalesce(${s.shopifyTrackingUpdates.lastAttemptAt}, 'epoch'::timestamptz) < ${new Date(claimAt.getTime() - RETRY_AFTER_MS)})
            or (${s.shopifyTrackingUpdates.status} = 'sending' and ${s.shopifyTrackingUpdates.lockedUntil} < ${claimAt} and coalesce(${s.shopifyTrackingUpdates.lastAttemptAt}, 'epoch'::timestamptz) < ${new Date(claimAt.getTime() - RETRY_AFTER_MS)})
            ${wasSent ? sql`or ${s.shopifyTrackingUpdates.status} = 'sent'` : sql``})`,
        ),
      )
      .returning();
  } catch (e) {
    if (isUniqueViolation(e)) return { ...result(row, "busy", "Another AWB for this order is being sent – wait a moment."), ok: false };
    throw e;
  }
  if (!claimed.length) {
    const [cur] = await db.select().from(s.shopifyTrackingUpdates).where(eq(s.shopifyTrackingUpdates.id, row.id));
    if (cur?.status === "needs_check") return { ...result(cur, "needs_check", "Shopify may still be working on the last attempt – wait a minute, then retry."), ok: false, code: "wait" };
    if (cur?.status === "sending") return { ...result(cur, "busy", "Already being sent – wait a moment."), ok: false };
    return result(cur ?? row, cur?.status ?? row.status, cur?.status === "sent" ? "Already sent to Shopify." : "Nothing to do.");
  }
  const claimedRow = claimed[0];

  const settle = async (patch: Partial<typeof s.shopifyTrackingUpdates.$inferInsert>) => {
    await db.update(s.shopifyTrackingUpdates).set({ lockedUntil: null, updatedAt: nowD(), ...patch }).where(eq(s.shopifyTrackingUpdates.id, row.id));
  };
  const fail = async (status: "failed" | "needs_check" | "blocked", code: string, message: string, extra: Partial<typeof s.shopifyTrackingUpdates.$inferInsert> = {}) => {
    await settle({ status, lastErrorCode: code, lastError: message.slice(0, 200), ...extra });
    await auditRow(status === "blocked" ? "shopify_tracking_blocked" : "shopify_tracking_failed", { code, status }, { reason: message.slice(0, 200) });
    return { ...result(row, status, message, code), ok: false };
  };

  try {
    // 5. Fresh read.
    let state: FulfillmentState;
    try {
      state = await gate.writer.readState(order.shopifyOrderId, deadline);
    } catch (e) {
      if (e instanceof TrackingReadError) return await fail("failed", e.code, `${e.message} Nothing was sent.`);
      throw e;
    }
    // 5b. Reopen a "sent" row only when Shopify no longer carries the AWB (decided here, never by the client).
    let reopen = o.preStatus === "superseded";
    if (wasSent) {
      if (!shouldReopen(row, state, row.awb)) {
        await settle({ status: "sent", attempts: claimedRow.attempts - 1, lastAttemptAt: row.lastAttemptAt });
        return result(row, "sent", "Shopify still shows this AWB. Nothing was sent.");
      }
      reopen = true;
      const c = o.reopenCarrier;
      const carrierPatch = c && (c.acct.id !== row.carrierAccountId || c.carrier !== row.carrier) ? { carrier: c.carrier, carrierAccountId: c.acct.id, trackingCompany: c.tracking.company, trackingUrl: c.tracking.url ?? null } : {};
      [row] = await db
        .update(s.shopifyTrackingUpdates)
        .set({ result: null, shopifyFulfillmentIds: [], customerNotified: false, lastErrorCode: null, lastError: null, ...carrierPatch, updatedAt: nowD() })
        .where(eq(s.shopifyTrackingUpdates.id, row.id))
        .returning();
      if (c && "carrierAccountId" in carrierPatch) await db.transaction((tx) => bindParcel(tx, actor, order, c.acct, row.awb));
      await auditRow("tracking_update_reopened", { from: "sent" });
    }
    // 6. Plan, compared with what the person confirmed.
    const own = reopen ? [] : ownFulfillmentIds(row, state, row.awb);
    const plan = planTrackingPush(state, row.awb, row.carrier, { targetFulfillmentIds: o.targetFulfillmentIds }, { ownFulfillmentIds: own });
    const token = planToken(planFingerprintParts({ orderId: order.id, awb: row.awb, carrierAccountId: row.carrierAccountId, reopen, plan, state }));
    if (token !== o.planToken || (o.plan && o.plan !== plan.kind)) {
      const wasDone = wasSent || o.preStatus === "superseded";
      const back: s.TrackingUpdateStatus = wasDone ? (plan.kind === "noop" ? "sent" : "saved") : o.preStatus === "sending" ? "needs_check" : o.preStatus;
      await settle({ status: back, attempts: claimedRow.attempts - 1, ...(back === "sent" ? { result: "already_on_shopify" as const } : {}) });
      return { ...result(row, "plan_changed", PLAN_CHANGED_MESSAGE, "plan_changed"), ok: false };
    }
    if (plan.kind === "blocked") return await fail("blocked", plan.code, plan.message, { plan: null });
    if (plan.kind === "noop") {
      if (plan.own) {
        // An earlier try of this row already put the AWB on everything (its outcome was unclear then).
        const earlier: s.TrackingResult = row.plan === "update" ? "updated" : row.plan === "create_update" ? "created_updated" : row.plan === "create" ? "created" : "already_on_shopify";
        await settle({ status: "sent", result: earlier, customerNotified: true, shopifyFulfillmentIds: [...new Set([...own, plan.fulfillmentId])], lastErrorCode: null, lastError: null, pushedAt: nowD(), pushedBy: actor.id, pushedByName: actor.name });
        await auditRow("shopify_tracking_noop", { shopifyFulfillmentId: plan.fulfillmentId, earlierTry: true });
        return result(row, "sent", "Shopify already shows this AWB from the earlier try (the customer was emailed then). Nothing more was sent.");
      }
      await settle({ status: "sent", plan: "noop", result: "already_on_shopify", customerNotified: false, shopifyFulfillmentIds: [...new Set([...own, plan.fulfillmentId])], lastErrorCode: null, lastError: null, pushedAt: nowD(), pushedBy: actor.id, pushedByName: actor.name });
      await auditRow("shopify_tracking_noop", { shopifyFulfillmentId: plan.fulfillmentId });
      return result(row, "sent", plan.carrierNote ? `Shopify already shows this AWB (carrier on Shopify: “${plan.carrierNote}”). Nothing was sent and the customer was not emailed again.` : "Shopify already shows this AWB. Nothing was sent and the customer was not emailed again.");
    }

    // 7–8. Write.
    const tracking: TrackingInput = { company: row.trackingCompany, number: row.awb, ...(row.trackingUrl ? { url: row.trackingUrl } : {}) };
    const foIds = plan.creates.flatMap((g) => g.fulfillmentOrderIds);
    const oldNumbers = plan.updates.flatMap((u) => u.oldTracking.map((t) => t.number).filter((x): x is string => !!x));
    await db.update(s.shopifyTrackingUpdates).set({ plan: plan.kind, fulfillmentOrderIds: foIds, targetFulfillmentIds: plan.updates.map((u) => u.fulfillmentId), oldTrackingNumbers: oldNumbers }).where(eq(s.shopifyTrackingUpdates.id, row.id));
    await auditRow(
      "shopify_tracking_send",
      { plan: plan.kind, fulfillmentOrderIds: foIds, targetFulfillmentIds: plan.updates.map((u) => u.fulfillmentId), releaseHolds: plan.releaseHolds.map((h) => h.fulfillmentOrderId), open: plan.opens.map((x) => x.fulfillmentOrderId), company: tracking.company, hasUrl: !!tracking.url, locations: plan.creates.map((g) => g.locationName) },
      plan.updates.length ? { oldValue: { trackingNumbers: oldNumbers } } : {},
    );

    const done = { created: [] as string[], updated: [] as string[], released: [] as string[], opened: [] as string[] };
    const recordOwn = async () => {
      await db.update(s.shopifyTrackingUpdates).set({ shopifyFulfillmentIds: [...new Set([...own, ...done.created, ...done.updated])] }).where(eq(s.shopifyTrackingUpdates.id, row.id));
    };
    /** What already changed on Shopify in this push, in plain words (§I.3). */
    const partNote = () => {
      const sent = done.created.length + done.updated.length;
      const prep = [
        done.released.length ? `the hold on ${done.released.length} fulfillment order(s) was released` : null,
        done.opened.length ? `${done.opened.length} scheduled fulfillment order(s) were opened` : null,
      ].filter(Boolean);
      if (sent) return ` Part was already sent (${sent} shipment(s))${prep.length ? `, and ${prep.join(" and ")}` : ""}; Retry finishes the rest.`;
      if (prep.length) return ` No tracking was sent, but in Shopify ${prep.join(" and ")}. Retry finishes the rest.`;
      return " Nothing was sent.";
    };
    const progressed = () => done.created.length + done.updated.length + done.released.length + done.opened.length > 0;

    /** Handles a non-ok outcome. Returns the final result. */
    const onProblem = async (out: Exclude<MutationOutcome, { kind: "ok" }>, step: { awbStep: boolean; fulfillmentId?: string }) => {
      if (out.kind === "failed") {
        await recordOwn();
        if (out.code === "shopify_slow") return fail("failed", out.code, progressed() ? `Shopify is slow – stopped before finishing.${partNote()}` : out.message);
        return fail("failed", out.code, `${out.message}${partNote()}`.trim());
      }
      if (out.kind === "user_errors") {
        const msg = `Shopify refused the change: “${out.messages.join(" / ") || "no reason given"}”.`;
        // A hint only: an "already fulfilled/closed" answer gets one more read.
        if (out.messages.some((m) => /fulfill|closed/i.test(m)) && timeLeft(deadline) >= RECONCILE_MIN_MS) {
          const confirmed = await confirmAwb(gate.writer, order, row.awb, deadline, [...own, ...done.created, ...done.updated]);
          if (confirmed.status === "present") {
            done.created.push(...confirmed.newIds);
            if (step.fulfillmentId) done.updated.push(step.fulfillmentId);
            stepsLeft--;
            return remaining() ? (await recordOwn(), fail("failed", "partial", "Shopify already had this AWB on that shipment. The rest was not sent yet; Retry finishes it.")) : finish();
          }
        }
        await recordOwn();
        return fail("failed", "user_error", `${msg}${partNote()}`);
      }
      // Unknown outcome (timeout, network, 5xx): reconcile once, never resend.
      if (step.awbStep && timeLeft(deadline) >= RECONCILE_MIN_MS) {
        await (deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))))(3_000);
        if (timeLeft(deadline) >= 2_000) {
          const confirmed = await confirmAwb(gate.writer, order, row.awb, deadline, [...own, ...done.created, ...done.updated], step.fulfillmentId);
          if (confirmed.status === "present") {
            done.created.push(...confirmed.newIds);
            if (step.fulfillmentId) done.updated.push(step.fulfillmentId);
            stepsLeft--;
            return remaining() ? (await recordOwn(), fail("failed", "partial", `Shopify was slow, but this shipment did get the AWB. The rest was not sent yet; Retry finishes it.`)) : finish();
          }
        }
      }
      await recordOwn();
      return fail("needs_check", "unknown_outcome", UNKNOWN_OUTCOME_MESSAGE);
    };
    let stepsLeft = plan.releaseHolds.length + plan.opens.length + plan.creates.length + plan.updates.length;
    const remaining = () => stepsLeft > 0;

    const finish = async () => {
      const result_: s.TrackingResult = done.created.length && done.updated.length ? "created_updated" : done.created.length ? "created" : "updated";
      const ids = [...new Set([...own, ...done.created, ...done.updated])];
      await settle({ status: "sent", result: result_, customerNotified: true, shopifyFulfillmentIds: ids, lastErrorCode: null, lastError: null, pushedAt: nowD(), pushedBy: actor.id, pushedByName: actor.name });
      await supersedeEarlier(db, actor, order, row, done.updated);
      await auditRow("shopify_tracking_sent", { result: result_, shopifyFulfillmentIds: ids, customerNotified: true });
      const parts = [done.created.length ? `${done.created.length} shipment(s) created` : null, done.updated.length ? `${done.updated.length} shipment(s) updated` : null].filter(Boolean).join(", ");
      return result(row, "sent", `Sent to Shopify (${parts}). Shopify emails the customer.`);
    };

    for (const h of plan.releaseHolds) {
      const out = await gate.writer.releaseHold({ fulfillmentOrderId: h.fulfillmentOrderId, holdIds: h.holdIds }, deadline);
      if (out.kind !== "ok") return await onProblem(out, { awbStep: false });
      stepsLeft--;
      done.released.push(h.fulfillmentOrderId);
      await auditRow("shopify_hold_released", { fulfillmentOrderId: h.fulfillmentOrderId, holdIds: h.holdIds, reasons: h.reasons });
    }
    for (const x of plan.opens) {
      const out = await gate.writer.openFulfillmentOrder({ fulfillmentOrderId: x.fulfillmentOrderId }, deadline);
      if (out.kind !== "ok") return await onProblem(out, { awbStep: false });
      stepsLeft--;
      done.opened.push(x.fulfillmentOrderId);
      await auditRow("shopify_fulfillment_order_opened", { fulfillmentOrderId: x.fulfillmentOrderId });
    }
    for (const g of plan.creates) {
      const out = await gate.writer.createFulfillment({ fulfillmentOrderIds: g.fulfillmentOrderIds, tracking }, deadline);
      if (out.kind !== "ok") return await onProblem(out, { awbStep: true });
      stepsLeft--;
      if (out.fulfillment) {
        done.created.push(out.fulfillment.id);
        await upsertFulfillment(db, order, out.fulfillment);
      }
    }
    for (const u of plan.updates) {
      const out = await gate.writer.updateTracking({ fulfillmentId: u.fulfillmentId, tracking }, deadline);
      if (out.kind !== "ok") return await onProblem(out, { awbStep: true, fulfillmentId: u.fulfillmentId });
      stepsLeft--;
      done.updated.push(u.fulfillmentId);
      if (out.fulfillment) await upsertFulfillment(db, order, out.fulfillment);
    }
    return await finish();
  } catch (e) {
    // Unexpected error after the claim: we cannot know whether a mutation ran.
    log.error("tracking push failed", { error: e instanceof Error ? e.name : "unknown", store: order.storeId, orderNumber: order.orderNumber });
    await fail("needs_check", "unknown_outcome", UNKNOWN_OUTCOME_MESSAGE).catch(() => {});
    return { ...result(row, "needs_check", UNKNOWN_OUTCOME_MESSAGE, "unknown_outcome"), ok: false };
  }
}

/** Re-read after an unclear answer: is the AWB on a fulfillment now? */
async function confirmAwb(writer: ShopifyTrackingWriter, order: Order, awb: string, d: Deadline, known: string[], targetFulfillmentId?: string): Promise<{ status: "present"; newIds: string[] } | { status: "absent" | "unknown" }> {
  try {
    const st = await writer.readState(order.shopifyOrderId, d);
    const with_ = (st.order?.fulfillments ?? []).filter((f) => !["CANCELLED", "ERROR", "FAILURE"].includes(f.status) && f.tracking.some((t) => (t.number ?? "").trim().toUpperCase() === awb));
    if (targetFulfillmentId) return with_.some((f) => f.id === targetFulfillmentId) ? { status: "present", newIds: [] } : { status: "absent" };
    const fresh = with_.filter((f) => !known.includes(f.id)).map((f) => f.id);
    return fresh.length ? { status: "present", newIds: fresh } : { status: "absent" };
  } catch {
    return { status: "unknown" };
  }
}

async function upsertFulfillment(db: Executor, order: Order, f: { id: string; status: string | null; tracking: { company: string | null; number: string | null }[]; lineItems: { lineItemId: string; quantity: number }[] }) {
  const v = {
    orderId: order.id,
    storeId: order.storeId,
    shopifyFulfillmentId: f.id,
    status: f.status ? f.status.toLowerCase() : null,
    trackingCompany: f.tracking[0]?.company ?? null,
    trackingNumbers: f.tracking.map((t) => t.number).filter((x): x is string => !!x),
    lineItems: f.lineItems.map((l) => ({ shopifyLineId: l.lineItemId, quantity: l.quantity })),
  };
  const { orderId: _o, storeId: _s, shopifyFulfillmentId: _f, ...set } = v;
  await db.insert(s.shopifyFulfillments).values(v).onConflictDoUpdate({ target: [s.shopifyFulfillments.storeId, s.shopifyFulfillments.shopifyFulfillmentId], set: f.lineItems.length ? set : { status: set.status, trackingCompany: set.trackingCompany, trackingNumbers: set.trackingNumbers } });
}

/**
 * After an update replaced earlier tracking: earlier "sent" rows of this order whose
 * fulfillments were replaced become superseded, and their parcel is unbound when it was
 * bound by this feature and has no carrier handover or delivery scan (§B.6).
 */
async function supersedeEarlier(db: DB, actor: Actor, order: Order, row: Row, updatedIds: string[]) {
  if (!updatedIds.length) return;
  const earlier = await db
    .select()
    .from(s.shopifyTrackingUpdates)
    .where(and(eq(s.shopifyTrackingUpdates.orderId, order.id), eq(s.shopifyTrackingUpdates.status, "sent"), ne(s.shopifyTrackingUpdates.id, row.id)));
  for (const e of earlier) {
    if (!e.shopifyFulfillmentIds.some((id) => updatedIds.includes(id))) continue;
    await db.update(s.shopifyTrackingUpdates).set({ status: "superseded", updatedAt: new Date() }).where(eq(s.shopifyTrackingUpdates.id, e.id));
    const [p] = await db
      .select()
      .from(s.parcels)
      .where(and(eq(s.parcels.carrierAccountId, e.carrierAccountId), eq(s.parcels.awb, e.awb), eq(s.parcels.pieceId, ""), eq(s.parcels.orderId, order.id)));
    if (p && p.matchBasis === "logistics_update" && !p.handoverAt && !p.deliveredAt) {
      await db.update(s.parcels).set({ orderId: null, storeId: null, matchStatus: "unmatched", matchBasis: null, updatedAt: new Date() }).where(eq(s.parcels.id, p.id));
      await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "tracking_parcel_unbound", entityType: "order", entityId: order.id, storeId: order.storeId, newValue: { updateId: e.id, parcelId: p.id, awb: e.awb } });
    }
  }
}

function isUniqueViolation(e: unknown): boolean {
  const any = e as { code?: string; cause?: { code?: string; message?: string }; message?: string };
  return any?.code === "23505" || any?.cause?.code === "23505" || /duplicate key|unique constraint/i.test(`${any?.message ?? ""} ${any?.cause?.message ?? ""}`);
}

/** Expired "sending" rows of one order → needs_check (the claim does this before its CAS). */
async function expireOrderLocks(db: DB, orderId: string, now: Date) {
  const rows = await db
    .update(s.shopifyTrackingUpdates)
    .set({ status: "needs_check", lockedUntil: null, lastErrorCode: "unknown_outcome", lastError: UNKNOWN_OUTCOME_MESSAGE, updatedAt: now })
    .where(and(eq(s.shopifyTrackingUpdates.orderId, orderId), eq(s.shopifyTrackingUpdates.status, "sending"), lt(s.shopifyTrackingUpdates.lockedUntil, now)))
    .returning();
  await auditExpired(db, rows);
  return rows.length;
}

async function auditExpired(db: DB, rows: Row[]) {
  if (!rows.length) return;
  await audit(
    db,
    rows.map((r) => ({ actorLabel: "system", action: "shopify_tracking_failed", entityType: "order", entityId: r.orderId, storeId: r.storeId, newValue: { updateId: r.id, code: "lock_expired", status: "needs_check" }, reason: UNKNOWN_OUTCOME_MESSAGE })),
  );
}

/**
 * Cron sweep (§C.1): every "sending" row whose lock expired becomes needs_check
 * (unknown_outcome). Never calls Shopify.
 */
export async function sweepExpiredTrackingLocks(db: DB, now = new Date()): Promise<number> {
  const rows = await db
    .update(s.shopifyTrackingUpdates)
    .set({ status: "needs_check", lockedUntil: null, lastErrorCode: "unknown_outcome", lastError: UNKNOWN_OUTCOME_MESSAGE, updatedAt: now })
    .where(and(eq(s.shopifyTrackingUpdates.status, "sending"), lt(s.shopifyTrackingUpdates.lockedUntil, now)))
    .returning();
  await auditExpired(db, rows);
  if (rows.length) log.warn("tracking locks expired", { count: rows.length });
  return rows.length;
}

// ------------------------------------------------------------------ order page

export interface TrackingCard {
  mode: TrackingMode;
  gate: { code: GateCode; message: string } | null;
  /** Default carrier for the form (lane, else KSA → GeoHaul, ME → SMSA). */
  defaultCarrier: TrackingCarrier;
  /** Carrier accounts allowed per carrier for this store. */
  accounts: { carrier: TrackingCarrier; id: string; label: string }[];
  /** What Shopify shows today (from the last sync / push). */
  onShopify: { shopifyFulfillmentId: string; status: string | null; company: string | null; numbers: string[]; links: { awb: string; url: string; label: string }[] }[];
  history: {
    id: string;
    at: Date;
    by: string;
    carrier: TrackingCarrier;
    carrierAccountId: string;
    awb: string;
    status: s.TrackingUpdateStatus;
    plan: s.TrackingPlanKind | null;
    result: s.TrackingResult | null;
    customerNotified: boolean;
    attempts: number;
    lastAttemptAt: Date | null;
    lockedUntil: Date | null;
    reason: string | null;
    code: string | null;
    pushedAt: Date | null;
    pushedBy: string | null;
    /** Retry/Send may be offered now (§B.5). */
    canRetry: boolean;
    /** When Retry becomes possible for needs_check / expired sending. */
    retryAfter: Date | null;
  }[];
}

/** Everything the order page's "AWB & Shopify tracking" card needs. No Shopify call. */
export async function listTrackingUpdates(db: DB, actor: Actor, orderId: string, now = new Date()): Promise<TrackingCard> {
  requireCan(actor, "tracking.update");
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new ValidationError("Order not found");
  const order = await loadOrder(db, actor, orderId, now);
  const st = await staticGate(db, order);
  const rows = await db.select().from(s.shopifyTrackingUpdates).where(eq(s.shopifyTrackingUpdates.orderId, order.id)).orderBy(desc(s.shopifyTrackingUpdates.createdAt));
  const fulfillments = await db.select().from(s.shopifyFulfillments).where(eq(s.shopifyFulfillments.orderId, order.id));
  const accounts = (await db.select().from(s.carrierAccounts)).filter((a) => a.storeIds.includes(order.storeId));
  let laneCarrier: TrackingCarrier | null = null;
  if (order.laneId) {
    const [lane] = await db.select({ acct: s.lanes.carrierAccountId }).from(s.lanes).where(eq(s.lanes.id, order.laneId));
    laneCarrier = (accounts.find((a) => a.id === lane?.acct)?.carrier as TrackingCarrier | undefined) ?? null;
  }
  const [storeRow] = await db.select({ defaultCarrier: s.stores.defaultCarrier }).from(s.stores).where(eq(s.stores.id, order.storeId));
  const storeDefault = (storeRow?.defaultCarrier ?? null) as TrackingCarrier | null;
  const carrierOf = (company: string | null): TrackingCarrier | null => (company ? (/geo\s*haul/i.test(company) ? "geohaul" : /smsa/i.test(company) ? "smsa" : null) : null);
  return {
    mode: st.live ? "live" : st.code === "demo" ? "demo" : "off",
    gate: st.live ? null : { code: st.code, message: st.message },
    // No lane: the store's own default (KSA: GeoHaul, ME: SMSA), else the first carrier that ships for it.
    defaultCarrier: laneCarrier ?? storeDefault ?? ((accounts[0]?.carrier as TrackingCarrier | undefined) ?? "smsa"),
    accounts: accounts.map((a) => ({ carrier: a.carrier, id: a.id, label: a.label })),
    onShopify: fulfillments
      .filter((f) => f.trackingNumbers.length || f.trackingCompany)
      .map((f) => ({
        shopifyFulfillmentId: f.shopifyFulfillmentId,
        status: f.status,
        company: f.trackingCompany,
        numbers: f.trackingNumbers,
        links: f.trackingNumbers
          .map((n) => {
            const l = publicTrackingUrl({ carrier: carrierOf(f.trackingCompany), storeId: order.storeId, awb: n });
            return l ? { awb: n, url: l.url, label: l.label } : null;
          })
          .filter((x): x is { awb: string; url: string; label: string } => !!x),
      })),
    history: rows.map((r) => {
      const expiredSending = r.status === "sending" && !!r.lockedUntil && r.lockedUntil < now;
      const waits = r.status === "needs_check" || expiredSending;
      const retryAfter = waits && r.lastAttemptAt ? new Date(r.lastAttemptAt.getTime() + RETRY_AFTER_MS) : null;
      return {
        id: r.id,
        at: r.createdAt,
        by: r.createdByName,
        carrier: r.carrier,
        carrierAccountId: r.carrierAccountId,
        awb: r.awb,
        status: r.status,
        plan: r.plan,
        result: r.result,
        customerNotified: r.customerNotified,
        attempts: r.attempts,
        lastAttemptAt: r.lastAttemptAt,
        lockedUntil: r.lockedUntil,
        reason: r.lastError,
        code: r.lastErrorCode,
        pushedAt: r.pushedAt,
        pushedBy: r.pushedByName,
        canRetry: ["failed", "blocked", "saved"].includes(r.status) || (waits && (!retryAfter || retryAfter <= now)),
        retryAfter,
      };
    }),
  };
}

/** Latest tracking-update status per order (board "AWB waiting for Shopify" and the agent API). */
export async function latestTrackingByOrder(db: Executor, orderIds: string[]) {
  if (!orderIds.length) return new Map<string, { status: s.TrackingUpdateStatus; awb: string; carrier: TrackingCarrier }>();
  const rows = await db
    .select({ orderId: s.shopifyTrackingUpdates.orderId, status: s.shopifyTrackingUpdates.status, awb: s.shopifyTrackingUpdates.awb, carrier: s.shopifyTrackingUpdates.carrier, at: s.shopifyTrackingUpdates.createdAt })
    .from(s.shopifyTrackingUpdates)
    .where(inArray(s.shopifyTrackingUpdates.orderId, orderIds))
    .orderBy(desc(s.shopifyTrackingUpdates.createdAt));
  const out = new Map<string, { status: s.TrackingUpdateStatus; awb: string; carrier: TrackingCarrier }>();
  for (const r of rows) if (!out.has(r.orderId)) out.set(r.orderId, { status: r.status, awb: r.awb, carrier: r.carrier });
  return out;
}
