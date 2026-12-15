/**
 * Operations board stages and stuck rules (docs/PIVOT.md "Kanban stages") — pure rules.
 */
import { describe, expect, it } from "vitest";
import {
  deriveKanbanStage,
  deriveTaskStage,
  KANBAN_META,
  KANBAN_STAGES,
  placeOrder,
  placeTask,
  STUCK_AFTER_HOURS,
  stuckRule,
  taskCode,
  type KanbanOrderInput,
  type KanbanParcel,
} from "@/domain/kanban";
import { OUT_OF_STOCK_REASON } from "@/domain/eligibility";
import type { ObligationStatus } from "@/db/schema";

const NOW = new Date("2026-12-09T09:21:00Z");
const H = 3_600_000;
const ago = (h: number) => new Date(NOW.getTime() - h * H);

const ob = (status: ObligationStatus, extra: { blockedReasons?: string[]; firstEligibleAt?: Date | null } = {}) => ({ status, blockedReasons: [], ...extra });
const parcel = (physicalState: KanbanParcel["physicalState"], extra: Partial<KanbanParcel> = {}): KanbanParcel => ({
  physicalState,
  handoverAt: ["picked_up", "in_transit", "out_for_delivery", "delivered"].includes(physicalState) ? ago(30) : null,
  deliveredAt: physicalState === "delivered" ? ago(1) : null,
  exceptionOpen: ["delivery_failed", "returned", "exception"].includes(physicalState),
  ...extra,
});
const order = (extra: Partial<KanbanOrderInput>): KanbanOrderInput => ({ stage: "new", late: false, withAlex: false, orderedAt: ago(2), obligations: [ob("ready")], parcels: [], ...extra });

describe("columns", () => {
  it("nine columns in the spec order, each with label, help and its position", () => {
    expect(KANBAN_STAGES).toEqual(["new", "preorder_hold", "ready", "sent_to_alex", "awb_created", "picked_up", "in_transit", "delivered", "exception"]);
    KANBAN_STAGES.forEach((st, i) => {
      expect(KANBAN_META[st].order).toBe(i);
      expect(KANBAN_META[st].label.length).toBeGreaterThan(2);
      expect(KANBAN_META[st].help.length).toBeGreaterThan(10);
    });
    expect(KANBAN_META.sent_to_alex.label).toBe("Sent to ALEX");
    expect(STUCK_AFTER_HOURS).toEqual({ new: 24, ready: 24, sent_to_alex: 4, awb_created: 48, picked_up: 48, in_transit: 120 });
  });
});

describe("order card column (spec table)", () => {
  it("cancelled orders are not shown", () => {
    expect(deriveKanbanStage(order({ stage: "cancelled", obligations: [ob("canceled_refunded")] }))).toBeNull();
    expect(placeOrder(order({ stage: "cancelled" }), NOW)).toBeNull();
  });

  it("exception: carrier exception item, open parcel exception, or needs review — before everything else", () => {
    expect(deriveKanbanStage(order({ stage: "problem", obligations: [ob("carrier_exception")] }))).toBe("exception");
    expect(deriveKanbanStage(order({ stage: "problem", obligations: [ob("handed_over")], parcels: [parcel("delivery_failed")] }))).toBe("exception");
    expect(deriveKanbanStage(order({ stage: "problem", obligations: [ob("needs_review")] }))).toBe("exception");
    // Exception wins over a blocked item and a pre-order.
    expect(deriveKanbanStage(order({ stage: "problem", obligations: [ob("needs_review"), ob("blocked", { blockedReasons: ["Payment not cleared (PENDING)"] }), ob("preorder")] }))).toBe("exception");
  });

  it("new: blocked by payment / COD / address / ID / lane, on hold, or out of stock", () => {
    for (const r of ["Payment not cleared (PENDING)", "COD not approved (PENDING)", "Shipping details: missing city", "Consignee ID missing (carrier-required)", "No carrier lane for destination"])
      expect(deriveKanbanStage(order({ stage: "problem", obligations: [ob("blocked", { blockedReasons: [r] })] }))).toBe("new");
    expect(deriveKanbanStage(order({ stage: "waiting", obligations: [ob("on_hold", { blockedReasons: ["Hold: customer asked"] })] }))).toBe("new");
    expect(deriveKanbanStage(order({ stage: "waiting", obligations: [ob("blocked", { blockedReasons: [OUT_OF_STOCK_REASON] })] }))).toBe("new");
    // A check that is needed wins over a pre-order on another item.
    expect(deriveKanbanStage(order({ stage: "waiting", obligations: [ob("on_hold"), ob("preorder")] }))).toBe("new");
  });

  it("pre-order hold: any item held as a pre-order, even next to a ready item", () => {
    expect(deriveKanbanStage(order({ stage: "waiting", obligations: [ob("preorder")] }))).toBe("preorder_hold");
    expect(deriveKanbanStage(order({ stage: "new", obligations: [ob("ready"), ob("preorder")] }))).toBe("preorder_hold");
  });

  it("ready vs sent to ALEX: order stage New, split by whether ALEX has it", () => {
    expect(deriveKanbanStage(order({ stage: "new" }))).toBe("ready");
    expect(deriveKanbanStage(order({ stage: "new", withAlex: true }))).toBe("sent_to_alex");
  });

  it("AWB created, picked up, in transit, delivered", () => {
    expect(deriveKanbanStage(order({ stage: "awb_created", obligations: [ob("booked_no_pickup")], parcels: [parcel("booked")] }))).toBe("awb_created");
    expect(deriveKanbanStage(order({ stage: "on_the_way", obligations: [ob("handed_over")], parcels: [parcel("picked_up")] }))).toBe("picked_up");
    expect(deriveKanbanStage(order({ stage: "on_the_way", obligations: [ob("handed_over")], parcels: [parcel("in_transit")] }))).toBe("in_transit");
    expect(deriveKanbanStage(order({ stage: "out_for_delivery", obligations: [ob("handed_over")], parcels: [parcel("out_for_delivery")] }))).toBe("in_transit");
    // Handover proof only (no scans yet): picked up.
    expect(deriveKanbanStage(order({ stage: "on_the_way", obligations: [ob("handed_over")], parcels: [parcel("label_created", { handoverAt: ago(3) })] }))).toBe("picked_up");
    // One parcel moving, one only picked up: in transit.
    expect(deriveKanbanStage(order({ stage: "on_the_way", obligations: [ob("handed_over")], parcels: [parcel("picked_up"), parcel("in_transit")] }))).toBe("in_transit");
    expect(deriveKanbanStage(order({ stage: "delivered", obligations: [ob("delivered")], parcels: [parcel("delivered")] }))).toBe("delivered");
  });

  it("split shipment: first parcel delivered, second only booked → AWB created, timed from the open AWB", () => {
    const split = order({
      stage: "on_the_way",
      late: true, // the order's delivery lateness, not a missed pickup
      obligations: [ob("delivered"), ob("ready")],
      orderedAt: ago(150),
      firstAwbAt: ago(120),
      firstPickupAt: ago(100),
      lastDeliveredAt: ago(70),
      parcels: [parcel("delivered", { handoverAt: ago(100), deliveredAt: ago(70), bookedAt: ago(120) }), parcel("booked", { bookedAt: ago(20) })],
    });
    expect(deriveKanbanStage(split)).toBe("awb_created");
    const p = placeOrder(split, NOW)!;
    expect(p).toMatchObject({ stage: "awb_created", ageHours: 20, stuck: false });
    expect(p.since).toEqual(ago(20));
    // The open AWB waits > 48 h for pickup: stuck on its own time, not the delivered parcel's.
    const waited = placeOrder({ ...split, parcels: [split.parcels[0], parcel("booked", { bookedAt: ago(50) })] }, NOW)!;
    expect(waited).toMatchObject({ stage: "awb_created", ageHours: 50, stuck: true, stuckReason: "AWB created 2 days ago – not picked up" });
    // Label created (no scan) counts as booked too; once the second parcel is picked up it is picked up, timed from its pickup.
    expect(deriveKanbanStage({ ...split, parcels: [split.parcels[0], parcel("label_created")] })).toBe("awb_created");
    const picked = placeOrder({ ...split, parcels: [split.parcels[0], parcel("picked_up", { handoverAt: ago(10) })] }, NOW)!;
    expect(picked).toMatchObject({ stage: "picked_up", ageHours: 10, stuck: false });
    expect(placeOrder({ ...split, parcels: [split.parcels[0], parcel("in_transit", { handoverAt: ago(10) })] }, NOW)).toMatchObject({ stage: "in_transit", ageHours: 10 });
    // Without a delivered parcel the old rule stands: handover proof only → picked up.
    expect(deriveKanbanStage(order({ stage: "on_the_way", obligations: [ob("handed_over")], parcels: [parcel("booked")] }))).toBe("picked_up");
  });
});

describe("stuck rules and thresholds", () => {
  it("new > 24 h since ordered", () => {
    const blocked = [ob("blocked", { blockedReasons: ["Payment not cleared (PENDING)"] })];
    expect(placeOrder(order({ stage: "problem", obligations: blocked, orderedAt: ago(24) }), NOW)!.stuck).toBe(false);
    const p = placeOrder(order({ stage: "problem", obligations: blocked, orderedAt: ago(25) }), NOW)!;
    expect(p).toMatchObject({ stage: "new", stuck: true, stuckTone: "red", ageHours: 25 });
    expect(p.stuckReason).toContain("25 h");
  });

  it("pre-order hold is always stuck, amber", () => {
    expect(placeOrder(order({ stage: "waiting", obligations: [ob("preorder")], orderedAt: ago(1) }), NOW)).toMatchObject({ stage: "preorder_hold", stuck: true, stuckTone: "amber" });
  });

  it("ready: late per SLA, or > 24 h since it became ready (not since ordered)", () => {
    expect(placeOrder(order({ orderedAt: ago(3) }), NOW)!.stuck).toBe(false);
    expect(placeOrder(order({ orderedAt: ago(3), late: true }), NOW)).toMatchObject({ stuck: true, stuckReason: "Late – past the dispatch deadline" });
    expect(placeOrder(order({ orderedAt: ago(30) }), NOW)!.stuck).toBe(true);
    // Released pre-order: placed 10 days ago, ready for 2 h → not stuck; time in stage from firstEligibleAt.
    const released = placeOrder(order({ orderedAt: ago(240), obligations: [ob("ready", { firstEligibleAt: ago(2) })] }), NOW)!;
    expect(released).toMatchObject({ stage: "ready", stuck: false, ageHours: 2 });
  });

  it("sent to ALEX > 4 h since the hand-off", () => {
    expect(placeOrder(order({ withAlex: true, orderedAt: ago(30), alexSince: ago(3) }), NOW)).toMatchObject({ stage: "sent_to_alex", stuck: false, ageHours: 3 });
    expect(placeOrder(order({ withAlex: true, orderedAt: ago(30), alexSince: ago(5) }), NOW)).toMatchObject({ stage: "sent_to_alex", stuck: true });
  });

  it("AWB created: late per SLA or > 48 h since the AWB", () => {
    const base = { stage: "awb_created" as const, obligations: [ob("booked_no_pickup")], parcels: [parcel("booked")], orderedAt: ago(100) };
    expect(placeOrder(order({ ...base, firstAwbAt: ago(47) }), NOW)!.stuck).toBe(false);
    expect(placeOrder(order({ ...base, firstAwbAt: ago(49) }), NOW)!.stuck).toBe(true);
    expect(placeOrder(order({ ...base, firstAwbAt: ago(1), late: true }), NOW)).toMatchObject({ stuck: true, stuckReason: "Late – carrier pickup missed" });
  });

  it("picked up > 2 days, in transit > 5 days since pickup", () => {
    const picked = { stage: "on_the_way" as const, obligations: [ob("handed_over")], orderedAt: ago(300) };
    expect(placeOrder(order({ ...picked, parcels: [parcel("picked_up")], firstPickupAt: ago(47) }), NOW)!.stuck).toBe(false);
    expect(placeOrder(order({ ...picked, parcels: [parcel("picked_up")], firstPickupAt: ago(49) }), NOW)).toMatchObject({ stage: "picked_up", stuck: true });
    expect(placeOrder(order({ ...picked, parcels: [parcel("in_transit")], firstPickupAt: ago(119) }), NOW)!.stuck).toBe(false);
    expect(placeOrder(order({ ...picked, parcels: [parcel("in_transit")], firstPickupAt: ago(121) }), NOW)).toMatchObject({ stage: "in_transit", stuck: true, stuckReason: "In transit for 5 days – not delivered" });
    // SLA lateness does not make a moving parcel stuck on its own.
    expect(placeOrder(order({ ...picked, parcels: [parcel("in_transit")], firstPickupAt: ago(2), late: true }), NOW)!.stuck).toBe(false);
  });

  it("exception always, delivered never", () => {
    expect(placeOrder(order({ stage: "problem", obligations: [ob("needs_review")], orderedAt: ago(0) }), NOW)).toMatchObject({ stage: "exception", stuck: true, stuckTone: "red" });
    expect(placeOrder(order({ stage: "delivered", obligations: [ob("delivered")], parcels: [parcel("delivered")], orderedAt: ago(2000), lastDeliveredAt: ago(1000) }), NOW)).toMatchObject({ stage: "delivered", stuck: false, stuckReason: null, stuckTone: null });
    expect(stuckRule("delivered", ago(10_000), NOW, true).stuck).toBe(false);
  });
});

describe("task cards", () => {
  it("code", () => expect(taskCode(12)).toBe("T-12"));

  it("stored stages; done and cancelled hidden; failed → exception", () => {
    expect(deriveTaskStage({ stage: "new", parcel: null })).toBe("new");
    expect(deriveTaskStage({ stage: "sent_to_alex", parcel: null })).toBe("sent_to_alex");
    expect(deriveTaskStage({ stage: "awb_created", parcel: null })).toBe("awb_created");
    expect(deriveTaskStage({ stage: "exception", parcel: null })).toBe("exception");
    expect(deriveTaskStage({ stage: "done", parcel: parcel("delivered") })).toBeNull();
    expect(deriveTaskStage({ stage: "cancelled", parcel: null })).toBeNull();
  });

  it("after the AWB, the tracked parcel moves the card", () => {
    expect(deriveTaskStage({ stage: "awb_created", parcel: parcel("label_created") })).toBe("awb_created");
    expect(deriveTaskStage({ stage: "awb_created", parcel: parcel("picked_up") })).toBe("picked_up");
    expect(deriveTaskStage({ stage: "awb_created", parcel: parcel("in_transit") })).toBe("in_transit");
    expect(deriveTaskStage({ stage: "awb_created", parcel: parcel("out_for_delivery") })).toBe("in_transit");
    expect(deriveTaskStage({ stage: "awb_created", parcel: parcel("delivered") })).toBe("delivered");
    expect(deriveTaskStage({ stage: "awb_created", parcel: parcel("returned") })).toBe("exception");
  });

  it("time in stage and stuck use the same thresholds", () => {
    expect(placeTask({ stage: "new", stageChangedAt: ago(25), parcel: null }, NOW)).toMatchObject({ stage: "new", stuck: true });
    expect(placeTask({ stage: "sent_to_alex", stageChangedAt: ago(3), parcel: null }, NOW)).toMatchObject({ stage: "sent_to_alex", stuck: false, ageHours: 3 });
    expect(placeTask({ stage: "sent_to_alex", stageChangedAt: ago(5), parcel: null }, NOW)!.stuck).toBe(true);
    expect(placeTask({ stage: "awb_created", stageChangedAt: ago(200), parcel: parcel("in_transit", { handoverAt: ago(10) }) }, NOW)).toMatchObject({ stage: "in_transit", ageHours: 10, stuck: false });
    expect(placeTask({ stage: "exception", stageChangedAt: ago(0), parcel: null }, NOW)!.stuck).toBe(true);
  });
});
