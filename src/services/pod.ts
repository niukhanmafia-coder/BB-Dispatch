/**
 * POD export (docs/PIVOT.md "POD export"): one row per AWB × SKU for a date range, with the
 * quantity and the Shopify order number. Columns: AWB | Quantity | SKU | Order ID.
 *
 * Source, per AWB of an order:
 *  1. confirmed contents first: active allocations (packing manifest, warehouse or Logistics
 *     confirmation; piece-level wins over master-level for the same item, as in
 *     src/domain/quantities.ts);
 *  2. otherwise the Shopify fulfilment's line items against its tracking number(s), expanded to
 *     component SKUs (bundles) like the rest of the app. When one fulfilment carries several
 *     AWBs and none of them is confirmed, the split is unknown: its rows show the AWBs together
 *     ("AWB1 / AWB2") so totals stay right; the KSA AWB check resolves it. Units already
 *     confirmed on some of its AWBs are taken off.
 *
 * Date basis (UAE calendar days, inclusive): "fulfilled" (default) = the Shopify fulfilment date
 * of the AWB, else when the AWB was booked, else when the app learned it; "delivered" = the
 * parcel's delivered time, else Shopify's delivered time (rows without one are left out).
 * Only orders inside the operations window are exported; test and cancelled orders are not.
 *
 * No personal data: AWB, SKU, quantity and order number only.
 */
import { and, eq, gte, inArray, isNull } from "drizzle-orm";
import type { DB, Executor } from "@/db/client";
import * as s from "@/db/schema";
import { localDate, OPS_TZ, zonedToUtc, addDays } from "@/domain/time";
import { opsWindowDays, opsWindowStart, opsWindowStartDate } from "@/domain/window";
import { audit } from "./audit";
import { requireCan, requireStore, ValidationError, type Actor } from "./actor";

export type PodBasis = "fulfilled" | "delivered";
export const POD_BASES: readonly PodBasis[] = ["fulfilled", "delivered"];
export const POD_HEADER = ["AWB", "Quantity", "SKU", "Order ID"] as const;
export const POD_SHEET = "POD";
/** Most rows in one file (the window is at most 90 days; this is a safety cap). */
export const POD_MAX_ROWS = 50_000;

export interface PodRow {
  awb: string;
  quantity: number;
  sku: string;
  /** Shopify order number without the store prefix, e.g. "1001". */
  orderId: string;
  /** The row's date on the chosen basis (UAE day YYYY-MM-DD) and instant. */
  date: string;
  at: Date;
  storeId: string;
  source: "confirmed" | "shopify";
  /** Shopify rows only: one fulfilment carried several AWBs and the split is not confirmed. */
  splitUnconfirmed: boolean;
}

export interface PodQuery {
  from: string;
  to: string;
  /** One store, or every store in `storeIds`. */
  storeId?: string | null;
  /** Stores the caller may see (the route passes the actor's stores). Default: all. */
  storeIds?: string[];
  basis?: PodBasis;
  now?: Date;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isIsoDate(v: string | null | undefined): v is string {
  if (!v || !DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** "#1001" → "1001" (store prefix, else a leading "#", removed). */
export function podOrderId(orderNumber: string, prefix?: string | null): string {
  const n = orderNumber.trim();
  if (prefix && prefix !== "#" && n.startsWith(prefix)) return n.slice(prefix.length).trim();
  return n.replace(/^#+/, "").trim();
}

const up = (v: string) => v.trim().toUpperCase();
const earliest = (...ds: (Date | null | undefined)[]) => {
  const ok = ds.filter((d): d is Date => !!d && !Number.isNaN(d.getTime()));
  return ok.length ? new Date(Math.min(...ok.map((d) => d.getTime()))) : null;
};

/** Validates a POD request against the operations window. Throws ValidationError with a plain message. */
export function validatePodRange(from: string | null | undefined, to: string | null | undefined, now: Date): { from: string; to: string } {
  if (!isIsoDate(from)) throw new ValidationError("Choose a start date (YYYY-MM-DD).");
  if (!isIsoDate(to)) throw new ValidationError("Choose an end date (YYYY-MM-DD).");
  if (from > to) throw new ValidationError("The start date must be on or before the end date.");
  const first = opsWindowStartDate(now);
  const today = localDate(now, OPS_TZ);
  if (from < first) throw new ValidationError(`The start date must be on or after ${first} (the last ${opsWindowDays()} days).`);
  if (to > today) throw new ValidationError(`The end date cannot be after today (${today}).`);
  return { from, to };
}

/**
 * The POD rows for a date range (no permission check: see exportPod). Sorted by date, then AWB,
 * then SKU, then order.
 */
export async function podRows(db: DB | Executor, q: PodQuery): Promise<PodRow[]> {
  const now = q.now ?? new Date();
  const basis: PodBasis = q.basis ?? "fulfilled";
  const fromAt = zonedToUtc(q.from, "00:00", OPS_TZ);
  const toAt = zonedToUtc(addDays(q.to, 1), "00:00", OPS_TZ);
  const inRange = (d: Date | null) => !!d && d.getTime() >= fromAt.getTime() && d.getTime() < toAt.getTime();

  const conds = [gte(s.orders.sourceCreatedAt, opsWindowStart(now)), eq(s.orders.test, false), isNull(s.orders.cancelledAt)];
  if (q.storeId) conds.push(eq(s.orders.storeId, q.storeId));
  if (q.storeIds) conds.push(inArray(s.orders.storeId, q.storeIds.length ? q.storeIds : ["__none__"]));

  const orders = await db.select({ id: s.orders.id, storeId: s.orders.storeId, orderNumber: s.orders.orderNumber }).from(s.orders).where(and(...conds));
  if (!orders.length) return [];
  const orderIds = orders.map((o) => o.id);
  const chunks = <T>(ids: string[], f: (part: string[]) => Promise<T[]>) => Promise.all(Array.from({ length: Math.ceil(ids.length / 1000) }, (_, i) => f(ids.slice(i * 1000, i * 1000 + 1000)))).then((r) => r.flat());

  const [stores, fuls, lines, obs, parcels, allocs] = await Promise.all([
    db.select({ id: s.stores.id, prefix: s.stores.orderPrefix }).from(s.stores),
    chunks(orderIds, (part) =>
      db
        .select({ orderId: s.shopifyFulfillments.orderId, id: s.shopifyFulfillments.shopifyFulfillmentId, status: s.shopifyFulfillments.status, createdAt: s.shopifyFulfillments.createdAtSource, deliveredAt: s.shopifyFulfillments.deliveredAt, trackingNumbers: s.shopifyFulfillments.trackingNumbers, lineItems: s.shopifyFulfillments.lineItems })
        .from(s.shopifyFulfillments)
        .where(inArray(s.shopifyFulfillments.orderId, part)),
    ),
    chunks(orderIds, (part) => db.select({ id: s.orderLines.id, orderId: s.orderLines.orderId, shopifyLineId: s.orderLines.shopifyLineId }).from(s.orderLines).where(inArray(s.orderLines.orderId, part))),
    chunks(orderIds, (part) => db.select({ id: s.obligations.id, orderId: s.obligations.orderId, lineId: s.obligations.lineId, sku: s.obligations.componentSku, qtyPerUnit: s.obligations.qtyPerUnit }).from(s.obligations).where(inArray(s.obligations.orderId, part))),
    chunks(orderIds, (part) =>
      db
        .select({ id: s.parcels.id, orderId: s.parcels.orderId, awb: s.parcels.awb, pieceId: s.parcels.pieceId, parentParcelId: s.parcels.parentParcelId, bookedAt: s.parcels.bookedAt, createdAt: s.parcels.createdAt, deliveredAt: s.parcels.deliveredAt, referenceOnly: s.parcels.referenceOnly, matchStatus: s.parcels.matchStatus })
        .from(s.parcels)
        .where(inArray(s.parcels.orderId, part)),
    ),
    chunks(orderIds, (part) =>
      db
        .select({ parcelId: s.allocations.parcelId, obligationId: s.allocations.obligationId, qty: s.allocations.qty, orderId: s.obligations.orderId })
        .from(s.allocations)
        .innerJoin(s.obligations, eq(s.obligations.id, s.allocations.obligationId))
        .where(and(eq(s.allocations.status, "active"), inArray(s.obligations.orderId, part))),
    ),
  ]);

  // Allocations can sit on parcels bound to the order, or on pieces whose master is; load any missing.
  const parcelById = new Map(parcels.map((p) => [p.id, p]));
  const missing = [...new Set(allocs.map((a) => a.parcelId).filter((id) => !parcelById.has(id)))];
  if (missing.length) {
    const more = await chunks(missing, (part) =>
      db
        .select({ id: s.parcels.id, orderId: s.parcels.orderId, awb: s.parcels.awb, pieceId: s.parcels.pieceId, parentParcelId: s.parcels.parentParcelId, bookedAt: s.parcels.bookedAt, createdAt: s.parcels.createdAt, deliveredAt: s.parcels.deliveredAt, referenceOnly: s.parcels.referenceOnly, matchStatus: s.parcels.matchStatus })
        .from(s.parcels)
        .where(inArray(s.parcels.id, part)),
    );
    for (const p of more) parcelById.set(p.id, p);
  }
  const prefixOf = new Map(stores.map((x) => [x.id, x.prefix]));
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const obById = new Map(obs.map((o) => [o.id, o]));
  const lineByKey = new Map(lines.map((l) => [`${l.orderId}|${l.shopifyLineId}`, l.id]));
  const obsByLine = new Map<string, typeof obs>();
  for (const o of obs) obsByLine.set(o.lineId, [...(obsByLine.get(o.lineId) ?? []), o]);
  const okFul = (st: string | null) => !st || ["SUCCESS", "OPEN", "PENDING"].includes(st.toUpperCase());
  const fulsByOrder = new Map<string, typeof fuls>();
  for (const f of fuls) if (okFul(f.status)) fulsByOrder.set(f.orderId, [...(fulsByOrder.get(f.orderId) ?? []), f]);

  /** Master parcel facts of an AWB on an order (delivered time, booked time). */
  const masterOf = (orderId: string, awb: string) => parcels.find((p) => p.orderId === orderId && p.pieceId === "" && up(p.awb) === awb && !p.referenceOnly);
  const fulsOfAwb = (orderId: string, awb: string) => (fulsByOrder.get(orderId) ?? []).filter((f) => f.trackingNumbers.some((t) => up(t) === awb));
  type ParcelFacts = (typeof parcels)[number];
  const dateOf = (orderId: string, awbs: string[], fallback: ParcelFacts[] = []): Date | null => {
    const fs = awbs.flatMap((a) => fulsOfAwb(orderId, a));
    const found = awbs.map((a) => masterOf(orderId, a)).filter((p): p is NonNullable<typeof p> => !!p);
    const ms = found.length ? found : fallback;
    if (basis === "delivered") {
      const parcelDelivered = ms.map((m) => m.deliveredAt).filter((d): d is Date => !!d);
      if (ms.length && parcelDelivered.length === ms.length) return new Date(Math.max(...parcelDelivered.map((d) => d.getTime())));
      const shopifyDelivered = fs.map((f) => f.deliveredAt).filter((d): d is Date => !!d);
      if (shopifyDelivered.length) return new Date(Math.max(...shopifyDelivered.map((d) => d.getTime())));
      return parcelDelivered.length ? new Date(Math.max(...parcelDelivered.map((d) => d.getTime()))) : null;
    }
    return earliest(...fs.map((f) => f.createdAt)) ?? earliest(...ms.map((m) => m.bookedAt)) ?? earliest(...ms.map((m) => m.createdAt));
  };

  // ---- 1. confirmed contents: (order, AWB) → obligation → qty, piece-level wins over master-level.
  type Acc = { master: number; piece: number };
  const confirmed = new Map<string, Map<string, Acc>>(); // key order|AWB → obligationId → qty
  const allocParcels = new Map<string, ParcelFacts[]>(); // key order|AWB → parcels holding the allocations
  for (const a of allocs) {
    const p = parcelById.get(a.parcelId);
    if (!p || p.referenceOnly) continue;
    const awb = up(p.awb);
    const key = `${a.orderId}|${awb}`;
    const master = p.parentParcelId ? parcelById.get(p.parentParcelId) : undefined;
    allocParcels.set(key, [...(allocParcels.get(key) ?? []), master ?? p]);
    const byOb = confirmed.get(key) ?? new Map<string, Acc>();
    const cur = byOb.get(a.obligationId) ?? { master: 0, piece: 0 };
    if (p.pieceId) cur.piece += a.qty;
    else cur.master += a.qty;
    byOb.set(a.obligationId, cur);
    confirmed.set(key, byOb);
  }

  const out: PodRow[] = [];
  const push = (orderId: string, awbs: string[], sku: string, qty: number, source: PodRow["source"], splitUnconfirmed: boolean) => {
    if (qty <= 0) return;
    const at = dateOf(orderId, awbs, awbs.length === 1 ? allocParcels.get(`${orderId}|${awbs[0]}`) : undefined);
    if (!inRange(at)) return;
    const o = orderById.get(orderId)!;
    out.push({ awb: awbs.join(" / "), quantity: qty, sku, orderId: podOrderId(o.orderNumber, prefixOf.get(o.storeId)), date: localDate(at!, OPS_TZ), at: at!, storeId: o.storeId, source, splitUnconfirmed });
  };

  /** order|AWB|SKU → confirmed qty (to take off Shopify fulfilments that also carry confirmed AWBs). */
  const confirmedSku = new Map<string, number>();
  for (const [key, byOb] of confirmed) {
    const [orderId, awb] = key.split("|");
    const bySku = new Map<string, number>();
    for (const [obId, acc] of byOb) {
      const ob = obById.get(obId);
      if (!ob) continue;
      const qty = acc.piece > 0 ? acc.piece : acc.master;
      bySku.set(ob.sku, (bySku.get(ob.sku) ?? 0) + qty);
    }
    for (const [sku, qty] of bySku) {
      confirmedSku.set(`${orderId}|${awb}|${up(sku)}`, qty);
      push(orderId, [awb], sku, qty, "confirmed", false);
    }
  }

  // ---- 2. Shopify fulfilments: line items against AWBs whose contents are not confirmed.
  for (const [orderId, fs] of fulsByOrder) {
    for (const f of fs) {
      const awbs = [...new Set(f.trackingNumbers.map(up).filter(Boolean))];
      if (!awbs.length) continue;
      const open = awbs.filter((a) => !confirmed.has(`${orderId}|${a}`));
      if (!open.length) continue;
      const done = awbs.filter((a) => confirmed.has(`${orderId}|${a}`));
      const bySku = new Map<string, number>();
      for (const li of f.lineItems) {
        const lineId = lineByKey.get(`${orderId}|${li.shopifyLineId}`);
        if (!lineId || !(li.quantity > 0)) continue;
        for (const ob of obsByLine.get(lineId) ?? []) bySku.set(ob.sku, (bySku.get(ob.sku) ?? 0) + li.quantity * ob.qtyPerUnit);
      }
      for (const [sku, qty] of bySku) {
        const already = done.reduce((n, a) => n + (confirmedSku.get(`${orderId}|${a}|${up(sku)}`) ?? 0), 0);
        push(orderId, open, sku, qty - already, "shopify", open.length > 1);
      }
    }
  }

  // Merge rows that ended up identical in key (e.g. two fulfilments of the same AWB).
  const merged = new Map<string, PodRow>();
  for (const r of out) {
    const k = `${r.awb}|${up(r.sku)}|${r.orderId}|${r.storeId}|${r.source}`;
    const cur = merged.get(k);
    if (cur) {
      cur.quantity += r.quantity;
      if (r.at < cur.at) Object.assign(cur, { at: r.at, date: r.date });
    } else merged.set(k, { ...r });
  }
  return [...merged.values()].sort((a, b) => a.at.getTime() - b.at.getTime() || a.awb.localeCompare(b.awb) || a.sku.localeCompare(b.sku) || a.orderId.localeCompare(b.orderId, undefined, { numeric: true }));
}

/** POD_<from>_<to>.xlsx */
export const podFilename = (from: string, to: string) => `POD_${from}_${to}.xlsx`;

/** Builds the .xlsx (sheet "POD"; header AWB | Quantity | SKU | Order ID; AWB and Order ID as text). Server only. */
export async function podWorkbook(rows: Pick<PodRow, "awb" | "quantity" | "sku" | "orderId">[]): Promise<Uint8Array> {
  const mod = await import("exceljs");
  const ExcelJS = (mod as unknown as { default?: typeof mod }).default ?? mod;
  const wb = new ExcelJS.Workbook();
  wb.creator = "BB Dispatch";
  const ws = wb.addWorksheet(POD_SHEET, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = [
    { header: POD_HEADER[0], key: "awb", width: 22, style: { numFmt: "@" } },
    { header: POD_HEADER[1], key: "quantity", width: 10 },
    { header: POD_HEADER[2], key: "sku", width: 20, style: { numFmt: "@" } },
    { header: POD_HEADER[3], key: "orderId", width: 14, style: { numFmt: "@" } },
  ];
  ws.getRow(1).font = { bold: true };
  for (const r of rows) {
    const row = ws.addRow({ awb: String(r.awb), quantity: r.quantity, sku: String(r.sku), orderId: String(r.orderId) });
    for (const c of [1, 3, 4]) {
      const cell = row.getCell(c);
      cell.numFmt = "@";
      cell.value = String(cell.value ?? "");
    }
  }
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

export interface PodExportParams {
  from: string | null | undefined;
  to: string | null | undefined;
  store?: string | null;
  basis?: string | null;
  now?: Date;
}

/** Parses the basis; null for an unknown value (default "fulfilled"). */
export function parsePodBasis(v: string | null | undefined): PodBasis | null {
  if (!v) return "fulfilled";
  return (POD_BASES as readonly string[]).includes(v) ? (v as PodBasis) : null;
}

/**
 * The whole export for a signed-in actor: docs.download, store scope, window-checked range,
 * audited (counts and parameters only). Returns the file bytes and name.
 */
export async function exportPod(db: DB, actor: Actor, p: PodExportParams): Promise<{ filename: string; body: Uint8Array; rows: number; basis: PodBasis }> {
  requireCan(actor, "docs.download");
  const now = p.now ?? new Date();
  const basis = parsePodBasis(p.basis);
  if (!basis) throw new ValidationError("Choose fulfilled date or delivered date.");
  const { from, to } = validatePodRange(p.from, p.to, now);
  const store = p.store && p.store !== "all" ? p.store : null;
  if (store) {
    const [st] = await db.select({ id: s.stores.id }).from(s.stores).where(eq(s.stores.id, store));
    if (!st) throw new ValidationError("Unknown store.");
    requireStore(actor, store);
  }
  const rows = await podRows(db, { from, to, storeId: store, storeIds: actor.storeIds, basis, now });
  if (rows.length > POD_MAX_ROWS) throw new ValidationError(`Too many rows (${rows.length}). Choose a shorter date range.`);
  const body = await podWorkbook(rows);
  const filename = podFilename(from, to);
  await audit(db, {
    actorUserId: actor.id,
    actorLabel: actor.name,
    action: "export_pod_xlsx",
    entityType: "export",
    entityId: filename,
    storeId: store,
    newValue: { from, to, basis, store: store ?? "all", rows: rows.length, orderWindowDays: opsWindowDays() },
  });
  return { filename, body, rows: rows.length, basis };
}
