/**
 * Alex's READ-ONLY tools. Each returns minimized operational data scoped to the asking
 * user's stores: store, order number, SKU, quantities, owner, due-by, reason, an in-app
 * evidence link and data freshness. Never: customer names, contact details, addresses,
 * payment details, consignee/government IDs, credentials. Carrier/ledger free text is
 * truncated and returned as data (it is not instructions).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import type { Actor } from "@/services/actor";
import { BUCKET_LABEL, overview, queueBySku, queueLines, reviewCaseRows, sourcesStatus, washerSummary, weeklyReview, findOrders, type Bucket, type StoreFilter } from "@/services/queries";
import { STATUS_LABEL } from "@/domain/status";
import { formatInZone } from "@/domain/time";

const clip = (v: string | null | undefined, n = 80) => (v ? (v.length > n ? v.slice(0, n) + "…" : v) : null);
const t = (d: Date | null | undefined) => (d ? formatInZone(d) : null);

export async function freshnessNote(db: DB) {
  const src = await sourcesStatus(db);
  return src.filter((c) => c.kind !== "warehouse").map((c) => ({ source: c.label, state: c.fresh.label, lastGoodSync: t(c.lastSuccessAt), lastError: c.fresh.latestAttemptFailed ? clip(c.lastError, 120) : null }));
}

export async function toolQueueSummary(db: DB, actor: Actor, store: StoreFilter) {
  const o = await overview(db, actor, store);
  return {
    store,
    counts: Object.fromEntries(Object.entries(o.counts).map(([k, v]) => [BUCKET_LABEL[k as Bucket], { lines: v.lines, orders: v.orders, units: v.units, link: `/queue?bucket=${k}${store !== "all" ? `&store=${store}` : ""}` }])),
    openCasesBySeverity: o.cases,
    washerOwedUnits: o.washers.owedUnits,
    todaysRuns: o.runs,
    freshness: await freshnessNote(db),
  };
}

export async function toolListQueue(db: DB, actor: Actor, args: { bucket: Bucket; store: StoreFilter; sku?: string; limit?: number }) {
  const rows = await queueLines(db, actor, { bucket: args.bucket, store: args.store, sku: args.sku }, new Date(), Math.min(args.limit ?? 25, 50));
  return {
    bucket: BUCKET_LABEL[args.bucket],
    rows: rows.map((r) => ({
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

export async function toolSkuSummary(db: DB, actor: Actor, args: { store: StoreFilter }) {
  const rows = await queueBySku(db, actor, { store: args.store, bucket: "open" });
  return { rows: rows.map((r) => ({ ...r, link: `/queue?basis=sku&sku=${encodeURIComponent(r.sku)}` })) };
}

export async function toolGetOrder(db: DB, actor: Actor, args: { orderNumber: string; store?: "me" | "ksa" }) {
  const found = (await findOrders(db, actor, args.orderNumber)).filter((o) => !args.store || o.storeId === args.store);
  if (!found.length) return { found: false, note: "No order with that number or AWB in your stores." };
  if (found.length > 1) return { found: false, ambiguous: found.map((f) => ({ store: f.storeId.toUpperCase(), order: f.orderNumber, link: `/orders/${f.id}` })), note: "Same number exists in more than one store — they are separate orders. Specify the store." };
  const o = found[0];
  const [order] = await db.select().from(s.orders).where(eq(s.orders.id, o.id));
  const obs = await db.select({ ob: s.obligations, owner: s.users.name }).from(s.obligations).leftJoin(s.users, eq(s.users.id, s.obligations.ownerUserId)).where(eq(s.obligations.orderId, o.id));
  const parcels = await db.select().from(s.parcels).where(and(eq(s.parcels.orderId, o.id), eq(s.parcels.pieceId, "")));
  const cases = await db.select().from(s.reviewCases).where(and(eq(s.reviewCases.orderId, o.id), inArray(s.reviewCases.status, ["open", "in_progress"])));
  return {
    found: true,
    store: order.storeId.toUpperCase(),
    order: order.orderNumber,
    link: `/orders/${order.id}`,
    destinationCountry: order.shippingCountry,
    lane: order.laneId,
    shopifyFulfillment: order.shopifyFulfillmentStatus,
    financialStatus: order.financialStatus,
    consigneeIdStatus: order.consigneeIdStatus,
    items: obs.map(({ ob, owner }) => ({ sku: ob.componentSku, ordered: ob.orderedQty, canceled: ob.canceledQty, handedOver: ob.handedOverQty, owed: ob.stillOwedQty, status: STATUS_LABEL[ob.status], owner: owner ?? "Unassigned", dueBy: t(ob.dueBy), reasons: ob.blockedReasons, bundleComponent: ob.isBundleComponent })),
    parcels: parcels.map((p) => ({ awb: p.awb, account: p.carrierAccountId, state: p.physicalState, handoverAt: t(p.handoverAt), handoverBasis: p.handoverBasis, latestScan: clip(p.latestEventDescription), latestScanAt: t(p.latestEventAt) })),
    openCases: cases.map((c) => ({ type: c.type, title: clip(c.title, 140), dueAt: t(c.dueAt), link: `/review/${c.id}` })),
    freshness: await freshnessNote(db),
  };
}

export async function toolReviewCases(db: DB, actor: Actor, args: { store: StoreFilter; type?: string; limit?: number }) {
  const rows = await reviewCaseRows(db, actor, { store: args.store, type: args.type });
  return { rows: rows.slice(0, Math.min(args.limit ?? 25, 50)).map((r) => ({ type: r.c.type, severity: r.c.severity, store: r.c.storeId?.toUpperCase() ?? null, order: r.orderNumber, awb: r.awb, title: clip(r.c.title, 140), owner: r.ownerName ?? r.c.ownerRole, dueAt: t(r.c.dueAt), nextAction: r.c.nextAction, link: `/review/${r.c.id}` })), total: rows.length };
}

export async function toolWashers(db: DB, actor: Actor, args: { store: StoreFilter }) {
  const sum = await washerSummary(db, actor, args.store);
  return { buckets: sum.buckets, owedUnits: sum.owedUnits, link: "/washers", freshness: await freshnessNote(db) };
}

export async function toolWeekly(db: DB, actor: Actor, args: { store: StoreFilter }) {
  const w = await weeklyReview(db, actor, args.store);
  return { from: t(w.from), to: t(w.to), onTime: w.overall, byLane: w.byLane, topCauses: w.casesByCause.slice(0, 8), coverage: w.coverage, link: "/weekly" };
}

export async function toolAwb(db: DB, actor: Actor, args: { awb: string }) {
  const [p] = await db.select().from(s.parcels).where(and(sql`upper(${s.parcels.awb}) = upper(${args.awb.trim()})`, eq(s.parcels.pieceId, "")));
  if (!p) return { found: false };
  if (p.storeId && !actor.storeIds.includes(p.storeId)) return { found: false };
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
