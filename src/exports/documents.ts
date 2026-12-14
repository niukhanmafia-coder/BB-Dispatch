/**
 * Dispatch documents. All read-only and generated from verified state.
 *
 * Data minimisation: default exports contain no customer names, phone numbers, emails,
 * street addresses, payment details or consignee ID values — only operational fields.
 * The app never stores street addresses, so the invoice leaves the consignee block to
 * the carrier's AWB.
 *
 * Operations window (owner's rule): documents and exports only cover orders placed in the
 * last 90 days; older orders are never exported.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import type { Actor } from "@/services/actor";
import { requireCan, ValidationError } from "@/services/actor";
import { bucketCondition, inOrderWindow, storeScope, type Bucket, type StoreFilter } from "@/services/queries";
import { inOpsWindow, tooOldMessage } from "@/domain/window";
import { toCsv } from "@/lib/csv";
import { formatInZone, localDate } from "@/domain/time";

/** Shopify-style Orders CSV (one row per physical SKU still owed). */
export async function ordersCsv(db: DB, actor: Actor, opts: { store: StoreFilter; bucket: Bucket; now?: Date }) {
  requireCan(actor, "docs.download");
  const now = opts.now ?? new Date();
  const rows = await db
    .select({
      store: s.orders.storeId,
      name: s.orders.orderNumber,
      createdAt: s.orders.sourceCreatedAt,
      financial: s.orders.financialStatus,
      fulfillment: s.orders.shopifyFulfillmentStatus,
      country: s.orders.shippingCountry,
      city: s.orders.shippingCity,
      lane: s.orders.laneId,
      lineSku: s.orderLines.sku,
      sku: s.obligations.componentSku,
      title: s.obligations.componentTitle,
      ordered: s.obligations.orderedQty,
      owed: s.obligations.stillOwedQty,
      status: s.obligations.status,
      dueBy: s.obligations.dueBy,
      runDate: s.obligations.runDate,
      runSlot: s.obligations.runSlot,
    })
    .from(s.obligations)
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .innerJoin(s.orderLines, eq(s.orderLines.id, s.obligations.lineId))
    .where(and(inArray(s.obligations.storeId, storeScope(actor, opts.store)), eq(s.orders.test, false), inOrderWindow(now), bucketCondition(opts.bucket, now)))
    .orderBy(asc(s.obligations.dueBy), asc(s.orders.sourceCreatedAt));
  const headers = ["Store", "Name", "Created at", "Financial Status", "Fulfillment Status", "Shipping Country", "Shipping City", "Lane", "Lineitem sku (sold)", "Physical sku", "Lineitem name", "Lineitem quantity", "Still owed", "Dispatch status", "Due by (GST)", "Run"];
  const body = rows.map((r) => [r.store.toUpperCase(), r.name, formatInZone(r.createdAt), r.financial, r.fulfillment, r.country, r.city, r.lane, r.lineSku, r.sku, r.title, r.ordered, r.owed, r.status, r.dueBy ? formatInZone(r.dueBy) : "", r.runDate ? `${r.runDate} ${r.runSlot ?? ""}` : ""]);
  return { filename: `orders-${opts.store}-${opts.bucket}-${localDate(now)}.csv`, csv: toCsv(headers, body), rows: rows.length };
}

/** Packing list for one carrier account and run (or every open run when date is omitted). */
export async function packingList(db: DB, actor: Actor, opts: { carrierAccountId: string; runDate?: string; runSlot?: string; store: StoreFilter; now?: Date }) {
  requireCan(actor, "docs.download");
  const conds = [
    inArray(s.obligations.storeId, storeScope(actor, opts.store)),
    eq(s.orders.test, false),
    inOrderWindow(opts.now ?? new Date()),
    inArray(s.obligations.status, ["ready", "booked_no_pickup"] as s.ObligationStatus[]),
  ];
  const rows = await db
    .select({ ob: s.obligations, order: s.orders, lineSku: s.orderLines.sku })
    .from(s.obligations)
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .innerJoin(s.orderLines, eq(s.orderLines.id, s.obligations.lineId))
    .where(and(...conds))
    .orderBy(asc(s.orders.sourceCreatedAt), asc(s.obligations.componentSku));
  const filtered = rows.filter(
    (r) => (r.order.laneId ?? "").startsWith(`${opts.carrierAccountId}:`) && (!opts.runDate || r.ob.runDate === opts.runDate) && (!opts.runSlot || r.ob.runSlot === opts.runSlot),
  );
  const parcels = filtered.length
    ? await db.select({ orderId: s.parcels.orderId, awb: s.parcels.awb }).from(s.parcels).where(and(inArray(s.parcels.orderId, [...new Set(filtered.map((r) => r.order.id))]), eq(s.parcels.pieceId, ""), eq(s.parcels.referenceOnly, false)))
    : [];
  const orders = new Map<string, { orderId: string; store: string; orderNumber: string; country: string | null; awbs: string[]; consignee: string; lines: { sku: string; title: string; qty: number; fromBundle: string | null; washer: boolean }[] }>();
  for (const r of filtered) {
    const cur = orders.get(r.order.id) ?? {
      orderId: r.order.id,
      store: r.order.storeId,
      orderNumber: r.order.orderNumber,
      country: r.order.shippingCountry,
      awbs: parcels.filter((p) => p.orderId === r.order.id).map((p) => p.awb),
      consignee: r.order.consigneeIdStatus,
      lines: [],
    };
    cur.lines.push({ sku: r.ob.componentSku, title: r.ob.componentTitle, qty: r.ob.stillOwedQty, fromBundle: r.ob.isBundleComponent ? r.lineSku : null, washer: r.ob.isWasher });
    orders.set(r.order.id, cur);
  }
  const totals = new Map<string, number>();
  for (const o of orders.values()) for (const l of o.lines) totals.set(l.sku, (totals.get(l.sku) ?? 0) + l.qty);
  return { orders: [...orders.values()], totals: [...totals.entries()].sort(), generatedAt: new Date() };
}

export const KWD_DECIMALS = 3;

/** Commercial invoice for a Kuwait shipment: KWD values, HS codes, origin China. */
export async function kuwaitInvoice(db: DB, actor: Actor, orderId: string, now = new Date()) {
  requireCan(actor, "docs.download");
  const [order] = await db.select().from(s.orders).where(eq(s.orders.id, orderId));
  if (!order || !actor.storeIds.includes(order.storeId)) return null;
  if (!inOpsWindow(order.sourceCreatedAt, now)) throw new ValidationError(tooOldMessage());
  if (order.shippingCountry !== "KW") throw new ValidationError("The Kuwait invoice is only for orders shipping to Kuwait");
  const obs = await db.select().from(s.obligations).where(eq(s.obligations.orderId, orderId)).orderBy(asc(s.obligations.componentSku));
  const skus = await db.select().from(s.skus).where(inArray(s.skus.sku, obs.length ? obs.map((o) => o.componentSku) : ["-"]));
  const parcels = await db.select({ awb: s.parcels.awb, declaredValue: s.parcels.declaredValue, declaredCurrency: s.parcels.declaredCurrency }).from(s.parcels).where(and(eq(s.parcels.orderId, orderId), eq(s.parcels.pieceId, "")));
  const missing: string[] = [];
  // Invoice what is going in this shipment: components that are ready or booked. Owed parts
  // held back (e.g. washer out of stock under the FPA exception) are not declared.
  const shipping = obs.filter((o) => (o.status === "ready" || o.status === "booked_no_pickup") && o.stillOwedQty > 0);
  const basis = shipping.length ? "shipment" : "order";
  const lines = (shipping.length ? shipping : obs.filter((o) => o.orderedQty - o.canceledQty > 0))
    .map((o) => {
      const sku = skus.find((x) => x.sku === o.componentSku);
      const unit = sku?.standaloneValue?.KWD ?? null;
      if (!sku?.hsCode) missing.push(`${o.componentSku}: HS code`);
      if (!unit) missing.push(`${o.componentSku}: KWD value`);
      const qty = basis === "shipment" ? o.stillOwedQty : o.orderedQty - o.canceledQty;
      const unitMinor = unit ? Math.round(Number(unit) * 1000) : 0;
      return { sku: o.componentSku, description: sku?.title ?? o.componentTitle, hsCode: sku?.hsCode ?? "", origin: countryName(sku?.countryOfOrigin ?? "CN"), qty, unitKwd: (unitMinor / 1000).toFixed(KWD_DECIMALS), totalKwd: ((unitMinor * qty) / 1000).toFixed(KWD_DECIMALS), minor: unitMinor * qty };
    });
  const total = (lines.reduce((a, l) => a + l.minor, 0) / 1000).toFixed(KWD_DECIMALS);
  return { order, lines, total, basis, heldBack: shipping.length ? obs.filter((o) => o.stillOwedQty > 0 && !shipping.includes(o)).map((o) => `${o.stillOwedQty}× ${o.componentSku}`) : [], currency: "KWD", awbs: parcels.map((p) => p.awb), missing, generatedAt: new Date() };
}

function countryName(code: string) {
  return ({ CN: "China", AE: "United Arab Emirates", SA: "Saudi Arabia", US: "United States" } as Record<string, string>)[code] ?? code;
}
