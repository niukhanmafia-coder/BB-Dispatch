/**
 * Pure planning for "Update AWB" → Shopify tracking (docs/ROLES_AND_TRACKING.md §C.4 with the
 * owner decisions of §I: no refusals except not found / cancelled / nothing at all to do).
 */
import { describe, expect, it } from "vitest";
import { awbProblem, planFingerprintParts, planTrackingPush, type FoState, type FulfillmentRef, type FulfillmentState } from "@/domain/tracking-plan";

const FO = (n: number, over: Partial<FoState> = {}): FoState => ({
  id: `gid://shopify/FulfillmentOrder/${n}`,
  status: "OPEN",
  requestStatus: "UNSUBMITTED",
  fulfillAt: null,
  locationId: "gid://shopify/Location/1",
  locationName: "Riyadh warehouse",
  deliveryMethodType: "SHIPPING",
  holds: [],
  supportedActions: ["CREATE_FULFILLMENT"],
  lines: [{ id: `gid://shopify/FulfillmentOrderLineItem/${n}1`, remainingQuantity: 1, totalQuantity: 1, requiresShipping: true, sku: "BRZ0103", lineItemId: `gid://shopify/LineItem/${n}1` }],
  ...over,
});
const F = (n: number, number: string | null, over: Partial<FulfillmentRef> = {}): FulfillmentRef => ({
  id: `gid://shopify/Fulfillment/${n}`,
  status: "SUCCESS",
  createdAt: "2026-12-01T10:00:00Z",
  locationId: "gid://shopify/Location/1",
  tracking: number ? [{ company: "SMSA Express", number, url: null }] : [],
  ...over,
});
const state = (fos: FoState[], fs: FulfillmentRef[] = [], over: Record<string, unknown> = {}): FulfillmentState => ({
  order: { id: "gid://shopify/Order/1", name: "#1234", test: false, cancelledAt: null, closed: false, fulfillmentOrders: fos, fulfillments: fs, ...over },
});

describe("planTrackingPush", () => {
  it("one open fulfillment order → create", () => {
    const p = planTrackingPush(state([FO(1)]), "GH12345678", "geohaul");
    expect(p.kind).toBe("create");
    if (p.kind !== "create") return;
    expect(p.creates).toEqual([{ locationId: "gid://shopify/Location/1", locationName: "Riyadh warehouse", fulfillmentOrderIds: ["gid://shopify/FulfillmentOrder/1"], items: [{ sku: "BRZ0103", qty: 1 }] }]);
    expect(p.emails).toBe(1);
  });

  it("fully fulfilled with a different AWB → update that shipment", () => {
    const p = planTrackingPush(state([FO(1, { status: "CLOSED", lines: [] })], [F(9, "290012345678")]), "290099999999", "smsa");
    expect(p.kind).toBe("update");
    if (p.kind === "update") expect(p.updates).toEqual([{ fulfillmentId: "gid://shopify/Fulfillment/9", oldTracking: [{ company: "SMSA Express", number: "290012345678" }] }]);
  });

  it("the same AWB already on Shopify (case/whitespace) → noop, with a carrier note when the company differs", () => {
    expect(planTrackingPush(state([], [F(9, " gh12345678 ")]), "GH12345678", "geohaul")).toMatchObject({ kind: "noop", fulfillmentId: "gid://shopify/Fulfillment/9" });
    const p = planTrackingPush(state([], [F(9, "290012345678", { tracking: [{ company: "SMSA", number: "290012345678", url: null }] })]), "290012345678", "smsa");
    expect(p).toMatchObject({ kind: "noop", carrierNote: "SMSA" });
  });

  it("two locations → one fulfillment per location, and the dialog warns about several emails", () => {
    const p = planTrackingPush(state([FO(1), FO(2, { locationId: "gid://shopify/Location/2", locationName: "Dubai warehouse" })]), "GH12345678", "geohaul");
    expect(p.kind).toBe("create");
    if (p.kind !== "create") return;
    expect(p.creates.map((g) => g.locationName)).toEqual(["Riyadh warehouse", "Dubai warehouse"]);
    expect(p.emails).toBe(2);
    // The dialog's fixed paragraph explains the emails; notes do not repeat it.
    expect(p.notes.join(" ")).not.toMatch(/emails/);
  });

  it("two fulfillment orders at one location → one fulfillment", () => {
    const p = planTrackingPush(state([FO(1), FO(2)]), "GH12345678", "geohaul");
    expect(p.kind === "create" && p.creates).toHaveLength(1);
    expect(p.kind === "create" && p.creates[0].fulfillmentOrderIds).toHaveLength(2);
  });

  it("on hold → release the hold first (reason as data), then create", () => {
    const p = planTrackingPush(state([FO(1, { status: "ON_HOLD", supportedActions: ["RELEASE_HOLD"], holds: [{ id: "gid://shopify/FulfillmentHold/5", reason: "OTHER", displayReason: "Check <b>address</b>" }] })]), "GH12345678", "geohaul");
    expect(p.kind).toBe("create");
    if (p.kind !== "create") return;
    expect(p.releaseHolds).toEqual([{ fulfillmentOrderId: "gid://shopify/FulfillmentOrder/1", holdIds: ["gid://shopify/FulfillmentHold/5"], reasons: ["Check <b>address</b>"] }]);
    // The dialog's fixed paragraph (with the reason) says the hold is released; notes do not repeat it.
    expect(p.notes).toEqual([]);
  });

  it("scheduled → open first; pickup / incomplete / unknown location / no delivery are attempted", () => {
    const sched = planTrackingPush(state([FO(1, { status: "SCHEDULED", fulfillAt: "2026-12-20T00:00:00Z" })]), "GH12345678", "geohaul");
    expect(sched.kind === "create" && sched.opens).toEqual([{ fulfillmentOrderId: "gid://shopify/FulfillmentOrder/1", fulfillAt: "2026-12-20T00:00:00Z" }]);
    for (const over of [{ deliveryMethodType: "PICK_UP" }, { status: "INCOMPLETE" }, { locationId: null }, { deliveryMethodType: "NONE" }, { supportedActions: [] as string[] }]) {
      const p = planTrackingPush(state([FO(1, over)]), "GH12345678", "geohaul");
      expect(p.kind, JSON.stringify(over)).toBe("create");
    }
  });

  it("mixed fulfilled + unfulfilled → create for the rest AND replace earlier tracking, in one plan", () => {
    const p = planTrackingPush(state([FO(1)], [F(9, "290012345678")]), "290099999999", "smsa");
    expect(p.kind).toBe("create_update");
    if (p.kind !== "create_update") return;
    expect(p.creates).toHaveLength(1);
    expect(p.updates.map((u) => u.fulfillmentId)).toEqual(["gid://shopify/Fulfillment/9"]);
    expect(p.emails).toBe(2);
  });

  it("several earlier shipments: all replaced by default; a choice narrows it", () => {
    const s = state([], [F(8, "A11111111"), F(9, "B22222222")]);
    const all = planTrackingPush(s, "C33333333", "smsa");
    expect(all.kind === "update" && all.updates).toHaveLength(2);
    const one = planTrackingPush(s, "C33333333", "smsa", { targetFulfillmentIds: ["gid://shopify/Fulfillment/9"] });
    expect(one.kind === "update" && one.updates.map((u) => u.fulfillmentId)).toEqual(["gid://shopify/Fulfillment/9"]);
    expect(planTrackingPush(s, "C33333333", "smsa", { targetFulfillmentIds: [] })).toMatchObject({ kind: "blocked", code: "nothing_to_ship" });
  });

  it("not found, cancelled, nothing to ship", () => {
    expect(planTrackingPush({ order: null }, "GH12345678", "geohaul")).toMatchObject({ kind: "blocked", code: "not_found" });
    expect(planTrackingPush(state([FO(1)], [], { cancelledAt: "2026-12-01T00:00:00Z" }), "GH12345678", "geohaul")).toMatchObject({ kind: "blocked", code: "cancelled" });
    expect(planTrackingPush(state([FO(1, { status: "CLOSED" })]), "GH12345678", "geohaul")).toMatchObject({ kind: "blocked", code: "nothing_to_ship" });
    expect(planTrackingPush(state([FO(1, { lines: [] })]), "GH12345678", "geohaul")).toMatchObject({ kind: "blocked", code: "nothing_to_ship" });
  });

  it("archived order: update and create still planned; create warns", () => {
    expect(planTrackingPush(state([], [F(9, "X12345678")], { closed: true }), "Y12345678", "smsa").kind).toBe("update");
    const c = planTrackingPush(state([FO(1)], [], { closed: true }), "Y12345678", "smsa");
    expect(c).toMatchObject({ kind: "create", archived: true });
  });

  it("a cancelled fulfillment that carried the AWB does not count as 'already on Shopify'", () => {
    const p = planTrackingPush(state([FO(1)], [F(9, "GH12345678", { status: "CANCELLED" })]), "GH12345678", "geohaul");
    expect(p.kind).toBe("create");
  });

  it("a partly finished push of the same row continues instead of turning into a no-op", () => {
    const s = state([FO(2, { locationId: "gid://shopify/Location/2" })], [F(9, "GH12345678")]);
    expect(planTrackingPush(s, "GH12345678", "geohaul").kind).toBe("noop");
    const p = planTrackingPush(s, "GH12345678", "geohaul", {}, { ownFulfillmentIds: ["gid://shopify/Fulfillment/9"] });
    expect(p.kind).toBe("create");
  });

  it("this row's own unconfirmed earlier try: continues with what is left, and is a no-op once everything carries the AWB", () => {
    // Two locations; the first create ran on Shopify but was never confirmed.
    const s = state([FO(1, { lines: [] }), FO(2, { locationId: "gid://shopify/Location/2" })], [F(9, "GH12345678")]);
    const p = planTrackingPush(s, "GH12345678", "geohaul", {}, { ownFulfillmentIds: ["gid://shopify/Fulfillment/9"] });
    expect(p.kind === "create" && p.creates.map((g) => g.fulfillmentOrderIds)).toEqual([["gid://shopify/FulfillmentOrder/2"]]);
    const all = planTrackingPush(state([], [F(9, "GH12345678")]), "GH12345678", "geohaul", {}, { ownFulfillmentIds: ["gid://shopify/Fulfillment/9"] });
    expect(all).toMatchObject({ kind: "noop", own: true, fulfillmentId: "gid://shopify/Fulfillment/9" });
    expect(planTrackingPush(state([], [F(9, "GH12345678")]), "GH12345678", "geohaul")).toMatchObject({ kind: "noop", own: false });
  });

  it("third-party (3PL / app location) fulfillment orders are fulfilled too (scopes granted, §I.5)", () => {
    const p = planTrackingPush(state([FO(1), FO(2, { locationId: "gid://shopify/Location/9", locationName: "3PL", supportedActions: ["REQUEST_FULFILLMENT"], requestStatus: "UNSUBMITTED" })]), "GH12345678", "geohaul");
    expect(p.kind).toBe("create");
    if (p.kind !== "create") return;
    expect(p.creates.flatMap((g) => g.fulfillmentOrderIds).sort()).toEqual(["gid://shopify/FulfillmentOrder/1", "gid://shopify/FulfillmentOrder/2"]);
  });

  it("a hold on a fulfillment order with nothing left to ship is not released", () => {
    const held = FO(2, { status: "ON_HOLD", holds: [{ id: "gid://shopify/FulfillmentHold/7", reason: "OTHER", displayReason: "x" }], lines: [{ id: "l", remainingQuantity: 0, totalQuantity: 1, requiresShipping: true, sku: "A", lineItemId: null }] });
    const p = planTrackingPush(state([FO(1), held]), "GH12345678", "geohaul");
    expect(p.kind === "create" && p.releaseHolds).toEqual([]);
    expect(p.kind === "create" && p.creates[0].fulfillmentOrderIds).toEqual(["gid://shopify/FulfillmentOrder/1"]);
  });

  it("split / pre-order in the app: every remaining item is fulfilled with this AWB (no partial refusal)", () => {
    const p = planTrackingPush(state([FO(1, { lines: [1, 2].map((i) => ({ id: `l${i}`, remainingQuantity: i, totalQuantity: 2, requiresShipping: true, sku: `S${i}`, lineItemId: null })) })]), "GH12345678", "geohaul");
    expect(p.kind === "create" && p.creates[0].items).toEqual([
      { sku: "S1", qty: 1 },
      { sku: "S2", qty: 2 },
    ]);
  });

  it("the AWB ALEX already put on Shopify → noop, even with items left (no second email)", () => {
    const p = planTrackingPush(state([FO(2)], [F(9, "GH12345678", { tracking: [{ company: "GeoHaul Express", number: "GH12345678", url: "https://app.geohaulexpress.com/public/track?awb=GH12345678" }] })]), "gh12345678", "geohaul");
    expect(p).toMatchObject({ kind: "noop", fulfillmentId: "gid://shopify/Fulfillment/9", carrierNote: null });
    expect(p.kind === "noop" && p.notes.join(" ")).toMatch(/1 item\(s\) not shipped/);
  });

  it("pickup and no-delivery notes say Shopify may refuse; nothing is refused by the app", () => {
    const p = planTrackingPush(state([FO(1, { deliveryMethodType: "PICKUP_POINT" }), FO(2, { deliveryMethodType: "NONE", locationId: "gid://shopify/Location/2" })]), "GH12345678", "geohaul");
    expect(p.kind).toBe("create");
    expect(p.kind === "create" && p.notes.join(" ")).toMatch(/pickup or local delivery.*may refuse/);
  });

  it("the fingerprint changes when Shopify changes", () => {
    const a = state([FO(1)]);
    const b = state([FO(1)], [F(9, "Z99999999")]);
    const fp = (s: FulfillmentState) => planFingerprintParts({ orderId: "o", awb: "GH12345678", carrierAccountId: "geohaul-ksa", reopen: false, plan: planTrackingPush(s, "GH12345678", "geohaul"), state: s });
    expect(fp(a)).toBe(fp(state([FO(1)])));
    expect(fp(a)).not.toBe(fp(b));
  });
});

describe("AWB validation", () => {
  it("accepts label AWBs and refuses everything else", () => {
    expect(awbProblem("GH12345678")).toBeNull();
    expect(awbProblem("2900-12345")).toBeNull();
    for (const bad of ["12 34", "<x>", "-ABC123", "ABC12-", "A".repeat(41), "ABCDE"]) expect(awbProblem(bad), bad).not.toBeNull();
    expect(awbProblem("1234567", "#1234567")).toMatch(/order number/);
  });
});
