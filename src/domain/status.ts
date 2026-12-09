/**
 * Obligation status. Four independent dimensions are kept separately:
 *   shopifyState (administrative), eligibilityState, physicalState, deliveryState.
 * The single `status` is a queue label derived from them.
 */
import type { ObligationStatus } from "@/db/schema";
import type { EligibilityResult } from "./eligibility";
import type { QuantityResult } from "./quantities";

export interface StatusInput {
  q: QuantityResult;
  eligibility: EligibilityResult;
  blockingReviewOpen: boolean;
  /** An explicit hold/stop (not a stock outage) is active: do not release, even if a label exists. */
  explicitHold?: boolean;
  shopify: { quantity: number; currentQuantity: number; unfulfilledQuantity: number };
}

export interface StatusResult {
  status: ObligationStatus;
  shopifyState: "unfulfilled" | "partial" | "fulfilled" | "removed";
  physicalState: "none" | "booked" | "partially_handed_over" | "handed_over" | "exception";
  deliveryState: "none" | "partially_delivered" | "delivered" | "exception";
  conflict: string | null;
}

export function shopifyStateOf(s: StatusInput["shopify"]): StatusResult["shopifyState"] {
  if (s.currentQuantity === 0) return "removed";
  if (s.unfulfilledQuantity === 0) return "fulfilled";
  if (s.unfulfilledQuantity < s.currentQuantity) return "partial";
  return "unfulfilled";
}

export function deriveStatus(input: StatusInput): StatusResult {
  const { q, eligibility } = input;
  const shopifyState = shopifyStateOf(input.shopify);

  let physicalState: StatusResult["physicalState"] = "none";
  if (q.exceptionOnAllocatedParcel) physicalState = "exception";
  else if (q.handedOver > 0 && q.handedOver >= q.demand && q.demand > 0) physicalState = "handed_over";
  else if (q.handedOver > 0) physicalState = "partially_handed_over";
  else if (q.packed > 0) physicalState = "booked";

  let deliveryState: StatusResult["deliveryState"] = "none";
  if (q.exceptionOnAllocatedParcel && q.handedOver > 0) deliveryState = "exception";
  else if (q.delivered > 0 && q.delivered >= q.demand && q.demand > 0) deliveryState = "delivered";
  else if (q.delivered > 0) deliveryState = "partially_delivered";

  let conflict: string | null = null;
  let status: ObligationStatus;

  if (q.demand === 0) {
    if (q.packed > 0) {
      conflict = q.handedOver > 0 ? "Canceled/refunded units were already handed over" : "Canceled/refunded units are booked on a parcel";
      status = "needs_review";
    } else {
      status = "canceled_refunded";
    }
  } else if (q.overShipped) {
    conflict = "Handed-over quantity exceeds remaining demand";
    status = "needs_review";
  } else if (input.blockingReviewOpen) {
    status = "needs_review";
  } else if (q.stillOwed === 0) {
    if (q.exceptionOnAllocatedParcel) status = "carrier_exception";
    else if (deliveryState === "delivered") status = "delivered";
    else status = "handed_over";
  } else if (q.exceptionOnAllocatedParcel) {
    status = "carrier_exception";
  } else if (input.explicitHold) {
    status = "on_hold";
  } else if (q.booked > 0 && q.booked >= q.stillOwed) {
    status = "booked_no_pickup";
  } else if (eligibility.state === "preorder") {
    status = "preorder";
  } else if (eligibility.state === "held") {
    status = "on_hold";
  } else if (eligibility.state === "blocked" || eligibility.state === "closed") {
    status = "blocked";
  } else {
    status = "ready";
  }

  return { status, shopifyState, physicalState, deliveryState, conflict };
}

export const STATUS_LABEL: Record<ObligationStatus, string> = {
  blocked: "Blocked",
  on_hold: "On hold",
  preorder: "Preorder",
  ready: "Ready",
  booked_no_pickup: "Booked · no pickup",
  handed_over: "Handed over",
  delivered: "Delivered",
  carrier_exception: "Carrier exception",
  canceled_refunded: "Canceled / refunded",
  needs_review: "Needs review",
};

export const OPEN_STATUSES: ObligationStatus[] = ["blocked", "on_hold", "preorder", "ready", "booked_no_pickup", "carrier_exception", "needs_review"];
