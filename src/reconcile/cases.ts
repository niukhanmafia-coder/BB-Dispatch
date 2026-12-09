import { sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import * as s from "@/db/schema";

interface CaseDefault {
  role: s.Role;
  severity: "high" | "medium" | "low";
  hours: number;
  nextAction: string;
  auto: boolean; // system may auto-resolve when the condition clears
  blocking: boolean; // blocks the obligation from normal queue status
}

export const CASE_DEFAULTS: Record<s.ReviewCaseType, CaseDefault> = {
  ambiguous_reference: { role: "dispatch", severity: "high", hours: 8, nextAction: "Pick the correct store/order from the candidates using the AWB label and packing list", auto: false, blocking: false },
  orphan_parcel: { role: "dispatch", severity: "medium", hours: 24, nextAction: "Find the order this AWB belongs to (label copy / manifest) or mark it reference-only", auto: false, blocking: false },
  awb_order_conflict: { role: "dispatch", severity: "high", hours: 8, nextAction: "Carrier reference and Shopify tracking disagree — confirm which order the parcel belongs to", auto: false, blocking: true },
  duplicate_awb: { role: "dispatch", severity: "high", hours: 8, nextAction: "Possible duplicate booking — freeze the extra label and confirm which AWB carries the units", auto: false, blocking: true },
  unmapped_status: { role: "admin", severity: "medium", hours: 24, nextAction: "Map and verify the carrier status code", auto: false, blocking: false },
  packing_conflict: { role: "warehouse", severity: "high", hours: 8, nextAction: "Packing evidence does not match the parcel's order — re-check the manifest and parcel contents", auto: false, blocking: true },
  refunded_but_booked: { role: "customer_service", severity: "high", hours: 4, nextAction: "Units are canceled/refunded but on a parcel — stop the parcel or confirm the refund", auto: false, blocking: true },
  shopify_fulfilled_washer_owed: { role: "dispatch", severity: "high", hours: 8, nextAction: "Shopify shows the bundle fulfilled but the washer is owed and the FPA exception does not apply — record the owed washer and correct the workflow", auto: true, blocking: false },
  bundle_fulfilled_without_exception: { role: "dispatch", severity: "high", hours: 8, nextAction: "Record the owed washer exception (split fulfillment) and confirm the FPA-only AWB value", auto: true, blocking: false },
  declared_value_mismatch: { role: "dispatch", severity: "high", hours: 4, nextAction: "FPA-only AWB must declare the standalone FPA value — correct the declared value before pickup", auto: true, blocking: false },
  booked_no_pickup: { role: "dispatch", severity: "high", hours: 4, nextAction: "Label exists but no carrier acceptance scan after cutoff — confirm handover or rebook pickup", auto: true, blocking: false },
  missed_handover: { role: "dispatch", severity: "high", hours: 4, nextAction: "Eligible item missed its handover deadline — dispatch in the next run and record the cause", auto: true, blocking: false },
  delivery_exception: { role: "customer_service", severity: "medium", hours: 24, nextAction: "Carrier reported a delivery exception/return after pickup — follow up with carrier and customer", auto: true, blocking: false },
  consignee_id: { role: "customer_service", severity: "medium", hours: 24, nextAction: "Check Shopify Additional details; request a valid consignee ID if still missing", auto: true, blocking: false },
  preorder_eta: { role: "customer_service", severity: "medium", hours: 24, nextAction: "Confirm or update the preorder ETA with a reason", auto: true, blocking: false },
  ledger_mismatch: { role: "warehouse", severity: "medium", hours: 48, nextAction: "Ledger row disagrees with verified Shopify/carrier/packing state — resolve before release", auto: false, blocking: false },
  over_shipped: { role: "warehouse", severity: "high", hours: 8, nextAction: "More units handed over than owed — check for duplicate parcels or a missed refund", auto: false, blocking: true },
};

export interface CaseInput {
  type: s.ReviewCaseType;
  dedupeKey: string;
  title: string;
  details: Record<string, unknown>;
  storeId?: string | null;
  orderId?: string | null;
  parcelId?: string | null;
  obligationId?: string | null;
  laneId?: string | null;
  cause?: string;
  severity?: "high" | "medium" | "low";
  now: Date;
}

/**
 * Idempotent case upsert keyed by dedupeKey. A case the system auto-resolved reopens if
 * the condition reappears; a case a human resolved stays resolved (we record last_seen).
 */
export async function upsertCase(db: Executor, c: CaseInput) {
  const d = CASE_DEFAULTS[c.type];
  const values = {
    type: c.type,
    status: "open" as const,
    severity: c.severity ?? d.severity,
    storeId: c.storeId ?? null,
    orderId: c.orderId ?? null,
    parcelId: c.parcelId ?? null,
    obligationId: c.obligationId ?? null,
    laneId: c.laneId ?? null,
    title: c.title,
    details: c.details,
    cause: c.cause ?? c.type,
    ownerRole: d.role,
    dueAt: new Date(c.now.getTime() + d.hours * 3600000),
    nextAction: d.nextAction,
    dedupeKey: c.dedupeKey,
    openedAt: c.now,
    lastSeenAt: c.now,
  };
  await db
    .insert(s.reviewCases)
    .values(values)
    .onConflictDoUpdate({
      target: s.reviewCases.dedupeKey,
      set: {
        lastSeenAt: c.now,
        title: c.title,
        details: c.details,
        status: sql`case when ${s.reviewCases.autoResolved} and ${s.reviewCases.status} = 'resolved' then 'open' else ${s.reviewCases.status} end`,
        resolvedAt: sql`case when ${s.reviewCases.autoResolved} and ${s.reviewCases.status} = 'resolved' then null else ${s.reviewCases.resolvedAt} end`,
        autoResolved: sql`case when ${s.reviewCases.autoResolved} and ${s.reviewCases.status} = 'resolved' then false else ${s.reviewCases.autoResolved} end`,
      },
    });
}
