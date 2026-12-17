/**
 * SMSA scan codes → canonical parcel status, from SMSA's own scan descriptions observed in live
 * tracking of the ME (UAE) and KSA accounts (Dec 2026). One list feeds three places:
 *   - LIVE_STATUS_MAPPINGS (src/fixtures/network.ts): what a fresh live database is seeded with;
 *   - migration drizzle/0012_smsa_status_mappings.sql: the same rows for existing databases
 *     (a test keeps the two identical: tests/smsa-status-mappings.test.ts);
 *   - nothing else: at run time the mapping is always read from status_mappings, so an admin's
 *     change in Settings → Status mappings wins over this file.
 *
 * Board effect (src/domain/handover.ts): the first VERIFIED possession scan (picked up, in
 * transit, out for delivery, delivered, failed, returned) is the handover; the latest verified
 * non-notification scan is the parcel's state; delivered sets deliveredAt; delivery_failed,
 * returned and exception open the Exception column until a later verified scan clears it.
 * Notification codes never move a card. Carrier descriptions are data (shown as plain text).
 */
import type { CanonicalStatus } from "@/db/schema";

export interface SmsaCode {
  code: string;
  status: CanonicalStatus;
  verified: boolean;
  /** SMSA's English scan description as observed (data). */
  description: string;
  /** Why this status was chosen, for Settings. */
  note: string;
}

export const SMSA_STATUS_CODES: readonly SmsaCode[] = [
  // Not picked up yet: the AWB exists.
  { code: "BLANK", status: "label_created", verified: true, description: "Shipment Is Not Received Yet From Shipper", note: "AWB created, not picked up (blank scan type)" },
  // Pickup / handover.
  { code: "PU", status: "picked_up", verified: true, description: "Shipment Picked up from the shipper", note: "Handover scan" },
  // Moving through the network.
  { code: "SOP", status: "in_transit", verified: true, description: "Shipment Departed SMSA Origin Facility", note: "Origin facility move" },
  { code: "HIP", status: "in_transit", verified: true, description: "Shipment Received at SMSA Sorting Facility", note: "Sorting facility move" },
  { code: "HOP", status: "in_transit", verified: true, description: "Shipment Departed SMSA Sorting Facility", note: "Sorting facility move" },
  { code: "ST77", status: "in_transit", verified: true, description: "Shipment Departed Origin Country", note: "Cross-border move" },
  { code: "BTRO", status: "in_transit", verified: true, description: "Shipment departed at the border - In Transit to destination", note: "Border crossing" },
  { code: "BTRI", status: "in_transit", verified: true, description: "Shipment departed at the border - In Transit to destination", note: "Border crossing" },
  { code: "IC", status: "in_transit", verified: true, description: "Shipment Arrived at Destination Country - Under clearance process", note: "Normal customs clearance on GCC lanes; no action needed" },
  { code: "CR", status: "in_transit", verified: true, description: "Customs Released", note: "Normal customs release" },
  { code: "AF", status: "in_transit", verified: true, description: "Arrived Delivery Facility", note: "At the delivery facility" },
  { code: "DEX29", status: "in_transit", verified: true, description: "Shipment Is Being Rerouted To New Address", note: "Rerouted, still moving" },
  { code: "DEX17", status: "in_transit", verified: true, description: "Customer Rescheduled Delivery Time", note: "Customer chose a new time: no failure, no action" },
  { code: "OD", status: "out_for_delivery", verified: true, description: "Out for Delivery", note: "With the courier" },
  // Delivered.
  { code: "DL", status: "delivered", verified: true, description: "Delivered", note: "Delivered to the consignee" },
  { code: "RTOPS", status: "delivered", verified: false, description: "Collected from Retail", note: "UNVERIFIED: most likely collected by the consignee at an SMSA retail point after RTI; confirm on a few parcels before verifying" },
  // Failed attempts and branch collection: customer service calls the customer.
  { code: "DEX03-1", status: "delivery_failed", verified: true, description: "Attempted Delivery - Consignee No Response", note: "Failed attempt" },
  { code: "DEX03-2", status: "delivery_failed", verified: true, description: "Attempted Delivery - Consignee Mobile Off", note: "Failed attempt" },
  { code: "DEX03-4", status: "delivery_failed", verified: true, description: "Attempted Delivery - Consignee Contact Number Is Incorrect", note: "Failed attempt" },
  { code: "DEX03-10", status: "delivery_failed", verified: true, description: "Attempted Delivery - Consignee Changed Delivery Address", note: "Failed attempt" },
  { code: "DEX03-16", status: "delivery_failed", verified: true, description: "Attempted Delivery - Consignee Address Is Incorrect", note: "Failed attempt" },
  { code: "DEX07-8", status: "delivery_failed", verified: true, description: "Attempted Delivery - Shipment Refused By The Consignee", note: "Refused by the consignee" },
  { code: "DEX08", status: "delivery_failed", verified: true, description: "Delivery Attempted - Customer Not Available/Delivery Rescheduled", note: "Failed attempt" },
  { code: "DEX42", status: "delivery_failed", verified: true, description: "Customer Address Is Closed for Holiday/Weekend", note: "Failed attempt" },
  { code: "RTI", status: "delivery_failed", verified: true, description: "Shipment Arrived SMSA Branch - Customer Must Collect it", note: "Waiting at an SMSA branch for the customer: not delivered, tell the customer" },
  { code: "DEX14", status: "delivery_failed", verified: true, description: "Shipment Is Under Return Process To SMSA Facility", note: "Going back to the SMSA facility (not yet to the shipper)" },
  // Returned to us.
  { code: "RTS", status: "returned", verified: true, description: "Shipment Has Been Returned To Shipper", note: "Returned to the shipper" },
  // Holds and problems: a person must act.
  { code: "PUX43", status: "exception", verified: true, description: "Shipment has been cancelled by shipper", note: "AWB cancelled: re-book or confirm the order is cancelled" },
  { code: "UTI", status: "exception", verified: true, description: "Shipment On Hold - Attempting For Customer Address Validation", note: "Confirm the address with the customer" },
  { code: "ST60-5", status: "exception", verified: true, description: "Shipment On Hold At Customs - Missing Paperwork", note: "Customs hold: paperwork needed" },
  { code: "ST50", status: "exception", verified: true, description: "Customs Update - Improper/Missing Clearance Paperwork", note: "Customs hold: paperwork needed" },
  // Information only: never moves a card.
  { code: "DEX84", status: "notification", verified: true, description: "Shipment Has Delay Caused Beyond Control", note: "Delay notice; the slow-delivery rule still flags late orders" },
  { code: "ADV", status: "notification", verified: true, description: "Customer Contacted - Delivery Address Updated", note: "Information only" },
  { code: "ADVH", status: "notification", verified: true, description: "Customer Contacted - Delivery Address Updated", note: "Information only" },
  { code: "SMS", status: "notification", verified: true, description: "SMS sent to consignee", note: "Information only" },
  { code: "VEX03-2", status: "notification", verified: true, description: "Call attempt - Consignee mobile off", note: "Call attempt only; a failed delivery comes as its own DEX03 scan" },
];

/** Earlier unverified guesses never seen in live SMSA tracking; removed where nobody relied on them. */
export const SMSA_NEVER_OBSERVED_GUESSES = ["DEX09", "POD", "RTO"] as const;

/** Provenance text stored in status_mappings.source. */
export function smsaMappingSource(c: SmsaCode): string {
  return `SMSA scan description '${c.description}' observed in live tracking (Dec 2026)`;
}

/** status_mappings rows for the codes above. */
export function smsaStatusMappings() {
  return SMSA_STATUS_CODES.map((c) => ({ carrier: "smsa" as const, rawCode: c.code, mappedStatus: c.status, verified: c.verified, source: smsaMappingSource(c), notes: c.note }));
}
