/**
 * Plain-language order stage (docs/OPS_DASHBOARD.md §A) — pure rules.
 */
import { describe, expect, it } from "vitest";
import { deriveOrderStage, DELIVERY_LATE_AFTER_DAYS, OPEN_STAGES, PARCEL_WORDS, STAGE_META, STAGE_ORDER, type OrderStageInput, type StageObligation, type StageParcel } from "@/domain/order-stage";
import { OUT_OF_STOCK_REASON } from "@/domain/eligibility";
import type { CanonicalStatus, ObligationStatus } from "@/db/schema";

const NOW = new Date("2026-12-09T09:21:00Z");
const H = 3_600_000;
const DAY = 24 * H;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const ob = (status: ObligationStatus, extra: Partial<StageObligation> = {}): StageObligation => ({ status, stillOwedQty: status === "handed_over" || status === "delivered" ? 0 : 1, dueBy: null, handedOverAt: null, blockedReasons: [], componentSku: "STR-0001", ...extra });
const parcel = (physicalState: StageParcel["physicalState"], extra: Partial<StageParcel> = {}): StageParcel => ({
  awb: "2901000000",
  carrier: "smsa",
  physicalState,
  bookedAt: ago(2 * DAY),
  createdAt: ago(2 * DAY),
  handoverAt: ["picked_up", "in_transit", "out_for_delivery", "delivered", "delivery_failed", "returned"].includes(physicalState) ? ago(DAY) : null,
  deliveredAt: physicalState === "delivered" ? ago(H) : null,
  exceptionOpen: ["delivery_failed", "returned", "exception"].includes(physicalState),
  latestEventAt: ago(H),
  latestEventDescription: "Some carrier words",
  latestVerified: true,
  ...extra,
});
const input = (obligations: StageObligation[], parcels: StageParcel[] = [], extra: Partial<OrderStageInput> = {}): OrderStageInput => ({ cancelledAt: null, obligations, parcels, openCaseTitles: [], activeHoldReasons: [], ...extra });
const stage = (i: OrderStageInput) => deriveOrderStage(i, NOW);

describe("stage precedence (A.3)", () => {
  it("all items cancelled → cancelled", () => {
    expect(stage(input([ob("canceled_refunded"), ob("canceled_refunded")])).stage).toBe("cancelled");
  });
  it("cancelledAt with no items → cancelled", () => {
    expect(stage(input([], [], { cancelledAt: ago(DAY) })).stage).toBe("cancelled");
  });
  it("ready + carrier exception → problem", () => {
    const r = stage(input([ob("ready"), ob("carrier_exception")], [parcel("delivery_failed")]));
    expect(r.stage).toBe("problem");
    expect(r.reason).toBe("Carrier problem: Delivery attempt failed");
    expect(r.needsAction).toBe(true);
  });
  it("blocked → problem, with plain words for the reason", () => {
    const r = stage(input([ob("blocked", { blockedReasons: ["COD not approved (PENDING)"] })]));
    expect(r.stage).toBe("problem");
    expect(r.reason).toBe("Cash on delivery not approved yet");
    expect(stage(input([ob("blocked", { blockedReasons: ["Something new"] })])).reason).toBe("Blocked: Something new");
  });
  it("needs review → problem, naming the first open case", () => {
    const r = stage(input([ob("needs_review")], [], { openCaseTitles: ["AWB 123 appears twice"] }));
    expect(r.stage).toBe("problem");
    expect(r.reason).toContain("Data doesn't match");
    expect(r.reason).toContain("AWB 123 appears twice");
    expect(r.reason.length).toBeLessThanOrEqual(90);
  });
  it("an exception on a parcel alone → problem", () => {
    expect(stage(input([ob("handed_over")], [parcel("returned")])).stage).toBe("problem");
  });
  it("ready + handed over → new, partially shipped", () => {
    const r = stage(input([ob("ready"), ob("handed_over")], [parcel("in_transit")]));
    expect(r.stage).toBe("new");
    expect(r.partial).toBe(true);
    expect(r.partialNote).toBe("part already shipped");
    expect(r.reason).toBe("Ready to process – 1 item needs an AWB");
  });
  it("booked, no pickup → AWB created", () => {
    const r = stage(input([ob("booked_no_pickup")], [parcel("label_created", { handoverAt: null })]));
    expect(r.stage).toBe("awb_created");
    expect(r.reason).toMatch(/^AWB created 2 days ago – waiting for SMSA pickup$/);
  });
  it("preorder + delivered → waiting, partial", () => {
    const r = stage(input([ob("preorder"), ob("delivered")], [parcel("delivered")]));
    expect(r.stage).toBe("waiting");
    expect(r.partial).toBe(true);
    expect(r.reason).toBe("Pre-order – ships when stock arrives");
  });
  it("on hold → waiting, with the hold reason", () => {
    const r = stage(input([ob("on_hold")], [], { activeHoldReasons: ["Customer asked to wait"] }));
    expect(r.stage).toBe("waiting");
    expect(r.reason).toBe("On hold: Customer asked to wait");
  });
  it("blocked only because the item is out of stock → waiting (not a problem)", () => {
    const r = stage(input([ob("blocked", { blockedReasons: [OUT_OF_STOCK_REASON] }), ob("delivered")], [parcel("delivered")]));
    expect(r.stage).toBe("waiting");
    expect(r.reason).toBe("Out of stock – ships when stock arrives");
  });
  it("all delivered → delivered", () => {
    expect(stage(input([ob("delivered"), ob("delivered")], [parcel("delivered")])).stage).toBe("delivered");
  });
  it("handed over with an out-for-delivery parcel → out for delivery", () => {
    expect(stage(input([ob("handed_over")], [parcel("out_for_delivery")])).stage).toBe("out_for_delivery");
  });
  it("one parcel out for delivery and one in transit → on the way", () => {
    const r = stage(input([ob("handed_over"), ob("handed_over")], [parcel("out_for_delivery", { awb: "A1" }), parcel("in_transit", { awb: "A2" })]));
    expect(r.stage).toBe("on_the_way");
  });
  it("handed over by reviewed proof with no parcel → on the way", () => {
    expect(stage(input([ob("handed_over", { handedOverAt: ago(DAY) })])).stage).toBe("on_the_way");
  });
});

describe("late and needs action (A.4)", () => {
  it("new with a deadline in the past → late, needs action", () => {
    const r = stage(input([ob("ready", { dueBy: ago(H) })]));
    expect(r).toMatchObject({ stage: "new", late: true, needsAction: true });
    expect(r.lateText).toMatch(/^Late – should have left by /);
    expect(r.actionDueBy?.getTime()).toBe(ago(H).getTime());
  });
  it("new with a deadline in the future → needs action, not late", () => {
    const r = stage(input([ob("ready", { dueBy: new Date(NOW.getTime() + H) })]));
    expect(r).toMatchObject({ stage: "new", late: false, needsAction: true, lateText: null });
  });
  it("AWB created past the pickup deadline → late", () => {
    const r = stage(input([ob("booked_no_pickup", { dueBy: ago(2 * H) })], [parcel("label_created", { handoverAt: null })]));
    expect(r).toMatchObject({ stage: "awb_created", late: true, needsAction: true });
    expect(r.lateText).toMatch(/^Late – carrier pickup missed \(due /);
  });
  it(`on the way, picked up ${DELIVERY_LATE_AFTER_DAYS + 1} days ago → late, needs action`, () => {
    const r = stage(input([ob("handed_over")], [parcel("in_transit", { handoverAt: ago(6 * DAY) })]));
    expect(r).toMatchObject({ stage: "on_the_way", late: true, needsAction: true });
    expect(r.lateText).toBe("Slow – picked up 6 days ago, not delivered");
  });
  it("waiting never needs action", () => {
    const r = stage(input([ob("preorder", { dueBy: ago(5 * DAY) })]));
    expect(r).toMatchObject({ stage: "waiting", late: false, needsAction: false });
  });
  it("problem always needs action", () => {
    expect(stage(input([ob("blocked", { blockedReasons: ["Payment not cleared (PENDING)"] })]))).toMatchObject({ stage: "problem", needsAction: true, late: false });
  });
});

describe("words", () => {
  it("covers every carrier status plus booked/none", () => {
    const all: (CanonicalStatus | "booked" | "none")[] = ["label_created", "picked_up", "in_transit", "out_for_delivery", "delivered", "delivery_failed", "returned", "exception", "notification", "unknown", "booked", "none"];
    for (const k of all) expect(PARCEL_WORDS[k]).toBeTruthy();
    expect(Object.keys(PARCEL_WORDS).sort()).toEqual([...all].sort());
  });
  it("every stage has a label, explanation, tone and icon; open stages exclude delivered and cancelled", () => {
    for (const st of STAGE_ORDER) expect(STAGE_META[st].label && STAGE_META[st].explain && STAGE_META[st].tone && STAGE_META[st].icon).toBeTruthy();
    expect(OPEN_STAGES).not.toContain("delivered");
    expect(OPEN_STAGES).not.toContain("cancelled");
  });
});

describe("AWB created outside the app, what to do, and ready dates", () => {
  it("ready items + an AWB no item is linked to (e.g. from Shopify tracking) → AWB created, not New", () => {
    const r = stage(input([ob("ready", { dueBy: new Date(NOW.getTime() + H) })], [parcel("label_created", { handoverAt: null, awb: "290099887766", allocated: false })]));
    expect(r).toMatchObject({ stage: "awb_created", late: false });
    expect(r.reason).toBe("AWB 290099887766 created – packing not confirmed in the app");
  });
  it("…and when that AWB was picked up, the order is on the way", () => {
    const r = stage(input([ob("ready")], [parcel("in_transit", { allocated: false })]));
    expect(r.stage).toBe("on_the_way");
  });
  it("an AWB that IS linked to other items does not hide items still needing one", () => {
    const r = stage(input([ob("ready"), ob("booked_no_pickup")], [parcel("label_created", { handoverAt: null, allocated: true })]));
    expect(r.stage).toBe("new");
  });
  it("problems say who does what next", () => {
    expect(stage(input([ob("blocked", { blockedReasons: ["COD not approved"] })])).nextStep).toBe("Customer service: call the customer to confirm, then add the COD-approved tag in Shopify.");
    expect(stage(input([ob("blocked", { blockedReasons: ["Consignee ID missing"] })])).nextStep).toBe("Customer service: get the customer's ID number and add it to the Shopify order.");
    expect(stage(input([ob("carrier_exception")], [parcel("delivery_failed")])).nextStep).toBe("Customer service: call the customer and book a new delivery with SMSA.");
    expect(stage(input([ob("carrier_exception")], [parcel("returned")])).nextStep).toBe("Warehouse: expect this parcel back. Customer service: tell the customer.");
    expect(stage(input([ob("booked_no_pickup", { dueBy: ago(2 * H) })], [parcel("label_created", { handoverAt: null })])).nextStep).toBe("Logistics: call SMSA to collect today.");
    expect(stage(input([ob("handed_over")], [parcel("in_transit", { handoverAt: ago(6 * DAY) })])).nextStep).toBe("Customer service: chase SMSA with the AWB.");
    expect(stage(input([ob("ready")])).nextStep).toMatch(/send it to ALEX/);
    expect(stage(input([ob("handed_over")], [parcel("in_transit")])).nextStep).toBeNull();
  });
  it("deadlines use today / yesterday words", () => {
    const r = stage(input([ob("ready", { dueBy: new Date("2026-12-09T05:00:00Z") })])); // 09:00 GST today
    expect(r.lateText).toBe("Late – should have left by today 09:00");
    const y = stage(input([ob("ready", { dueBy: new Date("2026-12-08T12:00:00Z") })]));
    expect(y.lateText).toBe("Late – should have left by yesterday 16:00");
    const old = stage(input([ob("ready", { dueBy: new Date("2026-12-04T12:00:00Z") })]));
    expect(old.lateText).toBe("Late – should have left by Fri 4 Dec, 16:00");
  });
  it("a pre-order that became ready long after it was placed says so", () => {
    const r = stage(input([ob("ready", { firstEligibleAt: new Date("2026-12-05T08:00:00Z"), isPreorder: true })], [], { orderedAt: ago(30 * DAY) }));
    expect(r.readyNote).toBe("Pre-order – stock arrived Sat 5 Dec");
    const fresh = stage(input([ob("ready", { firstEligibleAt: ago(H) })], [], { orderedAt: ago(2 * H) }));
    expect(fresh.readyNote).toBeNull();
  });
  it("on the way / delivered reasons add when it happened instead of repeating the tracking words", () => {
    const r = stage(input([ob("handed_over")], [parcel("in_transit", { handoverAt: new Date("2026-12-08T11:10:00Z") })]));
    expect(r.reason).toBe("Picked up yesterday 15:10");
    expect(STAGE_META.waiting.label).toBe("Waiting (hold / pre-order / out of stock)");
  });
});

describe("next-step role prefix", () => {
  it("every role prefix is bolded, including 'Admin / Owner'", async () => {
    const { splitRole } = await import("@/components/orders/what-to-do");
    const { NEXT_STEP } = await import("@/domain/order-stage");
    for (const v of Object.values(NEXT_STEP)) {
      const text = typeof v === "function" ? v("GeoHaul") : v;
      expect(splitRole(text), text).not.toBeNull();
    }
    expect(splitRole(NEXT_STEP.hold)).toEqual(["Admin / Owner", "release the hold when it is OK to ship."]);
  });
});
