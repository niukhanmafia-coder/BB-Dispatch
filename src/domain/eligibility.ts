/**
 * Dispatch eligibility: cleared payment or approved COD, allocated stock, valid shipping
 * details (incl. carrier-required consignee ID), and no active hold. True preorders are
 * not eligible until released, so they are never scored against the in-stock SLA.
 */
import type { ConsigneeIdStatus } from "@/db/schema";

export type EligibilityState = "eligible" | "blocked" | "held" | "preorder" | "closed";

export interface EligibilityInput {
  order: {
    test: boolean;
    cancelledAt: Date | null;
    financialStatus: string | null;
    paymentClearedAt: Date | null;
    isCod: boolean;
    codApproved: boolean;
    processedAt: Date | null;
    sourceCreatedAt: Date;
    shippingValid: boolean;
    shippingIssue: string | null;
    consigneeIdStatus: ConsigneeIdStatus;
  };
  laneKnown: boolean;
  demand: number;
  activeHolds: { reasonCode: string; reason: string }[];
  latestHoldReleasedAt: Date | null;
  /** Active out-of-stock notice for this SKU at the order's warehouse. */
  outOfStock: boolean;
  /** When stock for this unit became allocated after an outage (approved restock). */
  stockAllocatedAt: Date | null;
  preorder: { released: boolean; releasedAt: Date | null } | null;
}

export interface EligibilityResult {
  state: EligibilityState;
  eligible: boolean;
  reasons: string[];
  /** Instant the unit became eligible, from known source times (max of the gates). */
  eligibleAt: Date | null;
}

export const OUT_OF_STOCK_REASON = "Awaiting stock (out-of-stock notice)";

const CLEARED = new Set(["PAID", "PARTIALLY_REFUNDED"]);

export function paymentCleared(o: EligibilityInput["order"]): boolean {
  const fs = (o.financialStatus ?? "").toUpperCase();
  if (CLEARED.has(fs)) return true;
  if (o.isCod && o.codApproved && (fs === "PENDING" || fs === "AUTHORIZED" || fs === "")) return true;
  return false;
}

export function evaluateEligibility(input: EligibilityInput): EligibilityResult {
  const { order } = input;
  const reasons: string[] = [];

  if (order.test) return { state: "closed", eligible: false, reasons: ["Shopify test order"], eligibleAt: null };
  if (input.demand <= 0) {
    return { state: "closed", eligible: false, reasons: [order.cancelledAt ? "Order canceled" : "Fully canceled/refunded"], eligibleAt: null };
  }
  if (input.preorder && !input.preorder.released) {
    return { state: "preorder", eligible: false, reasons: ["Preorder — awaiting confirmed restock and allocation"], eligibleAt: null };
  }

  if (input.activeHolds.length) {
    for (const h of input.activeHolds) reasons.push(`Hold: ${h.reason}`);
  }
  const held = reasons.length > 0;
  if (input.outOfStock) reasons.push(OUT_OF_STOCK_REASON);

  if (!paymentCleared(order)) {
    const fs = (order.financialStatus ?? "unknown").toUpperCase();
    reasons.push(order.isCod ? `COD not approved (${fs})` : `Payment not cleared (${fs})`);
  }
  if (!order.shippingValid) reasons.push(`Shipping details: ${order.shippingIssue ?? "invalid"}`);
  if (order.consigneeIdStatus === "missing") reasons.push("Consignee ID missing (carrier-required)");
  if (order.consigneeIdStatus === "invalid") reasons.push("Consignee ID invalid (carrier-required)");
  if (!input.laneKnown) reasons.push("No carrier lane for destination");

  if (reasons.length) {
    return { state: held ? "held" : "blocked", eligible: false, reasons, eligibleAt: null };
  }

  const gates = [
    order.processedAt ?? order.sourceCreatedAt,
    order.paymentClearedAt,
    input.latestHoldReleasedAt,
    input.stockAllocatedAt,
    input.preorder?.releasedAt ?? null,
  ].filter((d): d is Date => !!d);
  const eligibleAt = new Date(Math.max(...gates.map((d) => d.getTime())));
  return { state: "eligible", eligible: true, reasons: [], eligibleAt };
}

/** Oman and other lanes that require a consignee ID: the ID itself is never stored. */
export function classifyConsigneeId(value: string | null | undefined, required: boolean): ConsigneeIdStatus {
  if (!required) return "not_required";
  if (value == null || value.trim() === "") return "missing";
  const v = value.trim();
  // Oman civil ID / resident card: digits only, 6–10 long. This is a FORMAT check only;
  // "present" means present and well-formed, not verified with the authority.
  if (/^\d{6,10}$/.test(v)) return "present";
  if (/^[A-Za-z0-9-]{4,20}$/.test(v)) return "unverified"; // present, format unknown — shown, not blocking
  return "invalid";
}
