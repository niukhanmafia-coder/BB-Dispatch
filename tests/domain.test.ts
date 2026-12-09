import { describe, expect, it } from "vitest";
import { computeDueBy, DEFAULT_GEOHAUL_CALENDAR, DEFAULT_SMSA_CALENDAR, assignRun, pickCalendarVersion, type CalendarVersion } from "@/domain/calendar";
import { formatInZone } from "@/domain/time";
import { planSplit } from "@/domain/splits";
import { computeQuantities, type ParcelRef } from "@/domain/quantities";
import { derivePhysical, type EventFact } from "@/domain/handover";
import { matchParcel, buildMatchIndex, parseReference } from "@/domain/matching";
import { proposeRestockAllocation, washerBucket, canApplyFpaException } from "@/domain/washers";
import { classifyConsigneeId } from "@/domain/eligibility";
import { onTimeKpi } from "@/domain/kpi";

const smsa: CalendarVersion = { id: 1, version: 1, effectiveFrom: "2026-01-01", timezone: "Asia/Dubai", config: DEFAULT_SMSA_CALENDAR, verified: true };
const geohaul: CalendarVersion = { id: 2, version: 1, effectiveFrom: "2026-01-01", timezone: "Asia/Dubai", config: DEFAULT_GEOHAUL_CALENDAR, verified: false };
const gst = (iso: string) => new Date(`${iso}+04:00`);

describe("SLA deadlines (Asia/Dubai, next working day)", () => {
  it("Monday eligible → due Tuesday 16:00", () => {
    expect(formatInZone(computeDueBy(smsa, gst("2026-12-07T11:00:00")).dueBy)).toBe(formatInZone(gst("2026-12-08T16:00:00")));
  });
  it("after-cutoff on Monday still counts as Monday → due Tuesday cutoff", () => {
    expect(computeDueBy(smsa, gst("2026-12-07T18:30:00")).dueDate).toBe("2026-12-08");
  });
  it("Friday eligible → due Saturday (SMSA open Saturday morning) at the Saturday cutoff", () => {
    const r = computeDueBy(smsa, gst("2026-12-11T12:00:00"));
    expect(r.dueDate).toBe("2026-12-12");
    expect(r.dueBy.toISOString()).toBe(gst(`2026-12-12T${DEFAULT_SMSA_CALENDAR.days.sat.cutoff}:00`).toISOString());
  });
  it("Saturday and Sunday eligible → due Monday 16:00 (Sunday closed)", () => {
    expect(computeDueBy(smsa, gst("2026-12-12T09:00:00")).dueDate).toBe("2026-12-14");
    expect(computeDueBy(smsa, gst("2026-12-13T09:00:00")).dueDate).toBe("2026-12-14");
  });
  it("uses the UTC instant correctly across the date line (20:30 UTC Sunday = Monday 00:30 GST)", () => {
    expect(computeDueBy(smsa, new Date("2026-12-13T20:30:00Z")).dueDate).toBe("2026-12-15");
  });
  it("per-carrier calendars differ: GeoHaul (Fri/Sat closed) Thursday → Sunday", () => {
    expect(computeDueBy(geohaul, gst("2026-12-10T10:00:00")).dueDate).toBe("2026-12-13");
    expect(computeDueBy(smsa, gst("2026-12-10T10:00:00")).dueDate).toBe("2026-12-11");
  });
  it("holidays are skipped and calendar versions apply by effective date", () => {
    const v2: CalendarVersion = { ...smsa, id: 3, version: 2, effectiveFrom: "2026-12-01", config: { ...DEFAULT_SMSA_CALENDAR, holidays: ["2026-12-08"] } };
    const cal = pickCalendarVersion([smsa, v2], "2026-12-07")!;
    expect(cal.version).toBe(2);
    expect(computeDueBy(cal, gst("2026-12-07T10:00:00")).dueDate).toBe("2026-12-09");
    expect(pickCalendarVersion([smsa, v2], "2026-11-30")!.version).toBe(1);
  });
  it("runs: 10:00 Mon–Sat, 15:00 Mon–Fri; Saturday afternoon rolls to Monday 10:00", () => {
    expect(assignRun(smsa, gst("2026-12-07T09:00:00"))).toMatchObject({ runDate: "2026-12-07", runSlot: "10:00" });
    expect(assignRun(smsa, gst("2026-12-07T11:00:00"))).toMatchObject({ runDate: "2026-12-07", runSlot: "15:00" });
    expect(assignRun(smsa, gst("2026-12-12T11:00:00"))).toMatchObject({ runDate: "2026-12-14", runSlot: "10:00" });
  });
});

describe("bundle split rules", () => {
  const fpaBundle = [
    { componentSku: "FPA-0001", owedQty: 1, category: "formula_maker", standaloneValue: 999 },
    { componentSku: "BRZ0103", owedQty: 1, category: "washer", standaloneValue: 1199 },
  ];
  it("FPA + washer: FPA ships alone, washer stays owed, standalone FPA value must be declared", () => {
    const p = planSplit({ policy: "fpa_washer_split", components: fpaBundle, shipNow: [{ componentSku: "FPA-0001", qty: 1 }], actorRole: "dispatch", reason: "washer OOS" });
    expect(p.ok).toBe(true);
    expect(p.deferred).toEqual([{ componentSku: "BRZ0103", qty: 1 }]);
    expect(p.requiredDeclaredValue).toBe(999);
  });
  it("FPA exception refuses shipping the washer first", () => {
    const p = planSplit({ policy: "fpa_washer_split", components: fpaBundle, shipNow: [{ componentSku: "BRZ0103", qty: 1 }], actorRole: "dispatch", reason: "x" });
    expect(p.ok).toBe(false);
  });
  it("washer + tablets never gets the FPA exception; parent line stays unfulfilled", () => {
    expect(canApplyFpaException("partial_release")).toBe(false);
    const p = planSplit({ policy: "partial_release", components: [{ componentSku: "BRZ0103", owedQty: 1, category: "washer" }, { componentSku: "TAB-0001", owedQty: 1, category: "consumable" }], shipNow: [{ componentSku: "TAB-0001", qty: 1 }], actorRole: "warehouse", reason: "washer OOS" });
    expect(p.ok).toBe(true);
    expect(p.policyApplied).toBe("partial_release");
    expect(p.requiredDeclaredValue).toBeNull();
    expect(p.shopifyInstruction).toMatch(/UNFULFILLED/);
  });
  it("bundles with no policy need Lead approval; CS cannot record splits", () => {
    const comps = [{ componentSku: "A", owedQty: 1, category: "other" }, { componentSku: "B", owedQty: 1, category: "other" }];
    expect(planSplit({ policy: "none", components: comps, shipNow: [{ componentSku: "A", qty: 1 }], actorRole: "dispatch", reason: "r" }).needsApproval).toBe(true);
    expect(planSplit({ policy: "none", components: comps, shipNow: [{ componentSku: "A", qty: 1 }], actorRole: "customer_service", reason: "r" }).ok).toBe(false);
  });
});

const parcel = (id: string, extra: Partial<ParcelRef> = {}): ParcelRef => ({ id, awb: "A1", pieceId: "", parentParcelId: null, referenceOnly: false, handoverAt: null, deliveredAt: null, exceptionOpen: false, hasOwnEvents: true, ...extra });

describe("quantities", () => {
  it("partial refund is subtracted once (currentQuantity already reflects it)", () => {
    const q = computeQuantities({ qtyPerUnit: 1, lineQuantity: 2, lineCurrentQuantity: 1, closedByEvidenceUnits: 0, allocations: [], parcels: new Map() });
    expect(q.canceled).toBe(1);
    expect(q.stillOwed).toBe(1);
  });
  it("bundle demand multiplies by qty per unit", () => {
    const q = computeQuantities({ qtyPerUnit: 2, lineQuantity: 3, lineCurrentQuantity: 3, allocations: [], parcels: new Map() });
    expect(q.demand).toBe(6);
  });
  it("master + piece allocations for the same units are never double-counted", () => {
    const t = new Date("2026-12-08T10:00:00Z");
    const parcels = new Map([
      ["m", parcel("m", { handoverAt: t })],
      ["p1", parcel("p1", { pieceId: "P1", parentParcelId: "m", handoverAt: t })],
      ["p2", parcel("p2", { pieceId: "P2", parentParcelId: "m", handoverAt: t })],
    ]);
    const allocations = [
      { id: "a0", parcelId: "m", qty: 2, status: "active" as const, manifestLineRef: "m", confirmedAt: t },
      { id: "a1", parcelId: "p1", qty: 1, status: "active" as const, manifestLineRef: "p1", confirmedAt: t },
      { id: "a2", parcelId: "p2", qty: 1, status: "active" as const, manifestLineRef: "p2", confirmedAt: t },
    ];
    const q = computeQuantities({ qtyPerUnit: 1, lineQuantity: 2, lineCurrentQuantity: 2, allocations, parcels });
    expect(q.handedOver).toBe(2);
    expect(q.stillOwed).toBe(0);
    expect(q.overShipped).toBe(false);
    expect(q.duplicateMasterPieceAllocation).toBe(true);
  });
});

describe("handover evidence from carrier events", () => {
  const ev = (id: string, status: EventFact["mappedStatus"], at: string, verified = true): EventFact => ({ id, mappedStatus: status, mappingVerified: verified, occurredAt: new Date(at), rawCode: id });
  it("out-of-order and duplicate events: handover = earliest verified possession scan", () => {
    const d = derivePhysical([ev("c", "in_transit", "2026-12-08T12:00:00Z"), ev("a", "label_created", "2026-12-08T06:00:00Z"), ev("b", "picked_up", "2026-12-08T11:00:00Z"), ev("b2", "picked_up", "2026-12-08T11:00:00Z")]);
    expect(d.handoverAt?.toISOString()).toBe("2026-12-08T11:00:00.000Z");
    expect(d.handoverBasis).toBe("carrier_scan");
  });
  it("label created only (booked, no pickup) is not handover; unverified codes never count", () => {
    expect(derivePhysical([ev("a", "label_created", "2026-12-08T06:00:00Z")]).handoverAt).toBeNull();
    expect(derivePhysical([ev("a", "picked_up", "2026-12-08T06:00:00Z", false)]).handoverAt).toBeNull();
  });
  it("a later failed delivery opens an exception without erasing the handover", () => {
    const d = derivePhysical([ev("p", "picked_up", "2026-12-07T11:00:00Z"), ev("f", "delivery_failed", "2026-12-08T11:00:00Z")]);
    expect(d.handoverAt).not.toBeNull();
    expect(d.exceptionOpen).toBe(true);
  });
});

describe("exact-identifier matching", () => {
  it("store-prefixed references resolve to one store; bare number in both stores is ambiguous", () => {
    expect(parseReference("ME-1001", ["me", "ksa"], { me: "ME-", ksa: "KSA-" })).toEqual({ storeId: "me", number: "1001" });
    const index = buildMatchIndex(
      [
        { id: "o1", storeId: "me", orderNumber: "#1001" },
        { id: "o2", storeId: "ksa", orderNumber: "#1001" },
      ],
      [],
    );
    const r = matchParcel({ awb: "X", reference: "1001", accountStoreIds: ["me", "ksa"], referencePrefixes: { me: "ME-", ksa: "KSA-" } }, index);
    expect(r.status).toBe("ambiguous");
    const r2 = matchParcel({ awb: "X", reference: "KSA-1001", accountStoreIds: ["me", "ksa"], referencePrefixes: { me: "ME-", ksa: "KSA-" } }, index);
    expect(r2).toMatchObject({ status: "matched", orderId: "o2" });
  });
});

describe("washers", () => {
  it("restock is proposed oldest first and skips fully refunded / held items", () => {
    const base = { orderNumber: "#1", storeId: "me", stillOwed: 1, bookedQty: 0, status: "blocked" as const, paymentOk: true, orderCanceled: false, activeStops: [] as string[], openReview: false };
    const props = proposeRestockAllocation(2, [
      { ...base, obligationId: "new", orderCreatedAt: new Date("2026-12-05") },
      { ...base, obligationId: "refunded", orderCreatedAt: new Date("2026-11-01"), status: "canceled_refunded", stillOwed: 0 },
      { ...base, obligationId: "held", orderCreatedAt: new Date("2026-11-10"), activeStops: ["Customer requested stop"] },
      { ...base, obligationId: "old", orderCreatedAt: new Date("2026-11-20") },
      { ...base, obligationId: "mid", orderCreatedAt: new Date("2026-12-01") },
    ]);
    const released = props.filter((p) => p.outcome === "propose_release").map((p) => p.obligationId);
    expect(released).toEqual(["old", "mid"]);
    expect(released).not.toContain("refunded");
  });
  it("buckets: awaiting stock → release needed; booked → booked/no pickup", () => {
    expect(washerBucket("blocked", ["Awaiting stock (out-of-stock notice)"])).toBe("release_needed");
    expect(washerBucket("booked_no_pickup")).toBe("booked_no_pickup");
    expect(washerBucket("on_hold")).toBe("held");
  });
});

describe("Oman consignee ID", () => {
  it("reports status only", () => {
    expect(classifyConsigneeId(null, true)).toBe("missing");
    expect(classifyConsigneeId("x", false)).toBe("not_required");
  });
});

describe("KPI", () => {
  it("unreleased preorders are excluded; booked-but-unscanned counts as missing proof", () => {
    const due = new Date("2026-12-08T12:00:00Z");
    const k = onTimeKpi(
      [
        { dueBy: due, handedOverAt: new Date("2026-12-08T10:00:00Z"), booked: true, sourceCoverageOk: true, isPreorderUnreleased: false },
        { dueBy: due, handedOverAt: null, booked: true, sourceCoverageOk: true, isPreorderUnreleased: false },
        { dueBy: due, handedOverAt: null, booked: false, sourceCoverageOk: true, isPreorderUnreleased: true },
      ],
      new Date("2026-12-02T00:00:00Z"),
      new Date("2026-12-09T00:00:00Z"),
      new Date("2026-12-09T00:00:00Z"),
    );
    expect(k).toMatchObject({ denominator: 2, onTime: 1, openOverdue: 1, missingProof: 1 });
  });
});
