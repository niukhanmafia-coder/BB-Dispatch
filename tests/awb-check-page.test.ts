/**
 * KSA AWB check page (/awb-check, docs/PIVOT.md "KSA AWB check"): the form rules (pure), the
 * rendered page per role (awb.contents only; no customer data; count and empty state), and the
 * confirm action through the page's form fields (the row leaves the list).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { and, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, schema as s } from "./helpers";

const h = vi.hoisted(() => ({ user: null as null | { id: string; email: string; name: string; role: string; storeIds: string[] } }));
vi.mock("@/auth/session", async (orig) => ({ ...(await orig<typeof import("@/auth/session")>()), getCurrentUser: async () => h.user, requireUser: async () => h.user }));
vi.mock("@/auth/actor", async (orig) => ({
  ...(await orig<typeof import("@/auth/actor")>()),
  requireActor: async () => {
    if (!h.user) throw new Error("not signed in");
    return { user: h.user, actor: { id: h.user.id, name: h.user.name, role: h.user.role, storeIds: h.user.storeIds } };
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() }), headers: async () => new Headers() }));
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() }) }));

import { DEFAULT_NORMALIZE, normalizeShopifyOrder } from "@/adapters/shopify/normalize";
import { rawOrder } from "@/adapters/shopify/schema";
import { loadRoutingContext, upsertOrder } from "@/sync/writer";
import { reconcile } from "@/reconcile/engine";
import { listUnconfirmedAwbs } from "@/services/awb-contents";
import { checkRows, fulfilmentStatusText, fulfilmentStatusTone, initialRows, pickableSkus, takesEverything, unitsOf, type AwbOwed } from "@/components/awb-check/awb-rules";
import { AwbCheckList } from "@/components/awb-check/awb-check-list";
import { confirmAwbContentsAction } from "@/app/actions/awb-contents";
import AwbCheckPage from "@/app/(app)/awb-check/page";

let db: DB;
const H = 3_600_000;
const iso = (d: Date) => d.toISOString();
const created = new Date(ANCHOR.getTime() - 50 * H);
const shipped = new Date(ANCHOR.getTime() - 30 * H);
const ADDRESS = "Synthetic street 77";
const PHONE = "+966500000077";

/** A KSA order in the Admin GraphQL shape (as in tests/ksa-awb.test.ts), one fulfilment with the given AWBs. */
function node(num: number, lines: { sku: string; qty: number }[], awbs: string[], displayStatus: string | null = null) {
  const lineId = (i: number) => `gid://shopify/LineItem/97${num}${i}`;
  return {
    id: `gid://shopify/Order/97${num}`,
    name: `#${num}`,
    createdAt: iso(created),
    updatedAt: iso(shipped),
    processedAt: iso(created),
    test: false,
    cancelledAt: null,
    cancelReason: null,
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "FULFILLED",
    paymentGatewayNames: ["shopify_payments"],
    tags: [],
    customAttributes: [],
    shippingAddress: { countryCodeV2: "SA", city: "Riyadh", address1: ADDRESS, phone: PHONE },
    transactions: [{ kind: "SALE", status: "SUCCESS", processedAt: iso(new Date(created.getTime() + 60_000)) }],
    lineItems: {
      pageInfo: { hasNextPage: false },
      nodes: lines.map((l, i) => ({
        id: lineId(i),
        sku: l.sku,
        name: l.sku,
        quantity: l.qty,
        currentQuantity: l.qty,
        unfulfilledQuantity: 0,
        requiresShipping: true,
        originalUnitPriceSet: { shopMoney: { amount: "100.00", currencyCode: "SAR" } },
        sellingPlan: null,
        customAttributes: [],
        lineItemGroup: null,
      })),
    },
    refunds: [],
    fulfillments: [
      {
        id: `gid://shopify/Fulfillment/f97${num}`,
        status: "SUCCESS",
        createdAt: iso(shipped),
        displayStatus,
        inTransitAt: null,
        deliveredAt: null,
        estimatedDeliveryAt: null,
        trackingInfo: awbs.map((n) => ({ company: "Other", number: n })),
        fulfillmentLineItems: { nodes: lines.map((l, i) => ({ quantity: l.qty, lineItem: { id: lineId(i) } })) },
      },
    ],
  };
}

async function ingest(n: ReturnType<typeof node>) {
  const o = normalizeShopifyOrder(rawOrder.parse(n), { ...DEFAULT_NORMALIZE, storeId: "ksa" });
  const ctx = await loadRoutingContext(db);
  await db.transaction((tx) => upsertOrder(tx, o, ctx, { syncRunId: null, importedVia: "api", windowStart: null }));
  await reconcile(db);
}

const userOf = async (email: string, storeIds?: string[]) => {
  const a = await actorFor(db, email);
  return { id: a.id!, email, name: a.name, role: a.role, storeIds: storeIds ?? a.storeIds };
};
const form = (fields: Record<string, string | string[]>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
};
const render = async () => renderToStaticMarkup((await AwbCheckPage()) as never);
const parcelId = async (awb: string) => (await db.select({ id: s.parcels.id }).from(s.parcels).where(and(eq(s.parcels.awb, awb), eq(s.parcels.pieceId, ""))))[0]?.id;

beforeAll(async () => {
  db = await demoDb();
  await ingest(node(1970, [{ sku: "FDM-0001", qty: 2 }], ["GH97970"], "IN_TRANSIT"));
});
beforeEach(() => {
  h.user = null;
});

const OWED: AwbOwed[] = [
  { sku: "FDM-0001", title: "Formula maker", stillOwed: 2, open: 2 },
  { sku: "TAB-0001", title: "Tablets", stillOwed: 1, open: 0 },
  { sku: "BRZ0103", title: "Filter", stillOwed: 3, open: 3 },
];

describe("AWB check form rules (pure)", () => {
  it("starts from the Shopify prefill, else one row (the only open SKU, or blank)", () => {
    expect(pickableSkus(OWED).map((o) => o.sku)).toEqual(["FDM-0001", "BRZ0103"]);
    expect(initialRows([{ sku: "fdm-0001", qty: 2 }, { sku: "NOPE", qty: 1 }], OWED)).toEqual([{ key: "r0", sku: "FDM-0001", qty: "2" }]);
    expect(initialRows([], OWED)).toEqual([{ key: "r0", sku: "", qty: "" }]);
    expect(initialRows([], [OWED[0]])).toEqual([{ key: "r0", sku: "FDM-0001", qty: "" }]);
  });

  it("checks rows against what is still open; merges the same SKU; skips blank rows and 0", () => {
    const ok = checkRows(
      [
        { key: "a", sku: "FDM-0001", qty: "1" },
        { key: "b", sku: "fdm-0001", qty: "1" },
        { key: "c", sku: "", qty: "" },
        { key: "d", sku: "BRZ0103", qty: "0" },
      ],
      OWED,
    );
    expect(ok).toEqual({ lines: [{ sku: "FDM-0001", qty: 2 }], errors: [], badRows: [] });
    expect(unitsOf(ok.lines)).toBe(2);

    const over = checkRows([{ key: "a", sku: "FDM-0001", qty: "2" }, { key: "b", sku: "FDM-0001", qty: "1" }], OWED);
    expect(over.errors).toEqual(["FDM-0001: at most 2 can go in this AWB (you entered 3)."]);
    expect(over.badRows.sort()).toEqual(["a", "b"]);
    expect(checkRows([{ key: "a", sku: "TAB-0001", qty: "1" }], OWED).errors).toEqual(["TAB-0001: nothing left to put in this AWB."]);
    expect(checkRows([{ key: "a", sku: "XYZ-1", qty: "1" }], OWED).errors).toEqual(["XYZ-1 is not on this order."]);
    expect(checkRows([{ key: "a", sku: "FDM-0001", qty: "1.5" }], OWED).badRows).toEqual(["a"]);
    expect(checkRows([{ key: "a", sku: "FDM-0001", qty: "-1" }], OWED).errors[0]).toMatch(/whole number/);
    expect(checkRows([{ key: "a", sku: "", qty: "2" }], OWED).errors).toEqual(["Pick a SKU for each line, or remove the empty line."]);
    expect(checkRows([{ key: "a", sku: "", qty: "" }], OWED).errors).toEqual(["Add at least one SKU and quantity."]);
  });

  it("takesEverything: every open unit of every SKU (used to warn about the order's other AWBs)", () => {
    expect(takesEverything([{ sku: "fdm-0001", qty: 2 }, { sku: "BRZ0103", qty: 3 }], OWED)).toBe(true);
    expect(takesEverything([{ sku: "FDM-0001", qty: 2 }, { sku: "BRZ0103", qty: 2 }], OWED)).toBe(false);
    expect(takesEverything([{ sku: "FDM-0001", qty: 2 }], OWED)).toBe(false);
    expect(takesEverything([], OWED)).toBe(false);
  });

  it("says Shopify's status in plain words", () => {
    expect(fulfilmentStatusText("IN_TRANSIT")).toBe("In transit");
    expect(fulfilmentStatusText("OUT_FOR_DELIVERY")).toBe("Out for delivery");
    expect(fulfilmentStatusText(null)).toBe("No update yet");
    expect(fulfilmentStatusText("<b>x</b>")).toBe("Bxb");
    expect(fulfilmentStatusTone("DELIVERED")).toBe("green");
    expect(fulfilmentStatusTone("FAILURE")).toBe("red");
    expect(fulfilmentStatusTone("IN_TRANSIT")).toBe("blue");
    expect(fulfilmentStatusTone(null)).toBe("neutral");
  });
});

describe("/awb-check page", () => {
  it("is for awb.contents only: Warehouse and Customer Service get Not permitted", async () => {
    for (const email of ["warehouse.ksa@demo.local", "cs@demo.local"]) {
      h.user = await userOf(email);
      const html = await render();
      expect(html).toContain("Not permitted");
      expect(html).toContain("check KSA AWB contents");
    }
  });

  it("lists the new KSA AWB for Logistics with its order, status, count and the check button; no customer data", async () => {
    h.user = await userOf("dispatch@demo.local");
    const html = await render();
    expect(html).toContain("KSA AWB check");
    expect(html).toContain("GH97970");
    expect(html).toContain("#1970");
    expect(html).toContain("In transit");
    expect(html).toContain("Check contents");
    expect(html).toContain("AWBs to check");
    const total = (await listUnconfirmedAwbs(db, (await actorFor(db, "dispatch@demo.local")), { now: ANCHOR })).total;
    expect(html).toContain(`>${total}<`);
    expect(html).not.toContain(ADDRESS);
    expect(html).not.toContain(PHONE);
    expect(html).not.toContain("Riyadh");
  });

  it("a user without a GeoHaul store is told there is nothing to check", async () => {
    h.user = await userOf("dispatch@demo.local", ["me"]);
    const html = await render();
    expect(html).toContain("None of your stores ships with GeoHaul");
    expect(html).not.toContain("GH97970");
  });

  it("the list shows the empty state when everything is checked", () => {
    const html = renderToStaticMarkup(createElement(AwbCheckList, { rows: [] }));
    expect(html).toContain("All AWBs checked");
  });

  it("the open form is prefilled from the Shopify fulfilment (rendered as plain text)", () => {
    const html = renderToStaticMarkup(
      createElement(AwbCheckList, {
        rows: [
          {
            parcelId: "00000000-0000-4000-8000-000000000001",
            awb: "GH<b>1</b>",
            orderId: "00000000-0000-4000-8000-000000000002",
            orderNumber: "#1",
            createdText: "09 Dec, 13:21 GST",
            createdIso: ANCHOR.toISOString(),
            shopifyStatus: null,
            prefill: [{ sku: "FDM-0001", qty: 2 }],
            prefillShared: true,
            owed: [{ sku: "FDM-0001", title: "Formula <i>maker</i>", stillOwed: 2, open: 2 }],
            otherAwbs: ["GH2"],
          },
        ],
      }),
    );
    expect(html).toContain("GH&lt;b&gt;1&lt;/b&gt;");
    expect(html).not.toContain("<b>1</b>");
    expect(html).toContain('aria-expanded="false"');
  });
});

describe("confirm action (the page's form fields)", () => {
  it("checks permission, then confirms; the AWB leaves the list", async () => {
    const id = await parcelId("GH97970");
    expect(id).toBeTruthy();

    h.user = await userOf("warehouse.ksa@demo.local");
    expect(await confirmAwbContentsAction(null, form({ parcelId: id!, sku: ["FDM-0001"], qty: ["2"] }))).toEqual({ ok: false, message: "You do not have permission for this action." });

    h.user = await userOf("dispatch@demo.local");
    const tooMany = await confirmAwbContentsAction(null, form({ parcelId: id!, sku: ["FDM-0001"], qty: ["5"] }));
    expect(tooMany?.ok).toBe(false);

    // Blank rows and qty 0 are skipped, as the form sends them.
    const r = await confirmAwbContentsAction(null, form({ parcelId: id!, sku: ["FDM-0001", "", "BRZ0103"], qty: ["2", "", "0"] }));
    expect(r).toEqual({ ok: true, message: "AWB GH97970 confirmed for order #1970" });
    const again = await confirmAwbContentsAction(null, form({ parcelId: id!, sku: ["FDM-0001"], qty: ["2"] }));
    expect(again).toEqual({ ok: true, message: "AWB GH97970 was already confirmed" });

    const html = await render();
    expect(html).not.toContain("GH97970");
  });
});
