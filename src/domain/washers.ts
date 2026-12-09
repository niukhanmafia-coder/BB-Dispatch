/**
 * Bottle Washer Pro recovery rules.
 *
 *  - Washer SKUs: BRZ0103 (White), BRZ0190 (Black). Sweep standalone, mixed and bundle
 *    lines via the component map — never trust a historical ledger count as backlog.
 *  - FPA + washer bundle (policy `fpa_washer_split`): when the washer is out of stock the
 *    FPA may ship alone; the washer owed quantity must be recorded BEFORE the existing
 *    workflow marks the Shopify bundle fulfilled, and the FPA-only AWB must declare the
 *    standalone FPA value. The washer row closes only on the washer's own verified
 *    handover or an evidenced cancellation/refund.
 *  - Washer + tablets bundles (policy `partial_release`): tablets may ship first against
 *    their own component; the Shopify parent line stays unfulfilled; the FPA exception
 *    does not apply.
 *  - On restock, eligible outstanding units are proposed oldest-first after checking
 *    existing labels, financial status and stops/holds.
 */
import type { BundlePolicy, ObligationStatus } from "@/db/schema";

export const WASHER_SKUS: Record<string, "White" | "Black"> = { BRZ0103: "White", BRZ0190: "Black" };
export const isWasherSku = (sku: string | null | undefined) => !!sku && sku.toUpperCase() in WASHER_SKUS;

export function canApplyFpaException(policy: BundlePolicy): boolean {
  return policy === "fpa_washer_split";
}

export type WasherBucket = "release_needed" | "booked_no_pickup" | "held" | "needs_review" | "handed_over" | "preorder" | "blocked" | "closed";

export const WASHER_BUCKET_LABEL: Record<WasherBucket, string> = {
  release_needed: "Release needed",
  booked_no_pickup: "Booked, no pickup",
  held: "Held",
  needs_review: "Needs review",
  handed_over: "Handed over",
  preorder: "Preorder",
  blocked: "Blocked (eligibility)",
  closed: "Closed (canceled/refunded)",
};

/** Owed washers with no label — whether stock is allocated or still awaited — need a release. */
export function washerBucket(status: ObligationStatus, blockedReasons: string[] = []): WasherBucket {
  if (status === "blocked" && blockedReasons.length > 0 && blockedReasons.every((r) => r.startsWith("Awaiting stock"))) return "release_needed";
  switch (status) {
    case "ready":
      return "release_needed";
    case "booked_no_pickup":
      return "booked_no_pickup";
    case "on_hold":
      return "held";
    case "needs_review":
    case "carrier_exception":
      return "needs_review";
    case "handed_over":
    case "delivered":
      return "handed_over";
    case "preorder":
      return "preorder";
    case "blocked":
      return "blocked";
    case "canceled_refunded":
      return "closed";
  }
}

/**
 * Shopify says the bundle line is fulfilled while a washer component is still owed.
 * - FPA bundle with the exception recorded beforehand → expected; keep the washer open.
 * - FPA bundle without a recorded exception → review (record missing).
 * - Any other bundle (e.g. washer + tablets) → review: the parent line should have
 *   stayed unfulfilled; the FPA exception does not apply.
 */
export function shopifyFulfilledWasherCheck(args: {
  policy: BundlePolicy;
  shopifyLineFulfilled: boolean;
  washerStillOwed: number;
  exceptionRecordedAt: Date | null;
  firstShopifyFulfillmentAt: Date | null;
}): { ok: boolean; caseType?: "bundle_fulfilled_without_exception" | "shopify_fulfilled_washer_owed"; message?: string } {
  if (!args.shopifyLineFulfilled || args.washerStillOwed <= 0) return { ok: true };
  if (canApplyFpaException(args.policy)) {
    if (!args.exceptionRecordedAt) {
      return { ok: false, caseType: "bundle_fulfilled_without_exception", message: "FPA bundle fulfilled in Shopify without a recorded owed-washer exception" };
    }
    if (args.firstShopifyFulfillmentAt && args.exceptionRecordedAt > args.firstShopifyFulfillmentAt) {
      return { ok: false, caseType: "bundle_fulfilled_without_exception", message: "Owed-washer exception was recorded after Shopify marked the bundle fulfilled" };
    }
    return { ok: true };
  }
  return { ok: false, caseType: "shopify_fulfilled_washer_owed", message: "Bundle marked fulfilled in Shopify while the washer is owed — FPA exception does not apply to this bundle" };
}

/** FPA-only AWB must declare the standalone FPA value, not the bundle value. */
export function declaredValueCheck(args: {
  declared: number | null;
  standaloneFpa: number | null;
  bundleValue: number | null;
  tolerance?: number;
}): "ok" | "bundle_value_declared" | "mismatch" | "unknown" {
  const tol = args.tolerance ?? 0.01;
  if (args.declared == null || args.standaloneFpa == null) return "unknown";
  if (Math.abs(args.declared - args.standaloneFpa) <= tol) return "ok";
  if (args.bundleValue != null && Math.abs(args.declared - args.bundleValue) <= tol) return "bundle_value_declared";
  return "mismatch";
}

export interface RestockCandidate {
  obligationId: string;
  orderCreatedAt: Date;
  orderNumber: string;
  storeId: string;
  stillOwed: number;
  bookedQty: number;
  status: ObligationStatus;
  paymentOk: boolean;
  orderCanceled: boolean;
  activeStops: string[]; // order-level stop / obligation holds other than the stock outage
  openReview: boolean;
}

export interface RestockProposal {
  obligationId: string;
  rank: number;
  qty: number;
  outcome: "propose_release" | "skip";
  checks: Record<string, { ok: boolean; detail: string }>;
}

export function proposeRestockAllocation(available: number, candidates: RestockCandidate[]): RestockProposal[] {
  const sorted = [...candidates].sort((a, b) => a.orderCreatedAt.getTime() - b.orderCreatedAt.getTime() || a.orderNumber.localeCompare(b.orderNumber));
  let remaining = Math.max(0, available);
  const out: RestockProposal[] = [];
  let rank = 0;
  for (const c of sorted) {
    rank++;
    const checks: RestockProposal["checks"] = {
      still_owed: { ok: c.stillOwed > 0, detail: `${c.stillOwed} unit(s) owed` },
      not_canceled: { ok: !c.orderCanceled && c.status !== "canceled_refunded", detail: c.orderCanceled ? "Order canceled" : "Active" },
      financial_ok: { ok: c.paymentOk, detail: c.paymentOk ? "Paid / approved COD" : "Payment not cleared" },
      no_existing_label: { ok: c.bookedQty === 0, detail: c.bookedQty ? `${c.bookedQty} unit(s) already on a washer label — verify, do not rebook` : "No washer label" },
      no_stop_or_hold: { ok: c.activeStops.length === 0, detail: c.activeStops.length ? c.activeStops.join("; ") : "None" },
      no_open_review: { ok: !c.openReview, detail: c.openReview ? "Open review case" : "None" },
      stock_remaining: { ok: remaining > 0, detail: `${remaining} unit(s) left in this restock` },
    };
    const allOk = Object.values(checks).every((x) => x.ok);
    const qty = allOk ? Math.min(c.stillOwed - c.bookedQty, remaining) : 0;
    if (allOk && qty > 0) remaining -= qty;
    out.push({ obligationId: c.obligationId, rank, qty, outcome: allOk && qty > 0 ? "propose_release" : "skip", checks });
  }
  return out;
}
