/**
 * Pre-order SKUs (docs/PIVOT.md "Pre-orders"): pure helpers shared by the reconcile engine
 * and src/services/preorder-skus.ts. A SKU marked pre-order for a store (or for all stores)
 * holds every still-owed item of that SKU, before anything is packed, an AWB exists or the
 * order is sent to ALEX, as a pre-order until the SKU is released.
 */

/** preorders.reason of a hold created because the SKU is marked pre-order. */
export const SKU_PREORDER_REASON = "SKU marked pre-order";

/** SKUs are compared upper case and trimmed; letters, digits, dot, dash, underscore, slash; ≤64. */
export const PREORDER_SKU_RE = /^[A-Z0-9][A-Z0-9._/-]{0,63}$/;

export function normalizeSku(v: string): string {
  return v.trim().toUpperCase();
}

export interface SkuMark {
  id: string;
  sku: string;
  storeId: string | null;
  eta: string | null;
  createdAt: Date;
}

/** Index active markings by "SKU|store" ("SKU|" = all stores). */
export function indexMarks<T extends SkuMark>(marks: T[]): Map<string, T> {
  return new Map(marks.map((m) => [`${normalizeSku(m.sku)}|${m.storeId ?? ""}`, m]));
}

/** The active marking that applies to `sku` in `storeId`: the store's own first, else the all-stores one. */
export function markFor<T extends SkuMark>(index: Map<string, T>, sku: string, storeId: string): T | null {
  const k = normalizeSku(sku);
  return index.get(`${k}|${storeId}`) ?? index.get(`${k}|`) ?? null;
}

/**
 * Whether reconcile should hold this item because its SKU is marked: the item is still owed,
 * nothing of it is packed, the order has no AWB yet and it is not with ALEX (an order already
 * on its way, or that ALEX is booking an AWB for, is never pulled back).
 */
export function shouldHoldForSku(x: { demand: number; stillOwed: number; packed: number; orderHasAwb: boolean; withAlex: boolean; test: boolean; cancelled: boolean }): boolean {
  return !x.test && !x.cancelled && x.demand > 0 && x.stillOwed > 0 && x.packed === 0 && !x.orderHasAwb && !x.withAlex;
}

/** Hours after ALEX reports an order processed during which its AWB is still awaited (same as the board's OPENCLAW_REPORTED_HOLD_HOURS). */
export const ALEX_REPORTED_HOURS = 72;

/**
 * Whether an order is with ALEX for the pre-order SKU rule: a hand-off item is open (pending,
 * sent or acknowledged), or ALEX reported it processed in the last ALEX_REPORTED_HOURS and the
 * AWB has not shown up yet.
 */
export function itemKeepsOrderWithAlex(i: { status: string; resultSource: string | null; resultAt: Date | null }, now: Date): boolean {
  if (i.status === "pending" || i.status === "sent" || i.status === "acknowledged") return true;
  return i.status === "processed" && i.resultSource === "openclaw" && !!i.resultAt && now.getTime() - i.resultAt.getTime() < ALEX_REPORTED_HOURS * 3_600_000;
}

/**
 * A hold this marking released earlier is held again only when the SKU was marked again AFTER
 * that release (a person's release of one item is never overridden by an older marking).
 */
export function shouldReopen(pre: { reason: string | null; reservationStatus: string; releasedAt: Date | null }, mark: { createdAt: Date }): boolean {
  return pre.reason === SKU_PREORDER_REASON && pre.reservationStatus === "released" && !!pre.releasedAt && pre.releasedAt < mark.createdAt;
}
