/**
 * Plain-language ORDER stage for the logistics team's dashboard (docs/OPS_DASHBOARD.md §A).
 *
 * Pure: derived on read from data reconciliation already produced (obligation statuses,
 * matched parcels and their scans). Nothing here is stored, and the reconcile engine is
 * unchanged — so the stage tiles, filters and table rows always come from the same pass.
 *
 * Precedence (first match wins): cancelled → problem → new → AWB created → waiting →
 * delivery-based stages. A report from ALEX (OpenClaw) never moves a stage on its own: only
 * Shopify/carrier data that shows the AWB does.
 */
import type { CanonicalStatus, Carrier, ObligationStatus } from "@/db/schema";
import { OUT_OF_STOCK_REASON } from "./eligibility";
import { plainBlockedReason } from "@/lib/labels";
import { relativeWhen } from "./time";

export type OrderStage = "new" | "awb_created" | "on_the_way" | "out_for_delivery" | "delivered" | "waiting" | "problem" | "cancelled";

/** Display order. */
export const STAGE_ORDER: OrderStage[] = ["new", "awb_created", "on_the_way", "out_for_delivery", "delivered", "waiting", "problem", "cancelled"];
/** The seven working stages shown as big tiles. */
export const WORKING_STAGES: OrderStage[] = ["new", "awb_created", "on_the_way", "out_for_delivery", "delivered", "waiting", "problem"];
/** "All open": everything not delivered and not cancelled. */
export const OPEN_STAGES: OrderStage[] = ["new", "awb_created", "on_the_way", "out_for_delivery", "waiting", "problem"];

export type StageTone = "amber" | "violet" | "blue" | "teal" | "green" | "neutral" | "red" | "dark";
export type StageIcon = "Inbox" | "Tag" | "Truck" | "MapPin" | "CircleCheck" | "PauseCircle" | "TriangleAlert" | "CircleX";

export const STAGE_META: Record<OrderStage, { label: string; short: string; explain: string; tone: StageTone; icon: StageIcon }> = {
  new: { label: "New – not processed", short: "New", explain: "The order is paid and ready, but no AWB (shipping label) has been created yet.", tone: "amber", icon: "Inbox" },
  awb_created: { label: "AWB created – waiting for pickup", short: "AWB created", explain: "The shipping label exists; the carrier has not picked the parcel up yet.", tone: "violet", icon: "Tag" },
  on_the_way: { label: "On the way", short: "On the way", explain: "The carrier picked it up and it is moving to the customer.", tone: "blue", icon: "Truck" },
  out_for_delivery: { label: "Out for delivery", short: "Out for delivery", explain: "The driver has it today.", tone: "teal", icon: "MapPin" },
  delivered: { label: "Delivered", short: "Delivered", explain: "The carrier confirmed delivery.", tone: "green", icon: "CircleCheck" },
  waiting: { label: "Waiting (hold / pre-order / out of stock)", short: "Waiting", explain: "We are deliberately waiting: a pre-order, out-of-stock item or a customer/lead hold.", tone: "neutral", icon: "PauseCircle" },
  problem: { label: "Problem – needs attention", short: "Problem", explain: "Something is wrong and a person must fix it (blocked, carrier problem, return, data mismatch).", tone: "red", icon: "TriangleAlert" },
  cancelled: { label: "Cancelled / refunded", short: "Cancelled", explain: "Cancelled or refunded; nothing to ship.", tone: "dark", icon: "CircleX" },
};

export const PARCEL_WORDS: Record<CanonicalStatus | "booked" | "none", string> = {
  none: "AWB created – not picked up yet",
  booked: "AWB created – not picked up yet",
  label_created: "AWB created – not picked up yet",
  picked_up: "Picked up by carrier",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  delivery_failed: "Delivery attempt failed",
  returned: "Being returned to us",
  exception: "Carrier problem",
  notification: "Update from carrier",
  unknown: "Update from carrier",
};

/** Calendar days after the first pickup before an undelivered order counts as slow/late. */
export const DELIVERY_LATE_AFTER_DAYS = 5;
const DAY = 86_400_000;
const REASON_MAX = 90;

export interface StageObligation {
  status: ObligationStatus;
  stillOwedQty: number;
  dueBy: Date | null;
  handedOverAt: Date | null;
  blockedReasons: string[];
  componentSku: string;
  /** When the item first became ready to ship (sticky). Optional for callers that do not know. */
  firstEligibleAt?: Date | null;
  /** The order line is a pre-order. */
  isPreorder?: boolean | null;
}
export interface StageParcel {
  awb: string;
  carrier: Carrier;
  physicalState: CanonicalStatus | "booked" | "none";
  bookedAt: Date | null;
  createdAt: Date;
  handoverAt: Date | null;
  deliveredAt: Date | null;
  exceptionOpen: boolean;
  latestEventAt: Date | null;
  latestEventDescription: string | null;
  /** status_mappings has (carrier, latestEventCode) with verified=true */
  latestVerified: boolean;
  /**
   * False when no packed/booked item is linked to this parcel (e.g. an AWB that only came from
   * Shopify tracking because ALEX or a person created it outside this app). Default: true.
   */
  allocated?: boolean;
}
export interface OrderStageInput {
  cancelledAt: Date | null;
  /** When the customer placed the order (for "ready since …" on pre-orders and released holds). */
  orderedAt?: Date | null;
  obligations: StageObligation[];
  parcels: StageParcel[];
  openCaseTitles: string[];
  /** Active holds, already worded: hold.reason || hold.reasonCode */
  activeHoldReasons: string[];
}
export interface OrderStageResult {
  stage: OrderStage;
  reason: string;
  partial: boolean;
  /** "part already shipped" | "part waiting" when `partial`, for the UI to append. */
  partialNote: string | null;
  late: boolean;
  lateText: string | null;
  actionDueBy: Date | null;
  needsAction: boolean;
  /** "What to do" in plain words: who does what next. Null when nobody has to act. */
  nextStep: string | null;
  /** For orders that became ready long after they were placed: "Pre-order – stock arrived Sat 12 Dec". */
  readyNote: string | null;
}

const CARRIER_NAME: Record<Carrier, string> = { smsa: "SMSA", geohaul: "GeoHaul" };

/** "45 min", "5 h", "3 days" — rough age for plain sentences. */
export function ageWords(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  const d = Math.round(h / 24);
  return `${d} days`;
}

const clip = (s: string, n = REASON_MAX) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const isOosOnly = (o: StageObligation) => o.status === "blocked" && o.blockedReasons.length > 0 && o.blockedReasons.every((r) => r === OUT_OF_STOCK_REASON);
const minDate = (ds: (Date | null | undefined)[]) => ds.filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
/** "today 16:00", "yesterday 16:00", else "Fri 11 Dec, 16:00" (GST). */
const when = (d: Date, now: Date) => relativeWhen(d, now);

/** Plain "what to do next" for each kind of problem (role first, then the action). */
export const NEXT_STEP = {
  cod: "Customer service: call the customer to confirm, then add the COD-approved tag in Shopify.",
  payment: "Customer service: check the payment in Shopify – ship only after it is paid.",
  consigneeId: "Customer service: get the customer's ID number and add it to the Shopify order.",
  address: "Customer service: confirm the address with the customer and fix it in Shopify.",
  lane: "Admin / Owner: set up a carrier for this destination in Settings.",
  blocked: "Admin / Owner: open the order and check why it is blocked.",
  review: "Admin / Owner: open the review case and fix the data.",
  deliveryFailed: (c: string) => `Customer service: call the customer and book a new delivery with ${c}.`,
  returned: "Warehouse: expect this parcel back. Customer service: tell the customer.",
  carrierProblem: (c: string) => `Customer service: chase ${c} with the AWB.`,
  pickupMissed: (c: string) => `Logistics: call ${c} to collect today.`,
  slow: (c: string) => `Customer service: chase ${c} with the AWB.`,
  /** Role-neutral key for a New order with no AWB; the board picks the words per role (NEW_ORDER_STEP). */
  newOrder: "Operations Specialist: send it to ALEX, or create the AWB in the carrier portal.",
  hold: "Admin / Owner: release the hold when it is OK to ship.",
} as const;

/** The New-order next step per role (docs/ROLES_AND_TRACKING.md §A.5). */
export const NEW_ORDER_STEP = {
  /** Can send to ALEX (Operations Specialist, Admin / Owner). */
  sender: NEXT_STEP.newOrder,
  /** Updates AWBs but cannot send to ALEX (Logistics). */
  logistics: "Waiting for the Operations Specialist to create the AWB – add it here when it exists",
} as const;

function blockedStep(reason: string | undefined): string {
  const r = (reason ?? "").trim();
  if (r.startsWith("COD not approved")) return NEXT_STEP.cod;
  if (r.startsWith("Payment not cleared")) return NEXT_STEP.payment;
  if (r.startsWith("Consignee ID")) return NEXT_STEP.consigneeId;
  if (r.startsWith("Shipping details")) return NEXT_STEP.address;
  if (r.startsWith("No carrier lane")) return NEXT_STEP.lane;
  if (r.startsWith("Hold: ")) return NEXT_STEP.hold;
  return NEXT_STEP.blocked;
}

/** Pre-orders and released holds: say when the order actually became ready (it is older than it looks). */
function readyNoteOf(ready: StageObligation[], orderedAt: Date | null, now: Date): string | null {
  const readyAt = minDate(ready.map((o) => o.firstEligibleAt));
  if (!readyAt || !orderedAt || readyAt.getTime() - orderedAt.getTime() < DAY) return null;
  const day = relativeWhen(readyAt, now, { dayOnly: true });
  return ready.some((o) => o.isPreorder) ? `Pre-order – stock arrived ${day}` : `Ready since ${day} (hold or stock released)`;
}

type Group = "ready" | "booked" | "waiting" | "shipped";
function groupOf(o: StageObligation): Group | null {
  if (o.status === "ready") return "ready";
  if (o.status === "booked_no_pickup") return "booked";
  if (o.status === "preorder" || o.status === "on_hold" || isOosOnly(o)) return "waiting";
  if (o.status === "handed_over" || o.status === "delivered") return "shipped";
  return null;
}

export function deriveOrderStage(input: OrderStageInput, now: Date): OrderStageResult {
  const obs = input.obligations;
  const live = obs.filter((o) => o.status !== "canceled_refunded");
  const groups = new Set(live.map(groupOf).filter((g): g is Group => !!g));
  const partial = groups.size > 1;
  const partialNote = partial ? (groups.has("shipped") ? "part already shipped" : "part waiting") : null;
  const undeliveredPicked = input.parcels.filter((p) => p.handoverAt && !p.deliveredAt);
  const base = { partial, partialNote };
  const done = (stage: OrderStage, reason: string, extra: Partial<OrderStageResult> = {}): OrderStageResult => {
    const late = extra.late ?? false;
    return {
      stage,
      reason: clip(reason),
      ...base,
      late,
      lateText: extra.lateText ?? null,
      actionDueBy: extra.actionDueBy ?? null,
      needsAction: stage === "problem" || stage === "new" || late,
      nextStep: extra.nextStep ?? null,
      readyNote: extra.readyNote ?? null,
    };
  };
  const carrierOf = (ps: StageParcel[]) => (ps[0] ? CARRIER_NAME[ps[0].carrier] : "the carrier");

  // 1 cancelled
  if ((obs.length > 0 && live.length === 0) || (obs.length === 0 && input.cancelledAt)) return done("cancelled", "Cancelled or refunded – nothing to ship");

  // 2 problem
  const exParcel = input.parcels.find((p) => p.exceptionOpen);
  const carrierEx = live.find((o) => o.status === "carrier_exception");
  if (carrierEx || exParcel) {
    const p = exParcel ?? input.parcels.find((x) => ["delivery_failed", "returned", "exception"].includes(x.physicalState));
    const state = p?.physicalState ?? "exception";
    const c = p ? CARRIER_NAME[p.carrier] : "the carrier";
    const step = state === "delivery_failed" ? NEXT_STEP.deliveryFailed(c) : state === "returned" ? NEXT_STEP.returned : NEXT_STEP.carrierProblem(c);
    return done("problem", `Carrier problem: ${PARCEL_WORDS[state]}`, { nextStep: step });
  }
  const blocked = live.find((o) => o.status === "blocked" && !isOosOnly(o));
  if (blocked) return done("problem", plainBlockedReason(blocked.blockedReasons[0]), { nextStep: blockedStep(blocked.blockedReasons[0]) });
  if (live.some((o) => o.status === "needs_review")) {
    const t = input.openCaseTitles[0];
    return done("problem", t ? `Data doesn't match – the lead must check (${clip(t, 40)})` : "Data doesn't match – the lead must check", { nextStep: NEXT_STEP.review });
  }

  // 3 new — unless an AWB exists that no item is linked to yet (e.g. ALEX or a person created
  // it outside this app and it came in through Shopify tracking). Then the AWB is real and the
  // order must not look "not processed" (and must never be sent to ALEX again).
  const ready = live.filter((o) => o.status === "ready");
  const unlinked = input.parcels.filter((p) => p.allocated === false);
  const coveredByAwb = ready.length > 0 && unlinked.length > 0;
  const readyNote = readyNoteOf(ready, input.orderedAt ?? null, now);
  if (ready.length && !coveredByAwb) {
    const due = minDate(ready.map((o) => o.dueBy));
    const late = !!due && due < now;
    return done("new", `Ready to process – ${ready.length} item${ready.length === 1 ? "" : "s"} need${ready.length === 1 ? "s" : ""} an AWB`, {
      actionDueBy: due,
      late,
      lateText: late && due ? `Late – should have left by ${when(due, now)}` : null,
      nextStep: NEXT_STEP.newOrder,
      readyNote,
    });
  }
  if (coveredByAwb && unlinked.every((p) => !p.handoverAt && !p.deliveredAt)) {
    const due = minDate(ready.map((o) => o.dueBy));
    const late = !!due && due < now;
    const c = carrierOf(unlinked);
    const first = [...unlinked].sort((a, b) => (a.bookedAt ?? a.createdAt).getTime() - (b.bookedAt ?? b.createdAt).getTime())[0];
    return done("awb_created", `AWB ${first.awb} created – packing not confirmed in the app`, {
      actionDueBy: due,
      late,
      lateText: late && due ? `Late – carrier pickup missed (due ${when(due, now)})` : null,
      nextStep: late ? NEXT_STEP.pickupMissed(c) : null,
    });
  }

  // 4 awb_created
  const booked = live.filter((o) => o.status === "booked_no_pickup");
  if (booked.length) {
    const due = minDate(booked.map((o) => o.dueBy));
    const late = !!due && due < now;
    const waitingParcels = input.parcels.filter((p) => !p.handoverAt);
    const label = minDate(waitingParcels.map((p) => p.bookedAt ?? p.createdAt));
    const carrier = waitingParcels[0] ? CARRIER_NAME[waitingParcels[0].carrier] : "carrier";
    return done("awb_created", label ? `AWB created ${ageWords(now.getTime() - label.getTime())} ago – waiting for ${carrier} pickup` : `AWB created – waiting for ${carrier} pickup`, {
      actionDueBy: due,
      late,
      lateText: late && due ? `Late – carrier pickup missed (due ${when(due, now)})` : null,
      nextStep: late ? NEXT_STEP.pickupMissed(waitingParcels[0] ? CARRIER_NAME[waitingParcels[0].carrier] : "the carrier") : null,
    });
  }

  // 5 waiting
  const waiting = live.filter((o) => o.status === "preorder" || o.status === "on_hold" || isOosOnly(o));
  if (waiting.length) {
    const held = waiting.find((o) => o.status === "on_hold");
    if (held) return done("waiting", `On hold: ${input.activeHoldReasons[0] ?? "a hold is in place"}`, { nextStep: NEXT_STEP.hold });
    if (waiting.some((o) => o.status === "preorder")) return done("waiting", "Pre-order – ships when stock arrives");
    return done("waiting", "Out of stock – ships when stock arrives");
  }

  // 6 all live items handed over / delivered (or no items but parcels exist)
  if (live.length > 0 || input.parcels.length > 0) {
    // Delivered when every item is delivered — or when every parcel of the order has a
    // carrier delivered scan (e.g. the master AWB was delivered but its pieces were not scanned).
    const parcelsAllDelivered = input.parcels.length > 0 && input.parcels.every((p) => !!p.deliveredAt);
    const allDelivered = (live.length > 0 && live.every((o) => o.status === "delivered")) || parcelsAllDelivered;
    if (allDelivered) {
      const lastDel = input.parcels.map((p) => p.deliveredAt).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0];
      return done("delivered", lastDel ? `Delivered ${when(lastDel, now)}` : PARCEL_WORDS.delivered);
    }
    const firstPickup = minDate(undeliveredPicked.length ? undeliveredPicked.map((p) => p.handoverAt) : live.filter((o) => o.status !== "delivered").map((o) => o.handedOverAt));
    const dueBy = firstPickup ? new Date(firstPickup.getTime() + DELIVERY_LATE_AFTER_DAYS * DAY) : null;
    const late = !!dueBy && dueBy < now;
    const lateText = late && firstPickup ? `Slow – picked up ${Math.floor((now.getTime() - firstPickup.getTime()) / DAY)} days ago, not delivered` : null;
    const c = carrierOf(undeliveredPicked.length ? undeliveredPicked : input.parcels);
    // The stage reason adds what the tracking cell does not say: when it was picked up.
    const pickedReason = firstPickup ? `Picked up ${when(firstPickup, now)}` : "";
    const slowStep = late ? NEXT_STEP.slow(c) : null;
    if (undeliveredPicked.length > 0 && undeliveredPicked.every((p) => p.physicalState === "out_for_delivery")) return done("out_for_delivery", pickedReason, { actionDueBy: dueBy, late, lateText, nextStep: slowStep });
    if (live.length === 0 && undeliveredPicked.length === 0) return done("awb_created", `AWB created – waiting for ${c} pickup`);
    return done("on_the_way", pickedReason, { actionDueBy: dueBy, late, lateText, nextStep: slowStep });
  }

  // 7 fallback (should not happen)
  return done("waiting", "Nothing left to ship");
}

/** The A.4 "needs action" sort: late first, then problem, then new, then the rest; oldest first. */
export function needsActionRank(r: { late: boolean; stage: OrderStage }): number {
  if (r.late) return 0;
  if (r.stage === "problem") return 1;
  if (r.stage === "new") return 2;
  return 3;
}
