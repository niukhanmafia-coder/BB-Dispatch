/**
 * Review fixes (Dec 2026):
 *  - an order stored under the old writer rules is rewritten when read again (rules version in
 *    the hash), so a tracking number saved with inner spaces gets its clean, trackable parcel;
 *  - a blank-type SMSA scan (BLANK → label_created) never takes a handed-over parcel back;
 *  - status mappings that differ only by letter case do not flip stored scans back and forth;
 *  - the re-check of open orders never overwrites a stored order with a cut-down read.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { freshDb, schema as s } from "./helpers";
import { bootstrapConfig } from "@/services/bootstrap";
import { runShopifySync } from "@/sync/engine";
import { FixtureShopifySource } from "@/adapters/shopify/fixture";
import { DEFAULT_NORMALIZE } from "@/adapters/shopify/normalize";
import type { CallOptions, OrdersByIdResult } from "@/adapters/types";
import { applyStatusMappings } from "@/sync/writer";
import { derivePhysical } from "@/domain/handover";

const DAY = 86400000;
const NOW = Date.now();
const normalize = { ...DEFAULT_NORMALIZE, storeId: "me", codApprovedTag: "cod-approved" };

function line(n: number, k: number) {
  return { id: `gid://shopify/LineItem/7${n}${k}`, sku: "BRZ0103", name: "x", quantity: 2, currentQuantity: 2, unfulfilledQuantity: 0, requiresShipping: true, variant: { id: "gid://shopify/ProductVariant/1" }, originalUnitPriceSet: null, sellingPlan: null, customAttributes: [], lineItemGroup: null };
}

function node(n: number, tracking: unknown[], lines = 1) {
  const created = NOW - 10 * DAY;
  const updated = NOW - 9 * DAY;
  const ls = Array.from({ length: lines }, (_, k) => line(n, k));
  return {
    id: `gid://shopify/Order/7${String(n).padStart(6, "0")}`,
    name: `#T${n}`,
    createdAt: new Date(created).toISOString(),
    updatedAt: new Date(updated).toISOString(),
    processedAt: new Date(created).toISOString(),
    test: false,
    cancelledAt: null,
    cancelReason: null,
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "FULFILLED",
    paymentGatewayNames: ["shopify_payments"],
    tags: [],
    customAttributes: [],
    shippingAddress: { countryCodeV2: "AE", city: "Dubai", address1: "Synthetic 1", phone: "+000" },
    transactions: [],
    lineItems: { pageInfo: { hasNextPage: false }, nodes: ls },
    refunds: [],
    fulfillments: [
      {
        id: `gid://shopify/Fulfillment/7${n}`,
        status: "SUCCESS",
        createdAt: new Date(updated).toISOString(),
        trackingInfo: tracking,
        fulfillmentLineItems: { nodes: ls.map((l) => ({ quantity: 2, lineItem: { id: l.id } })) },
      },
    ],
  };
}

let db: DB;
beforeEach(async () => {
  db = await freshDb();
  await bootstrapConfig(db, { mode: "live" });
});

describe("orders stored under the old writer rules", () => {
  it("are rewritten by the re-check of open orders: a tracking number saved with spaces gets its clean parcel", async () => {
    const fx = new FixtureShopifySource("me", [node(1, [{ company: "SMSA Express", number: "2312 3456 7890" }])], normalize);
    await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "retry" });
    // The state the old writer left: the parcel kept the inner spaces, and the order's hash was
    // computed over the normalized order alone (no rules version).
    const [{ orders: [o] }] = [await fx.fetchOrdersByIds(["gid://shopify/Order/7000001"])];
    const oldHash = createHash("sha256").update(JSON.stringify(o)).digest("hex").slice(0, 24);
    await db.execute(sql`update parcels set awb = '2312 3456 7890' where awb = '231234567890'`);
    await db.update(s.orders).set({ sourceHash: oldHash, shopifyCheckedAt: null });
    expect((await db.select().from(s.parcels)).map((p) => p.awb)).toEqual(["2312 3456 7890"]);

    const r = await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.notes.some((n) => /Re-checked 1 open order\(s\) for tracking changes; 1 updated/.test(n))).toBe(true);
    const awbs = (await db.select().from(s.parcels)).map((p) => p.awb).sort();
    expect(awbs).toEqual(["2312 3456 7890", "231234567890"]);
    const [clean] = await db.select().from(s.parcels).where(eq(s.parcels.awb, "231234567890"));
    expect(clean.carrierAccountId).toBe("smsa-uae");

    // Rewritten once: the next read of the unchanged order is skipped again.
    await db.update(s.orders).set({ shopifyCheckedAt: null });
    const again = await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "incremental" });
    expect(again.notes.some((n) => /Re-checked 1 open order\(s\) for tracking changes; 0 updated/.test(n))).toBe(true);
  });
});

describe("re-check of open orders and cut-down reads", () => {
  it("does not overwrite a stored order with a truncated read; the order goes on the re-read list", async () => {
    const full = node(2, [{ company: "SMSA", number: "999000111" }], 6);
    const fx = new FixtureShopifySource("me", [full], normalize);
    await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "retry" });
    const before = (await db.select().from(s.orderLines)).map((l) => l.shopifyFulfilledQuantity);
    expect(before).toEqual([2, 2, 2, 2, 2, 2]);

    // The by-ID read answers with the cut-down list version (full read ran out of time).
    class CutDown extends FixtureShopifySource {
      async fetchOrdersByIds(ids: string[], opts?: CallOptions): Promise<OrdersByIdResult> {
        const r = await super.fetchOrdersByIds(ids, opts);
        return {
          ...r,
          orders: r.orders.map((o) => ({
            ...o,
            truncated: true,
            lines: o.lines.slice(0, 4),
            fulfillments: o.fulfillments.map((f) => ({ ...f, lines: f.lines.slice(0, 4).map((l) => ({ ...l, quantity: 1 })) })),
          })),
        };
      }
    }
    await db.update(s.orders).set({ sourceHash: "changed", shopifyCheckedAt: null });
    const r = await runShopifySync(db, new CutDown("me", [full], normalize), { connectionId: "shopify-me", kind: "incremental" });
    expect(r.notes).toContain("1 open order(s) could not be read whole this time; kept as stored and re-checked on the next sync");
    expect((await db.select().from(s.orderLines)).map((l) => l.shopifyFulfilledQuantity)).toEqual(before);
    // Not stamped as checked: the next run re-checks it first. The stored order is complete, so
    // the source is not marked as having orders to re-read.
    const [ord] = await db.select().from(s.orders);
    expect(ord.shopifyCheckedAt).toBeNull();
    const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-me"));
    expect(conn.syncRetryOrders).toBeNull();
    // Read whole next time: checked, and nothing changed.
    const next = await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "incremental" });
    expect(next.notes.some((n) => /Re-checked 1 open order\(s\) for tracking changes; 1 updated/.test(n))).toBe(true);
    expect((await db.select().from(s.orderLines)).map((l) => l.shopifyFulfilledQuantity)).toEqual(before);
    expect((await db.select().from(s.orders))[0].shopifyCheckedAt).not.toBeNull();
  });
});

describe("BLANK (label created) after a carrier scan", () => {
  const ev = (id: string, status: "delivered" | "label_created" | "in_transit" | "exception", code: string, at: number) => ({ id, mappedStatus: status, mappingVerified: true, occurredAt: new Date(at), rawCode: code });
  it("never takes a delivered or moving parcel back to booked", () => {
    const t = NOW;
    const d = derivePhysical([ev("a", "delivered", "DL", t), ev("b", "label_created", "BLANK", t + 60000)]);
    expect(d.physicalState).toBe("delivered");
    expect(d.deliveredAt).toEqual(new Date(t));
    const m = derivePhysical([ev("a", "in_transit", "HIP", t), ev("b", "label_created", "BLANK", t + 60000)]);
    expect(m.physicalState).toBe("in_transit");
  });
  it("still means booked before any pickup", () => {
    expect(derivePhysical([ev("b", "label_created", "BLANK", NOW)]).physicalState).toBe("booked");
    expect(derivePhysical([ev("x", "exception", "PUX43", NOW), ev("b", "label_created", "BLANK", NOW + 60000)]).physicalState).toBe("booked");
  });
});

describe("applyStatusMappings with mapping rows that differ only by letter case", () => {
  it("settles on the exact-case row and stays there", async () => {
    const [acct] = await db.select().from(s.carrierAccounts).where(eq(s.carrierAccounts.carrier, "smsa"));
    const [p] = await db.insert(s.parcels).values({ carrierAccountId: acct.id, carrier: "smsa", awb: "X1", pieceId: "", source: "manual" } as never).returning();
    await db.insert(s.carrierEvents).values({ parcelId: p.id, carrierAccountId: acct.id, awb: "X1", rawCode: "DL", mappedStatus: "unknown", mappingVerified: false, occurredAt: new Date(), dedupeKey: "k1" } as never);
    await db.insert(s.carrierEvents).values({ parcelId: p.id, carrierAccountId: acct.id, awb: "X1", rawCode: "dl", mappedStatus: "unknown", mappingVerified: false, occurredAt: new Date(), dedupeKey: "k2" } as never);
    await db.insert(s.statusMappings).values({ carrier: "smsa", rawCode: "dl", mappedStatus: "in_transit", verified: true, source: "sql" });
    const seq: string[][] = [];
    for (let i = 0; i < 4; i++) {
      const r = await applyStatusMappings(db, { carrier: "smsa", batchSize: 1 });
      expect(r.done).toBe(true);
      seq.push((await db.select().from(s.carrierEvents).orderBy(s.carrierEvents.dedupeKey)).map((e) => e.mappedStatus));
    }
    expect(seq).toEqual([
      ["delivered", "in_transit"],
      ["delivered", "in_transit"],
      ["delivered", "in_transit"],
      ["delivered", "in_transit"],
    ]);
    expect((await applyStatusMappings(db, { carrier: "smsa" })).changed).toBe(0);
  });
});
