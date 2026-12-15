/**
 * KSA / GeoHaul (docs/PIVOT.md "KSA AWB check" and "POD export"):
 *  - a Shopify fulfilment whose tracking company names no known carrier is tracked on the
 *    store's default carrier (KSA: GeoHaul);
 *  - Shopify's fulfilment status (displayStatus / inTransitAt / deliveredAt) moves GeoHaul
 *    parcels, through carrier events like any carrier scan;
 *  - the Logistics coordinator confirms SKU × qty per AWB (allocations 'logistics_confirmation');
 *  - the POD export (rows AWB | Quantity | SKU | Order ID) as an .xlsx.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import ExcelJS from "exceljs";
import type { DB } from "@/db/client";
import type { CurrentUser } from "@/auth/session";
import { ANCHOR, actorFor, demoDb, order, schema as s } from "./helpers";
import { DEFAULT_NORMALIZE, normalizeShopifyOrder } from "@/adapters/shopify/normalize";
import { rawOrder } from "@/adapters/shopify/schema";
import { ORDER_QUERY, ORDERS_QUERY } from "@/adapters/shopify/query";
import { carrierFromCompany, fulfillmentAccount, fulfillmentCarrier, loadRoutingContext, upsertOrder } from "@/sync/writer";
import { reconcile } from "@/reconcile/engine";
import { shopifyFulfillmentEvents, SHOPIFY_DISPLAY_STATUS_MAP } from "@/domain/shopify-fulfillment-status";
import { cleanContentsLines, confirmAwbContents, listUnconfirmedAwbs, prefillFromFulfillments } from "@/services/awb-contents";
import { exportPod, podOrderId, podRows, validatePodRange } from "@/services/pod";
import { addDays, localDate, OPS_TZ } from "@/domain/time";
import { opsWindowStartDate } from "@/domain/window";
import type { Actor } from "@/services/actor";

// The POD route reads the session; tests set the signed-in user here.
let sessionUser: CurrentUser | null = null;
vi.mock("@/auth/session", async (orig) => ({ ...(await orig<typeof import("@/auth/session")>()), getCurrentUser: async () => sessionUser }));

let db: DB;
let lead: Actor;
let maya: Actor;
let priya: Actor;
let faisal: Actor;
let sara: Actor;
const H = 3_600_000;
const iso = (d: Date) => d.toISOString();

interface Ful {
  id: string;
  company: string | null;
  awbs: string[];
  at: Date;
  lines: { idx: number; qty: number }[];
  displayStatus?: string | null;
  inTransitAt?: Date | null;
  deliveredAt?: Date | null;
}

/** A KSA order node in the Admin GraphQL shape the adapter reads (see src/fixtures/demo.ts). */
function node(o: { store?: "ksa" | "me"; num: number; created: Date; updated: Date; country?: string; lines: { sku: string; qty: number }[]; fulfillments: Ful[] }) {
  const sn = o.store === "me" ? 1 : 2;
  const lineId = (i: number) => `gid://shopify/LineItem/9${sn}${o.num}${i}`;
  const fulfilled = new Map<number, number>();
  for (const f of o.fulfillments) for (const l of f.lines) fulfilled.set(l.idx, (fulfilled.get(l.idx) ?? 0) + l.qty);
  return {
    id: `gid://shopify/Order/9${sn}${o.num}`,
    name: `#${o.num}`,
    createdAt: iso(o.created),
    updatedAt: iso(o.updated),
    processedAt: iso(o.created),
    test: false,
    cancelledAt: null,
    cancelReason: null,
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "FULFILLED",
    paymentGatewayNames: ["shopify_payments"],
    tags: [],
    customAttributes: [],
    shippingAddress: { countryCodeV2: o.country ?? (o.store === "me" ? "AE" : "SA"), city: "Riyadh", address1: "Synthetic address 1", phone: "+000000000" },
    transactions: [{ kind: "SALE", status: "SUCCESS", processedAt: iso(new Date(o.created.getTime() + 60_000)) }],
    lineItems: {
      pageInfo: { hasNextPage: false },
      nodes: o.lines.map((l, i) => ({
        id: lineId(i),
        sku: l.sku,
        name: l.sku,
        quantity: l.qty,
        currentQuantity: l.qty,
        unfulfilledQuantity: Math.max(0, l.qty - (fulfilled.get(i) ?? 0)),
        requiresShipping: true,
        originalUnitPriceSet: { shopMoney: { amount: "100.00", currencyCode: "SAR" } },
        sellingPlan: null,
        customAttributes: [],
        lineItemGroup: null,
      })),
    },
    refunds: [],
    fulfillments: o.fulfillments.map((f) => ({
      id: `gid://shopify/Fulfillment/${f.id}`,
      status: "SUCCESS",
      createdAt: iso(f.at),
      displayStatus: f.displayStatus ?? null,
      inTransitAt: f.inTransitAt ? iso(f.inTransitAt) : null,
      deliveredAt: f.deliveredAt ? iso(f.deliveredAt) : null,
      estimatedDeliveryAt: null,
      trackingInfo: f.awbs.map((n) => ({ company: f.company, number: n })),
      fulfillmentLineItems: { nodes: f.lines.map((l) => ({ quantity: l.qty, lineItem: { id: lineId(l.idx) } })) },
    })),
  };
}

async function ingest(n: ReturnType<typeof node>, store: "ksa" | "me" = "ksa") {
  const raw = rawOrder.parse(n);
  const o = normalizeShopifyOrder(raw, { ...DEFAULT_NORMALIZE, storeId: store });
  const ctx = await loadRoutingContext(db);
  await db.transaction((tx) => upsertOrder(tx, o, ctx, { syncRunId: null, importedVia: "api", windowStart: null }));
  await reconcile(db);
  return o;
}
const parcelOf = async (awb: string) => (await db.select().from(s.parcels).where(and(eq(s.parcels.awb, awb), eq(s.parcels.pieceId, ""))))[0];

const created = new Date(ANCHOR.getTime() - 50 * H);
const shipped = new Date(ANCHOR.getTime() - 30 * H);

beforeAll(async () => {
  db = await demoDb();
  lead = await actorFor(db, "lead@demo.local");
  maya = await actorFor(db, "ops@demo.local");
  priya = await actorFor(db, "dispatch@demo.local");
  faisal = await actorFor(db, "warehouse.ksa@demo.local");
  sara = await actorFor(db, "cs@demo.local");
});

describe("Shopify fulfilment status (queries only)", () => {
  it("the order queries read displayStatus, inTransitAt, deliveredAt and estimatedDeliveryAt", () => {
    for (const q of [ORDERS_QUERY, ORDER_QUERY]) for (const f of ["displayStatus", "inTransitAt", "deliveredAt", "estimatedDeliveryAt"]) expect(q).toContain(f);
    expect(ORDERS_QUERY).not.toMatch(/\bmutation\b/);
  });

  it("normalizes the status fields (and old fixtures without them)", () => {
    const n = node({ num: 1, created, updated: shipped, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "x1", company: "Other", awbs: ["GHX1"], at: shipped, lines: [{ idx: 0, qty: 1 }], displayStatus: "in_transit", inTransitAt: shipped }] });
    const o = normalizeShopifyOrder(rawOrder.parse(n), { ...DEFAULT_NORMALIZE, storeId: "ksa" });
    expect(o.fulfillments[0]).toMatchObject({ displayStatus: "IN_TRANSIT", inTransitAt: shipped, deliveredAt: null, estimatedDeliveryAt: null });
    const old = { ...n, fulfillments: n.fulfillments.map(({ displayStatus: _a, inTransitAt: _b, deliveredAt: _c, estimatedDeliveryAt: _d, ...f }) => f) };
    const o2 = normalizeShopifyOrder(rawOrder.parse(old), { ...DEFAULT_NORMALIZE, storeId: "ksa" });
    expect(o2.fulfillments[0].displayStatus).toBeNull();
  });

  it("maps statuses to parcel events with Shopify's own times", () => {
    const t1 = new Date("2026-12-01T10:00:00Z");
    const t2 = new Date("2026-12-02T10:00:00Z");
    const seen = new Date("2026-12-03T10:00:00Z");
    expect(shopifyFulfillmentEvents({ displayStatus: "LABEL_PRINTED", observedAt: seen })).toEqual([]);
    expect(shopifyFulfillmentEvents({ displayStatus: "CONFIRMED", observedAt: seen })).toEqual([]);
    expect(shopifyFulfillmentEvents({ displayStatus: "IN_TRANSIT", inTransitAt: t1, observedAt: seen }).map((e) => [e.mappedStatus, e.occurredAt])).toEqual([["in_transit", t1]]);
    expect(shopifyFulfillmentEvents({ displayStatus: "OUT_FOR_DELIVERY", inTransitAt: t1, observedAt: seen }).map((e) => [e.mappedStatus, e.occurredAt])).toEqual([
      ["in_transit", t1],
      ["out_for_delivery", seen],
    ]);
    expect(shopifyFulfillmentEvents({ displayStatus: "DELIVERED", inTransitAt: t1, deliveredAt: t2, observedAt: seen }).map((e) => [e.mappedStatus, e.occurredAt])).toEqual([
      ["in_transit", t1],
      ["delivered", t2],
    ]);
    expect(shopifyFulfillmentEvents({ displayStatus: "FAILURE", observedAt: seen })[0]).toMatchObject({ mappedStatus: "delivery_failed", rawCode: "SHOPIFY_FAILURE" });
    // A status seen before Shopify's in-transit time is never placed before it.
    expect(shopifyFulfillmentEvents({ displayStatus: "ATTEMPTED_DELIVERY", inTransitAt: t2, observedAt: t1 }).at(-1)!.occurredAt).toEqual(t2);
    expect(SHOPIFY_DISPLAY_STATUS_MAP.PICKED_UP).toBeUndefined(); // customer collection, not a carrier scan
  });
});

describe("default carrier for unknown tracking companies", () => {
  it("pure rules: the named carrier wins; else the store's default; no tracking number → none", async () => {
    const ctx = await loadRoutingContext(db);
    expect(carrierFromCompany("GeoHaul Express")).toBe("geohaul");
    expect(carrierFromCompany("Geo haul")).toBe("geohaul");
    expect(fulfillmentCarrier(ctx, "ksa", { trackingCompany: "SMSA Express", trackingNumbers: ["1"] })).toBe("smsa");
    expect(fulfillmentCarrier(ctx, "ksa", { trackingCompany: "Other", trackingNumbers: ["1"] })).toBe("geohaul");
    expect(fulfillmentCarrier(ctx, "ksa", { trackingCompany: null, trackingNumbers: ["1"] })).toBe("geohaul");
    expect(fulfillmentCarrier(ctx, "me", { trackingCompany: "Custom courier", trackingNumbers: ["1"] })).toBe("smsa");
    expect(fulfillmentCarrier(ctx, "ksa", { trackingCompany: null, trackingNumbers: [] })).toBeNull();
    expect(fulfillmentAccount(ctx, "ksa", null, "geohaul")?.id).toBe("geohaul-ksa");
    expect(fulfillmentAccount(ctx, "ksa", "smsa-ksa", "smsa")?.id).toBe("smsa-ksa");
    expect(fulfillmentAccount(ctx, "me", null, "geohaul")).toBeNull();
  });

  it("a KSA fulfilment with tracking company 'Other' creates a GeoHaul parcel matched to the order", async () => {
    await ingest(node({ num: 1901, created, updated: shipped, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "f1901", company: "Other", awbs: ["GH91901"], at: shipped, lines: [{ idx: 0, qty: 1 }] }] }));
    const p = await parcelOf("GH91901");
    expect(p).toMatchObject({ carrierAccountId: "geohaul-ksa", carrier: "geohaul", source: "shopify_tracking", storeId: "ksa", matchStatus: "matched", physicalState: "booked" });
    const o = await order(db, "ksa", "#1901");
    expect(p.orderId).toBe(o.id);
    expect(o.laneId).toBe("geohaul-ksa:SA");
  });

  it("an empty tracking company works too; a named SMSA fulfilment stays on SMSA", async () => {
    await ingest(node({ num: 1902, created, updated: shipped, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "f1902", company: null, awbs: ["GH91902"], at: shipped, lines: [{ idx: 0, qty: 1 }] }] }));
    expect((await parcelOf("GH91902")).carrierAccountId).toBe("geohaul-ksa");
    await ingest(node({ num: 1903, created, updated: shipped, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "f1903", company: "SMSA Express", awbs: ["3191903000"], at: shipped, lines: [{ idx: 0, qty: 1 }] }] }));
    expect((await parcelOf("3191903000")).carrierAccountId).toBe("smsa-ksa");
  });
});

describe("GeoHaul progress from Shopify's fulfilment status", () => {
  it("stores the status columns and moves the parcel: in transit → out for delivery → delivered", async () => {
    const t1 = new Date(ANCHOR.getTime() - 20 * H);
    const base = { num: 1904, created, lines: [{ sku: "STR-0001", qty: 1 }] };
    const ful = (extra: Partial<Ful>): Ful => ({ id: "f1904", company: "Other", awbs: ["GH91904"], at: shipped, lines: [{ idx: 0, qty: 1 }], ...extra });
    await ingest(node({ ...base, updated: shipped, fulfillments: [ful({ displayStatus: "CONFIRMED" })] }));
    expect((await parcelOf("GH91904")).physicalState).toBe("booked");

    await ingest(node({ ...base, updated: t1, fulfillments: [ful({ displayStatus: "IN_TRANSIT", inTransitAt: t1 })] }));
    const [f] = await db.select().from(s.shopifyFulfillments).where(eq(s.shopifyFulfillments.shopifyFulfillmentId, "gid://shopify/Fulfillment/f1904"));
    expect(f).toMatchObject({ displayStatus: "IN_TRANSIT", inTransitAt: t1, deliveredAt: null });
    let p = await parcelOf("GH91904");
    expect(p).toMatchObject({ physicalState: "in_transit", handoverAt: t1, handoverBasis: "carrier_scan", latestEventCode: "SHOPIFY_IN_TRANSIT" });

    const t2 = new Date(ANCHOR.getTime() - 10 * H);
    await ingest(node({ ...base, updated: t2, fulfillments: [ful({ displayStatus: "OUT_FOR_DELIVERY", inTransitAt: t1 })] }));
    expect((await parcelOf("GH91904")).physicalState).toBe("out_for_delivery");

    const t3 = new Date(ANCHOR.getTime() - 5 * H);
    await ingest(node({ ...base, updated: t3, fulfillments: [ful({ displayStatus: "DELIVERED", inTransitAt: t1, deliveredAt: t3 })] }));
    p = await parcelOf("GH91904");
    expect(p).toMatchObject({ physicalState: "delivered", deliveredAt: t3, handoverAt: t1 });
    const evs = await db.select().from(s.carrierEvents).where(eq(s.carrierEvents.parcelId, p.id));
    expect(evs.map((e) => e.rawCode).sort()).toEqual(["SHOPIFY_DELIVERED", "SHOPIFY_IN_TRANSIT", "SHOPIFY_OUT_FOR_DELIVERY"]);
    expect(evs.every((e) => e.dedupeKey.startsWith("shopify_fulfillment:") && e.mappingVerified)).toBe(true);

    // Syncing the same snapshot again adds nothing.
    await ingest(node({ ...base, updated: new Date(t3.getTime() + 60_000), fulfillments: [ful({ displayStatus: "DELIVERED", inTransitAt: t1, deliveredAt: t3 })] }));
    expect((await db.select().from(s.carrierEvents).where(eq(s.carrierEvents.parcelId, p.id))).length).toBe(3);
  });

  it("a failed delivery opens an exception; SMSA parcels are never moved by Shopify's status", async () => {
    const t1 = new Date(ANCHOR.getTime() - 20 * H);
    await ingest(node({ num: 1905, created, updated: t1, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "f1905", company: "Other", awbs: ["GH91905"], at: shipped, lines: [{ idx: 0, qty: 1 }], displayStatus: "FAILURE", inTransitAt: new Date(t1.getTime() - H) }] }));
    expect(await parcelOf("GH91905")).toMatchObject({ physicalState: "delivery_failed", exceptionOpen: true });

    await ingest(node({ num: 1906, created, updated: t1, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "f1906", company: "SMSA", awbs: ["3191906000"], at: shipped, lines: [{ idx: 0, qty: 1 }], displayStatus: "DELIVERED", deliveredAt: t1 }] }));
    const p = await parcelOf("3191906000");
    expect(p.physicalState).toBe("booked");
    expect(await db.select().from(s.carrierEvents).where(eq(s.carrierEvents.parcelId, p.id))).toEqual([]);
  });
});

describe("KSA AWB check", () => {
  // One fulfilment, two AWBs; a bundle line (two component SKUs) and a single SKU line.
  beforeAll(async () => {
    await ingest(
      node({
        num: 1910,
        created,
        updated: shipped,
        lines: [
          { sku: "BND-BWP-TAB-W", qty: 1 },
          { sku: "FDM-0001", qty: 2 },
        ],
        fulfillments: [{ id: "f1910", company: "GeoHaul Express", awbs: ["GH91910A", "GH91910B"], at: shipped, lines: [{ idx: 0, qty: 1 }, { idx: 1, qty: 2 }] }],
      }),
    );
  });

  it("prefill: fulfilment line items → order lines → component SKUs (pure)", () => {
    const r = prefillFromFulfillments(
      "gh1",
      [
        { trackingNumbers: ["GH1"], lineItems: [{ shopifyLineId: "L1", quantity: 2 }, { shopifyLineId: "L9", quantity: 1 }] },
        { trackingNumbers: ["GH2"], lineItems: [{ shopifyLineId: "L2", quantity: 5 }] },
      ],
      [{ id: "a", shopifyLineId: "L1" }, { id: "b", shopifyLineId: "L2" }],
      [
        { lineId: "a", componentSku: "X-1", qtyPerUnit: 1 },
        { lineId: "a", componentSku: "Y-1", qtyPerUnit: 2 },
        { lineId: "b", componentSku: "Z-1", qtyPerUnit: 1 },
      ],
    );
    expect(r).toEqual({ prefill: [{ sku: "X-1", qty: 2 }, { sku: "Y-1", qty: 4 }], shared: false });
    // A fulfilment with three AWBs: 5 units → 2, 2, 1; 1 unit → only the first AWB.
    const three = [{ trackingNumbers: ["GH1", "gh2", "GH3"], lineItems: [{ shopifyLineId: "L1", quantity: 5 }, { shopifyLineId: "L2", quantity: 1 }] }];
    const lines = [{ id: "a", shopifyLineId: "L1" }, { id: "b", shopifyLineId: "L2" }];
    const obs = [{ lineId: "a", componentSku: "X-1", qtyPerUnit: 1 }, { lineId: "b", componentSku: "Z-1", qtyPerUnit: 1 }];
    expect(prefillFromFulfillments("GH1", three, lines, obs)).toEqual({ prefill: [{ sku: "X-1", qty: 2 }, { sku: "Z-1", qty: 1 }], shared: true });
    expect(prefillFromFulfillments("GH2", three, lines, obs)).toEqual({ prefill: [{ sku: "X-1", qty: 2 }], shared: true });
    expect(prefillFromFulfillments("GH3", three, lines, obs)).toEqual({ prefill: [{ sku: "X-1", qty: 1 }], shared: true });
  });

  it("lists matched KSA AWBs without contents, with a prefill and what is still owed", async () => {
    const list = await listUnconfirmedAwbs(db, priya);
    expect(list.canConfirm).toBe(true);
    expect(list.storeIds).toEqual(["ksa"]);
    const mine = list.rows.filter((r) => r.orderNumber === "#1910");
    expect(mine.map((r) => r.awb).sort()).toEqual(["GH91910A", "GH91910B"]);
    const a = mine.find((r) => r.awb === "GH91910A")!;
    expect(a.prefillShared).toBe(true);
    // One fulfilment, two AWBs: each gets an even share (the odd unit goes to the AWB listed first).
    expect(a.prefill).toEqual([
      { sku: "BRZ0103", qty: 1 },
      { sku: "FDM-0001", qty: 1 },
      { sku: "TAB-0001", qty: 1 },
    ]);
    const b = mine.find((r) => r.awb === "GH91910B")!;
    expect(b).toMatchObject({ prefillShared: true, prefill: [{ sku: "FDM-0001", qty: 1 }], otherAwbs: ["GH91910A"] });
    expect(a.otherAwbs).toEqual(["GH91910B"]);
    expect(a.owed.map((o) => [o.sku, o.stillOwed, o.open])).toEqual([
      ["BRZ0103", 1, 1],
      ["FDM-0001", 2, 2],
      ["TAB-0001", 1, 1],
    ]);
    // Only the KSA store; nothing personal on a row.
    expect(list.rows.every((r) => r.storeId === "ksa")).toBe(true);
    expect(JSON.stringify(list)).not.toMatch(/Synthetic address|\+000000000|Riyadh/);
    // Warehouse and Customer Service may look; only Logistics / Ops / Admin may confirm.
    expect((await listUnconfirmedAwbs(db, faisal)).canConfirm).toBe(false);
    expect((await listUnconfirmedAwbs(db, { ...priya, storeIds: ["me"] })).rows).toEqual([]);
  });

  it("validates lines and checks permission, store and quantities", async () => {
    const a = (await parcelOf("GH91910A"))!;
    expect(cleanContentsLines([{ sku: " fdm-0001 ", qty: 1 }, { sku: "FDM-0001", qty: "1" }])).toEqual([{ sku: "FDM-0001", qty: 2 }]);
    expect(() => cleanContentsLines([])).toThrow(/at least one/);
    expect(() => cleanContentsLines([{ sku: "FDM-0001", qty: 0 }])).toThrow(/whole number/);
    expect(() => cleanContentsLines([{ sku: "=cmd()", qty: 1 }])).toThrow(/SKU/);
    await expect(confirmAwbContents(db, faisal, a.id, [{ sku: "FDM-0001", qty: 1 }])).rejects.toThrow(/Not permitted/);
    await expect(confirmAwbContents(db, sara, a.id, [{ sku: "FDM-0001", qty: 1 }])).rejects.toThrow(/Not permitted/);
    await expect(confirmAwbContents(db, { ...priya, storeIds: ["me"] }, a.id, [{ sku: "FDM-0001", qty: 1 }])).rejects.toThrow(/store ksa/);
    await expect(confirmAwbContents(db, priya, a.id, [{ sku: "FDM-0001", qty: 3 }])).rejects.toThrow(/Only 2 × FDM-0001 still owed on order #1910/);
    await expect(confirmAwbContents(db, priya, a.id, [{ sku: "STR-0001", qty: 1 }])).rejects.toThrow(/STR-0001 is not on order #1910/);
    await expect(confirmAwbContents(db, priya, "00000000-0000-0000-0000-000000000000", [{ sku: "FDM-0001", qty: 1 }])).rejects.toThrow(/AWB not found/);
    expect(await db.select().from(s.allocations).where(eq(s.allocations.parcelId, a.id))).toEqual([]);
  });

  it("confirming writes allocations + accepted packing evidence, audited without personal data; repeat is a no-op", async () => {
    const a = (await parcelOf("GH91910A"))!;
    const lines = [
      { sku: "BRZ0103", qty: 1 },
      { sku: "TAB-0001", qty: 1 },
      { sku: "FDM-0001", qty: 1 },
    ];
    const r = await confirmAwbContents(db, priya, a.id, lines);
    expect(r).toEqual({ status: "confirmed", allocations: 3, awb: "GH91910A", orderNumber: "#1910" });
    const allocs = await db.select().from(s.allocations).where(eq(s.allocations.parcelId, a.id));
    expect(allocs).toHaveLength(3);
    expect(allocs.every((x) => x.source === "logistics_confirmation" && x.status === "active" && x.confirmedBy === priya.id && x.evidenceId)).toBe(true);
    const evs = await db.select().from(s.evidence).where(eq(s.evidence.parcelId, a.id));
    expect(evs.every((e) => e.kind === "packing_manifest" && e.reviewStatus === "accepted")).toBe(true);
    const [log] = await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "awb_contents_confirm"), eq(s.auditLog.entityId, a.id)));
    expect(log.newValue).toMatchObject({ awb: "GH91910A", lines: [{ sku: "BRZ0103", qty: 1 }, { sku: "FDM-0001", qty: 1 }, { sku: "TAB-0001", qty: 1 }] });
    expect(JSON.stringify(log)).not.toMatch(/Synthetic|\+000|Riyadh/);

    // Same lines again (a double click): nothing new. Different lines: refused.
    expect((await confirmAwbContents(db, priya, a.id, [...lines].reverse())).status).toBe("already_confirmed");
    await expect(confirmAwbContents(db, priya, a.id, [{ sku: "FDM-0001", qty: 2 }])).rejects.toThrow(/already recorded/);
    expect(await db.select().from(s.allocations).where(eq(s.allocations.parcelId, a.id))).toHaveLength(3);

    // The AWB leaves the queue; the other AWB of the fulfilment can only take what is left.
    const list = await listUnconfirmedAwbs(db, priya);
    const left = list.rows.filter((x) => x.orderNumber === "#1910");
    expect(left.map((x) => x.awb)).toEqual(["GH91910B"]);
    // Still owed until the parcel is handed over, but already in AWB A: nothing open for B.
    expect(left[0].owed.map((o) => [o.sku, o.stillOwed, o.open])).toEqual([
      ["BRZ0103", 1, 0],
      ["FDM-0001", 2, 1],
      ["TAB-0001", 1, 0],
    ]);
    expect(left[0].prefill).toEqual([{ sku: "FDM-0001", qty: 1 }]);
    const b = (await parcelOf("GH91910B"))!;
    await expect(confirmAwbContents(db, maya, b.id, [{ sku: "FDM-0001", qty: 2 }])).rejects.toThrow(/Only 1 × FDM-0001/);
    await expect(confirmAwbContents(db, maya, b.id, [{ sku: "BRZ0103", qty: 1 }])).rejects.toThrow(/not owed any more/);
    expect((await confirmAwbContents(db, maya, b.id, [{ sku: "FDM-0001", qty: 1 }])).status).toBe("confirmed");
    expect((await listUnconfirmedAwbs(db, priya)).rows.filter((x) => x.orderNumber === "#1910")).toEqual([]);
  });

  it("an order outside the window is not listed and cannot be confirmed", async () => {
    const old = new Date(ANCHOR.getTime() - 120 * 24 * H);
    await ingest(node({ num: 1911, created: old, updated: shipped, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "f1911", company: "Other", awbs: ["GH91911"], at: shipped, lines: [{ idx: 0, qty: 1 }] }] }));
    const p = await parcelOf("GH91911");
    expect((await listUnconfirmedAwbs(db, lead)).rows.some((r) => r.awb === "GH91911")).toBe(false);
    expect(p.orderId).toBeTruthy();
    await expect(confirmAwbContents(db, lead, p.id, [{ sku: "STR-0001", qty: 1 }])).rejects.toThrow(/older than/);
  });

  it("only KSA AWBs can be confirmed: an ME (SMSA) AWB, a cancelled or a test order is refused", async () => {
    // ME order with an SMSA AWB that the warehouse has not packed: not in the queue, and not
    // confirmable here either (Logistics must not bypass the warehouse packing check).
    await ingest(node({ store: "me", num: 1912, created, updated: shipped, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "f1912", company: "SMSA Express", awbs: ["SM91912"], at: shipped, lines: [{ idx: 0, qty: 1 }] }] }), "me");
    const me = await parcelOf("SM91912");
    expect(me.orderId).toBeTruthy();
    expect(me.matchStatus).toBe("matched");
    expect((await listUnconfirmedAwbs(db, lead)).rows.some((r) => r.awb === "SM91912")).toBe(false);
    await expect(confirmAwbContents(db, priya, me.id, [{ sku: "STR-0001", qty: 1 }])).rejects.toThrow(/AWB not found/);
    await expect(confirmAwbContents(db, lead, me.id, [{ sku: "STR-0001", qty: 1 }])).rejects.toThrow(/AWB not found/);
    expect(await db.select().from(s.allocations).where(eq(s.allocations.parcelId, me.id))).toEqual([]);

    // A KSA order cancelled after GeoHaul made the AWB.
    await ingest(node({ num: 1913, created, updated: shipped, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "f1913", company: "Other", awbs: ["GH91913"], at: shipped, lines: [{ idx: 0, qty: 1 }] }] }));
    const c = await parcelOf("GH91913");
    await db.update(s.orders).set({ cancelledAt: shipped }).where(eq(s.orders.id, c.orderId!));
    await expect(confirmAwbContents(db, lead, c.id, [{ sku: "STR-0001", qty: 1 }])).rejects.toThrow(/cancelled/);

    // A test order.
    await ingest(node({ num: 1914, created, updated: shipped, lines: [{ sku: "STR-0001", qty: 1 }], fulfillments: [{ id: "f1914", company: "Other", awbs: ["GH91914"], at: shipped, lines: [{ idx: 0, qty: 1 }] }] }));
    const t = await parcelOf("GH91914");
    await db.update(s.orders).set({ test: true }).where(eq(s.orders.id, t.orderId!));
    await expect(confirmAwbContents(db, lead, t.id, [{ sku: "STR-0001", qty: 1 }])).rejects.toThrow(/AWB not found/);
    expect(await db.select().from(s.allocations).where(eq(s.allocations.parcelId, c.id))).toEqual([]);
    expect(await db.select().from(s.allocations).where(eq(s.allocations.parcelId, t.id))).toEqual([]);
  });
});

describe("POD export", () => {
  const today = () => localDate(new Date(), OPS_TZ);

  it("order ids and ranges", () => {
    expect(podOrderId("#1001", "#")).toBe("1001");
    expect(podOrderId("KSA1001", "KSA")).toBe("1001");
    const now = new Date();
    expect(() => validatePodRange("2026-12-05", "2026-12-01", now)).toThrow(/on or before/);
    expect(() => validatePodRange("2026-1-05", "2026-12-01", now)).toThrow(/start date/);
    expect(() => validatePodRange(addDays(opsWindowStartDate(now), -1), today(), now)).toThrow(/on or after/);
    expect(() => validatePodRange(today(), addDays(today(), 1), now)).toThrow(/after today/);
    expect(validatePodRange(opsWindowStartDate(now), today(), now)).toEqual({ from: opsWindowStartDate(now), to: today() });
  });

  it("rows: confirmed contents first, else Shopify line items; one row per AWB × SKU, sorted by date then AWB", async () => {
    const from = opsWindowStartDate(new Date());
    const rows = await podRows(db, { from, to: today(), storeId: "ksa" });
    const r1910 = rows.filter((r) => r.orderId === "1910").map((r) => [r.awb, r.sku, r.quantity, r.source]);
    expect(r1910).toEqual([
      ["GH91910A", "BRZ0103", 1, "confirmed"],
      ["GH91910A", "FDM-0001", 1, "confirmed"],
      ["GH91910A", "TAB-0001", 1, "confirmed"],
      ["GH91910B", "FDM-0001", 1, "confirmed"],
    ]);
    // Unconfirmed AWB: Shopify's fulfilment line items.
    expect(rows.filter((r) => r.orderId === "1901").map((r) => [r.awb, r.sku, r.quantity, r.source])).toEqual([["GH91901", "STR-0001", 1, "shopify"]]);
    // Sorted by date, then AWB.
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].at.getTime() <= rows[i].at.getTime()).toBe(true);
    // Delivered basis: only AWBs with a delivered time.
    const delivered = await podRows(db, { from, to: today(), storeId: "ksa", basis: "delivered" });
    expect(delivered.some((r) => r.awb === "GH91904")).toBe(true);
    expect(delivered.some((r) => r.awb === "GH91901")).toBe(false);
    // A range before the shipments has none of them; another store's scope sees none.
    expect((await podRows(db, { from, to: from, storeId: "ksa" })).some((r) => r.orderId === "1910")).toBe(false);
    expect((await podRows(db, { from, to: today(), storeIds: ["me"] })).some((r) => r.storeId === "ksa")).toBe(false);
  });

  it("a fulfilment with two unconfirmed AWBs lists them together (split unknown)", async () => {
    await ingest(node({ num: 1912, created, updated: shipped, lines: [{ sku: "STR-0001", qty: 2 }], fulfillments: [{ id: "f1912", company: "Other", awbs: ["GH91912A", "GH91912B"], at: shipped, lines: [{ idx: 0, qty: 2 }] }] }));
    const rows = await podRows(db, { from: opsWindowStartDate(new Date()), to: today(), storeId: "ksa" });
    expect(rows.filter((r) => r.orderId === "1912").map((r) => [r.awb, r.sku, r.quantity, r.splitUnconfirmed])).toEqual([["GH91912A / GH91912B", "STR-0001", 2, true]]);

    // Both units in AWB A would leave B with nothing: refused unless the coordinator says B is empty.
    const a = (await parcelOf("GH91912A")).id;
    await expect(confirmAwbContents(db, priya, a, [{ sku: "STR-0001", qty: 2 }])).rejects.toThrow(/Nothing would be left for AWB GH91912B of order #1912/);
    expect((await listUnconfirmedAwbs(db, priya)).rows.filter((r) => r.orderNumber === "#1912").map((r) => r.awb)).toEqual(["GH91912A", "GH91912B"]);
    await confirmAwbContents(db, priya, a, [{ sku: "STR-0001", qty: 2 }], { othersEmpty: true });
    const [log] = await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "awb_contents_confirm"), eq(s.auditLog.entityId, a)));
    expect(log.newValue).toMatchObject({ awb: "GH91912A", othersEmpty: ["GH91912B"] });
    // B has nothing left (off the queue, no POD row).
    expect((await listUnconfirmedAwbs(db, priya)).rows.some((r) => r.awb === "GH91912B")).toBe(false);
    const after = await podRows(db, { from: opsWindowStartDate(new Date()), to: today(), storeId: "ksa" });
    expect(after.filter((r) => r.orderId === "1912").map((r) => [r.awb, r.quantity, r.source])).toEqual([["GH91912A", 2, "confirmed"]]);
  });

  it("warehouse-packed AWBs (packing manifests) come from their allocations", async () => {
    const rows = await podRows(db, { from: opsWindowStartDate(new Date()), to: today(), storeId: "me" });
    expect(rows.some((r) => r.source === "confirmed")).toBe(true);
    expect(rows.every((r) => r.storeId === "me" && /^\d+$/.test(r.orderId) && r.quantity > 0)).toBe(true);
  });

  it("exportPod: permission, store scope, audited, and a real .xlsx with the exact header", async () => {
    const from = opsWindowStartDate(new Date());
    await expect(exportPod(db, sara, { from, to: today() })).rejects.toThrow(/Not permitted/);
    await expect(exportPod(db, { ...priya, storeIds: ["me"] }, { from, to: today(), store: "ksa" })).rejects.toThrow(/store ksa/);
    await expect(exportPod(db, priya, { from, to: today(), basis: "shipped" })).rejects.toThrow(/fulfilled date or delivered date/);
    await expect(exportPod(db, priya, { from: today(), to: from })).rejects.toThrow(/on or before/);

    const r = await exportPod(db, priya, { from, to: today(), store: "ksa" });
    expect(r.filename).toBe(`POD_${from}_${today()}.xlsx`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(r.body) as never);
    const ws = wb.getWorksheet("POD")!;
    expect(ws).toBeTruthy();
    expect((ws.getRow(1).values as unknown[]).slice(1)).toEqual(["AWB", "Quantity", "SKU", "Order ID"]);
    expect(ws.getRow(1).font?.bold).toBe(true);
    expect(ws.views[0]).toMatchObject({ state: "frozen", ySplit: 1 });
    const data: unknown[][] = [];
    ws.eachRow((row, n) => {
      if (n > 1) data.push((row.values as unknown[]).slice(1));
    });
    expect(data.length).toBe(r.rows);
    expect(data).toContainEqual(["GH91910B", 1, "FDM-0001", "1910"]);
    const row = data.findIndex((d) => d[0] === "GH91910B") + 2;
    expect(ws.getRow(row).getCell(1).numFmt).toBe("@");
    expect(typeof ws.getRow(row).getCell(4).value).toBe("string");
    expect(ws.getRow(row).getCell(4).numFmt).toBe("@");

    const [log] = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "export_pod_xlsx"));
    expect(log.newValue).toMatchObject({ from, to: today(), basis: "fulfilled", store: "ksa", rows: r.rows });
  });

  it("GET /api/exports/pod: session, clear 400s, no-store xlsx download", async () => {
    const { GET } = await import("@/app/api/exports/pod/route");
    const { NextRequest } = await import("next/server");
    const from = opsWindowStartDate(new Date());
    const req = (q: string) => new NextRequest(`http://localhost/api/exports/pod?${q}`);
    sessionUser = null;
    expect((await GET(req(`from=${from}&to=${today()}`))).status).toBe(401);
    sessionUser = { id: sara.id!, email: "cs@demo.local", name: sara.name, role: sara.role, storeIds: sara.storeIds };
    expect((await GET(req(`from=${from}&to=${today()}`))).status).toBe(403);
    sessionUser = { id: priya.id!, email: "dispatch@demo.local", name: priya.name, role: priya.role, storeIds: priya.storeIds };
    const bad = await GET(req(`from=${today()}&to=${from}`));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "The start date must be on or before the end date." });
    expect((await GET(req(`from=${addDays(from, -1)}&to=${today()}`))).status).toBe(400);
    const ok = await GET(req(`from=${from}&to=${today()}&store=ksa&basis=fulfilled`));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("spreadsheetml");
    expect(ok.headers.get("content-disposition")).toBe(`attachment; filename="POD_${from}_${today()}.xlsx"`);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await ok.arrayBuffer()) as never);
    expect((wb.getWorksheet("POD")!.getRow(1).values as unknown[]).slice(1)).toEqual(["AWB", "Quantity", "SKU", "Order ID"]);
    sessionUser = null;
  });
});
