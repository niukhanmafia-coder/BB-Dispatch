/**
 * Pre-order SKUs (docs/PIVOT.md "Pre-orders"). The team marks a SKU as pre-order for one store
 * or for all stores, with an ETA and a short note. Reconcile (src/reconcile/engine.ts) then holds
 * every still-owed item of that SKU (nothing packed, no AWB yet) as a pre-order: a `preorders`
 * row with reason "SKU marked pre-order". Releasing the SKU releases those rows, and the orders
 * move back to Ready on the same reconcile.
 *
 * Reads: queue.view. Writes: preorder.release (Admin / Owner, Operations Specialist), audited,
 * store-scoped; an all-stores marking needs every store.
 */
import { and, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { DB, Executor } from "@/db/client";
import * as s from "@/db/schema";
import { normalizeSku, PREORDER_SKU_RE, SKU_PREORDER_REASON } from "@/domain/preorder-skus";
import { localDate, OPS_TZ } from "@/domain/time";
import { opsWindowStart } from "@/domain/window";
import { reconcile } from "@/reconcile/engine";
import { audit } from "./audit";
import { requireCan, requireStore, ValidationError, type Actor } from "./actor";
import { storeScope, type StoreFilter } from "./queries";

export const PREORDER_NOTE_MAX = 200;
const DAY = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const clean = (v: unknown, max: number) =>
  String(v ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, max);

function validSku(v: string): string {
  const sku = normalizeSku(v);
  if (!PREORDER_SKU_RE.test(sku)) throw new ValidationError("Enter a SKU (letters, numbers, dot, dash; up to 64 characters).");
  return sku;
}
function validEta(v: string | null | undefined): string | null {
  const x = (v ?? "").trim();
  if (!x) return null;
  if (!DATE_RE.test(x) || Number.isNaN(Date.parse(`${x}T00:00:00Z`)) || new Date(`${x}T00:00:00Z`).toISOString().slice(0, 10) !== x) throw new ValidationError("ETA must be a date (YYYY-MM-DD).");
  return x;
}

/** The marking's store must be the actor's; an all-stores marking (null) needs every store. */
async function requireMarkingScope(db: Executor, actor: Actor, storeId: string | null) {
  if (storeId) {
    const [st] = await db.select({ id: s.stores.id }).from(s.stores).where(eq(s.stores.id, storeId));
    if (!st) throw new ValidationError("Unknown store.");
    requireStore(actor, storeId);
    return;
  }
  const all = await db.select({ id: s.stores.id }).from(s.stores);
  for (const st of all) requireStore(actor, st.id);
}

const visibleTo = (actor: Actor, store: StoreFilter | undefined): SQL => {
  const stores = storeScope(actor, store);
  return or(isNull(s.preorderSkus.storeId), inArray(s.preorderSkus.storeId, stores))!;
};

// ------------------------------------------------------------------ reads

export interface HeldOrder {
  orderId: string;
  orderNumber: string;
  storeId: string;
  /** Units of this SKU held on the order. */
  units: number;
  orderedAt: Date;
  /** Whole days since the order was placed. */
  waitedDays: number;
  /** "sku": held because the SKU is marked pre-order; "shopify": a Shopify pre-order line. */
  source: "sku" | "shopify";
  eta: string | null;
}

export interface HeldSku {
  sku: string;
  orders: HeldOrder[];
  orderCount: number;
  units: number;
  oldestWaitDays: number;
  /** Earliest ETA among the held items (the marking's ETA for SKU holds). */
  eta: string | null;
  etaOverdue: boolean;
  /** Active markings for this SKU the actor can see. */
  markingIds: string[];
}

/**
 * Orders held as pre-orders, grouped by component SKU (Shopify pre-order lines included):
 * open preorders rows of still-owed items, in the operations window, in the actor's stores.
 */
export async function heldOrdersBySku(db: DB, actor: Actor, opts: { store?: StoreFilter; now?: Date } = {}): Promise<HeldSku[]> {
  requireCan(actor, "queue.view");
  const now = opts.now ?? new Date();
  const stores = storeScope(actor, opts.store);
  const today = localDate(now, OPS_TZ);
  const rows = await db
    .select({
      sku: s.obligations.componentSku,
      units: s.obligations.stillOwedQty,
      reason: s.preorders.reason,
      eta: s.preorders.currentPromisedDate,
      orderId: s.orders.id,
      orderNumber: s.orders.orderNumber,
      storeId: s.orders.storeId,
      orderedAt: s.orders.sourceCreatedAt,
    })
    .from(s.preorders)
    .innerJoin(s.obligations, eq(s.obligations.id, s.preorders.obligationId))
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .where(
      and(
        ne(s.preorders.reservationStatus, "released"),
        eq(s.obligations.status, "preorder"),
        inArray(s.orders.storeId, stores),
        eq(s.orders.test, false),
        isNull(s.orders.cancelledAt),
        sql`${s.orders.sourceCreatedAt} >= ${opsWindowStart(now)}`,
      ),
    );
  const marks = await db
    .select({ id: s.preorderSkus.id, sku: s.preorderSkus.sku })
    .from(s.preorderSkus)
    .where(and(eq(s.preorderSkus.active, true), visibleTo(actor, opts.store)));
  const bySku = new Map<string, HeldOrder[]>();
  for (const r of rows) {
    const sku = normalizeSku(r.sku);
    const list = bySku.get(sku) ?? [];
    const same = list.find((x) => x.orderId === r.orderId);
    if (same) {
      same.units += r.units;
      if (r.reason === SKU_PREORDER_REASON) same.source = "sku";
      continue;
    }
    list.push({
      orderId: r.orderId,
      orderNumber: r.orderNumber,
      storeId: r.storeId,
      units: r.units,
      orderedAt: r.orderedAt,
      waitedDays: Math.max(0, Math.floor((now.getTime() - r.orderedAt.getTime()) / DAY)),
      source: r.reason === SKU_PREORDER_REASON ? "sku" : "shopify",
      eta: r.eta,
    });
    bySku.set(sku, list);
  }
  const out: HeldSku[] = [];
  for (const [sku, orders] of bySku) {
    orders.sort((a, b) => a.orderedAt.getTime() - b.orderedAt.getTime());
    const etas = orders.map((o) => o.eta).filter((d): d is string => !!d).sort();
    out.push({
      sku,
      orders,
      orderCount: orders.length,
      units: orders.reduce((a, o) => a + o.units, 0),
      oldestWaitDays: Math.max(...orders.map((o) => o.waitedDays)),
      eta: etas[0] ?? null,
      etaOverdue: !!etas[0] && etas[0] < today,
      markingIds: marks.filter((m) => normalizeSku(m.sku) === sku).map((m) => m.id),
    });
  }
  return out.sort((a, b) => b.oldestWaitDays - a.oldestWaitDays || a.sku.localeCompare(b.sku));
}

export interface PreorderSkuRow {
  id: string;
  sku: string;
  /** null = all stores */
  storeId: string | null;
  eta: string | null;
  note: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
  releasedAt: Date | null;
  etaOverdue: boolean;
  /** Orders / units held by this marking (its store, or every store in scope for an all-stores marking). */
  held: { orders: number; units: number; oldestWaitDays: number | null };
}

/** Pre-order SKUs the actor can see (active first, then released, newest first). */
export async function listPreorderSkus(db: DB, actor: Actor, opts: { store?: StoreFilter; now?: Date; includeReleased?: boolean } = {}): Promise<PreorderSkuRow[]> {
  requireCan(actor, "queue.view");
  const now = opts.now ?? new Date();
  const today = localDate(now, OPS_TZ);
  const rows = await db
    .select()
    .from(s.preorderSkus)
    .where(and(visibleTo(actor, opts.store), opts.includeReleased ? undefined : eq(s.preorderSkus.active, true)))
    .orderBy(sql`${s.preorderSkus.active} desc, ${s.preorderSkus.createdAt} desc`)
    .limit(500);
  const held = await heldOrdersBySku(db, actor, { store: opts.store, now });
  const heldBy = new Map(held.map((h) => [h.sku, h]));
  return rows.map((r) => {
    const h = r.active ? heldBy.get(r.sku) : undefined;
    const mine = (h?.orders ?? []).filter((o) => o.source === "sku" && (!r.storeId || o.storeId === r.storeId));
    return {
      id: r.id,
      sku: r.sku,
      storeId: r.storeId,
      eta: r.eta,
      note: r.note,
      active: r.active,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      releasedAt: r.releasedAt,
      etaOverdue: r.active && !!r.eta && r.eta < today,
      held: { orders: mine.length, units: mine.reduce((a, o) => a + o.units, 0), oldestWaitDays: mine.length ? Math.max(...mine.map((o) => o.waitedDays)) : null },
    };
  });
}

// ------------------------------------------------------------------ writes

/**
 * Mark a SKU as pre-order for a store (or all stores, storeId null). When an active marking
 * already exists for that SKU and store, its ETA and note are updated instead.
 */
export async function addPreorderSku(db: DB, actor: Actor, input: { sku: string; storeId: string | null; eta?: string | null; note?: string | null }): Promise<{ id: string; created: boolean }> {
  requireCan(actor, "preorder.release");
  const sku = validSku(input.sku);
  const eta = validEta(input.eta);
  const note = clean(input.note, PREORDER_NOTE_MAX) || null;
  const storeId = input.storeId?.trim() || null;
  const res = await db.transaction(async (tx) => {
    await requireMarkingScope(tx, actor, storeId);
    const [existing] = await tx
      .select()
      .from(s.preorderSkus)
      .where(and(eq(s.preorderSkus.sku, sku), eq(s.preorderSkus.active, true), storeId ? eq(s.preorderSkus.storeId, storeId) : isNull(s.preorderSkus.storeId)));
    if (existing) {
      await tx.update(s.preorderSkus).set({ eta, note, updatedAt: new Date() }).where(eq(s.preorderSkus.id, existing.id));
      await syncHeldEta(tx, existing.sku, existing.storeId, eta);
      await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "preorder_sku_update", entityType: "preorder_sku", entityId: existing.id, storeId, oldValue: { sku, eta: existing.eta }, newValue: { sku, eta, note: !!note } });
      return { id: existing.id, created: false };
    }
    const [row] = await tx.insert(s.preorderSkus).values({ sku, storeId, eta, note, createdBy: actor.id }).returning({ id: s.preorderSkus.id });
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "preorder_sku_add", entityType: "preorder_sku", entityId: row.id, storeId, newValue: { sku, store: storeId ?? "all", eta, note: !!note } });
    return { id: row.id, created: true };
  });
  await reconcile(db);
  return res;
}

async function activeMarking(db: Executor, actor: Actor, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ValidationError("Pre-order SKU not found.");
  const [m] = await db.select().from(s.preorderSkus).where(eq(s.preorderSkus.id, id));
  if (!m) throw new ValidationError("Pre-order SKU not found.");
  await requireMarkingScope(db, actor, m.storeId);
  if (!m.active) throw new ValidationError("This SKU was already released.");
  return m;
}

/** Held items of this marking (not released, still SKU holds). */
function heldRowsCondition(sku: string, storeId: string | null): SQL {
  return and(
    eq(s.preorders.reason, SKU_PREORDER_REASON),
    ne(s.preorders.reservationStatus, "released"),
    storeId ? eq(s.preorders.storeId, storeId) : undefined,
    inArray(s.preorders.obligationId, sql`(select ${s.obligations.id} from ${s.obligations} where upper(${s.obligations.componentSku}) = ${sku})`),
  )!;
}

/** Keep the held items' current ETA in step with their marking (the store's own marking wins). */
async function syncHeldEta(db: Executor, sku: string, storeId: string | null, eta: string | null) {
  let cond = heldRowsCondition(sku, storeId);
  if (!storeId) {
    const own = await db.select({ storeId: s.preorderSkus.storeId }).from(s.preorderSkus).where(and(eq(s.preorderSkus.sku, sku), eq(s.preorderSkus.active, true), sql`${s.preorderSkus.storeId} is not null`));
    const skip = own.map((o) => o.storeId!).filter(Boolean);
    if (skip.length) cond = and(cond, sql`${s.preorders.storeId} not in (${sql.join(skip.map((x) => sql`${x}`), sql`, `)})`)!;
  }
  await db.update(s.preorders).set({ currentPromisedDate: eta, updatedAt: new Date() }).where(cond);
}

/** Change the ETA (and optionally the note) of an active pre-order SKU. */
export async function updatePreorderSkuEta(db: DB, actor: Actor, input: { id: string; eta: string | null; note?: string | null }) {
  requireCan(actor, "preorder.release");
  const eta = validEta(input.eta);
  await db.transaction(async (tx) => {
    const m = await activeMarking(tx, actor, input.id);
    const patch: Partial<typeof s.preorderSkus.$inferInsert> = { eta, updatedAt: new Date() };
    if (input.note !== undefined) patch.note = clean(input.note, PREORDER_NOTE_MAX) || null;
    await tx.update(s.preorderSkus).set(patch).where(eq(s.preorderSkus.id, m.id));
    await syncHeldEta(tx, m.sku, m.storeId, eta);
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "preorder_sku_eta", entityType: "preorder_sku", entityId: m.id, storeId: m.storeId, oldValue: { sku: m.sku, eta: m.eta }, newValue: { sku: m.sku, eta } });
  });
  await reconcile(db);
}

/**
 * Release a pre-order SKU: the marking ends and the items it held are released (unless another
 * active marking still covers their store). The orders move back to Ready on this reconcile.
 */
export async function releasePreorderSku(db: DB, actor: Actor, input: { id: string; at?: Date }): Promise<{ released: number }> {
  requireCan(actor, "preorder.release");
  const at = input.at ?? new Date();
  const released = await db.transaction(async (tx) => {
    const m = await activeMarking(tx, actor, input.id);
    await tx.update(s.preorderSkus).set({ active: false, releasedAt: at, releasedBy: actor.id, updatedAt: at }).where(eq(s.preorderSkus.id, m.id));
    // Stores still covered by another active marking of this SKU keep their holds.
    const others = await tx.select({ storeId: s.preorderSkus.storeId }).from(s.preorderSkus).where(and(eq(s.preorderSkus.sku, m.sku), eq(s.preorderSkus.active, true)));
    if (others.some((o) => o.storeId === null)) {
      await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "preorder_sku_release", entityType: "preorder_sku", entityId: m.id, storeId: m.storeId, newValue: { sku: m.sku, released: 0, stillMarkedForAllStores: true } });
      return 0;
    }
    let cond = heldRowsCondition(m.sku, m.storeId);
    const keep = others.map((o) => o.storeId!).filter(Boolean);
    if (keep.length) cond = and(cond, sql`${s.preorders.storeId} not in (${sql.join(keep.map((x) => sql`${x}`), sql`, `)})`)!;
    const rows = await tx.update(s.preorders).set({ reservationStatus: "released", releasedAt: at, releasedBy: actor.id, updatedAt: at }).where(cond).returning({ id: s.preorders.id });
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "preorder_sku_release", entityType: "preorder_sku", entityId: m.id, storeId: m.storeId, newValue: { sku: m.sku, released: rows.length } });
    return rows.length;
  });
  await reconcile(db, { now: at });
  return { released };
}
