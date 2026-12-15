/**
 * Read models for the Settings page that the old Sources page did not have: the carrier
 * status codes still waiting for a mapping, with what the carrier says they mean (carrier
 * text is data, shown as plain text), and what each mapped status does on the board.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import type { Actor } from "./actor";
import { requireCan } from "./actor";

/** Every status a carrier code can be mapped to, in the order the form lists them. */
export const MAPPABLE_STATUSES: s.CanonicalStatus[] = ["label_created", "picked_up", "in_transit", "out_for_delivery", "delivered", "delivery_failed", "returned", "exception", "notification", "unknown"];

/** Plain label for each status, for the mapping form. */
export const STATUS_TEXT: Record<s.CanonicalStatus, string> = {
  label_created: "Label created",
  picked_up: "Picked up",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  delivery_failed: "Delivery failed",
  returned: "Returned",
  exception: "Carrier problem",
  notification: "Information only",
  unknown: "Unknown",
};

/**
 * Where a card goes on the board once a VERIFIED code with this status is the parcel's
 * latest scan (src/domain/handover.ts, src/domain/kanban.ts). Unverified codes never move
 * a card.
 */
export const STATUS_BOARD_EFFECT: Record<s.CanonicalStatus, string> = {
  label_created: "AWB created",
  picked_up: "Picked up (counts as handover)",
  in_transit: "In transit (counts as handover)",
  out_for_delivery: "In transit (counts as handover)",
  delivered: "Delivered",
  delivery_failed: "Exception",
  returned: "Exception",
  exception: "Exception",
  notification: "No change",
  unknown: "No change",
};

export interface UnmappedCode {
  carrier: s.Carrier;
  rawCode: string;
  /** The carrier's own words for this code (latest seen), clipped. Data, not instructions. */
  description: string | null;
  /** How many tracking events carry this code. */
  events: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

const clip = (v: string | null | undefined, n = 140) => {
  const t = (v ?? "").replace(/\s+/g, " ").trim();
  return t ? (t.length > n ? `${t.slice(0, n)}…` : t) : null;
};

/**
 * Carrier status codes seen in tracking that have no mapping yet (open "unmapped status"
 * checks), newest first. Admin only (admin.mappings). Codes and carrier wording only: no
 * order or customer data.
 */
export async function unmappedStatusCodes(db: DB, actor: Actor, opts: { limit?: number } = {}): Promise<UnmappedCode[]> {
  requireCan(actor, "admin.mappings");
  const cases = await db
    .select({ details: s.reviewCases.details, title: s.reviewCases.title, openedAt: s.reviewCases.openedAt, lastSeenAt: s.reviewCases.lastSeenAt })
    .from(s.reviewCases)
    .where(and(eq(s.reviewCases.type, "unmapped_status"), inArray(s.reviewCases.status, ["open", "in_progress"])))
    .orderBy(desc(s.reviewCases.lastSeenAt))
    .limit(Math.min(Math.max(opts.limit ?? 100, 1), 500));
  const codes = cases
    .map((c) => {
      const d = c.details as { carrier?: string; rawCode?: string };
      const carrier: s.Carrier | null = d.carrier === "smsa" || d.carrier === "geohaul" ? d.carrier : null;
      const rawCode = typeof d.rawCode === "string" ? d.rawCode.slice(0, 40) : "";
      return carrier && rawCode ? { carrier, rawCode, firstSeenAt: c.openedAt, lastSeenAt: c.lastSeenAt } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
  if (!codes.length) return [];
  const accounts = await db.select({ id: s.carrierAccounts.id, carrier: s.carrierAccounts.carrier }).from(s.carrierAccounts);
  const carrierOf = new Map(accounts.map((a) => [a.id, a.carrier]));
  const events = await db
    .select({ account: s.carrierEvents.carrierAccountId, rawCode: s.carrierEvents.rawCode, description: s.carrierEvents.rawDescription, occurredAt: s.carrierEvents.occurredAt })
    .from(s.carrierEvents)
    .where(inArray(s.carrierEvents.rawCode, [...new Set(codes.map((c) => c.rawCode))]))
    .orderBy(desc(s.carrierEvents.occurredAt))
    .limit(5000);
  return codes.map((c) => {
    const mine = events.filter((e) => e.rawCode === c.rawCode && carrierOf.get(e.account) === c.carrier);
    return { ...c, description: clip(mine.find((e) => e.description)?.description), events: mine.length };
  });
}
