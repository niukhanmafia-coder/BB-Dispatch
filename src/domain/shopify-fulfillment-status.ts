/**
 * Delivery progress from Shopify for carriers the app cannot ask directly.
 *
 * GeoHaul is connected to the KSA Shopify store and creates the fulfilments and AWBs there;
 * the app has no GeoHaul API. Shopify keeps a delivery status on each fulfilment
 * (Fulfillment.displayStatus, inTransitAt, deliveredAt, read by queries only). This module
 * turns that status into carrier events for the fulfilment's AWB(s), so the normal parcel
 * rules (src/domain/handover.ts, reconcile) move the parcel: picked up → in transit → out for
 * delivery → delivered, or a failed delivery.
 *
 * The events are stored like any carrier event (carrier_events), with raw codes prefixed
 * "SHOPIFY_" and a dedupe key prefixed "shopify_fulfillment:", so they are told apart from
 * real carrier scans and can be re-mapped in Settings → Status mappings like any code.
 */
import type { CanonicalStatus, Carrier } from "@/db/schema";

/** Carriers whose parcels take their progress from the Shopify fulfilment (no carrier API here). */
export const SHOPIFY_STATUS_CARRIERS: readonly Carrier[] = ["geohaul"];

/** Prefix of the dedupe key of events made from a Shopify fulfilment status. */
export const SHOPIFY_EVENT_KEY_PREFIX = "shopify_fulfillment:";

/**
 * Shopify FulfillmentDisplayStatus → canonical parcel status. Statuses not listed (CONFIRMED,
 * FULFILLED, LABEL_PRINTED, LABEL_PURCHASED, MARKED_AS_FULFILLED, SUBMITTED, DELAYED,
 * READY_FOR_PICKUP, PICKED_UP (customer collection), CANCELED, LABEL_VOIDED) do not move a
 * parcel: an AWB that exists is "AWB created" until the carrier reports progress.
 */
export const SHOPIFY_DISPLAY_STATUS_MAP: Readonly<Record<string, CanonicalStatus>> = {
  CARRIER_PICKED_UP: "picked_up",
  IN_TRANSIT: "in_transit",
  OUT_FOR_DELIVERY: "out_for_delivery",
  DELIVERED: "delivered",
  ATTEMPTED_DELIVERY: "delivery_failed",
  NOT_DELIVERED: "delivery_failed",
  FAILURE: "delivery_failed",
};

const PLAIN: Readonly<Record<string, string>> = {
  CARRIER_PICKED_UP: "Picked up by the carrier (Shopify)",
  IN_TRANSIT: "In transit (Shopify)",
  OUT_FOR_DELIVERY: "Out for delivery (Shopify)",
  DELIVERED: "Delivered (Shopify)",
  ATTEMPTED_DELIVERY: "Delivery attempted (Shopify)",
  NOT_DELIVERED: "Not delivered (Shopify)",
  FAILURE: "Delivery failed (Shopify)",
};

/** Raw code stored on the event, e.g. "SHOPIFY_IN_TRANSIT". */
export function shopifyRawCode(displayStatus: string): string {
  return `SHOPIFY_${displayStatus.trim().toUpperCase()}`;
}

/** Status mappings (Settings → Status mappings) for the codes above, one per carrier. */
export function shopifyStatusMappings(carrier: Carrier, source = "Shopify Fulfillment.displayStatus (set by the carrier's Shopify app)") {
  return Object.entries(SHOPIFY_DISPLAY_STATUS_MAP).map(([code, mappedStatus]) => ({ carrier, rawCode: shopifyRawCode(code), mappedStatus, verified: true, source }));
}

export interface FulfillmentStatusInput {
  displayStatus?: string | null;
  inTransitAt?: Date | null;
  deliveredAt?: Date | null;
  /** When Shopify last changed the order: the time a status without its own timestamp was seen. */
  observedAt: Date;
}

export interface ShopifyStatusEvent {
  rawCode: string;
  rawDescription: string;
  mappedStatus: CanonicalStatus;
  occurredAt: Date;
}

const ok = (d: Date | null | undefined): d is Date => !!d && !isNaN(d.getTime());

/**
 * Events implied by one fulfilment's status (pure). Shopify's own timestamps are used when it
 * has them (inTransitAt, deliveredAt); otherwise the time the order was last changed, never
 * earlier than the in-transit time, so the current status is the latest event.
 */
export function shopifyFulfillmentEvents(f: FulfillmentStatusInput): ShopifyStatusEvent[] {
  const out: ShopifyStatusEvent[] = [];
  const add = (code: string, at: Date) => {
    const mapped = SHOPIFY_DISPLAY_STATUS_MAP[code];
    if (!mapped) return;
    if (out.some((e) => e.rawCode === shopifyRawCode(code) && +e.occurredAt === +at)) return;
    out.push({ rawCode: shopifyRawCode(code), rawDescription: PLAIN[code] ?? code, mappedStatus: mapped, occurredAt: at });
  };
  if (ok(f.inTransitAt)) add("IN_TRANSIT", f.inTransitAt);
  if (ok(f.deliveredAt)) add("DELIVERED", f.deliveredAt);
  const status = f.displayStatus?.trim().toUpperCase();
  if (status && SHOPIFY_DISPLAY_STATUS_MAP[status]) {
    let at: Date;
    if (status === "IN_TRANSIT" && ok(f.inTransitAt)) at = f.inTransitAt;
    else if (status === "DELIVERED" && ok(f.deliveredAt)) at = f.deliveredAt;
    else at = new Date(Math.max(f.observedAt.getTime(), ok(f.inTransitAt) ? f.inTransitAt.getTime() : 0));
    add(status, at);
  }
  return out;
}

/** Dedupe key of a Shopify-status event: stable for the same fulfilment, AWB, code and time. */
export function shopifyEventDedupeKey(fulfillmentId: string, awb: string, e: { rawCode: string; occurredAt: Date }): string {
  return `${SHOPIFY_EVENT_KEY_PREFIX}${fulfillmentId}|${awb.trim().toUpperCase()}|${e.rawCode}|${e.occurredAt.toISOString()}`;
}
