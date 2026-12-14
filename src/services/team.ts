/**
 * Team performance KPIs (docs/OPS_DASHBOARD.md §B.4). Order-level numbers reuse the board's
 * derivation (same stage, same timestamps); per-person counts come from named audit actions.
 */
import { and, eq, gte, inArray, isNotNull, lte, not, or, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { can } from "@/auth/rbac";
import { onTimeKpi } from "@/domain/kpi";
import { localDate, OPS_TZ, zonedToUtc } from "@/domain/time";
import { mean, periodRange, trendDays, type Period } from "@/domain/team-kpi";
import { freshness } from "@/sync/engine";
import type { Actor } from "./actor";
import { boardBanners, deriveOrders, openOrderCondition, openOrders, type BoardResult, type DerivedOrder } from "./board";
import { inOrderWindow, storeScope, type StoreFilter } from "./queries";

/** A count in total and per store id (stores with none are absent). */
export interface StoreSplit {
  all: number;
  byStore: Record<string, number>;
}
/** Mean duration overall and per store id (stores with no samples are absent). */
export interface DurationKpi {
  avgMs: number | null;
  n: number;
  byStore: Record<string, number | null>;
}
export interface PersonRow {
  userId: string;
  name: string;
  role: s.Role;
  awbsRecorded: number;
  sentToOpenClaw: number;
  processedByOpenClaw: number;
  problemsFixed: number;
  followUps: number;
  holdsPlaced: number;
  lastActiveAt: Date | null;
}
export interface TeamPerformance {
  period: Period;
  from: Date;
  to: Date;
  received: StoreSplit;
  processed: StoreSplit;
  shipped: StoreSplit;
  delivered: StoreSplit;
  pendingNow: StoreSplit;
  lateNow: StoreSplit;
  problemsNow: StoreSplit;
  timeToProcess: DurationKpi;
  timeToPickup: DurationKpi;
  deliveryTime: DurationKpi;
  /** Counts ITEMS (order lines) due in the period, not orders. */
  onTime: { rate: number | null; onTime: number; denominator: number; late: number; openOverdue: number; coverageGaps: number };
  banners: BoardResult["banners"];
  trend: { day: string; received: number; processed: number; shipped: number; delivered: number }[];
  people: PersonRow[] | null; // null without kpi.people
}

/** Audit actions counted as "problems fixed" on the per-person table. */
export const PROBLEM_FIX_ACTIONS = ["resolve_case", "dismiss_case", "release_hold", "confirm_hold", "submit_handover_proof", "submit_closure", "evidence_accepted", "evidence_rejected"];

const split = (rows: DerivedOrder[], pred: (d: DerivedOrder) => boolean): StoreSplit => {
  const r: StoreSplit = { all: 0, byStore: {} };
  for (const d of rows)
    if (pred(d)) {
      r.all++;
      r.byStore[d.row.storeId] = (r.byStore[d.row.storeId] ?? 0) + 1;
    }
  return r;
};

function durationKpi(rows: DerivedOrder[], pred: (d: DerivedOrder) => boolean, dur: (d: DerivedOrder) => number | null): DurationKpi {
  const vals = rows.filter(pred).map((d) => ({ store: d.row.storeId, ms: dur(d) })).filter((x): x is { store: string; ms: number } => x.ms != null && x.ms >= 0);
  const stores = [...new Set(vals.map((v) => v.store))];
  return {
    avgMs: mean(vals.map((v) => v.ms)),
    n: vals.length,
    byStore: Object.fromEntries(stores.map((st) => [st, mean(vals.filter((v) => v.store === st).map((v) => v.ms))])),
  };
}

const within = (d: Date | null, from: Date, to: Date) => !!d && d >= from && d <= to;

export async function teamPerformance(db: DB, actor: Actor, opts: { store: StoreFilter; period: Period }, now = new Date()): Promise<TeamPerformance> {
  const stores = storeScope(actor, opts.store);
  const { from, to } = periodRange(opts.period, now);
  const days = trendDays(opts.period, now);
  const windowStart = new Date(Math.min(from.getTime(), zonedToUtc(days[0], "00:00", OPS_TZ).getTime()));
  const iso = windowStart.toISOString();

  // Every open order of the operations window (never capped — the "right now" cards use only
  // these), plus closed orders placed in the period or with parcel activity in it. deriveOrders
  // keeps both to orders placed in the last 90 days (owner's rule).
  const [open, closed] = await Promise.all([
    openOrders(db, stores, now),
    deriveOrders(
      db,
      stores,
      and(
        not(openOrderCondition()),
        or(
          gte(s.orders.sourceCreatedAt, windowStart),
          sql`exists (select 1 from parcels p where p.order_id = ${s.orders.id} and p.match_status = 'matched' and p.reference_only = false and (coalesce(p.booked_at, p.created_at) >= ${iso}::timestamptz or p.handover_at >= ${iso}::timestamptz or p.delivered_at >= ${iso}::timestamptz))`,
        ),
      ),
      now,
    ),
  ]);
  const orders = [...open, ...closed];
  const ids = orders.map((d) => d.row.orderId);
  const preorderIds = new Set<string>();
  for (let i = 0; i < ids.length; i += 1000) {
    const part = ids.slice(i, i + 1000);
    const rows = await db.selectDistinct({ orderId: s.orderLines.orderId }).from(s.orderLines).where(and(inArray(s.orderLines.orderId, part), eq(s.orderLines.isPreorder, true)));
    for (const r of rows) preorderIds.add(r.orderId);
  }

  const isDelivered = (d: DerivedOrder) => d.row.stage === "delivered";
  const received = split(orders, (d) => within(d.row.orderedAt, from, to));
  const processed = split(orders, (d) => within(d.row.firstAwbAt, from, to));
  const shipped = split(orders, (d) => within(d.row.firstPickupAt, from, to));
  const delivered = split(orders, (d) => isDelivered(d) && within(d.row.lastDeliveredAt, from, to));

  const trend = days.map((day) => {
    const on = (d: Date | null) => !!d && d <= now && localDate(d, OPS_TZ) === day;
    return {
      day,
      received: orders.filter((d) => on(d.row.orderedAt)).length,
      processed: orders.filter((d) => on(d.row.firstAwbAt)).length,
      shipped: orders.filter((d) => on(d.row.firstPickupAt)).length,
      delivered: orders.filter((d) => isDelivered(d) && on(d.row.lastDeliveredAt)).length,
    };
  });

  // On-time %: same mapping as weeklyReview, over items due in the period.
  const obRows = await db
    .select({ ob: s.obligations, storeId: s.orders.storeId })
    .from(s.obligations)
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .where(and(inArray(s.obligations.storeId, stores), eq(s.orders.test, false), inOrderWindow(now), isNotNull(s.obligations.dueBy), gte(s.obligations.dueBy, from), lte(s.obligations.dueBy, to)));
  const conns = await db.select().from(s.sourceConnections);
  const coverageOk = (storeId: string) => {
    const c = conns.find((x) => x.id === `shopify-${storeId}`);
    if (!c) return false;
    const f = freshness(c);
    return c.status !== "coverage_incomplete" && f.label !== "Stale" && f.label !== "Not connected";
  };
  const k = onTimeKpi(
    obRows.map((r) => ({ dueBy: r.ob.dueBy, handedOverAt: r.ob.handedOverAt, booked: r.ob.bookedQty > 0, sourceCoverageOk: coverageOk(r.storeId), isPreorderUnreleased: r.ob.status === "preorder" })),
    from,
    new Date(to.getTime() + 1),
    now,
  );

  return {
    period: opts.period,
    from,
    to,
    received,
    processed,
    shipped,
    delivered,
    pendingNow: split(open, (d) => d.row.stage === "new" || d.row.stage === "awb_created"),
    lateNow: split(open, (d) => d.row.late),
    problemsNow: split(open, (d) => d.row.stage === "problem"),
    timeToProcess: durationKpi(
      orders,
      (d) => within(d.row.firstAwbAt, from, to) && !preorderIds.has(d.row.orderId),
      (d) => (d.row.firstAwbAt ? d.row.firstAwbAt.getTime() - d.row.orderedAt.getTime() : null),
    ),
    timeToPickup: durationKpi(
      orders,
      (d) => within(d.row.firstPickupAt, from, to) && !!d.row.firstAwbAt,
      (d) => (d.row.firstPickupAt && d.row.firstAwbAt ? d.row.firstPickupAt.getTime() - d.row.firstAwbAt.getTime() : null),
    ),
    deliveryTime: durationKpi(
      orders,
      (d) => isDelivered(d) && within(d.row.lastDeliveredAt, from, to),
      (d) => (d.row.lastDeliveredAt && d.row.firstPickupAt ? d.row.lastDeliveredAt.getTime() - d.row.firstPickupAt.getTime() : null),
    ),
    onTime: { rate: k.rate, onTime: k.onTime, denominator: k.denominator, late: k.late, openOverdue: k.openOverdue, coverageGaps: k.coverageGaps },
    banners: await boardBanners(db, stores, now),
    trend,
    people: can(actor.role, "kpi.people") ? await peopleTable(db, actor, from, to) : null,
  };
}

/** Per-person activity from audit rows in the period (actions done in this app only). */
export async function peopleTable(db: DB, actor: Actor, from: Date, to: Date): Promise<PersonRow[]> {
  const a = s.auditLog;
  const fixes = sql.join(PROBLEM_FIX_ACTIONS.map((x) => sql`${x}`), sql`, `);
  const rows = await db
    .select({
      userId: a.actorUserId,
      name: s.users.name,
      role: s.users.role,
      awbsRecorded: sql<number>`(count(*) filter (where ${a.action} = 'record_packing')
        + coalesce(sum(case when ${a.action} = 'track_awbs' and jsonb_typeof(${a.newValue}->'awbs') = 'array' then jsonb_array_length(${a.newValue}->'awbs') end), 0)
        + coalesce(sum(case when ${a.action} = 'import_manifest' and (${a.newValue}->>'accepted') ~ '^[0-9]+$' then (${a.newValue}->>'accepted')::int end), 0))::int`,
      sentToOpenClaw: sql<number>`coalesce(sum(case when ${a.action} = 'openclaw_request' and jsonb_typeof(${a.newValue}->'orders') = 'array' then jsonb_array_length(${a.newValue}->'orders') end), 0)::int`,
      processedByOpenClaw: sql<number>`(count(*) filter (where ${a.action} = 'openclaw_result' and ${a.newValue}->>'status' = 'processed'))::int`,
      problemsFixed: sql<number>`(count(*) filter (where ${a.action} in (${fixes})))::int`,
      followUps: sql<number>`(count(*) filter (where ${a.action} in ('assign', 'assign_case')))::int`,
      holdsPlaced: sql<number>`(count(*) filter (where ${a.action} = 'place_hold'))::int`,
      lastActiveAt: sql<Date | null>`max(${a.at})`,
    })
    .from(a)
    .innerJoin(s.users, eq(s.users.id, a.actorUserId))
    .where(and(isNotNull(a.actorUserId), gte(a.at, from), lte(a.at, to), or(inArray(a.storeId, actor.storeIds.length ? actor.storeIds : ["__none__"]), sql`${a.storeId} is null`)))
    .groupBy(a.actorUserId, s.users.name, s.users.role);
  return rows
    .map((r) => ({ ...r, userId: r.userId!, lastActiveAt: r.lastActiveAt ? new Date(r.lastActiveAt) : null }))
    .sort((x, y) => y.awbsRecorded + y.processedByOpenClaw - (x.awbsRecorded + x.processedByOpenClaw) || x.name.localeCompare(y.name));
}
