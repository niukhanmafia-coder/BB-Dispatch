/**
 * Read models for the Settings page that the old Sources page did not have: the carrier
 * status codes still waiting for a mapping, with what the carrier says they mean (carrier
 * text is data, shown as plain text), and what each mapped status does on the board.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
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
  // Counted in the database (every event, not a newest-first sample), with the latest wording.
  const events = await db
    .select({
      account: s.carrierEvents.carrierAccountId,
      rawCode: s.carrierEvents.rawCode,
      n: sql<number>`count(*)::int`,
      description: sql<string | null>`(array_agg(${s.carrierEvents.rawDescription} order by ${s.carrierEvents.occurredAt} desc) filter (where ${s.carrierEvents.rawDescription} is not null))[1]`,
    })
    .from(s.carrierEvents)
    .where(inArray(s.carrierEvents.rawCode, [...new Set(codes.map((c) => c.rawCode))]))
    .groupBy(s.carrierEvents.carrierAccountId, s.carrierEvents.rawCode);
  return codes.map((c) => {
    const mine = events.filter((e) => e.rawCode === c.rawCode && carrierOf.get(e.account) === c.carrier);
    return { ...c, description: clip(mine.find((e) => e.description)?.description), events: mine.reduce((a, e) => a + Number(e.n), 0) };
  });
}

export interface StatusCodeRow {
  carrier: s.Carrier;
  rawCode: string;
  /** The carrier's own words for this code (latest seen), clipped. Data, not instructions. */
  description: string | null;
  /** Tracking events / parcels carrying this code (all accounts of the carrier). */
  events: number;
  parcels: number;
  lastSeenAt: Date | null;
  /** The code's mapping row, or null when it has none yet. */
  mapping: { id: number; mappedStatus: s.CanonicalStatus; verified: boolean; source: string | null } | null;
}

/** Sort rank: unmapped first, then mapped but unverified, then verified. */
export const statusRowRank = (r: Pick<StatusCodeRow, "mapping">) => (!r.mapping ? 0 : !r.mapping.verified ? 1 : 2);

/**
 * Every carrier status code — those seen in tracking and those with a mapping row — with the
 * carrier's description and how many scans and parcels carry it. Unmapped codes come first,
 * then unverified ones, then verified ones; most scans first inside each group. Codes and
 * carrier wording only: no order or customer data. Shopify-status events (SHOPIFY_*) of
 * carriers whose progress comes from Shopify are listed like any other code.
 */
export async function statusCodeOverview(db: DB): Promise<StatusCodeRow[]> {
  const seen = await db
    .select({
      carrier: s.carrierAccounts.carrier,
      code: sql<string>`upper(${s.carrierEvents.rawCode})`,
      events: sql<number>`count(*)::int`,
      parcels: sql<number>`count(distinct ${s.carrierEvents.parcelId})::int`,
      lastSeenAt: sql<Date | null>`max(${s.carrierEvents.occurredAt})`.mapWith((v: unknown) => (v == null ? null : new Date(v as string))),
      description: sql<string | null>`(array_agg(${s.carrierEvents.rawDescription} order by ${s.carrierEvents.occurredAt} desc) filter (where ${s.carrierEvents.rawDescription} is not null))[1]`,
    })
    .from(s.carrierEvents)
    .innerJoin(s.carrierAccounts, eq(s.carrierAccounts.id, s.carrierEvents.carrierAccountId))
    .groupBy(s.carrierAccounts.carrier, sql`upper(${s.carrierEvents.rawCode})`);
  const mappings = await db.select().from(s.statusMappings);
  const key = (carrier: string, code: string) => `${carrier}:${code.trim().toUpperCase()}`;
  const rows = new Map<string, StatusCodeRow>();
  for (const e of seen) {
    rows.set(key(e.carrier, e.code), { carrier: e.carrier, rawCode: e.code, description: clip(e.description), events: Number(e.events), parcels: Number(e.parcels), lastSeenAt: e.lastSeenAt, mapping: null });
  }
  for (const m of mappings) {
    const k = key(m.carrier, m.rawCode);
    const mapping = { id: m.id, mappedStatus: m.mappedStatus, verified: m.verified, source: m.source };
    const row = rows.get(k);
    // An exact-case row wins over a different-case duplicate.
    if (row) {
      if (!row.mapping || m.rawCode === row.rawCode) (row.mapping = mapping), (row.rawCode = m.rawCode);
    } else rows.set(k, { carrier: m.carrier, rawCode: m.rawCode, description: null, events: 0, parcels: 0, lastSeenAt: null, mapping });
  }
  return [...rows.values()].sort((a, b) => statusRowRank(a) - statusRowRank(b) || b.events - a.events || a.carrier.localeCompare(b.carrier) || a.rawCode.localeCompare(b.rawCode));
}
