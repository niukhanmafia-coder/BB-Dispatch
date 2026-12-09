/**
 * Physical evidence rules for a single parcel record (master shipment or piece).
 *
 *  - A booked label is not a pickup. Only a carrier event whose status mapping is
 *    VERIFIED and that implies carrier possession establishes handover, or lead-reviewed
 *    handover proof.
 *  - Handover is sticky: a later failed delivery / return opens an exception but never
 *    erases a verified pickup.
 *  - State is derived from event time (occurredAt), never arrival order, so older events
 *    that arrive late cannot overwrite newer valid events.
 */
import type { CanonicalStatus } from "@/db/schema";

export const POSSESSION_STATUSES: CanonicalStatus[] = [
  "picked_up",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "delivery_failed",
  "returned",
];
export const EXCEPTION_STATUSES: CanonicalStatus[] = ["delivery_failed", "returned", "exception"];
const IGNORED_FOR_STATE: CanonicalStatus[] = ["notification", "unknown"];

export interface EventFact {
  id: string;
  mappedStatus: CanonicalStatus;
  mappingVerified: boolean;
  occurredAt: Date;
  receivedAt?: Date;
  rawCode: string;
  rawDescription?: string | null;
}

export interface ManualHandover {
  at: Date;
  evidenceId: string;
}

export interface PhysicalDerivation {
  physicalState: CanonicalStatus | "booked";
  handoverAt: Date | null;
  handoverEventId: string | null;
  handoverBasis: "carrier_scan" | "lead_reviewed_proof" | null;
  deliveredAt: Date | null;
  exceptionOpen: boolean;
  latestEvent: EventFact | null;
  unverifiedEventCount: number;
  hasAnyEvents: boolean;
}

function byTime(a: EventFact, b: EventFact) {
  const d = a.occurredAt.getTime() - b.occurredAt.getTime();
  if (d !== 0) return d;
  return (a.receivedAt?.getTime() ?? 0) - (b.receivedAt?.getTime() ?? 0);
}

export function derivePhysical(events: EventFact[], manual?: ManualHandover | null): PhysicalDerivation {
  const sorted = [...events].sort(byTime);
  const verified = sorted.filter((e) => e.mappingVerified && !IGNORED_FOR_STATE.includes(e.mappedStatus));
  const possession = verified.find((e) => POSSESSION_STATUSES.includes(e.mappedStatus));

  let handoverAt: Date | null = null;
  let handoverEventId: string | null = null;
  let handoverBasis: PhysicalDerivation["handoverBasis"] = null;
  if (possession) {
    handoverAt = possession.occurredAt;
    handoverEventId = possession.id;
    handoverBasis = "carrier_scan";
  } else if (manual) {
    handoverAt = manual.at;
    handoverBasis = "lead_reviewed_proof";
  }

  const latest = verified.length ? verified[verified.length - 1] : null;
  let physicalState: PhysicalDerivation["physicalState"] = latest ? latest.mappedStatus : "booked";
  if (physicalState === "label_created") physicalState = "booked";
  // Lead-reviewed proof without any carrier possession scan → treat as handed over.
  if (!possession && manual && (physicalState === "booked")) physicalState = "picked_up";

  const exceptionOpen = !!latest && EXCEPTION_STATUSES.includes(latest.mappedStatus);
  const deliveredAt = latest && latest.mappedStatus === "delivered" ? latest.occurredAt : null;

  return {
    physicalState,
    handoverAt,
    handoverEventId,
    handoverBasis,
    deliveredAt,
    exceptionOpen,
    latestEvent: sorted.length ? sorted[sorted.length - 1] : null,
    unverifiedEventCount: sorted.filter((e) => !e.mappingVerified && e.mappedStatus !== "notification").length,
    hasAnyEvents: sorted.length > 0,
  };
}

/** Canonical mapping lookup. Unknown codes return `unknown` and must go to review. */
export function mapCarrierStatus(
  mappings: { rawCode: string; mappedStatus: CanonicalStatus; verified: boolean }[],
  rawCode: string,
): { mappedStatus: CanonicalStatus; verified: boolean; known: boolean } {
  const code = rawCode.trim().toUpperCase();
  const m = mappings.find((x) => x.rawCode.trim().toUpperCase() === code);
  if (!m) return { mappedStatus: "unknown", verified: false, known: false };
  return { mappedStatus: m.mappedStatus, verified: m.verified, known: true };
}
