/**
 * THE single writer for Shopify demand and carrier shipments. Every path that brings
 * orders or parcels into the database (live sync, demo fixtures, CSV import) goes
 * through these functions. Upserts are idempotent and keyed on external identity:
 *   orders  (store_id, shopify_order_id)      lines (store_id, shopify_line_id)
 *   parcels (carrier_account_id, awb, piece)  events (carrier_account_id, dedupe_key)
 * Older snapshots never overwrite newer ones (sourceUpdatedAt guard).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { Executor } from "@/db/client";
import * as s from "@/db/schema";
import type { NormalizedOrder, NormalizedShipment } from "@/adapters/types";
import { mapCarrierStatus } from "@/domain/handover";
import { cleanTrackingNumber } from "@/domain/awb";
import { isWasherSku } from "@/domain/washers";
import { SHOPIFY_STATUS_CARRIERS, shopifyEventDedupeKey, shopifyFulfillmentEvents } from "@/domain/shopify-fulfillment-status";

export interface RoutingContext {
  lanes: { id: string; carrierAccountId: string; warehouseId: string; destinationCountry: string; active: boolean }[];
  accounts: { id: string; carrier: s.Carrier; storeIds: string[] }[];
  components: { parentSku: string; componentSku: string; qtyPerUnit: number; policy: s.BundlePolicy; active: boolean }[];
  skus: Map<string, { title: string; category: string }>;
  /**
   * Store defaults (stores.default_carrier / default_carrier_account_id): the carrier a Shopify
   * fulfilment's AWB belongs to when its tracking company names no known carrier (KSA: GeoHaul).
   * Optional so hand-built contexts keep working (no fallback then).
   */
  storeDefaults?: Map<string, { carrier: s.Carrier | null; carrierAccountId: string | null }>;
  /** Status mappings, for the events made from a Shopify fulfilment status (optional). */
  mappings?: { carrier: s.Carrier; rawCode: string; mappedStatus: s.CanonicalStatus; verified: boolean }[];
}

export async function loadRoutingContext(db: Executor): Promise<RoutingContext> {
  const [lanes, accounts, components, skus, stores, mappings] = await Promise.all([
    db.select().from(s.lanes),
    db.select().from(s.carrierAccounts),
    db.select().from(s.bundleComponents).where(eq(s.bundleComponents.active, true)),
    db.select().from(s.skus),
    db.select({ id: s.stores.id, carrier: s.stores.defaultCarrier, carrierAccountId: s.stores.defaultCarrierAccountId }).from(s.stores),
    db.select({ carrier: s.statusMappings.carrier, rawCode: s.statusMappings.rawCode, mappedStatus: s.statusMappings.mappedStatus, verified: s.statusMappings.verified }).from(s.statusMappings),
  ]);
  return {
    lanes,
    accounts: accounts.map((a) => ({ id: a.id, carrier: a.carrier, storeIds: a.storeIds })),
    components,
    skus: new Map(skus.map((k) => [k.sku, { title: k.title, category: k.category }])),
    storeDefaults: new Map(stores.map((x) => [x.id, { carrier: x.carrier ?? null, carrierAccountId: x.carrierAccountId ?? null }])),
    mappings,
  };
}

/** Store + destination country → lane. Store, country, warehouse and carrier are separate facts. */
export function resolveLane(ctx: RoutingContext, storeId: string, country: string | null, preferredCarrier?: string | null) {
  if (!country) return null;
  const accountIds = ctx.accounts.filter((a) => a.storeIds.includes(storeId)).map((a) => a.id);
  const candidates = ctx.lanes.filter((l) => l.active && l.destinationCountry === country && accountIds.includes(l.carrierAccountId));
  const carrierOf = (l: { carrierAccountId: string }) => ctx.accounts.find((a) => a.id === l.carrierAccountId)?.carrier;
  if (preferredCarrier) {
    const pref = candidates.find((l) => carrierOf(l) === preferredCarrier);
    if (pref) return pref;
  }
  // Default lane: SMSA (the established SOP) before other carriers; then by id for stability.
  candidates.sort((a, b) => (carrierOf(a) === "smsa" ? 0 : 1) - (carrierOf(b) === "smsa" ? 0 : 1) || a.id.localeCompare(b.id));
  return candidates[0] ?? null;
}

export function componentsFor(ctx: RoutingContext, sku: string | null, title: string) {
  if (!sku) return [{ componentSku: `NOSKU`, componentTitle: title, qtyPerUnit: 1, isBundle: false, policy: "none" as s.BundlePolicy }];
  const comps = ctx.components.filter((c) => c.parentSku === sku);
  if (!comps.length) return [{ componentSku: sku, componentTitle: ctx.skus.get(sku)?.title ?? title, qtyPerUnit: 1, isBundle: false, policy: "none" as s.BundlePolicy }];
  return comps.map((c) => ({
    componentSku: c.componentSku,
    componentTitle: ctx.skus.get(c.componentSku)?.title ?? c.componentSku,
    qtyPerUnit: c.qtyPerUnit,
    isBundle: true,
    policy: c.policy,
  }));
}

export function carrierFromCompany(company: string | null): s.Carrier | null {
  if (!company) return null;
  // "SMSA", "SMSA Express", "SMSAExpress", Arabic "سمسا".
  if (/smsa|سمسا/i.test(company)) return "smsa";
  if (/geo\s*haul/i.test(company)) return "geohaul";
  return null;
}

/**
 * Tracking companies that are real carriers this app does not track (no account here). Their
 * AWBs are not given to the store's default carrier: SMSA would never know them, and the parcel
 * would sit at "AWB created" for ever.
 */
const OTHER_CARRIERS = /\b(aramex|dhl|fed\s*ex|ups|usps|emirates\s*post|imile|naqel|j\s*&\s*t|jnt|saudi\s*post|spl|zajil|fetchr|quiqup|jeebly|ajex|aymakan|shipa|tnt|dpd|smile\s*express|bosta|redbox)\b/i;
export function isOtherCarrierCompany(company: string | null): boolean {
  return !!company && !carrierFromCompany(company) && OTHER_CARRIERS.test(company);
}

/**
 * Carrier of a Shopify fulfilment's AWB(s): the one its tracking company names; when it names
 * no known carrier (empty, "Other", a custom name) and the fulfilment has tracking numbers, the
 * store's default carrier (ME: SMSA UAE; KSA: GeoHaul, whose Shopify app makes the KSA
 * fulfilments). A named carrier this app does not track (Aramex, DHL …) gets no parcel.
 */
export function fulfillmentCarrier(ctx: RoutingContext, storeId: string, f: { trackingCompany: string | null; trackingNumbers: string[] }): s.Carrier | null {
  const named = carrierFromCompany(f.trackingCompany);
  if (named) return named;
  if (isOtherCarrierCompany(f.trackingCompany)) return null;
  if (!f.trackingNumbers.some((n) => cleanTrackingNumber(n))) return null;
  return ctx.storeDefaults?.get(storeId)?.carrier ?? null;
}

/**
 * Carrier account an AWB of `carrier` for this store is tracked on: the order's lane account
 * when it is that carrier's, else the store's default account when it is, else the store's only
 * account of that carrier. Null when none fits (no parcel is created).
 */
export function fulfillmentAccount(ctx: RoutingContext, storeId: string, laneAccountId: string | null, carrier: s.Carrier | null) {
  if (!carrier) return null;
  const forStore = ctx.accounts.filter((a) => a.carrier === carrier && a.storeIds.includes(storeId));
  const lane = laneAccountId ? forStore.find((a) => a.id === laneAccountId) : undefined;
  if (lane) return lane;
  const def = ctx.storeDefaults?.get(storeId)?.carrierAccountId;
  const viaDefault = def ? forStore.find((a) => a.id === def) : undefined;
  if (viaDefault) return viaDefault;
  return forStore.length === 1 ? forStore[0] : null;
}

/**
 * Version of the rules upsertOrder applies to a Shopify order (parcels from tracking numbers,
 * carrier routing, line quantities). Bump it whenever those rules change: every stored order is
 * then rewritten the next time it is read (incremental, re-check of open orders, re-reads),
 * instead of being skipped as unchanged.
 *  2 — Dec 2026: tracking numbers cleaned (inner spaces, '#', dashes), any SMSA spelling and
 *      'Other' to the store's default carrier, named untracked carriers get no parcel.
 */
export const WRITER_RULES_VERSION = 2;

export async function upsertOrder(
  db: Executor,
  o: NormalizedOrder,
  ctx: RoutingContext,
  meta: {
    syncRunId: string | null;
    importedVia: "api" | "csv_import" | "fixture";
    /**
     * Operations window start (src/domain/window.ts): an order placed before it is not written
     * (owner's rule: only the last 90 days are imported). Existing rows are left untouched.
     */
    windowStart: Date | null;
  },
): Promise<{ orderId: string; skipped: boolean; tooOld?: boolean }> {
  if (meta.windowStart && o.createdAt < meta.windowStart) {
    const [old] = await db.select({ id: s.orders.id }).from(s.orders).where(and(eq(s.orders.storeId, o.storeId), eq(s.orders.shopifyOrderId, o.shopifyOrderId)));
    return { orderId: old?.id ?? "", skipped: true, tooOld: true };
  }
  // The writer's rules are part of the hash: when they change (e.g. how a tracking number becomes
  // a parcel), an order read again is rewritten under the new rules even if Shopify's data did not change.
  const hash = createHash("sha256").update(JSON.stringify({ v: WRITER_RULES_VERSION, o })).digest("hex").slice(0, 24);
  const existing = await db
    .select({ id: s.orders.id, sourceUpdatedAt: s.orders.sourceUpdatedAt, sourceHash: s.orders.sourceHash })
    .from(s.orders)
    .where(and(eq(s.orders.storeId, o.storeId), eq(s.orders.shopifyOrderId, o.shopifyOrderId)));
  if (existing[0] && existing[0].sourceUpdatedAt > o.updatedAt) return { orderId: existing[0].id, skipped: true };
  if (existing[0] && existing[0].sourceHash === hash) return { orderId: existing[0].id, skipped: true };

  const trackedCarrier =
    o.fulfillments.map((f) => carrierFromCompany(f.trackingCompany)).find(Boolean) ??
    o.fulfillments.map((f) => fulfillmentCarrier(ctx, o.storeId, f)).find(Boolean) ??
    null;
  const lane = resolveLane(ctx, o.storeId, o.shippingCountry, trackedCarrier);
  const values = {
    storeId: o.storeId,
    shopifyOrderId: o.shopifyOrderId,
    orderNumber: o.orderNumber,
    sourceCreatedAt: o.createdAt,
    sourceUpdatedAt: o.updatedAt,
    processedAt: o.processedAt,
    test: o.test,
    cancelledAt: o.cancelledAt,
    cancelReason: o.cancelReason,
    financialStatus: o.financialStatus,
    paymentClearedAt: o.paymentClearedAt,
    isCod: o.isCod,
    codApproved: o.codApproved,
    shopifyFulfillmentStatus: o.displayFulfillmentStatus,
    shippingCountry: o.shippingCountry,
    shippingCity: o.shippingCity,
    shippingValid: o.shippingValid,
    shippingIssue: o.shippingIssue,
    consigneeIdStatus: o.consigneeIdStatus,
    warehouseId: lane?.warehouseId ?? null,
    laneId: lane?.id ?? null,
    tags: o.tags,
    preorderMeta: o.preorderMeta,
    sourceHash: hash,
    importedVia: meta.importedVia,
    lastSyncRunId: meta.syncRunId,
    updatedAt: new Date(),
  };
  const [row] = await db
    .insert(s.orders)
    .values(values)
    .onConflictDoUpdate({ target: [s.orders.storeId, s.orders.shopifyOrderId], set: values })
    .returning({ id: s.orders.id });
  const orderId = row.id;

  // A CSV-imported order later seen through the API: re-point CSV lines to API line IDs
  // (same SKU, unique on both sides) so obligations, allocations and evidence carry over.
  if (existing[0] && meta.importedVia !== "csv_import") {
    const csvLines = await db.select().from(s.orderLines).where(and(eq(s.orderLines.orderId, orderId), sql`${s.orderLines.shopifyLineId} like 'csv:%'`));
    for (const cl of csvLines) {
      const sameSku = o.lines.filter((l) => l.sku && l.sku === cl.sku);
      const csvSame = csvLines.filter((x) => x.sku === cl.sku);
      if (sameSku.length === 1 && csvSame.length === 1) await db.update(s.orderLines).set({ shopifyLineId: sameSku[0].shopifyLineId }).where(eq(s.orderLines.id, cl.id));
    }
  }

  const refundedByLine = new Map<string, number>();
  for (const r of o.refunds) for (const l of r.lines) refundedByLine.set(l.shopifyLineId, (refundedByLine.get(l.shopifyLineId) ?? 0) + l.quantity);
  const fulfilledByLine = new Map<string, number>();
  for (const f of o.fulfillments) {
    if (f.status && !["SUCCESS", "OPEN", "PENDING"].includes(f.status.toUpperCase())) continue;
    for (const l of f.lines) fulfilledByLine.set(l.shopifyLineId, (fulfilledByLine.get(l.shopifyLineId) ?? 0) + l.quantity);
  }

  for (const l of o.lines) {
    const lv = {
      orderId,
      storeId: o.storeId,
      shopifyLineId: l.shopifyLineId,
      variantId: l.variantId,
      sku: l.sku,
      title: l.title,
      quantity: l.quantity,
      currentQuantity: l.currentQuantity,
      unfulfilledQuantity: l.unfulfilledQuantity,
      shopifyFulfilledQuantity: fulfilledByLine.get(l.shopifyLineId) ?? 0,
      refundedQuantity: refundedByLine.get(l.shopifyLineId) ?? 0,
      requiresShipping: l.requiresShipping,
      isPreorder: l.isPreorder,
      unitPrice: l.unitPrice,
      currency: l.currency,
      lineGroupSku: l.lineGroupSku,
      updatedAt: new Date(),
    };
    const [line] = await db
      .insert(s.orderLines)
      .values(lv)
      .onConflictDoUpdate({ target: [s.orderLines.storeId, s.orderLines.shopifyLineId], set: lv })
      .returning({ id: s.orderLines.id });
    if (!l.requiresShipping) continue;
    for (const c of componentsFor(ctx, l.sku, l.title)) {
      const componentSku = c.componentSku === "NOSKU" ? `NOSKU-${l.shopifyLineId.slice(-8)}` : c.componentSku;
      const [ob] = await db
        .insert(s.obligations)
        .values({
          storeId: o.storeId,
          orderId,
          lineId: line.id,
          componentSku,
          componentTitle: c.componentTitle,
          qtyPerUnit: c.qtyPerUnit,
          isBundleComponent: c.isBundle,
          bundlePolicy: c.policy,
          isWasher: isWasherSku(componentSku),
        })
        .onConflictDoUpdate({
          target: [s.obligations.lineId, s.obligations.componentSku],
          set: { componentTitle: c.componentTitle, qtyPerUnit: c.qtyPerUnit, isBundleComponent: c.isBundle, bundlePolicy: c.policy, updatedAt: new Date() },
        })
        .returning({ id: s.obligations.id });
      if (l.isPreorder) {
        const eta = Object.entries(o.preorderMeta ?? {}).find(([k]) => /eta|date/i.test(k))?.[1];
        const etaDate = eta && /^\d{4}-\d{2}-\d{2}/.test(eta) ? eta.slice(0, 10) : null;
        await db
          .insert(s.preorders)
          .values({ obligationId: ob.id, storeId: o.storeId, units: l.currentQuantity * c.qtyPerUnit, originalPromisedDate: etaDate, currentPromisedDate: etaDate, reason: "Preorder at sale" })
          .onConflictDoUpdate({ target: s.preorders.obligationId, set: { units: l.currentQuantity * c.qtyPerUnit, updatedAt: new Date() } });
      }
    }
  }

  for (const f of o.fulfillments) {
    const fv = {
      orderId,
      storeId: o.storeId,
      shopifyFulfillmentId: f.shopifyFulfillmentId,
      status: f.status,
      createdAtSource: f.createdAt,
      trackingCompany: f.trackingCompany,
      trackingNumbers: f.trackingNumbers,
      lineItems: f.lines,
      displayStatus: f.displayStatus ?? null,
      inTransitAt: f.inTransitAt ?? null,
      deliveredAt: f.deliveredAt ?? null,
      estimatedDeliveryAt: f.estimatedDeliveryAt ?? null,
    };
    await db.insert(s.shopifyFulfillments).values(fv).onConflictDoUpdate({ target: [s.shopifyFulfillments.storeId, s.shopifyFulfillments.shopifyFulfillmentId], set: fv });
    // Make sure carrier sync will track AWBs we learn about from Shopify (booked ≠ shipped).
    // A tracking company that names no known carrier falls back to the store's default carrier.
    const carrier = fulfillmentCarrier(ctx, o.storeId, f);
    const account = fulfillmentAccount(ctx, o.storeId, lane?.carrierAccountId ?? null, carrier);
    if (account) {
      // Carriers without an API here (GeoHaul): progress comes from the fulfilment's Shopify status.
      const statusEvents = SHOPIFY_STATUS_CARRIERS.includes(account.carrier) ? shopifyFulfillmentEvents({ ...f, observedAt: o.updatedAt }) : [];
      // Every tracking number of the fulfilment is its own parcel (several boxes, one fulfilment).
      for (const raw of new Set(f.trackingNumbers.map(cleanTrackingNumber))) {
        // Spaces, a leading "#", dashes in a number are cleaned; a link or text is not an AWB.
        const awb = raw;
        if (!awb) continue;
        await db
          .insert(s.parcels)
          .values({ carrierAccountId: account.id, carrier: account.carrier, awb, pieceId: "", source: "shopify_tracking", storeId: o.storeId, bookedAt: f.createdAt, destinationCountry: o.shippingCountry })
          .onConflictDoNothing();
        if (!statusEvents.length) continue;
        const [parcel] = await db
          .select({ id: s.parcels.id })
          .from(s.parcels)
          .where(and(eq(s.parcels.carrierAccountId, account.id), eq(s.parcels.awb, awb), eq(s.parcels.pieceId, "")));
        if (!parcel) continue;
        for (const e of statusEvents) {
          // An admin's mapping for the code wins (Settings → Status mappings); else the built-in one.
          const m = ctx.mappings?.find((x) => x.carrier === account.carrier && x.rawCode.trim().toUpperCase() === e.rawCode);
          await db
            .insert(s.carrierEvents)
            .values({
              parcelId: parcel.id,
              carrierAccountId: account.id,
              awb,
              pieceId: "",
              dedupeKey: shopifyEventDedupeKey(f.shopifyFulfillmentId, awb, e),
              rawCode: e.rawCode,
              rawDescription: e.rawDescription,
              mappedStatus: m ? m.mappedStatus : e.mappedStatus,
              mappingVerified: m ? m.verified : true,
              occurredAt: e.occurredAt,
              syncRunId: meta.syncRunId,
            })
            .onConflictDoNothing();
        }
      }
    }
  }
  return { orderId, skipped: false };
}

export function eventDedupeKey(e: { awb: string; pieceId: string; rawCode: string; occurredAt: Date; sourceEventId: string | null }) {
  if (e.sourceEventId) return `id:${e.sourceEventId}`;
  return createHash("sha256").update(`${e.awb.toUpperCase()}|${e.pieceId}|${e.rawCode.toUpperCase()}|${e.occurredAt.toISOString()}`).digest("hex").slice(0, 32);
}

export async function upsertShipment(
  db: Executor,
  sh: NormalizedShipment,
  ctx: { carrierAccountId: string; carrier: s.Carrier; syncRunId: string | null; source: "api" | "fixture" | "manual" },
  mappings: { rawCode: string; mappedStatus: s.CanonicalStatus; verified: boolean }[],
): Promise<{ parcelId: string; newEvents: number; unmappedCodes: string[] }> {
  const awb = sh.awb.trim().toUpperCase();
  let parentParcelId: string | null = null;
  if (sh.pieceId && sh.parentAwb) {
    const [parent] = await db
      .insert(s.parcels)
      .values({ carrierAccountId: ctx.carrierAccountId, carrier: ctx.carrier, awb: sh.parentAwb.trim().toUpperCase(), pieceId: "", source: ctx.source })
      .onConflictDoUpdate({ target: [s.parcels.carrierAccountId, s.parcels.awb, s.parcels.pieceId], set: { updatedAt: new Date() } })
      .returning({ id: s.parcels.id });
    parentParcelId = parent.id;
  }
  const parcelAwb = sh.pieceId && sh.parentAwb ? sh.parentAwb.trim().toUpperCase() : awb;
  const pieceId = sh.pieceId ? awb : "";
  const set: Partial<typeof s.parcels.$inferInsert> = { updatedAt: new Date(), lastSyncRunId: ctx.syncRunId };
  if (sh.reference) set.reference = sh.reference;
  if (sh.pieceCount != null) set.pieceCount = sh.pieceCount;
  if (sh.bookedAt) set.bookedAt = sql`least(coalesce(${s.parcels.bookedAt}, ${sh.bookedAt.toISOString()}::timestamptz), ${sh.bookedAt.toISOString()}::timestamptz)` as unknown as Date;
  if (sh.destinationCountry) set.destinationCountry = sh.destinationCountry;
  if (sh.declaredValue) {
    set.declaredValue = sh.declaredValue;
    set.declaredCurrency = sh.declaredCurrency;
  }
  if (parentParcelId) set.parentParcelId = parentParcelId;
  const [parcel] = await db
    .insert(s.parcels)
    .values({
      carrierAccountId: ctx.carrierAccountId,
      carrier: ctx.carrier,
      awb: parcelAwb,
      pieceId,
      parentParcelId,
      reference: sh.reference,
      pieceCount: sh.pieceCount,
      bookedAt: sh.bookedAt,
      destinationCountry: sh.destinationCountry,
      declaredValue: sh.declaredValue,
      declaredCurrency: sh.declaredCurrency,
      source: ctx.source,
      lastSyncRunId: ctx.syncRunId,
    })
    .onConflictDoUpdate({ target: [s.parcels.carrierAccountId, s.parcels.awb, s.parcels.pieceId], set })
    .returning({ id: s.parcels.id });

  let newEvents = 0;
  const unmapped = new Set<string>();
  for (const e of sh.events) {
    const m = mapCarrierStatus(mappings, e.rawCode);
    if (!m.known) unmapped.add(e.rawCode);
    const inserted = await db
      .insert(s.carrierEvents)
      .values({
        parcelId: parcel.id,
        carrierAccountId: ctx.carrierAccountId,
        awb: parcelAwb,
        pieceId,
        dedupeKey: eventDedupeKey({ ...e, awb, pieceId }),
        rawCode: e.rawCode,
        rawDescription: e.rawDescription,
        mappedStatus: m.mappedStatus,
        mappingVerified: m.verified,
        occurredAt: e.occurredAt,
        sourceTimezone: e.tzAssumed ? `${e.sourceTimezone ?? ""} (assumed)`.trim() : e.sourceTimezone,
        sourceLocalTime: e.sourceLocalTime,
        location: e.location,
        syncRunId: ctx.syncRunId,
      })
      .onConflictDoNothing()
      .returning({ id: s.carrierEvents.id });
    if (inserted.length) newEvents++;
  }
  for (const code of unmapped) {
    await db
      .insert(s.reviewCases)
      .values({
        type: "unmapped_status",
        severity: "medium",
        parcelId: parcel.id,
        title: `Unmapped ${ctx.carrier.toUpperCase()} status code "${code}"`,
        details: { carrier: ctx.carrier, rawCode: code, awb: parcelAwb },
        cause: `unmapped_status:${ctx.carrier}`,
        ownerRole: "admin",
        nextAction: "Map the code in Settings → Status mappings (and verify it) so it can count as evidence",
        dedupeKey: `unmapped:${ctx.carrier}:${code}`,
        dueAt: new Date(Date.now() + 24 * 3600000),
      })
      .onConflictDoUpdate({ target: s.reviewCases.dedupeKey, set: { lastSeenAt: new Date() } });
  }
  return { parcelId: parcel.id, newEvents, unmappedCodes: [...unmapped] };
}

/** Rows of a raw `execute` result (postgres-js returns an array, PGlite `{ rows }`). */
function resultRows<T>(res: unknown): T[] {
  return (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as T[];
}

export interface ApplyMappingsResult {
  /** Stored events whose mapped status / verified flag changed. */
  changed: number;
  /** False when the deadline stopped it with events still to re-map (the next call continues). */
  done: boolean;
  /** Open "unmapped status" checks closed because their code now has a mapping. */
  casesResolved: number;
}

/**
 * Bring every stored carrier event in line with the CURRENT status mappings
 * (status_mappings): mapped_status and mapping_verified are re-read from the mapping of the
 * event's carrier and code (case-insensitive). Events are kept as they are when their code has
 * no mapping row (including Shopify-status events of carriers without a row). Never deletes
 * events. Idempotent and resumable: each batch updates only events that still differ, so a call
 * stopped by its deadline is simply continued by the next one; a second call changes nothing.
 * Parcels are re-derived from the events by the reconcile that follows (src/reconcile/engine.ts).
 *
 * Called by Settings → Status mappings (setStatusMapping), and at the start of every carrier
 * sync (scheduled tick or "Sync now"), so a mapping changed any other way (migration, SQL)
 * reaches the stored events and the board on the next sync.
 */
export async function applyStatusMappings(
  db: Executor,
  opts: { carrier?: s.Carrier; batchSize?: number; deadline?: number; clock?: () => number } = {},
): Promise<ApplyMappingsResult> {
  const clock = opts.clock ?? Date.now;
  const batch = Math.max(1, opts.batchSize ?? 2000);
  const carrierFilter = opts.carrier ? sql`and a.carrier = ${opts.carrier}` : sql``;
  let changed = 0;
  let done = false;
  for (;;) {
    if (opts.deadline != null && clock() >= opts.deadline) break;
    // One mapping per event even if two rows differ only by letter case: DISTINCT ON chooses it
    // first (an exact match wins, then the oldest row), and only THEN is the event compared with
    // it. Comparing before choosing would let an event that matches its exact row be picked via
    // the other row and flip back and forth on every call. Chosen this way the update is
    // deterministic, an updated event is never picked again, and the loop always ends.
    // The EXISTS pre-filter keeps the candidate set to events that differ from some mapping.
    const res = await db.execute(sql`
      with chosen as (
        select distinct on (e.id) e.id, e.mapped_status as cur_ms, e.mapping_verified as cur_v, m.mapped_status as ms, m.verified as v
        from carrier_events e
        join carrier_accounts a on a.id = e.carrier_account_id
        join status_mappings m on m.carrier = a.carrier and upper(m.raw_code) = upper(e.raw_code)
        where exists (
            select 1 from status_mappings m2
            where m2.carrier = a.carrier and upper(m2.raw_code) = upper(e.raw_code)
              and (e.mapped_status, e.mapping_verified) is distinct from (m2.mapped_status, m2.verified)
          )
          ${carrierFilter}
        order by e.id, (m.raw_code = e.raw_code) desc, m.id
      ), todo as (
        select id, ms, v from chosen
        where (cur_ms, cur_v) is distinct from (ms, v)
        limit ${batch}
      )
      update carrier_events e set mapped_status = todo.ms, mapping_verified = todo.v
      from todo where e.id = todo.id
      returning e.id`);
    const n = resultRows(res).length;
    changed += n;
    if (n < batch) {
      done = true;
      break;
    }
  }
  // A code that has a mapping now no longer needs its "unmapped status" check.
  const carrierCases = opts.carrier ? sql`and m.carrier = ${opts.carrier}` : sql``;
  const resolved = await db.execute(sql`
    update review_cases set status = 'resolved', resolved_at = now(),
      resolution = 'Mapped in Settings → Status mappings (system)'
    where type = 'unmapped_status' and status in ('open', 'in_progress')
      and upper(dedupe_key) in (select upper('unmapped:' || m.carrier || ':' || m.raw_code) from status_mappings m where true ${carrierCases})
    returning id`);
  return { changed, done, casesResolved: resultRows(resolved).length };
}

/**
 * Make sure a parcel row exists for an AWB learned from warehouse evidence (packing
 * manifest, ledger). Never overwrites carrier-derived facts. When the evidence is a
 * trusted packing manifest, the parcel is bound to that order (basis "packing_manifest")
 * until a carrier reference or Shopify tracking says otherwise.
 */
export async function ensureParcel(
  db: Executor,
  p: {
    carrierAccountId: string;
    carrier: s.Carrier;
    awb: string;
    pieceId?: string;
    bookedAt?: Date | null;
    declaredValue?: string | null;
    declaredCurrency?: string | null;
    bindOrder?: { orderId: string; storeId: string } | null;
  },
): Promise<string> {
  const awb = p.awb.trim().toUpperCase();
  const pieceId = (p.pieceId ?? "").trim().toUpperCase();
  let parentParcelId: string | null = null;
  if (pieceId) parentParcelId = await ensureParcel(db, { ...p, pieceId: "", declaredValue: null, declaredCurrency: null });
  const [row] = await db
    .insert(s.parcels)
    .values({
      carrierAccountId: p.carrierAccountId,
      carrier: p.carrier,
      awb,
      pieceId,
      parentParcelId,
      bookedAt: p.bookedAt ?? null,
      declaredValue: p.declaredValue ?? null,
      declaredCurrency: p.declaredCurrency ?? null,
      source: "manual",
      ...(p.bindOrder ? { orderId: p.bindOrder.orderId, storeId: p.bindOrder.storeId, matchStatus: "matched" as const, matchBasis: "packing_manifest" } : {}),
    })
    .onConflictDoUpdate({ target: [s.parcels.carrierAccountId, s.parcels.awb, s.parcels.pieceId], set: { updatedAt: new Date() } })
    .returning({ id: s.parcels.id, declaredValue: s.parcels.declaredValue, bookedAt: s.parcels.bookedAt, orderId: s.parcels.orderId, parentParcelId: s.parcels.parentParcelId });
  const patch: Partial<typeof s.parcels.$inferInsert> = {};
  if (p.declaredValue && row.declaredValue == null) Object.assign(patch, { declaredValue: p.declaredValue, declaredCurrency: p.declaredCurrency ?? null });
  if (p.bookedAt && !row.bookedAt) patch.bookedAt = p.bookedAt;
  if (p.bindOrder && !row.orderId) Object.assign(patch, { orderId: p.bindOrder.orderId, storeId: p.bindOrder.storeId, matchStatus: "matched", matchBasis: "packing_manifest" });
  if (parentParcelId && !row.parentParcelId) patch.parentParcelId = parentParcelId;
  if (Object.keys(patch).length) await db.update(s.parcels).set(patch).where(eq(s.parcels.id, row.id));
  return row.id;
}
