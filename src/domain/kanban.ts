/**
 * Operations board (kanban) stages, stuck rules and task-card stages (docs/PIVOT.md
 * "Kanban stages"). Pure: no DB, no clock of its own (callers pass `now`).
 *
 * ORDER cards are derived from data, never dragged. They start from what the existing order
 * derivation already produced (deriveOrderStage in ./order-stage.ts and the board row in
 * src/services/board.ts) plus the item statuses and parcel states behind it. Precedence is
 * the spec table, top to bottom: exception → new → pre-order hold → ready / sent to ALEX →
 * AWB created → picked up → in transit → delivered. Cancelled orders are not shown.
 *
 * TASK cards (ops_tasks) keep their stage in the database (new → sent_to_alex →
 * awb_created, or exception); once ALEX reported an AWB that is tracked as a parcel, picked
 * up / in transit / delivered / carrier exception come from that parcel.
 */
import type { CanonicalStatus, ObligationStatus, OpsTaskStage } from "@/db/schema";
import type { OrderStage } from "./order-stage";

export type KanbanStage = "new" | "preorder_hold" | "ready" | "sent_to_alex" | "awb_created" | "picked_up" | "in_transit" | "delivered" | "exception";

/** Column order on the board and in the funnel (Exception last). */
export const KANBAN_STAGES: KanbanStage[] = ["new", "preorder_hold", "ready", "sent_to_alex", "awb_created", "picked_up", "in_transit", "delivered", "exception"];

export type KanbanTone = "neutral" | "amber" | "blue" | "violet" | "teal" | "green" | "red";

export interface KanbanColumnMeta {
  label: string;
  /** One short plain sentence for the column header / tooltip. */
  help: string;
  /** 0-based display position (same as the index in KANBAN_STAGES). */
  order: number;
  tone: KanbanTone;
}

export const KANBAN_META: Record<KanbanStage, KanbanColumnMeta> = {
  new: { label: "New", help: "Needs a check before it can be processed: payment, COD, address, ID, carrier, a hold or stock.", order: 0, tone: "neutral" },
  preorder_hold: { label: "Pre-order hold", help: "Waiting for pre-order stock. Moves to Ready when the SKU is released.", order: 1, tone: "amber" },
  ready: { label: "Ready to process", help: "Paid and checked. Needs an AWB: send it to ALEX.", order: 2, tone: "blue" },
  sent_to_alex: { label: "Sent to ALEX", help: "ALEX is creating the AWB.", order: 3, tone: "violet" },
  awb_created: { label: "AWB created", help: "The label exists. Waiting for the carrier to pick it up.", order: 4, tone: "violet" },
  picked_up: { label: "Picked up", help: "The carrier has it. No in-transit scan yet.", order: 5, tone: "teal" },
  in_transit: { label: "In transit", help: "On the way to the customer, or out for delivery.", order: 6, tone: "teal" },
  delivered: { label: "Delivered", help: "The carrier confirmed delivery.", order: 7, tone: "green" },
  exception: { label: "Exception", help: "A carrier problem or data that does not match. A person must fix it.", order: 8, tone: "red" },
};

const H = 3_600_000;

/**
 * Stuck thresholds in hours (docs/PIVOT.md). Pre-order hold and Exception are always stuck;
 * Delivered never is.
 */
export const STUCK_AFTER_HOURS = {
  /** New: since the order was placed. */
  new: 24,
  /** Ready: since it became ready (or placed); also stuck when late per the dispatch SLA. */
  ready: 24,
  /** Sent to ALEX: since the hand-off, without an AWB. */
  sent_to_alex: 4,
  /** AWB created: since the AWB, without pickup; also stuck when late per the SLA. */
  awb_created: 48,
  /** Picked up: since pickup, not yet in transit. */
  picked_up: 48,
  /** In transit: since pickup, not yet delivered. */
  in_transit: 120,
} as const;

/**
 * A task card whose AWB is not tracked here (GeoHaul has no tracking connection; or the carrier
 * does not ship for the store) cannot move past AWB created on its own. It only counts as stuck
 * once the parcel should have been delivered (AWB created + picked up + in transit limits), and
 * then asks the team to mark it done.
 */
export const UNTRACKED_TASK_STUCK_HOURS = STUCK_AFTER_HOURS.awb_created + STUCK_AFTER_HOURS.picked_up + STUCK_AFTER_HOURS.in_transit;

export type StuckTone = "red" | "amber";

export interface KanbanPlacement {
  stage: KanbanStage;
  /** When the card entered this stage (best known timestamp). */
  since: Date;
  /** Whole hours in this stage (never negative). */
  ageHours: number;
  stuck: boolean;
  /** Plain reason when stuck, else null. */
  stuckReason: string | null;
  /** amber for pre-order hold (waiting on stock), red otherwise; null when not stuck. */
  stuckTone: StuckTone | null;
}

// --------------------------------------------------------------------------- inputs

export interface KanbanObligation {
  status: ObligationStatus;
  blockedReasons?: string[];
  /** Sticky time the item first became ready to ship. */
  firstEligibleAt?: Date | null;
}

export interface KanbanParcel {
  physicalState: CanonicalStatus | "booked" | "none";
  handoverAt: Date | null;
  deliveredAt: Date | null;
  exceptionOpen: boolean;
  /** When the AWB was made (else when the app learned it); optional, for time in stage of split shipments. */
  bookedAt?: Date | null;
}

/** What an order card needs: the board row's stage data plus the facts behind it. */
export interface KanbanOrderInput {
  /** deriveOrderStage(...).stage (BoardRow.stage). */
  stage: OrderStage;
  /** Late per the dispatch SLA (BoardRow.late). */
  late: boolean;
  /** ALEX has the order right now (BoardRow.withAlex, before any role filtering). */
  withAlex: boolean;
  orderedAt: Date;
  /** When the open ALEX item was created (hand-off time), if any. */
  alexSince?: Date | null;
  firstAwbAt?: Date | null;
  firstPickupAt?: Date | null;
  lastDeliveredAt?: Date | null;
  obligations: KanbanObligation[];
  parcels: KanbanParcel[];
}

const MOVING: (CanonicalStatus | "booked" | "none")[] = ["in_transit", "out_for_delivery"];
const PICKED: (CanonicalStatus | "booked" | "none")[] = ["picked_up", "in_transit", "out_for_delivery"];

const isDelivered = (p: KanbanParcel) => !!p.deliveredAt || p.physicalState === "delivered";
const isPicked = (p: KanbanParcel) => !!p.handoverAt || PICKED.includes(p.physicalState);
/** Only an AWB so far: no carrier scan that moves it (label made, booked, or no state yet). */
const BOOKED_ONLY: (CanonicalStatus | "booked" | "none")[] = ["booked", "label_created", "none"];

/** Parcels not delivered yet (the ones the card is still waiting on). */
const openParcels = (parcels: KanbanParcel[]) => parcels.filter((p) => !isDelivered(p));

/**
 * A split shipment whose delivered part leaves only booked parcels: the order is "on the way"
 * because of the delivered parcel, but what is still open has not been picked up.
 */
function onlyBookedLeft(parcels: KanbanParcel[]): boolean {
  const open = openParcels(parcels);
  return parcels.some(isDelivered) && open.length > 0 && open.every((p) => !isPicked(p) && BOOKED_ONLY.includes(p.physicalState));
}

/**
 * Picked up vs in transit from the parcels that left but are not delivered. A split shipment whose
 * first parcel was delivered while the next one is only booked waits for pickup: AWB created.
 */
function pickupStage(parcels: KanbanParcel[], orderStage?: OrderStage): "awb_created" | "picked_up" | "in_transit" {
  if (orderStage === "out_for_delivery") return "in_transit";
  const moving = openParcels(parcels).filter(isPicked);
  if (moving.some((p) => MOVING.includes(p.physicalState))) return "in_transit";
  if (!moving.length && onlyBookedLeft(parcels)) return "awb_created";
  return "picked_up";
}

/**
 * Kanban column of an ORDER card, or null for cancelled orders (not shown).
 * Rules (docs/PIVOT.md table, first match wins):
 *  exception      carrier exception (item or parcel) or an item that needs review
 *  new            an item blocked (payment / COD / address / consignee ID / lane / out of stock) or on hold
 *  preorder_hold  an item held as a pre-order (Shopify pre-order line or a pre-order SKU)
 *  ready          order stage New and ALEX does not have it
 *  sent_to_alex   order stage New and ALEX has it (no AWB yet)
 *  awb_created    order stage AWB created, or a split shipment whose delivered parcel leaves only booked ones
 *  picked_up      picked up, no in-transit scan yet
 *  in_transit     in transit or out for delivery
 *  delivered      delivered
 */
export function deriveKanbanStage(input: KanbanOrderInput): KanbanStage | null {
  if (input.stage === "cancelled") return null;
  const live = input.obligations.filter((o) => o.status !== "canceled_refunded");
  if (live.some((o) => o.status === "carrier_exception" || o.status === "needs_review") || input.parcels.some((p) => p.exceptionOpen)) return "exception";
  if (live.some((o) => o.status === "blocked" || o.status === "on_hold")) return "new";
  if (live.some((o) => o.status === "preorder")) return "preorder_hold";
  switch (input.stage) {
    case "new":
      return input.withAlex ? "sent_to_alex" : "ready";
    case "awb_created":
      return "awb_created";
    case "on_the_way":
    case "out_for_delivery":
      return pickupStage(input.parcels, input.stage);
    case "delivered":
      return "delivered";
    case "problem":
      // Problems the rules above did not place (should not happen): a person must look.
      return "exception";
    case "waiting":
      // Waiting is hold / out of stock / pre-order, all placed above; anything else needs a check.
      return "new";
  }
}

const minDate = (ds: (Date | null | undefined)[]) => ds.filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;

/** Best-known time the order entered `stage`. */
export function orderStageSince(stage: KanbanStage, input: KanbanOrderInput): Date {
  const placed = input.orderedAt;
  switch (stage) {
    case "ready":
      return minDate(input.obligations.filter((o) => o.status === "ready").map((o) => o.firstEligibleAt)) ?? placed;
    case "sent_to_alex":
      return input.alexSince ?? placed;
    case "awb_created":
      // A split shipment past its first delivery: the time of the AWBs still waiting, not the delivered one.
      if (input.stage !== "awb_created" && onlyBookedLeft(input.parcels)) return minDate(openParcels(input.parcels).map((p) => p.bookedAt)) ?? input.firstAwbAt ?? placed;
      return input.firstAwbAt ?? placed;
    case "picked_up":
    case "in_transit":
      // Split shipment with a delivered parcel: the pickup of the parcels still on the way, not the delivered one's.
      if (input.parcels.some(isDelivered)) {
        const open = minDate(openParcels(input.parcels).filter(isPicked).map((p) => p.handoverAt));
        if (open) return open;
      }
      return input.firstPickupAt ?? input.firstAwbAt ?? placed;
    case "delivered":
      return input.lastDeliveredAt ?? placed;
    default:
      return placed;
  }
}

const hoursBetween = (from: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - from.getTime()) / H));
/** "30 h" under two days, else "3 days". */
export function hoursWords(h: number): string {
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} days`;
}

/**
 * Stuck rule of a card in `stage` that entered it at `since` (docs/PIVOT.md):
 * new > 24 h · preorder_hold always (amber) · ready late or > 24 h · sent_to_alex > 4 h ·
 * awb_created late or > 48 h · picked_up > 2 days · in_transit > 5 days · exception always ·
 * delivered never.
 */
export function stuckRule(stage: KanbanStage, since: Date, now: Date, late = false): { stuck: boolean; reason: string | null; tone: StuckTone | null } {
  const h = hoursBetween(since, now);
  const yes = (reason: string, tone: StuckTone = "red") => ({ stuck: true, reason, tone });
  const no = { stuck: false, reason: null, tone: null };
  switch (stage) {
    case "new":
      return h > STUCK_AFTER_HOURS.new ? yes(`New for ${hoursWords(h)} – needs a check`) : no;
    case "preorder_hold":
      return yes("Waiting for pre-order stock", "amber");
    case "ready":
      if (late) return yes("Late – past the dispatch deadline");
      return h > STUCK_AFTER_HOURS.ready ? yes(`Ready for ${hoursWords(h)} – no AWB yet`) : no;
    case "sent_to_alex":
      return h > STUCK_AFTER_HOURS.sent_to_alex ? yes(`With ALEX for ${hoursWords(h)} – no AWB yet`) : no;
    case "awb_created":
      if (late) return yes("Late – carrier pickup missed");
      return h > STUCK_AFTER_HOURS.awb_created ? yes(`AWB created ${hoursWords(h)} ago – not picked up`) : no;
    case "picked_up":
      return h > STUCK_AFTER_HOURS.picked_up ? yes(`Picked up ${hoursWords(h)} ago – no transit scan`) : no;
    case "in_transit":
      return h > STUCK_AFTER_HOURS.in_transit ? yes(`In transit for ${hoursWords(h)} – not delivered`) : no;
    case "exception":
      return yes("Needs a person to fix it");
    case "delivered":
      return no;
  }
}

function place(stage: KanbanStage, since: Date, now: Date, late: boolean): KanbanPlacement {
  const r = stuckRule(stage, since, now, late);
  return { stage, since, ageHours: hoursBetween(since, now), stuck: r.stuck, stuckReason: r.reason, stuckTone: r.tone };
}

/** Column, time in stage and stuck flag of an ORDER card (null: cancelled, not shown). */
export function placeOrder(input: KanbanOrderInput, now: Date): KanbanPlacement | null {
  const stage = deriveKanbanStage(input);
  if (!stage) return null;
  // SLA lateness only counts in the columns whose rule uses it, and only when it is that stage's SLA
  // (an on-the-way order's lateness is about delivery, not about a missed pickup).
  const late = (stage === "ready" || (stage === "awb_created" && input.stage === "awb_created")) && input.late;
  return place(stage, orderStageSince(stage, input), now, late);
}

// --------------------------------------------------------------------------- task cards

export interface KanbanTaskInput {
  stage: OpsTaskStage;
  stageChangedAt: Date;
  /** The tracked parcel of the AWB ALEX reported (ops_tasks.parcel_id), if any. */
  parcel: KanbanParcel | null;
}

/** "T-12" */
export function taskCode(seq: number): string {
  return `T-${seq}`;
}

/**
 * Kanban column of a TASK card, or null for done / cancelled (hidden).
 * new → sent_to_alex (pushed) → awb_created (ALEX reported an AWB) → picked_up / in_transit /
 * delivered from that AWB's tracking · exception (ALEX reported failed, or carrier exception).
 */
export function deriveTaskStage(t: Pick<KanbanTaskInput, "stage" | "parcel">): KanbanStage | null {
  if (t.stage === "done" || t.stage === "cancelled") return null;
  if (t.stage === "exception") return "exception";
  const p = t.parcel;
  if (p) {
    if (p.exceptionOpen) return "exception";
    if (p.deliveredAt || p.physicalState === "delivered") return "delivered";
    if (p.handoverAt || PICKED.includes(p.physicalState)) return pickupStage([p]);
  }
  return t.stage;
}

/** Column, time in stage and stuck flag of a TASK card (null: done / cancelled). */
export function placeTask(t: KanbanTaskInput, now: Date): KanbanPlacement | null {
  const stage = deriveTaskStage(t);
  if (!stage) return null;
  const p = t.parcel;
  if (stage === "awb_created" && !p) {
    const h = hoursBetween(t.stageChangedAt, now);
    const stuck = h > UNTRACKED_TASK_STUCK_HOURS;
    return { stage, since: t.stageChangedAt, ageHours: h, stuck, stuckReason: stuck ? `AWB created ${hoursWords(h)} ago – not tracked here: mark done once delivered` : null, stuckTone: stuck ? "red" : null };
  }
  const since = stage === "delivered" ? (p?.deliveredAt ?? t.stageChangedAt) : stage === "picked_up" || stage === "in_transit" ? (p?.handoverAt ?? t.stageChangedAt) : t.stageChangedAt;
  return place(stage, since, now, false);
}
