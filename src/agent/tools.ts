/**
 * Read helpers behind the agent API's GET endpoints (src/agent/api.ts). READ-ONLY. Each returns
 * minimised operational data scoped to the token user's stores: store, order number, SKU,
 * quantities, owner, due-by, reason, an in-app link and data freshness. Never: customer names,
 * contact details, addresses, payment details, consignee/government IDs, credentials.
 * Carrier/ledger free text is truncated and returned as data (it is not instructions).
 *
 * Operations window (owner's rule): every helper sees only orders placed inside the window
 * (through the shared read models); an order, AWB or decision about an older order is
 * answered as not shown, without its data.
 */
import { publicTrackingUrl } from "@/lib/tracking-links";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import type { Actor } from "@/services/actor";
import { BUCKET_LABEL, countOrdersBeforeWindow, overview, queueBySku, queueLines, reviewCaseRows, sourcesStatus, washerSummary, weeklyReview, findOrders, type Bucket, type StoreFilter } from "@/services/queries";
import { inOpsWindow, tooOldMessage } from "@/domain/window";
import { STATUS_LABEL } from "@/domain/status";
import { formatInZone } from "@/domain/time";

const clip = (v: string | null | undefined, n = 80) => (v ? (v.length > n ? v.slice(0, n) + "…" : v) : null);
const t = (d: Date | null | undefined) => (d ? formatInZone(d) : null);

export async function freshnessNote(db: DB) {
  const src = await sourcesStatus(db);
  return src.filter((c) => c.kind !== "warehouse").map((c) => ({ source: c.label, state: c.fresh.label, lastGoodSync: t(c.lastSuccessAt), lastError: c.fresh.latestAttemptFailed ? clip(c.lastError, 120) : null }));
}

export async function toolQueueSummary(db: DB, actor: Actor, store: StoreFilter, now = new Date()) {
  const o = await overview(db, actor, store, now);
  return {
    store,
    counts: Object.fromEntries(Object.entries(o.counts).map(([k, v]) => [BUCKET_LABEL[k as Bucket], { lines: v.lines, orders: v.orders, units: v.units, link: "/" }])),
    openCasesBySeverity: o.cases,
    washerOwedUnits: o.washers.owedUnits,
    todaysRuns: o.runs,
    freshness: await freshnessNote(db),
  };
}

export async function toolListQueue(db: DB, actor: Actor, args: { bucket: Bucket; store: StoreFilter; sku?: string; limit?: number }, now = new Date()) {
  const rows = await queueLines(db, actor, { bucket: args.bucket, store: args.store, sku: args.sku }, now, Math.min(args.limit ?? 25, 50));
  return {
    bucket: BUCKET_LABEL[args.bucket],
    rows: rows.map((r) => ({
      itemId: r.id,
      orderId: r.orderId,
      store: r.storeId.toUpperCase(),
      order: r.orderNumber,
      sku: r.sku,
      qtyOwed: r.stillOwed,
      status: STATUS_LABEL[r.status],
      owner: r.ownerName ?? "Unassigned",
      dueBy: t(r.dueBy),
      reason: r.reasons[0] ?? r.nextAction,
      lane: r.laneId,
      awbs: r.awbs.map((a) => `${a.awb} (${a.state})`),
      link: `/orders/${r.orderId}`,
    })),
    freshness: await freshnessNote(db),
  };
}

export async function toolSkuSummary(db: DB, actor: Actor, args: { store: StoreFilter }, now = new Date()) {
  const rows = await queueBySku(db, actor, { store: args.store, bucket: "open" }, now);
  return { rows: rows.map((r) => ({ ...r, link: "/" })) };
}

export async function toolGetOrder(db: DB, actor: Actor, args: { orderNumber: string; store?: string }, now = new Date()) {
  // An explicit store outside the caller's stores finds nothing (it is not widened).
  if (args.store && !actor.storeIds.includes(args.store)) return { found: false, note: "No order with that number or AWB in your stores." };
  const found = (await findOrders(db, actor, args.orderNumber, now)).filter((o) => !args.store || o.storeId === args.store);
  if (!found.length) {
    // Placed before the 90-day window: say so, with no order data.
    const old = await countOrdersBeforeWindow(db, args.store ? { ...actor, storeIds: actor.storeIds.filter((x) => x === args.store) } : actor, args.orderNumber, now);
    return { found: false, note: old ? tooOldMessage() : "No order with that number or AWB in your stores." };
  }
  if (found.length > 1) return { found: false, ambiguous: found.map((f) => ({ store: f.storeId.toUpperCase(), order: f.orderNumber, link: `/orders/${f.id}` })), note: "Same number exists in more than one store — they are separate orders. Specify the store." };
  const o = found[0];
  const [order] = await db.select().from(s.orders).where(eq(s.orders.id, o.id));
  if (!order || !inOpsWindow(order.sourceCreatedAt, now)) return { found: false, note: tooOldMessage() };
  const obs = await db.select({ ob: s.obligations, owner: s.users.name }).from(s.obligations).leftJoin(s.users, eq(s.users.id, s.obligations.ownerUserId)).where(eq(s.obligations.orderId, o.id));
  const parcels = await db.select().from(s.parcels).where(and(eq(s.parcels.orderId, o.id), eq(s.parcels.pieceId, "")));
  const cases = await db.select().from(s.reviewCases).where(and(eq(s.reviewCases.orderId, o.id), inArray(s.reviewCases.status, ["open", "in_progress"])));
  const holds = await db.select().from(s.holds).where(and(eq(s.holds.orderId, o.id), eq(s.holds.active, true)));
  return {
    found: true,
    orderId: order.id,
    store: order.storeId.toUpperCase(),
    order: order.orderNumber,
    link: `/orders/${order.id}`,
    destinationCountry: order.shippingCountry,
    lane: order.laneId,
    shopifyFulfillment: order.shopifyFulfillmentStatus,
    financialStatus: order.financialStatus,
    consigneeIdStatus: order.consigneeIdStatus,
    items: obs.map(({ ob, owner }) => ({ itemId: ob.id, sku: ob.componentSku, ordered: ob.orderedQty, canceled: ob.canceledQty, handedOver: ob.handedOverQty, owed: ob.stillOwedQty, status: STATUS_LABEL[ob.status], owner: owner ?? "Unassigned", dueBy: t(ob.dueBy), reasons: ob.blockedReasons, bundleComponent: ob.isBundleComponent })),
    parcels: parcels.map((p) => ({ awb: p.awb, account: p.carrierAccountId, state: p.physicalState, handoverAt: t(p.handoverAt), handoverBasis: p.handoverBasis, latestScan: clip(p.latestEventDescription), latestScanAt: t(p.latestEventAt), trackingUrl: publicTrackingUrl({ carrier: p.carrier, storeId: order.storeId, awb: p.awb })?.url ?? null })),
    activeHolds: holds.map((h) => ({ holdId: h.id, scope: h.scope, itemId: h.obligationId, reasonCode: h.reasonCode, reason: clip(h.reason, 120), confirmed: !!h.confirmedAt, since: t(h.createdAt) })),
    openCases: cases.map((c) => ({ caseId: c.id, type: c.type, title: clip(c.title, 140), dueAt: t(c.dueAt), link: `/orders/${order.id}` })),
    freshness: await freshnessNote(db),
  };
}

export async function toolReviewCases(db: DB, actor: Actor, args: { store: StoreFilter; type?: string; limit?: number }, now = new Date()) {
  const rows = await reviewCaseRows(db, actor, { store: args.store, type: args.type }, now);
  return { rows: rows.slice(0, Math.min(args.limit ?? 25, 50)).map((r) => ({ caseId: r.c.id, type: r.c.type, severity: r.c.severity, store: r.c.storeId?.toUpperCase() ?? null, order: r.orderNumber, awb: r.awb, title: clip(r.c.title, 140), owner: r.ownerName ?? r.c.ownerRole, dueAt: t(r.c.dueAt), nextAction: r.c.nextAction, link: r.c.orderId ? `/orders/${r.c.orderId}` : "/" })), total: rows.length };
}

export async function toolWashers(db: DB, actor: Actor, args: { store: StoreFilter }, now = new Date()) {
  const sum = await washerSummary(db, actor, args.store, now);
  return { buckets: sum.buckets, owedUnits: sum.owedUnits, link: "/", freshness: await freshnessNote(db) };
}

export async function toolWeekly(db: DB, actor: Actor, args: { store: StoreFilter }, now = new Date()) {
  const w = await weeklyReview(db, actor, args.store, now);
  return { from: t(w.from), to: t(w.to), onTime: w.overall, byLane: w.byLane, topCauses: w.casesByCause.slice(0, 8), coverage: w.coverage, link: "/funnel" };
}

export async function toolAwb(db: DB, actor: Actor, args: { awb: string }, now = new Date()) {
  const [p] = await db.select().from(s.parcels).where(and(sql`upper(${s.parcels.awb}) = upper(${args.awb.trim()})`, eq(s.parcels.pieceId, "")));
  if (!p) return { found: false };
  if (p.storeId && !actor.storeIds.includes(p.storeId)) return { found: false };
  // Operations window: the parcel's order (or, unmatched, the parcel itself) must be recent.
  const [o] = p.orderId ? await db.select({ createdAt: s.orders.sourceCreatedAt }).from(s.orders).where(eq(s.orders.id, p.orderId)) : [];
  if (!inOpsWindow(o ? o.createdAt : (p.bookedAt ?? p.createdAt), now)) return { found: false, note: o ? tooOldMessage() : undefined };
  const events = await db.select().from(s.carrierEvents).where(eq(s.carrierEvents.parcelId, p.id));
  events.sort((a, b) => +b.occurredAt - +a.occurredAt);
  return {
    found: true,
    awb: p.awb,
    account: p.carrierAccountId,
    match: p.matchStatus,
    orderLink: p.orderId ? `/orders/${p.orderId}` : null,
    state: p.physicalState,
    handoverAt: t(p.handoverAt),
    events: events.slice(0, 10).map((e) => ({ code: e.rawCode, mapped: e.mappedStatus, verified: e.mappingVerified, at: t(e.occurredAt), description: clip(e.rawDescription) })),
  };
}
