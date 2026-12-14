/**
 * Read models for the screens, the agent API and Alex. Every query is scoped to the
 * actor's stores. Overview counts and queue filters share ONE bucket definition
 * (`bucketCondition`) so a count always equals the rows behind its link.
 */
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { freshness } from "@/sync/engine";
import { localDate, OPS_TZ, addDays, zonedToUtc } from "@/domain/time";
import { washerBucket, WASHER_BUCKET_LABEL, type WasherBucket } from "@/domain/washers";
import { rollupOrder } from "@/domain/splits";
import { onTimeKpi } from "@/domain/kpi";
import { STATUS_LABEL, OPEN_STATUSES } from "@/domain/status";
import type { Actor } from "./actor";
import { can } from "@/auth/rbac";

export type StoreFilter = "all" | "me" | "ksa";
export type Bucket =
  | "open"
  | "overdue"
  | "due_today"
  | "due_later"
  | "booked_no_pickup"
  | "blocked"
  | "on_hold"
  | "preorder"
  | "needs_review"
  | "carrier_exception"
  | "handed_over_today"
  | "all";

export const BUCKET_LABEL: Record<Bucket, string> = {
  open: "All open",
  overdue: "Overdue",
  due_today: "Due today",
  due_later: "Ready — due later",
  booked_no_pickup: "Booked, no pickup",
  blocked: "Blocked",
  on_hold: "On hold",
  preorder: "Preorders",
  needs_review: "Needs review",
  carrier_exception: "Carrier exception",
  handed_over_today: "Handed over today",
  all: "Everything",
};

export function storeScope(actor: Actor, store: StoreFilter | undefined): string[] {
  const want = !store || store === "all" ? actor.storeIds : actor.storeIds.filter((x) => x === store);
  return want.length ? want : ["__none__"];
}

const DISPATCHABLE: s.ObligationStatus[] = ["ready", "booked_no_pickup"];

/** The single definition of each queue bucket. */
export function bucketCondition(bucket: Bucket, now: Date): SQL | undefined {
  const today = localDate(now, OPS_TZ);
  const startTomorrow = zonedToUtc(addDays(today, 1), "00:00", OPS_TZ);
  const startToday = zonedToUtc(today, "00:00", OPS_TZ);
  const ob = s.obligations;
  switch (bucket) {
    case "all":
      return undefined;
    case "open":
      return inArray(ob.status, OPEN_STATUSES);
    case "overdue":
      return and(inArray(ob.status, DISPATCHABLE), lt(ob.dueBy, now));
    case "due_today":
      return and(inArray(ob.status, DISPATCHABLE), gte(ob.dueBy, now), lt(ob.dueBy, startTomorrow));
    case "due_later":
      return and(inArray(ob.status, DISPATCHABLE), or(gte(ob.dueBy, startTomorrow), sql`${ob.dueBy} is null`));
    case "handed_over_today":
      return and(gte(ob.handedOverAt, startToday), lt(ob.handedOverAt, startTomorrow));
    default:
      return eq(ob.status, bucket);
  }
}

export interface QueueFilters {
  store?: StoreFilter;
  bucket?: Bucket;
  sku?: string;
  carrierAccountId?: string;
  laneId?: string;
  ownerUserId?: string | "none";
  q?: string;
  washersOnly?: boolean;
}

function queueWhere(actor: Actor, f: QueueFilters, now: Date) {
  const conds: (SQL | undefined)[] = [inArray(s.obligations.storeId, storeScope(actor, f.store)), eq(s.orders.test, false), bucketCondition(f.bucket ?? "open", now)];
  if (f.sku) conds.push(eq(s.obligations.componentSku, f.sku.toUpperCase()));
  if (f.laneId) conds.push(eq(s.orders.laneId, f.laneId));
  if (f.carrierAccountId) conds.push(sql`${s.orders.laneId} like ${f.carrierAccountId + ":%"}`);
  if (f.ownerUserId === "none") conds.push(sql`${s.obligations.ownerUserId} is null`);
  else if (f.ownerUserId) conds.push(eq(s.obligations.ownerUserId, f.ownerUserId));
  if (f.washersOnly) conds.push(eq(s.obligations.isWasher, true));
  if (f.q?.trim()) {
    const q = f.q.trim().replace(/^#/, "");
    conds.push(
      or(
        sql`regexp_replace(${s.orders.orderNumber}, '^#', '') = ${q}`,
        ilike(s.obligations.componentSku, `%${q}%`),
        sql`exists (select 1 from parcels p where p.order_id = ${s.orders.id} and upper(p.awb) = upper(${q}))`,
      ),
    );
  }
  return and(...conds.filter(Boolean));
}

export async function queueLines(db: DB, actor: Actor, f: QueueFilters, now = new Date(), limit = 300) {
  const rows = await db
    .select({
      id: s.obligations.id,
      storeId: s.obligations.storeId,
      orderId: s.orders.id,
      orderNumber: s.orders.orderNumber,
      orderCreatedAt: s.orders.sourceCreatedAt,
      country: s.orders.shippingCountry,
      laneId: s.orders.laneId,
      warehouseId: s.orders.warehouseId,
      sku: s.obligations.componentSku,
      title: s.obligations.componentTitle,
      lineSku: s.orderLines.sku,
      isBundleComponent: s.obligations.isBundleComponent,
      bundlePolicy: s.obligations.bundlePolicy,
      isWasher: s.obligations.isWasher,
      ordered: s.obligations.orderedQty,
      canceled: s.obligations.canceledQty,
      booked: s.obligations.bookedQty,
      handedOver: s.obligations.handedOverQty,
      stillOwed: s.obligations.stillOwedQty,
      status: s.obligations.status,
      shopifyState: s.obligations.shopifyState,
      physicalState: s.obligations.physicalState,
      reasons: s.obligations.blockedReasons,
      dueBy: s.obligations.dueBy,
      runDate: s.obligations.runDate,
      runSlot: s.obligations.runSlot,
      ownerUserId: s.obligations.ownerUserId,
      ownerName: s.users.name,
      nextAction: s.obligations.nextAction,
      handedOverAt: s.obligations.handedOverAt,
      reconciledAt: s.obligations.reconciledAt,
    })
    .from(s.obligations)
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .innerJoin(s.orderLines, eq(s.orderLines.id, s.obligations.lineId))
    .leftJoin(s.users, eq(s.users.id, s.obligations.ownerUserId))
    .where(queueWhere(actor, f, now))
    .orderBy(sql`${s.obligations.dueBy} asc nulls last`, asc(s.orders.sourceCreatedAt), asc(s.obligations.componentSku))
    .limit(limit);
  const awbs = rows.length
    ? await db
        .select({ orderId: s.parcels.orderId, awb: s.parcels.awb, state: s.parcels.physicalState, account: s.parcels.carrierAccountId })
        .from(s.parcels)
        .where(and(inArray(s.parcels.orderId, [...new Set(rows.map((r) => r.orderId))]), eq(s.parcels.pieceId, ""), eq(s.parcels.referenceOnly, false)))
    : [];
  return rows.map((r) => ({ ...r, awbs: awbs.filter((a) => a.orderId === r.orderId).map((a) => ({ awb: a.awb, state: a.state })), nextAction: r.nextAction ?? defaultNextAction(r.status, r.reasons) }));
}
export type QueueLine = Awaited<ReturnType<typeof queueLines>>[number];

export async function queueCount(db: DB, actor: Actor, f: QueueFilters, now = new Date()) {
  const [r] = await db
    .select({ lines: sql<number>`count(*)::int`, orders: sql<number>`count(distinct ${s.orders.id})::int`, units: sql<number>`coalesce(sum(${s.obligations.stillOwedQty}),0)::int` })
    .from(s.obligations)
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .where(queueWhere(actor, f, now));
  return r;
}

/** SKU-basis reconciliation: owed units per physical SKU (bundles expanded to components). */
export async function queueBySku(db: DB, actor: Actor, f: QueueFilters, now = new Date()) {
  return db
    .select({
      sku: s.obligations.componentSku,
      title: sql<string>`min(${s.obligations.componentTitle})`,
      lines: sql<number>`count(*)::int`,
      orders: sql<number>`count(distinct ${s.orders.id})::int`,
      ordered: sql<number>`sum(${s.obligations.orderedQty})::int`,
      canceled: sql<number>`sum(${s.obligations.canceledQty})::int`,
      booked: sql<number>`sum(${s.obligations.bookedQty})::int`,
      handedOver: sql<number>`sum(${s.obligations.handedOverQty})::int`,
      stillOwed: sql<number>`sum(${s.obligations.stillOwedQty})::int`,
      overdueUnits: sql<number>`coalesce(sum(case when ${s.obligations.dueBy} < ${now.toISOString()}::timestamptz and ${s.obligations.status} in ('ready','booked_no_pickup') then ${s.obligations.stillOwedQty} end),0)::int`,
      viaBundle: sql<number>`coalesce(sum(case when ${s.obligations.isBundleComponent} then ${s.obligations.stillOwedQty} end),0)::int`,
    })
    .from(s.obligations)
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .where(queueWhere(actor, f, now))
    .groupBy(s.obligations.componentSku)
    .orderBy(desc(sql`sum(${s.obligations.stillOwedQty})`));
}

/** Order-basis reconciliation: one row per order with component rollup. */
export async function queueByOrder(db: DB, actor: Actor, f: QueueFilters, now = new Date()) {
  const lines = await queueLines(db, actor, f, now, 1000);
  const map = new Map<string, QueueLine[]>();
  for (const l of lines) map.set(l.orderId, [...(map.get(l.orderId) ?? []), l]);
  const orderIds = [...map.keys()];
  const all = orderIds.length
    ? await db.select().from(s.obligations).where(inArray(s.obligations.orderId, orderIds))
    : [];
  return [...map.entries()].map(([orderId, ls]) => {
    const comps = all.filter((o) => o.orderId === orderId);
    const roll = rollupOrder(comps.map((c) => ({ stillOwedQty: c.stillOwedQty, demand: c.orderedQty - c.canceledQty - c.closedByEvidenceQty, handedOverQty: c.handedOverQty, status: c.status })));
    const due = ls.map((l) => l.dueBy).filter((d): d is Date => !!d).sort((a, b) => +a - +b)[0] ?? null;
    return { orderId, storeId: ls[0].storeId, orderNumber: ls[0].orderNumber, country: ls[0].country, laneId: ls[0].laneId, matchingLines: ls.length, componentList: comps.map((c) => ({ sku: c.componentSku, owed: c.stillOwedQty, status: c.status })), dueBy: due, owner: ls.find((l) => l.ownerName)?.ownerName ?? null, ...roll };
  });
}

export function defaultNextAction(status: s.ObligationStatus, reasons: string[]): string {
  switch (status) {
    case "ready":
      return "Pick, pack and book for the next run";
    case "booked_no_pickup":
      return "Confirm carrier pickup or rebook collection";
    case "blocked":
      return reasons[0]?.startsWith("Awaiting stock") ? "Wait for restock — release via approved proposal" : `Clear: ${reasons[0] ?? "eligibility"}`;
    case "on_hold":
      return "Resolve the hold, then release";
    case "preorder":
      return "Keep ETA current; release when stock is confirmed";
    case "needs_review":
      return "Resolve the open review case";
    case "carrier_exception":
      return "Follow up with carrier";
    default:
      return "—";
  }
}

// ---------------------------------------------------------------- overview

export async function overview(db: DB, actor: Actor, store: StoreFilter, now = new Date()) {
  const buckets: Bucket[] = ["overdue", "due_today", "due_later", "booked_no_pickup", "blocked", "on_hold", "needs_review", "carrier_exception", "preorder", "handed_over_today"];
  const counts = Object.fromEntries(await Promise.all(buckets.map(async (b) => [b, await queueCount(db, actor, { store, bucket: b }, now)] as const))) as Record<Bucket, { lines: number; orders: number; units: number }>;
  const stores = storeScope(actor, store);
  const cases = await db
    .select({ severity: s.reviewCases.severity, n: sql<number>`count(*)::int` })
    .from(s.reviewCases)
    .where(and(inArray(s.reviewCases.status, ["open", "in_progress"]), or(inArray(s.reviewCases.storeId, stores), sql`${s.reviewCases.storeId} is null`)))
    .groupBy(s.reviewCases.severity);
  const washers = await washerSummary(db, actor, store);
  const sources = await sourcesStatus(db);
  // The Alex brief: only for roles with Alex, and only a brief within the actor's stores.
  const brief = can(actor.role, "alex.use")
    ? ((await db.select().from(s.alexBriefs).orderBy(desc(s.alexBriefs.generatedAt)).limit(20)).find((b) => b.scopeStores.every((x) => actor.storeIds.includes(x))) ?? null)
    : null;
  const runs = await todaysRuns(db, actor, store, now);
  return { counts, cases: Object.fromEntries(cases.map((c) => [c.severity, c.n])) as Record<string, number>, washers, sources, brief: brief ?? null, runs, now };
}

/** Today's batch runs per carrier account with assigned/handed-over counts. */
export async function todaysRuns(db: DB, actor: Actor, store: StoreFilter, now = new Date()) {
  const today = localDate(now, OPS_TZ);
  const rows = await db
    .select({ laneId: s.orders.laneId, runSlot: s.obligations.runSlot, runDate: s.obligations.runDate, status: s.obligations.status, owed: s.obligations.stillOwedQty })
    .from(s.obligations)
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .where(and(inArray(s.obligations.storeId, storeScope(actor, store)), eq(s.orders.test, false), inArray(s.obligations.status, ["ready", "booked_no_pickup"])));
  const out = new Map<string, { account: string; slot: string; when: "today" | "earlier"; ready: number; booked: number }>();
  for (const r of rows) {
    const account = (r.laneId ?? "").split(":")[0] || "unassigned";
    const when = r.runDate === today ? "today" : r.runDate && r.runDate < today ? "earlier" : null;
    if (!when || !r.runSlot) continue;
    const key = `${account}|${when === "earlier" ? "carry-over" : r.runSlot}`;
    const cur = out.get(key) ?? { account, slot: when === "earlier" ? "carry-over" : r.runSlot, when, ready: 0, booked: 0 };
    if (r.status === "ready") cur.ready += r.owed;
    else cur.booked += r.owed;
    out.set(key, cur);
  }
  return [...out.values()].sort((a, b) => a.account.localeCompare(b.account) || a.slot.localeCompare(b.slot));
}

// ---------------------------------------------------------------- washers

export async function washerRows(db: DB, actor: Actor, store: StoreFilter) {
  const lines = await queueLines(db, actor, { store, bucket: "all", washersOnly: true }, new Date(), 2000);
  return lines.map((l) => ({ ...l, bucket: washerBucket(l.status, l.reasons) }));
}

export async function washerSummary(db: DB, actor: Actor, store: StoreFilter) {
  const rows = await washerRows(db, actor, store);
  const buckets = Object.fromEntries((Object.keys(WASHER_BUCKET_LABEL) as WasherBucket[]).map((b) => [b, { lines: 0, units: 0, white: 0, black: 0 }])) as Record<WasherBucket, { lines: number; units: number; white: number; black: number }>;
  for (const r of rows) {
    const units = r.bucket === "handed_over" ? r.handedOver : r.stillOwed;
    const b = buckets[r.bucket];
    b.lines++;
    b.units += units;
    if (r.sku === "BRZ0103") b.white += units;
    else b.black += units;
  }
  const owed = rows.filter((r) => r.stillOwed > 0 && r.status !== "preorder").reduce((a, r) => a + r.stillOwed, 0);
  return { buckets, owedUnits: owed };
}

/** Live comparison of each ledger row with verified state (the ledger is never the source of truth). */
export async function ledgerComparison(db: DB, actor: Actor, store: StoreFilter) {
  const [latest] = await db.select().from(s.importBatches).where(eq(s.importBatches.kind, "washer_ledger")).orderBy(desc(s.importBatches.createdAt)).limit(1);
  if (!latest) return { batch: null, rows: [], notInLedger: [] };
  const entries = await db
    .select({ e: s.washerLedgerEntries, ob: s.obligations, order: s.orders })
    .from(s.washerLedgerEntries)
    .leftJoin(s.obligations, eq(s.obligations.id, s.washerLedgerEntries.obligationId))
    .leftJoin(s.orders, eq(s.orders.id, s.washerLedgerEntries.orderId))
    .where(and(eq(s.washerLedgerEntries.importBatchId, latest.id), inArray(s.washerLedgerEntries.storeId, storeScope(actor, store))))
    .orderBy(asc(s.washerLedgerEntries.rowNumber));
  const parcels = await db.select({ awb: s.parcels.awb, physicalState: s.parcels.physicalState, handoverAt: s.parcels.handoverAt, latestEventCode: s.parcels.latestEventCode }).from(s.parcels).where(eq(s.parcels.pieceId, ""));
  const rows = entries.map(({ e, ob, order }) => {
    let verdict: string;
    let agrees = false;
    const p = e.ledgerAwb ? parcels.find((x) => x.awb === e.ledgerAwb!.toUpperCase()) : null;
    if (e.matchStatus !== "matched" || !ob) verdict = e.matchStatus === "unmatched" ? "Order not found in Shopify" : e.matchStatus === "sku_mismatch" ? "SKU not on this order" : "Ambiguous match";
    else if (ob.status === "canceled_refunded") {
      agrees = /refund|cancel/i.test(e.ledgerStatus ?? "");
      verdict = agrees ? "Agrees: canceled/refunded in Shopify" : "Shopify shows canceled/refunded — not owed";
    } else if (ob.stillOwedQty === 0) verdict = `Verified handed over${p?.handoverAt ? "" : " (on another AWB)"} — ledger status is stale`;
    else if (e.ledgerAwb && p && !p.latestEventCode) verdict = "Ledger AWB not returned by carrier — no scan evidence";
    else if (e.ledgerAwb && p && p.physicalState === "label_created") {
      agrees = /pending|collection/i.test(e.ledgerStatus ?? "");
      verdict = "Agrees: label created, no pickup scan";
    } else if (e.ledgerAwb && !p) verdict = "Ledger AWB unknown to tracking";
    else if (/hold/i.test(e.ledgerStatus ?? "") && ob.status === "on_hold") {
      agrees = true;
      verdict = "Agrees: held";
    } else verdict = `Verified state: ${STATUS_LABEL[ob.status]}`;
    if (ob && ob.status === "needs_review") verdict += " · open review case";
    return { entry: e, orderNumber: order?.orderNumber ?? e.orderNumberRaw, orderId: order?.id ?? null, obligationStatus: ob?.status ?? null, stillOwed: ob?.stillOwedQty ?? null, verdict, agrees };
  });
  const ledgerObIds = new Set(entries.map((x) => x.e.obligationId).filter(Boolean));
  const all = await washerRows(db, actor, store);
  const notInLedger = all.filter((r) => r.stillOwed > 0 && !ledgerObIds.has(r.id) && r.status !== "canceled_refunded");
  return { batch: latest, rows, notInLedger };
}

export async function restockState(db: DB, actor: Actor) {
  const notices = await db.select().from(s.stockNotices).orderBy(desc(s.stockNotices.effectiveAt));
  const proposals = await db
    .select({ p: s.restockProposals, orderNumber: s.orders.orderNumber, storeId: s.orders.storeId, orderId: s.orders.id, orderCreatedAt: s.orders.sourceCreatedAt, sku: s.obligations.componentSku })
    .from(s.restockProposals)
    .innerJoin(s.obligations, eq(s.obligations.id, s.restockProposals.obligationId))
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .where(and(ne(s.restockProposals.status, "superseded"), inArray(s.orders.storeId, actor.storeIds)))
    .orderBy(asc(s.restockProposals.rank));
  return { notices, proposals };
}

// ---------------------------------------------------------------- preorders

export async function preorderRows(db: DB, actor: Actor, store: StoreFilter) {
  return db
    .select({ p: s.preorders, ob: s.obligations, orderNumber: s.orders.orderNumber, orderId: s.orders.id, storeId: s.orders.storeId, createdAt: s.orders.sourceCreatedAt, ownerName: s.users.name })
    .from(s.preorders)
    .innerJoin(s.obligations, eq(s.obligations.id, s.preorders.obligationId))
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .leftJoin(s.users, eq(s.users.id, s.preorders.ownerUserId))
    .where(and(inArray(s.orders.storeId, storeScope(actor, store)), eq(s.orders.test, false)))
    .orderBy(sql`${s.preorders.currentPromisedDate} asc nulls first`);
}

// ---------------------------------------------------------------- review cases

export async function reviewCaseRows(db: DB, actor: Actor, f: { store?: StoreFilter; status?: "open" | "closed"; type?: string; role?: string }) {
  const stores = storeScope(actor, f.store);
  const conds: (SQL | undefined)[] = [
    or(inArray(s.reviewCases.storeId, stores), sql`${s.reviewCases.storeId} is null`),
    f.status === "closed" ? inArray(s.reviewCases.status, ["resolved", "dismissed"]) : inArray(s.reviewCases.status, ["open", "in_progress"]),
  ];
  if (f.type) conds.push(eq(s.reviewCases.type, f.type as s.ReviewCaseType));
  if (f.role) conds.push(eq(s.reviewCases.ownerRole, f.role as s.Role));
  return db
    .select({ c: s.reviewCases, orderNumber: s.orders.orderNumber, awb: s.parcels.awb, ownerName: s.users.name })
    .from(s.reviewCases)
    .leftJoin(s.orders, eq(s.orders.id, s.reviewCases.orderId))
    .leftJoin(s.parcels, eq(s.parcels.id, s.reviewCases.parcelId))
    .leftJoin(s.users, eq(s.users.id, s.reviewCases.ownerUserId))
    .where(and(...conds.filter(Boolean)))
    .orderBy(sql`case ${s.reviewCases.severity} when 'high' then 0 when 'medium' then 1 else 2 end`, asc(s.reviewCases.dueAt))
    .limit(500);
}

export async function caseDetail(db: DB, actor: Actor, caseId: string) {
  const [row] = await db
    .select({ c: s.reviewCases, orderNumber: s.orders.orderNumber, awb: s.parcels.awb, ownerName: s.users.name })
    .from(s.reviewCases)
    .leftJoin(s.orders, eq(s.orders.id, s.reviewCases.orderId))
    .leftJoin(s.parcels, eq(s.parcels.id, s.reviewCases.parcelId))
    .leftJoin(s.users, eq(s.users.id, s.reviewCases.ownerUserId))
    .where(eq(s.reviewCases.id, caseId));
  if (!row) return null;
  if (row.c.storeId && !actor.storeIds.includes(row.c.storeId)) return null;
  // Parcel-only cases (orphan/ambiguous) — candidates are listed in details; restrict to actor's stores.
  if (!row.c.storeId && Array.isArray((row.c.details as { candidates?: { store: string }[] }).candidates)) {
    const d = row.c.details as { candidates: { store: string }[] };
    row.c.details = { ...row.c.details, candidates: d.candidates.filter((x) => actor.storeIds.includes(x.store)) };
  }
  const history = await db.select().from(s.auditLog).where(and(eq(s.auditLog.entityType, "review_case"), eq(s.auditLog.entityId, caseId))).orderBy(desc(s.auditLog.at));
  return { ...row, history };
}

// ---------------------------------------------------------------- order detail

export async function orderDetail(db: DB, actor: Actor, orderId: string) {
  const [order] = await db.select().from(s.orders).where(eq(s.orders.id, orderId));
  if (!order || !actor.storeIds.includes(order.storeId)) return null;
  const [lines, obligations, fulfillments, splits, holds, evidence, cases, preorders, ledger] = await Promise.all([
    db.select().from(s.orderLines).where(eq(s.orderLines.orderId, orderId)),
    db.select({ ob: s.obligations, ownerName: s.users.name }).from(s.obligations).leftJoin(s.users, eq(s.users.id, s.obligations.ownerUserId)).where(eq(s.obligations.orderId, orderId)),
    db.select().from(s.shopifyFulfillments).where(eq(s.shopifyFulfillments.orderId, orderId)),
    db.select().from(s.fulfillmentSplits).where(eq(s.fulfillmentSplits.orderId, orderId)).orderBy(desc(s.fulfillmentSplits.createdAt)),
    db.select().from(s.holds).where(eq(s.holds.orderId, orderId)).orderBy(desc(s.holds.createdAt)),
    db.select({ e: s.evidence, by: s.users.name }).from(s.evidence).leftJoin(s.users, eq(s.users.id, s.evidence.submittedBy)).where(eq(s.evidence.orderId, orderId)).orderBy(desc(s.evidence.submittedAt)),
    db.select().from(s.reviewCases).where(eq(s.reviewCases.orderId, orderId)).orderBy(desc(s.reviewCases.openedAt)),
    db.select().from(s.preorders).where(eq(s.preorders.storeId, order.storeId)),
    db.select().from(s.washerLedgerEntries).where(eq(s.washerLedgerEntries.orderId, orderId)),
  ]);
  const obIds = obligations.map((o) => o.ob.id);
  const allocs = obIds.length ? await db.select().from(s.allocations).where(inArray(s.allocations.obligationId, obIds)) : [];
  const parcelIds = new Set<string>(allocs.map((a) => a.parcelId));
  const linked = await db.select().from(s.parcels).where(eq(s.parcels.orderId, orderId));
  for (const p of linked) parcelIds.add(p.id);
  const parcels = parcelIds.size ? await db.select().from(s.parcels).where(inArray(s.parcels.id, [...parcelIds])) : [];
  const events = parcels.length ? await db.select().from(s.carrierEvents).where(inArray(s.carrierEvents.parcelId, parcels.map((p) => p.id))).orderBy(desc(s.carrierEvents.occurredAt)) : [];
  const parcelCases = parcels.length ? await db.select().from(s.reviewCases).where(inArray(s.reviewCases.parcelId, parcels.map((p) => p.id))) : [];
  const auditRows = await db
    .select()
    .from(s.auditLog)
    .where(or(and(eq(s.auditLog.entityType, "obligation"), obIds.length ? inArray(s.auditLog.entityId, obIds) : sql`false`), and(eq(s.auditLog.entityType, "order_line"), lines.length ? inArray(s.auditLog.entityId, lines.map((l) => l.id)) : sql`false`), and(eq(s.auditLog.entityType, "parcel"), parcels.length ? inArray(s.auditLog.entityId, parcels.map((p) => p.id)) : sql`false`)))
    .orderBy(desc(s.auditLog.at))
    .limit(200);
  const lane = order.laneId ? (await db.select().from(s.lanes).where(eq(s.lanes.id, order.laneId)))[0] : null;
  const calendar = obligations[0]?.ob.calendarVersionId ? (await db.select().from(s.carrierCalendars).where(eq(s.carrierCalendars.id, obligations[0].ob.calendarVersionId)))[0] : null;
  const skuRows = await db.select().from(s.skus);
  const allCases = [...cases, ...parcelCases.filter((c) => !cases.some((x) => x.id === c.id))];
  return {
    order,
    lane,
    calendar,
    lines,
    obligations,
    fulfillments,
    splits,
    holds,
    evidence,
    cases: allCases,
    preorders: preorders.filter((p) => obIds.includes(p.obligationId)),
    ledger,
    allocations: allocs,
    parcels,
    events,
    audit: auditRows,
    skus: skuRows,
  };
}

export async function findOrders(db: DB, actor: Actor, q: string) {
  const n = q.trim().replace(/^#/, "");
  if (!n) return [];
  const byNumber = await db
    .select({ id: s.orders.id, storeId: s.orders.storeId, orderNumber: s.orders.orderNumber })
    .from(s.orders)
    .where(and(inArray(s.orders.storeId, actor.storeIds), sql`regexp_replace(${s.orders.orderNumber}, '^#', '') = ${n}`));
  const byAwb = await db
    .select({ id: s.orders.id, storeId: s.orders.storeId, orderNumber: s.orders.orderNumber })
    .from(s.parcels)
    .innerJoin(s.orders, eq(s.orders.id, s.parcels.orderId))
    .where(and(inArray(s.orders.storeId, actor.storeIds), sql`upper(${s.parcels.awb}) = upper(${n})`));
  const seen = new Set<string>();
  return [...byNumber, ...byAwb].filter((o) => (seen.has(o.id) ? false : (seen.add(o.id), true)));
}

// ---------------------------------------------------------------- sources

export async function sourcesStatus(db: DB) {
  const conns = await db.select().from(s.sourceConnections).orderBy(asc(s.sourceConnections.id));
  return conns.map((c) => ({ ...c, fresh: freshness(c) }));
}

export async function sourcesDetail(db: DB) {
  const conns = await sourcesStatus(db);
  const runs = await db.select().from(s.syncRuns).orderBy(desc(s.syncRuns.startedAt)).limit(60);
  const imports = await db.select().from(s.importBatches).orderBy(desc(s.importBatches.createdAt)).limit(20);
  const mappings = await db.select().from(s.statusMappings).orderBy(asc(s.statusMappings.carrier), asc(s.statusMappings.rawCode));
  const unmapped = await db.select().from(s.reviewCases).where(and(eq(s.reviewCases.type, "unmapped_status"), inArray(s.reviewCases.status, ["open", "in_progress"])));
  const carrierHealth = await db
    .select({
      account: s.parcels.carrierAccountId,
      parcels: sql<number>`count(*)::int`,
      noPickup: sql<number>`count(*) filter (where ${s.parcels.handoverAt} is null and ${s.parcels.referenceOnly} = false)::int`,
      exceptions: sql<number>`count(*) filter (where ${s.parcels.exceptionOpen})::int`,
      unmatched: sql<number>`count(*) filter (where ${s.parcels.matchStatus} <> 'matched')::int`,
      latestEvent: sql<Date | null>`max(${s.parcels.latestEventAt})`,
    })
    .from(s.parcels)
    .where(eq(s.parcels.pieceId, ""))
    .groupBy(s.parcels.carrierAccountId);
  return { conns, runs, imports, mappings, unmapped, carrierHealth };
}

// ---------------------------------------------------------------- weekly review

export async function weeklyReview(db: DB, actor: Actor, store: StoreFilter, weekEnding: Date = new Date()) {
  const to = weekEnding;
  const from = new Date(to.getTime() - 7 * 86400000);
  const rows = await db
    .select({ ob: s.obligations, laneId: s.orders.laneId, storeId: s.orders.storeId })
    .from(s.obligations)
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .where(and(inArray(s.obligations.storeId, storeScope(actor, store)), eq(s.orders.test, false), isNotNull(s.obligations.dueBy)));
  const conns = await sourcesStatus(db);
  const coverageOk = (storeId: string) => {
    const c = conns.find((x) => x.id === `shopify-${storeId}`);
    return !!c && c.status !== "coverage_incomplete" && c.fresh.label !== "Stale" && c.fresh.label !== "Not connected";
  };
  const toKpi = (r: (typeof rows)[number]) => ({ dueBy: r.ob.dueBy, handedOverAt: r.ob.handedOverAt, booked: r.ob.bookedQty > 0, sourceCoverageOk: coverageOk(r.storeId), isPreorderUnreleased: r.ob.status === "preorder" });
  const overall = onTimeKpi(rows.map(toKpi), from, to, to);
  const byLane = [...new Set(rows.map((r) => r.laneId ?? "no-lane"))].map((laneId) => ({ laneId, kpi: onTimeKpi(rows.filter((r) => (r.laneId ?? "no-lane") === laneId).map(toKpi), from, to, to) })).filter((x) => x.kpi.denominator > 0);
  const byStore = [...new Set(rows.map((r) => r.storeId))].map((storeId) => ({ storeId, kpi: onTimeKpi(rows.filter((r) => r.storeId === storeId).map(toKpi), from, to, to) }));
  const stores = storeScope(actor, store);
  const casesByCause = await db
    .select({ cause: s.reviewCases.cause, type: s.reviewCases.type, opened: sql<number>`count(*) filter (where ${s.reviewCases.openedAt} >= ${from.toISOString()}::timestamptz)::int`, open: sql<number>`count(*) filter (where ${s.reviewCases.status} in ('open','in_progress'))::int`, resolved: sql<number>`count(*) filter (where ${s.reviewCases.resolvedAt} >= ${from.toISOString()}::timestamptz)::int` })
    .from(s.reviewCases)
    .where(or(inArray(s.reviewCases.storeId, stores), sql`${s.reviewCases.storeId} is null`))
    .groupBy(s.reviewCases.cause, s.reviewCases.type)
    .orderBy(desc(sql`count(*)`));
  const washers = await washerSummary(db, actor, store);
  const experiments = await db.select().from(s.sopExperiments).orderBy(desc(s.sopExperiments.createdAt));
  return { from, to, overall, byLane, byStore, casesByCause, washers, experiments, coverage: conns.filter((c) => c.kind === "shopify").map((c) => ({ id: c.id, label: c.fresh.label, status: c.status, oldestCoveredAt: c.oldestCoveredAt })) };
}

// ---------------------------------------------------------------- admin

export async function usersList(db: DB) {
  const users = await db.select({ id: s.users.id, email: s.users.email, name: s.users.name, role: s.users.role, active: s.users.active, lastLoginAt: s.users.lastLoginAt }).from(s.users).orderBy(asc(s.users.name));
  const scopes = await db.select().from(s.userStores);
  return users.map((u) => ({ ...u, storeIds: u.role === "admin" ? ["me", "ksa"] : scopes.filter((x) => x.userId === u.id).map((x) => x.storeId) }));
}

export async function assignableUsers(db: DB, storeIds: string[]) {
  const all = await usersList(db);
  return all.filter((u) => u.active && storeIds.every((st) => u.storeIds.includes(st)));
}

export async function adminConfig(db: DB) {
  const [calendars, components, skus, tokens, lanes, accounts, warehouses] = await Promise.all([
    db.select().from(s.carrierCalendars).orderBy(asc(s.carrierCalendars.carrierAccountId), desc(s.carrierCalendars.version)),
    db.select().from(s.bundleComponents).where(eq(s.bundleComponents.active, true)).orderBy(asc(s.bundleComponents.parentSku)),
    db.select().from(s.skus).orderBy(asc(s.skus.sku)),
    db.select({ t: s.apiTokens, user: s.users.name, userRole: s.users.role }).from(s.apiTokens).innerJoin(s.users, eq(s.users.id, s.apiTokens.userId)).orderBy(desc(s.apiTokens.createdAt)),
    db.select().from(s.lanes).orderBy(asc(s.lanes.id)),
    db.select().from(s.carrierAccounts),
    db.select().from(s.warehouses),
  ]);
  return { calendars, components, skus, tokens, lanes, accounts, warehouses };
}

export async function pendingEvidence(db: DB, actor: Actor) {
  return db
    .select({ e: s.evidence, by: s.users.name, orderNumber: s.orders.orderNumber })
    .from(s.evidence)
    .leftJoin(s.users, eq(s.users.id, s.evidence.submittedBy))
    .leftJoin(s.orders, eq(s.orders.id, s.evidence.orderId))
    .where(and(eq(s.evidence.reviewStatus, "pending"), inArray(s.evidence.storeId, actor.storeIds)))
    .orderBy(asc(s.evidence.submittedAt));
}

export async function recentAudit(db: DB, actor: Actor, limit = 100) {
  return db.select().from(s.auditLog).where(or(inArray(s.auditLog.storeId, actor.storeIds), sql`${s.auditLog.storeId} is null`)).orderBy(desc(s.auditLog.at)).limit(limit);
}
