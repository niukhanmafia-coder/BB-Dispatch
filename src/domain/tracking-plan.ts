/**
 * "Update AWB" → Shopify tracking: the pure planning step (docs/ROLES_AND_TRACKING.md §C.4,
 * adapted to the owner decisions in §I).
 *
 * Given a fresh read of the order's Shopify fulfillment state and the AWB a person entered,
 * decide what the one push will do. Owner rule: the team must be able to put an AWB on every
 * order, so nothing that Shopify itself might allow is refused here:
 *   - every fulfillment order that still has remaining quantity is fulfilled (one
 *     fulfillment per location, all with the same tracking);
 *   - holds are released first (the release-hold mutation), scheduled fulfillment orders
 *     are opened first (the open mutation);
 *   - pickup / local / no-delivery, incomplete and unknown-location fulfillment orders are
 *     attempted; Shopify's own answer is shown if it refuses;
 *   - existing fulfillments get their tracking replaced by the new AWB, in the same push.
 * Only genuine impossibilities are refused: the order is not found or cancelled, or there is
 * nothing at all on Shopify to ship or update. An AWB Shopify already shows is a no-op (no
 * write, no second customer email).
 *
 * Pure and client-safe: no I/O, no node imports (the AWB rule is reused by the form).
 */

export type TrackingCarrier = "smsa" | "geohaul";

/** 6–40 characters: letters, digits and inner hyphens (after trim + upper-case). */
export const AWB_RE = /^[A-Z0-9][A-Z0-9-]{4,38}[A-Z0-9]$/;
export const AWB_MESSAGE = "Enter the AWB exactly as on the label: 6–40 letters, digits or '-'.";

/** Carrier names sent to Shopify. Both keep "SMSA"/"GeoHaul" so the read-back sync maps them. */
export const CARRIER_COMPANY: Record<TrackingCarrier, string> = { smsa: "SMSA Express", geohaul: "GeoHaul Express" };

export const normalizeAwb = (v: unknown) => String(v ?? "").trim().toUpperCase();

/** null when valid, else the message to show. */
export function awbProblem(awb: string, orderNumber?: string | null): string | null {
  if (!AWB_RE.test(awb)) return AWB_MESSAGE;
  const n = (orderNumber ?? "").replace(/^#/, "").trim().toUpperCase();
  if (n && awb === n) return "That is the order number, not the AWB. " + AWB_MESSAGE;
  return null;
}

// ------------------------------------------------------------------ Shopify state (read)

export interface FoLine {
  id: string;
  remainingQuantity: number;
  totalQuantity: number;
  requiresShipping: boolean;
  sku: string | null;
  lineItemId: string | null;
}
export interface FoHold {
  id: string | null;
  reason: string | null;
  displayReason: string | null;
}
export interface FoState {
  id: string;
  /** OPEN | IN_PROGRESS | ON_HOLD | SCHEDULED | INCOMPLETE | CLOSED | CANCELLED | UNKNOWN */
  status: string;
  requestStatus: string | null;
  fulfillAt: string | null;
  locationId: string | null;
  locationName: string | null;
  /** SHIPPING | PICK_UP | PICKUP_POINT | LOCAL | RETAIL | NONE | null */
  deliveryMethodType: string | null;
  holds: FoHold[];
  supportedActions: string[];
  lines: FoLine[];
}
export interface TrackingRef {
  company: string | null;
  number: string | null;
  url: string | null;
}
export interface FulfillmentRef {
  id: string;
  /** SUCCESS | CANCELLED | ERROR | FAILURE | OPEN | PENDING | UNKNOWN */
  status: string;
  createdAt: string | null;
  locationId: string | null;
  tracking: TrackingRef[];
}
export interface OrderFulfillmentState {
  id: string;
  name: string;
  test: boolean;
  cancelledAt: string | null;
  closed: boolean;
  fulfillmentOrders: FoState[];
  fulfillments: FulfillmentRef[];
}
/** `order: null` = Shopify returned no order (missing, or no access). */
export interface FulfillmentState {
  order: OrderFulfillmentState | null;
}

// ------------------------------------------------------------------ plan

export interface PlanChoice {
  /**
   * Existing fulfillments whose tracking the push replaces. Undefined = every existing
   * shipment without this AWB (owner rule: the new AWB replaces earlier tracking). An empty
   * list keeps earlier shipments' tracking unchanged.
   */
  targetFulfillmentIds?: string[];
}
export interface PlanOptions {
  /** Fulfillments this same AWB row already created/updated (a partly finished push). */
  ownFulfillmentIds?: string[];
}

export interface CreateGroup {
  /** Location GID, or null when Shopify does not say (attempted anyway). */
  locationId: string | null;
  locationName: string | null;
  fulfillmentOrderIds: string[];
  items: { sku: string; qty: number }[];
}
export interface HoldRelease {
  fulfillmentOrderId: string;
  holdIds: string[];
  reasons: string[];
}
export interface UpdateTarget {
  fulfillmentId: string;
  oldTracking: { company: string | null; number: string | null }[];
}

export type BlockedCode = "not_found" | "cancelled" | "nothing_to_ship";

export type TrackingPushPlan =
  | { kind: "blocked"; code: BlockedCode; message: string }
  | {
      kind: "noop";
      fulfillmentId: string;
      carrierNote: string | null;
      notes: string[];
      /** true: this same AWB row's earlier try already put the AWB on everything left to do. */
      own: boolean;
    }
  | {
      kind: "create" | "update" | "create_update";
      creates: CreateGroup[];
      releaseHolds: HoldRelease[];
      opens: { fulfillmentOrderId: string; fulfillAt: string | null }[];
      updates: UpdateTarget[];
      /** Fulfillments the dialog may choose to replace (all SUCCESS fulfillments without this AWB). */
      updatable: UpdateTarget[];
      /** Plain-words effects for the confirm dialog (Shopify text is data). */
      notes: string[];
      archived: boolean;
      /** Shipping emails Shopify will send (one per created fulfillment and per update). */
      emails: number;
    };

export const BLOCKED_MESSAGE: Record<BlockedCode, string> = {
  not_found: "Shopify can't find this order, or the app has no access to it. The AWB is saved in the app.",
  cancelled: "This order is cancelled on Shopify, so tracking can't be added. The AWB is saved in the app.",
  nothing_to_ship: "Shopify shows nothing left to ship and no earlier shipment to update for this order. The AWB is saved in the app.",
};

const ACTIVE_FO = new Set(["OPEN", "IN_PROGRESS", "ON_HOLD", "SCHEDULED", "INCOMPLETE"]);
const PICKUP_METHODS = new Set(["PICK_UP", "PICKUP_POINT", "LOCAL", "RETAIL"]);
const DEAD_FULFILLMENT = new Set(["CANCELLED", "ERROR", "FAILURE"]);

const same = (a: string | null | undefined, b: string) => (a ?? "").trim().toUpperCase() === b;
const remaining = (fo: FoState) => fo.lines.reduce((n, l) => n + Math.max(0, l.remainingQuantity), 0);

export function planTrackingPush(state: FulfillmentState, awbRaw: string, carrier: TrackingCarrier, choice: PlanChoice = {}, opts: PlanOptions = {}): TrackingPushPlan {
  const o = state.order;
  if (!o) return { kind: "blocked", code: "not_found", message: BLOCKED_MESSAGE.not_found };
  if (o.cancelledAt) return { kind: "blocked", code: "cancelled", message: BLOCKED_MESSAGE.cancelled };
  const awb = normalizeAwb(awbRaw);
  const own = new Set(opts.ownFulfillmentIds ?? []);
  const live = o.fulfillments.filter((f) => !DEAD_FULFILLMENT.has(f.status));

  const candidates = o.fulfillmentOrders.filter((fo) => ACTIVE_FO.has(fo.status) && remaining(fo) > 0);

  // No-op: Shopify already shows this AWB (entered by ALEX, a person or an earlier push).
  const showing = live.find((f) => !own.has(f.id) && f.tracking.some((t) => same(t.number, awb)));
  if (showing) {
    const t = showing.tracking.find((x) => same(x.number, awb))!;
    const carrierNote = t.company && t.company.trim().toLowerCase() !== CARRIER_COMPANY[carrier].toLowerCase() ? t.company : null;
    const notes: string[] = [];
    const left = candidates.reduce((n, fo) => n + remaining(fo), 0);
    if (left > 0) notes.push(`Shopify still shows ${left} item(s) not shipped on this order. If they leave in another parcel, enter that parcel's AWB.`);
    return { kind: "noop", fulfillmentId: showing.id, carrierNote, notes, own: false };
  }

  // Updates: replace tracking on existing shipments that do not carry this AWB.
  const updatable: UpdateTarget[] = live
    .filter((f) => f.status === "SUCCESS" && !f.tracking.some((t) => same(t.number, awb)))
    .map((f) => ({ fulfillmentId: f.id, oldTracking: f.tracking.map((t) => ({ company: t.company, number: t.number })) }));
  const updates = choice.targetFulfillmentIds ? updatable.filter((u) => choice.targetFulfillmentIds!.includes(u.fulfillmentId)) : updatable;

  // Creates: every fulfillment order with remaining quantity, one fulfillment per location.
  const groups = new Map<string, CreateGroup>();
  const releaseHolds: HoldRelease[] = [];
  const opens: { fulfillmentOrderId: string; fulfillAt: string | null }[] = [];
  const notes: string[] = [];
  for (const fo of candidates) {
    const key = fo.locationId ?? `fo:${fo.id}`;
    const g = groups.get(key) ?? { locationId: fo.locationId, locationName: fo.locationName, fulfillmentOrderIds: [], items: [] };
    g.fulfillmentOrderIds.push(fo.id);
    for (const l of fo.lines) if (l.remainingQuantity > 0) g.items.push({ sku: l.sku || "item", qty: l.remainingQuantity });
    groups.set(key, g);
    if (fo.status === "ON_HOLD") {
      const reasons = fo.holds.map((h) => h.displayReason || h.reason || "on hold");
      releaseHolds.push({ fulfillmentOrderId: fo.id, holdIds: fo.holds.map((h) => h.id).filter((x): x is string => !!x), reasons });
    }
    if (fo.status === "SCHEDULED") opens.push({ fulfillmentOrderId: fo.id, fulfillAt: fo.fulfillAt });
    if (fo.status === "INCOMPLETE") notes.push("Shopify marks part of this order as incomplete. The app will try anyway; Shopify may refuse.");
    if (fo.deliveryMethodType && PICKUP_METHODS.has(fo.deliveryMethodType)) notes.push("Part of this order is pickup or local delivery in Shopify. The app will try anyway; Shopify may refuse a courier AWB.");
    if (fo.deliveryMethodType === "NONE") notes.push("Part of this order has no delivery in Shopify (e.g. a digital item). It will be marked shipped with this AWB.");
    if (!fo.locationId) notes.push(`Shopify doesn't say which location ships “${fo.locationName ?? "unknown"}”. The app will try anyway.`);
  }
  // Holds, scheduled orders, replaced tracking and several locations are explained by the
  // dialog's own fixed paragraphs (from releaseHolds / opens / updates / creates); notes only
  // carry what those do not say.
  const creates = [...groups.values()];
  if (!creates.length && !updates.length) {
    // This row's own earlier try (outcome unclear then) already carries the AWB: nothing left.
    const mine = live.find((f) => own.has(f.id) && f.tracking.some((t) => same(t.number, awb)));
    if (mine) return { kind: "noop", fulfillmentId: mine.id, carrierNote: null, notes: [], own: true };
    if (updatable.length) {
      // The person chose to keep every earlier shipment's tracking and nothing is left to ship.
      return { kind: "blocked", code: "nothing_to_ship", message: "Nothing left to ship on Shopify, and no earlier shipment was chosen to replace. The AWB is saved in the app." };
    }
    return { kind: "blocked", code: "nothing_to_ship", message: BLOCKED_MESSAGE.nothing_to_ship };
  }
  if (o.closed && creates.length) notes.push("This order is archived in Shopify.");
  const kind = creates.length && updates.length ? "create_update" : creates.length ? "create" : "update";
  return { kind, creates, releaseHolds, opens, updates, updatable, notes: [...new Set(notes)], archived: o.closed, emails: creates.length + updates.length };
}

/**
 * The parts of a plan that the plan token fingerprints (§B.3): if any of them differs between
 * the preview and the send, Shopify changed and nothing is written.
 */
export function planFingerprintParts(p: { orderId: string; awb: string; carrierAccountId: string; reopen: boolean; plan: TrackingPushPlan; state: FulfillmentState }): string {
  const plan = p.plan;
  const sorted = (xs: string[]) => [...xs].sort().join(",");
  const st = p.state.order;
  const fos = st ? sorted(st.fulfillmentOrders.map((f) => `${f.id}:${f.status}:${f.lines.reduce((n, l) => n + l.remainingQuantity, 0)}`)) : "-";
  const fs = st ? sorted(st.fulfillments.map((f) => `${f.id}:${f.status}:${f.tracking.map((t) => (t.number ?? "").toUpperCase()).sort().join("+")}`)) : "-";
  const shape =
    plan.kind === "blocked"
      ? `blocked:${plan.code}`
      : plan.kind === "noop"
        ? `noop:${plan.fulfillmentId}`
        : `${plan.kind}:c=${sorted(plan.creates.flatMap((g) => g.fulfillmentOrderIds))}:u=${sorted(plan.updates.map((u) => u.fulfillmentId))}:h=${sorted(plan.releaseHolds.map((h) => h.fulfillmentOrderId))}:o=${sorted(plan.opens.map((x) => x.fulfillmentOrderId))}`;
  return [p.orderId, p.awb, p.carrierAccountId, shape, p.reopen ? "reopen" : "-", fos, fs].join("|");
}
