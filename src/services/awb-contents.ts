/**
 * KSA AWB check (docs/PIVOT.md "KSA AWB check"). GeoHaul's Shopify app makes the KSA
 * fulfilments and AWBs; the app learns them from Shopify (src/sync/writer.ts) but not which
 * SKUs went in which AWB when one fulfilment carries several. The Logistics coordinator
 * confirms SKU × qty per AWB here.
 *
 * Queue: master parcels of a store whose default carrier has no API here (KSA: GeoHaul),
 * matched to an order inside the operations window, not reference-only, with no active
 * allocation on the parcel or its pieces (its contents are unconfirmed), whose order still owes
 * something not already in another AWB. Each comes with a
 * prefill from the Shopify fulfilment(s) that carry the AWB (line items → order lines →
 * component SKUs; a fulfilment with several AWBs is split evenly between them) and the
 * quantities still owed.
 *
 * Confirming writes, per item: accepted packing evidence and an allocation with source
 * 'logistics_confirmation' (the same facts recordPacking() writes), qty ≤ still owed and not
 * already in another AWB; then reconcile. Repeating the same confirmation is a no-op. One AWB may
 * not take everything the order still needs while another AWB of the order is unchecked (that AWB
 * would leave the queue with nothing recorded) unless the coordinator says nothing went in it.
 *
 * Reads: queue.view. Confirm: awb.contents (Admin, Operations Specialist, Logistics).
 * No personal data is read or written: SKUs, quantities, AWBs and order numbers only.
 */
import { trackingKey } from "@/domain/awb";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { DB, Executor } from "@/db/client";
import * as s from "@/db/schema";
import { can } from "@/auth/rbac";
import { SHOPIFY_STATUS_CARRIERS } from "@/domain/shopify-fulfillment-status";
import { inOpsWindow, opsWindowStart, tooOldMessage } from "@/domain/window";
import { reconcile } from "@/reconcile/engine";
import { audit } from "./audit";
import { requireCan, requireStore, ValidationError, type Actor } from "./actor";
import { storeScope, type StoreFilter } from "./queries";

export interface AwbContentsLine {
  sku: string;
  qty: number;
}

export interface AwbOwedLine {
  sku: string;
  title: string;
  /** Units still owed to the customer for this SKU on the order. */
  stillOwed: number;
  /** Of those, units not already recorded in another AWB: the most this AWB can take. */
  open: number;
}

export interface UnconfirmedAwb {
  parcelId: string;
  awb: string;
  carrier: s.Carrier;
  carrierAccountId: string;
  storeId: string;
  orderId: string;
  /** Shopify order number as shown in Shopify, e.g. "#1001". */
  orderNumber: string;
  orderedAt: Date;
  /** When the app learned the AWB. */
  learnedAt: Date;
  bookedAt: Date | null;
  physicalState: string;
  /** Shopify's delivery status of the fulfilment carrying the AWB (e.g. IN_TRANSIT), if known. */
  shopifyStatus: string | null;
  /** SKU × qty from the Shopify fulfilment(s) that carry this AWB, capped at what is open. */
  prefill: AwbContentsLine[];
  /** True when a fulfilment carries several AWBs: the prefill is an even split of it, check it. */
  prefillShared: boolean;
  owed: AwbOwedLine[];
  /** The order's other AWBs still waiting for a contents check (sorted). */
  otherAwbs: string[];
}

export interface UnconfirmedAwbList {
  rows: UnconfirmedAwb[];
  total: number;
  /** The stores the queue covers (default carrier without an API here, in the actor's scope). */
  storeIds: string[];
  canConfirm: boolean;
}

export const AWB_CONTENTS_MAX_LINES = 50;
export const AWB_CONTENTS_MAX_QTY = 999;
const SKU_RE = /^[A-Z0-9][A-Z0-9._\-/ ]{0,63}$/;

const normSku = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ");

/** Stores whose AWBs are made outside the app by a carrier without an API here (KSA). */
async function awbCheckStores(db: Executor, actor: Actor, store: StoreFilter | undefined): Promise<string[]> {
  const scope = storeScope(actor, store);
  const rows = await db
    .select({ id: s.stores.id })
    .from(s.stores)
    .where(and(inArray(s.stores.id, scope), inArray(s.stores.defaultCarrier, [...SHOPIFY_STATUS_CARRIERS])));
  return rows.map((r) => r.id);
}

/** SQL: the parcel has no active allocation on itself or on any of its pieces. */
const noActiveAllocation = sql`not exists (
  select 1 from allocations a
  where a.status = 'active'
    and (a.parcel_id = ${s.parcels.id} or a.parcel_id in (select pc.id from parcels pc where pc.parent_parcel_id = ${s.parcels.id}))
)`;

/** SQL: the parcel's order still owes something not already in another AWB (else nothing to confirm). */
const somethingOpen = sql`exists (
  select 1 from obligations ob
  where ob.order_id = ${s.parcels.orderId} and ob.status <> 'canceled_refunded' and ob.still_owed_qty - ob.booked_qty > 0
)`;

interface ObRow {
  id: string;
  orderId: string;
  lineId: string;
  componentSku: string;
  componentTitle: string;
  qtyPerUnit: number;
  stillOwedQty: number;
  bookedQty: number;
  status: s.ObligationStatus;
  createdAt: Date;
}

const openOf = (o: Pick<ObRow, "stillOwedQty" | "bookedQty" | "status">) => (o.status === "canceled_refunded" ? 0 : Math.max(0, o.stillOwedQty - o.bookedQty));

function owedLines(obs: ObRow[]): AwbOwedLine[] {
  const by = new Map<string, AwbOwedLine>();
  for (const o of obs) {
    if (o.status === "canceled_refunded" || o.stillOwedQty <= 0) continue;
    const k = o.componentSku.toUpperCase();
    const cur = by.get(k) ?? { sku: o.componentSku, title: o.componentTitle, stillOwed: 0, open: 0 };
    cur.stillOwed += o.stillOwedQty;
    cur.open += openOf(o);
    by.set(k, cur);
  }
  return [...by.values()].sort((a, b) => a.sku.localeCompare(b.sku));
}

/**
 * SKU × qty from the Shopify fulfilment line items of the fulfilments whose tracking numbers
 * include `awb` (line → order line → component SKUs × qty per unit). Pure.
 *
 * Shopify does not say how a fulfilment with several AWBs was split, so each of its AWBs gets an
 * even share of every SKU (the remainder goes to the AWBs listed first). Prefilling the whole
 * fulfilment on each would let the first confirmation take everything and drop the other AWBs
 * from the queue with nothing recorded.
 */
export function prefillFromFulfillments(
  awb: string,
  fulfillments: { trackingNumbers: string[]; lineItems: { shopifyLineId: string; quantity: number }[] }[],
  lines: { id: string; shopifyLineId: string }[],
  obs: Pick<ObRow, "lineId" | "componentSku" | "qtyPerUnit">[],
): { prefill: AwbContentsLine[]; shared: boolean } {
  const target = trackingKey(awb);
  const lineByShopify = new Map(lines.map((l) => [l.shopifyLineId, l.id]));
  const out = new Map<string, AwbContentsLine>();
  let shared = false;
  for (const f of fulfillments) {
    const nums = [...new Set(f.trackingNumbers.map((n) => trackingKey(n)).filter(Boolean))];
    const idx = nums.indexOf(target);
    if (idx < 0) continue;
    if (nums.length > 1) shared = true;
    const whole = new Map<string, AwbContentsLine>();
    for (const li of f.lineItems) {
      const lineId = lineByShopify.get(li.shopifyLineId);
      if (!lineId || !(li.quantity > 0)) continue;
      for (const o of obs.filter((x) => x.lineId === lineId)) {
        const k = o.componentSku.toUpperCase();
        const cur = whole.get(k) ?? { sku: o.componentSku, qty: 0 };
        cur.qty += li.quantity * o.qtyPerUnit;
        whole.set(k, cur);
      }
    }
    for (const [k, l] of whole) {
      const share = Math.floor(l.qty / nums.length) + (idx < l.qty % nums.length ? 1 : 0);
      if (share <= 0) continue;
      const cur = out.get(k) ?? { sku: l.sku, qty: 0 };
      cur.qty += share;
      out.set(k, cur);
    }
  }
  return { prefill: [...out.values()].sort((a, b) => a.sku.localeCompare(b.sku)), shared };
}

/**
 * The queue's conditions (use with parcels inner-joined to orders): a master parcel of one of
 * `storeIds`, matched, not a label copy, of a live non-test order inside the window, with no
 * contents recorded, whose order still has something open.
 */
function queueWhere(storeIds: string[], now: Date) {
  return and(
    inArray(s.parcels.storeId, storeIds),
    eq(s.parcels.pieceId, ""),
    eq(s.parcels.matchStatus, "matched"),
    eq(s.parcels.referenceOnly, false),
    sql`${s.orders.sourceCreatedAt} >= ${opsWindowStart(now).toISOString()}::timestamptz`,
    eq(s.orders.test, false),
    isNull(s.orders.cancelledAt),
    noActiveAllocation,
    somethingOpen,
  );
}

/**
 * Which of `parcelIds` are waiting in the KSA AWB check queue for `actor` right now (same rules as
 * the list). For links such as the order page's "Check them in KSA AWB check": only an AWB the
 * list actually shows gets one.
 */
export async function awbsInCheckQueue(db: DB | Executor, actor: Actor, parcelIds: string[], opts: { now?: Date } = {}): Promise<Set<string>> {
  if (!parcelIds.length || !can(actor.role, "queue.view")) return new Set();
  const storeIds = await awbCheckStores(db, actor, "all");
  if (!storeIds.length) return new Set();
  const rows = await db
    .select({ id: s.parcels.id })
    .from(s.parcels)
    .innerJoin(s.orders, eq(s.orders.id, s.parcels.orderId))
    .where(and(inArray(s.parcels.id, parcelIds), queueWhere(storeIds, opts.now ?? new Date())));
  return new Set(rows.map((r) => r.id));
}

export async function listUnconfirmedAwbs(db: DB | Executor, actor: Actor, opts: { store?: StoreFilter; now?: Date; limit?: number } = {}): Promise<UnconfirmedAwbList> {
  requireCan(actor, "queue.view");
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
  const storeIds = await awbCheckStores(db, actor, opts.store);
  const canConfirm = can(actor.role, "awb.contents");
  if (!storeIds.length) return { rows: [], total: 0, storeIds, canConfirm };

  const where = queueWhere(storeIds, now);
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(s.parcels)
    .innerJoin(s.orders, eq(s.orders.id, s.parcels.orderId))
    .where(where);
  const parcels = await db
    .select({
      parcelId: s.parcels.id,
      awb: s.parcels.awb,
      carrier: s.parcels.carrier,
      carrierAccountId: s.parcels.carrierAccountId,
      storeId: s.orders.storeId,
      orderId: s.orders.id,
      orderNumber: s.orders.orderNumber,
      orderedAt: s.orders.sourceCreatedAt,
      learnedAt: s.parcels.createdAt,
      bookedAt: s.parcels.bookedAt,
      physicalState: s.parcels.physicalState,
    })
    .from(s.parcels)
    .innerJoin(s.orders, eq(s.orders.id, s.parcels.orderId))
    .where(where)
    // Oldest AWB first: when it was made (Shopify's fulfilment time), else when the app learned it.
    .orderBy(sql`coalesce(${s.parcels.bookedAt}, ${s.parcels.createdAt})`, asc(s.parcels.awb))
    .limit(limit);
  if (!parcels.length) return { rows: [], total: n, storeIds, canConfirm };

  const orderIds = [...new Set(parcels.map((p) => p.orderId))];
  const [fuls, lines, obs, queued] = await Promise.all([
    db
      .select({ orderId: s.shopifyFulfillments.orderId, trackingNumbers: s.shopifyFulfillments.trackingNumbers, lineItems: s.shopifyFulfillments.lineItems, displayStatus: s.shopifyFulfillments.displayStatus })
      .from(s.shopifyFulfillments)
      .where(inArray(s.shopifyFulfillments.orderId, orderIds)),
    db.select({ id: s.orderLines.id, orderId: s.orderLines.orderId, shopifyLineId: s.orderLines.shopifyLineId }).from(s.orderLines).where(inArray(s.orderLines.orderId, orderIds)),
    db
      .select({
        id: s.obligations.id,
        orderId: s.obligations.orderId,
        lineId: s.obligations.lineId,
        componentSku: s.obligations.componentSku,
        componentTitle: s.obligations.componentTitle,
        qtyPerUnit: s.obligations.qtyPerUnit,
        stillOwedQty: s.obligations.stillOwedQty,
        bookedQty: s.obligations.bookedQty,
        status: s.obligations.status,
        createdAt: s.obligations.createdAt,
      })
      .from(s.obligations)
      .where(inArray(s.obligations.orderId, orderIds)),
    // Every queued AWB of these orders (also past `limit`), for "the order's other AWBs".
    db
      .select({ orderId: s.parcels.orderId, awb: s.parcels.awb })
      .from(s.parcels)
      .innerJoin(s.orders, eq(s.orders.id, s.parcels.orderId))
      .where(and(inArray(s.parcels.orderId, orderIds), where)),
  ]);

  const rows: UnconfirmedAwb[] = parcels.map((p) => {
    const oFuls = fuls.filter((f) => f.orderId === p.orderId);
    const oObs = obs.filter((o) => o.orderId === p.orderId);
    const owed = owedLines(oObs);
    const { prefill, shared } = prefillFromFulfillments(
      p.awb,
      oFuls,
      lines.filter((l) => l.orderId === p.orderId),
      oObs,
    );
    const openBy = new Map(owed.map((o) => [o.sku.toUpperCase(), o.open]));
    const capped = prefill.map((l) => ({ sku: l.sku, qty: Math.min(l.qty, openBy.get(l.sku.toUpperCase()) ?? 0) })).filter((l) => l.qty > 0);
    const carrying = oFuls.find((f) => f.trackingNumbers.some((t) => trackingKey(t) === p.awb));
    const otherAwbs = [...new Set(queued.filter((q) => q.orderId === p.orderId && q.awb !== p.awb).map((q) => q.awb))].sort();
    return { ...p, shopifyStatus: carrying?.displayStatus ?? null, prefill: capped, prefillShared: shared, owed, otherAwbs };
  });
  return { rows, total: n, storeIds, canConfirm };
}

/** Number of AWBs waiting for a contents check (for a nav badge or the board). */
export async function unconfirmedAwbCount(db: DB | Executor, actor: Actor, opts: { store?: StoreFilter; now?: Date } = {}): Promise<number> {
  return (await listUnconfirmedAwbs(db, actor, { ...opts, limit: 1 })).total;
}

/** Validate and merge the coordinator's lines (same SKU twice → one line). */
export function cleanContentsLines(lines: unknown): AwbContentsLine[] {
  if (!Array.isArray(lines) || !lines.length) throw new ValidationError("Add at least one SKU and quantity.");
  if (lines.length > AWB_CONTENTS_MAX_LINES) throw new ValidationError(`At most ${AWB_CONTENTS_MAX_LINES} lines per AWB.`);
  const by = new Map<string, number>();
  for (const raw of lines) {
    const r = (raw ?? {}) as { sku?: unknown; qty?: unknown };
    const sku = normSku(r.sku);
    if (!SKU_RE.test(sku)) throw new ValidationError("Each line needs a SKU (letters, numbers, dot or dash).");
    const qty = typeof r.qty === "string" && /^\d+$/.test(r.qty.trim()) ? Number(r.qty.trim()) : r.qty;
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty <= 0 || qty > AWB_CONTENTS_MAX_QTY) throw new ValidationError(`Quantity for ${sku} must be a whole number from 1 to ${AWB_CONTENTS_MAX_QTY}.`);
    by.set(sku, (by.get(sku) ?? 0) + qty);
  }
  for (const [sku, qty] of by) if (qty > AWB_CONTENTS_MAX_QTY) throw new ValidationError(`Quantity for ${sku} must be at most ${AWB_CONTENTS_MAX_QTY}.`);
  return [...by.entries()].map(([sku, qty]) => ({ sku, qty })).sort((a, b) => a.sku.localeCompare(b.sku));
}

export interface ConfirmAwbContentsResult {
  status: "confirmed" | "already_confirmed";
  /** Allocations written (0 when already confirmed). */
  allocations: number;
  awb: string;
  orderNumber: string;
}

/**
 * Record what went in one AWB. Each SKU's quantity is spread over the order's items of that SKU
 * (oldest first), each up to what it still owes and is not already in another AWB.
 *
 * When this AWB would take everything the order still needs while another AWB of the order is
 * not checked yet, it is refused unless `othersEmpty` says nothing went in those AWBs (an empty
 * or spare label): otherwise they would leave the queue with nothing recorded.
 */
export async function confirmAwbContents(
  db: DB,
  actor: Actor,
  parcelId: string,
  linesIn: AwbContentsLine[],
  opts: { now?: Date; othersEmpty?: boolean } = {},
): Promise<ConfirmAwbContentsResult> {
  requireCan(actor, "awb.contents");
  const now = opts.now ?? new Date();
  if (typeof parcelId !== "string" || !/^[0-9a-f-]{36}$/i.test(parcelId)) throw new ValidationError("AWB not found.");
  const lines = cleanContentsLines(linesIn);

  const result = await db.transaction(async (tx) => {
    // Lock the parcel: two people confirming the same AWB at once write it once.
    const [p] = await tx.select().from(s.parcels).where(eq(s.parcels.id, parcelId)).for("update");
    if (!p || p.pieceId !== "") throw new ValidationError("AWB not found.");
    requireStore(actor, p.storeId);
    if (!p.orderId || p.matchStatus !== "matched" || !p.storeId) throw new ValidationError("This AWB is not matched to an order yet.");
    if (p.referenceOnly) throw new ValidationError("This AWB is marked as a label copy, not a parcel.");
    // Only AWBs made outside the app (stores whose default carrier has no API here, i.e. KSA) are
    // confirmed this way. Anything else reads as not found, like it does in the queue.
    const [st] = await tx.select({ defaultCarrier: s.stores.defaultCarrier }).from(s.stores).where(eq(s.stores.id, p.storeId));
    const awbCheckCarriers: readonly string[] = SHOPIFY_STATUS_CARRIERS;
    if (!st?.defaultCarrier || !awbCheckCarriers.includes(st.defaultCarrier)) throw new ValidationError("AWB not found.");
    const [o] = await tx.select({ id: s.orders.id, storeId: s.orders.storeId, orderNumber: s.orders.orderNumber, createdAt: s.orders.sourceCreatedAt, cancelledAt: s.orders.cancelledAt, test: s.orders.test }).from(s.orders).where(eq(s.orders.id, p.orderId));
    if (!o) throw new ValidationError("This AWB is not matched to an order yet.");
    requireStore(actor, o.storeId);
    if (o.cancelledAt) throw new ValidationError(`Order ${o.orderNumber} is cancelled, so there is nothing to confirm.`);
    if (o.test) throw new ValidationError("AWB not found.");
    if (!inOpsWindow(o.createdAt, now)) throw new ValidationError(tooOldMessage());

    const pieceIds = (await tx.select({ id: s.parcels.id }).from(s.parcels).where(eq(s.parcels.parentParcelId, p.id))).map((x) => x.id);
    const existing = await tx
      .select({ qty: s.allocations.qty, sku: s.obligations.componentSku })
      .from(s.allocations)
      .innerJoin(s.obligations, eq(s.obligations.id, s.allocations.obligationId))
      .where(and(eq(s.allocations.status, "active"), inArray(s.allocations.parcelId, [p.id, ...pieceIds])));
    if (existing.length) {
      const have = new Map<string, number>();
      for (const e of existing) have.set(e.sku.toUpperCase(), (have.get(e.sku.toUpperCase()) ?? 0) + e.qty);
      const same = have.size === lines.length && lines.every((l) => have.get(l.sku) === l.qty);
      if (same) return { status: "already_confirmed" as const, allocations: 0, awb: p.awb, orderNumber: o.orderNumber };
      throw new ValidationError(`The contents of AWB ${p.awb} are already recorded. Ask an Operations Specialist to correct them.`);
    }

    const obs = await tx
      .select()
      .from(s.obligations)
      .where(and(eq(s.obligations.orderId, o.id), ne(s.obligations.status, "canceled_refunded")))
      .orderBy(asc(s.obligations.createdAt), asc(s.obligations.id));
    const plan: { ob: (typeof obs)[number]; qty: number }[] = [];
    for (const l of lines) {
      const mine = obs.filter((x) => x.componentSku.toUpperCase() === l.sku);
      if (!mine.length) throw new ValidationError(`${l.sku} is not on order ${o.orderNumber}.`);
      const open = mine.reduce((a, x) => a + openOf(x), 0);
      if (l.qty > open) throw new ValidationError(open ? `Only ${open} × ${l.sku} still owed on order ${o.orderNumber}.` : `${l.sku} on order ${o.orderNumber} is not owed any more (already sent or in another AWB).`);
      let left = l.qty;
      for (const ob of mine) {
        const take = Math.min(left, openOf(ob));
        if (take > 0) plan.push({ ob, qty: take });
        left -= take;
        if (!left) break;
      }
    }

    // The order's other AWBs still waiting for a check (same rules as the queue).
    const others = (
      await tx
        .select({ awb: s.parcels.awb })
        .from(s.parcels)
        .where(and(eq(s.parcels.orderId, o.id), eq(s.parcels.pieceId, ""), eq(s.parcels.matchStatus, "matched"), eq(s.parcels.referenceOnly, false), ne(s.parcels.id, p.id), noActiveAllocation))
        .orderBy(asc(s.parcels.awb))
    ).map((x) => x.awb);
    const openTotal = obs.reduce((a, x) => a + openOf(x), 0);
    const takesAll = plan.reduce((a, x) => a + x.qty, 0) >= openTotal;
    if (takesAll && others.length && !opts.othersEmpty) {
      const list = others.join(", ");
      throw new ValidationError(
        `Nothing would be left for AWB ${list} of order ${o.orderNumber}, which is not checked yet. Keep in ${p.awb} only what is in it, or confirm that nothing went in ${list}.`,
      );
    }

    for (const { ob, qty } of plan) {
      const [ev] = await tx
        .insert(s.evidence)
        .values({
          kind: "packing_manifest",
          storeId: ob.storeId,
          orderId: ob.orderId,
          parcelId: p.id,
          obligationId: ob.id,
          summary: `AWB contents confirmed: ${qty} × ${ob.componentSku} in AWB ${p.awb}`,
          metadata: { qty, source: "logistics_confirmation" },
          submittedBy: actor.id,
          reviewStatus: "accepted",
          reviewedBy: actor.id,
          reviewedAt: now,
        })
        .returning({ id: s.evidence.id });
      // Same reference format as recordPacking(): one active allocation per item and AWB.
      const ref = `${p.carrierAccountId}:${p.awb}::${ob.componentSku}`;
      const ins = await tx
        .insert(s.allocations)
        .values({ parcelId: p.id, obligationId: ob.id, qty, source: "logistics_confirmation", manifestLineRef: ref, evidenceId: ev.id, confirmedBy: actor.id, confirmedAt: now })
        .onConflictDoNothing()
        .returning({ id: s.allocations.id });
      if (!ins.length) throw new ValidationError(`${ob.componentSku} is already recorded on AWB ${p.awb}.`);
    }
    await audit(tx, {
      actorUserId: actor.id,
      actorLabel: actor.name,
      action: "awb_contents_confirm",
      entityType: "parcel",
      entityId: p.id,
      storeId: o.storeId,
      newValue: { awb: p.awb, orderId: o.id, lines, ...(takesAll && others.length ? { othersEmpty: others } : {}) },
    });
    return { status: "confirmed" as const, allocations: plan.length, awb: p.awb, orderNumber: o.orderNumber };
  });
  if (result.status === "confirmed") await reconcile(db);
  return result;
}
