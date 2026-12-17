/**
 * Orders board for the logistics team (docs/OPS_DASHBOARD.md §A–B, G.3).
 *
 * One read path: candidate orders are selected in SQL, their items, parcels, cases, holds
 * and latest ALEX (OpenClaw) item are batch-loaded, the plain-language stage is derived in
 * TS with `deriveOrderStage`, and filtering, counting, sorting and paging happen in memory.
 * Tile counts and the rows behind each tile therefore always come from the same pass.
 *
 * Rows carry no customer data: no names, contact details, addresses, cities, prices or IDs.
 *
 * Operations window (owner's rule, src/domain/window.ts): only orders placed in the last 90
 * days are ever loaded here — open and closed alike — so every screen and count built on this
 * read path (board, needs action, sidebar badge, home cards, team, ALEX send lists) follows it.
 */
import { cache } from "react";
import { and, desc, eq, gte, inArray, lt, not, or, sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { placeOrder, type KanbanOrderInput, type KanbanPlacement } from "@/domain/kanban";
import { deriveOrderStage, needsActionRank, NEW_ORDER_STEP, NEXT_STEP, OPEN_STAGES, PARCEL_WORDS, STAGE_ORDER, type OrderStage, type StageParcel } from "@/domain/order-stage";
import { can } from "@/auth/rbac";
import { OPEN_STATUSES } from "@/domain/status";
import { addDays, localDate, OPS_TZ, zonedToUtc } from "@/domain/time";
import { opsWindowDays, opsWindowStart, opsWindowStartDate } from "@/domain/window";
import { isDemoMode } from "@/lib/demo";
import { log } from "@/lib/log";
import { freshness } from "@/sync/engine";
import { publicTrackingUrl, type TrackingLink } from "@/lib/tracking-links";
import type { Actor } from "./actor";
import { openclawConfig, type OpenClawMode } from "./openclaw-config";
import { storeScope, type StoreFilter } from "./queries";

/**
 * Most CLOSED (delivered / cancelled) orders loaded for one board view. Open orders of the
 * operations window are never capped. When the cap is hit the board says so (`capped`).
 * Mutable only so tests can lower it.
 */
export const boardLimits = { closedCap: 5000 };
/** Kept for callers that cap explicit id lists (preview/send). */
export const BOARD_CANDIDATE_CAP = 5000;
/** After ALEX reports an order processed, it is not offered again for this long (the AWB should show up). */
export const OPENCLAW_REPORTED_HOLD_HOURS = 72;
const DEFAULT_RANGE_DAYS = 30;

export interface BoardFilters {
  store?: StoreFilter; // default "all"
  stage?: OrderStage | "all" | "open" | "not_delivered"; // default "all"
  q?: string; // order # (with/without '#') or AWB, exact
  from?: string; // YYYY-MM-DD GST, inclusive; ignored when needsAction or q; never before the window start
  to?: string;
  lateOnly?: boolean;
  withOpenClaw?: boolean; // only orders that have any OpenClaw item
  /** "with": ALEX has the order right now (open request, or ALEX reported it done); "none": not with ALEX. */
  alexState?: "with" | "none";
  needsAction?: boolean; // whole window, needsAction rows only, A.4 sort
  orderIds?: string[]; // internal (preview/send/summary)
  page?: number; // 1-based
  pageSize?: number; // default 50, max 100
}
export interface TrackingInfo {
  awb: string | null;
  moreAwbs: number;
  carrier: s.Carrier | null;
  words: string; // PARCEL_WORDS or "No AWB yet" / "No tracking updates yet"
  carrierText: string | null; // latestEventDescription (escape in UI)
  unconfirmed: boolean; // latest event mapping not verified
  updatedAt: Date | null;
  /** Public tracking page for people (GeoHaul for KSA; SMSA only when configured). */
  link: TrackingLink | null;
}
export interface OpenClawItemView {
  itemId: string;
  requestId: string;
  status: s.OpenClawItemStatus;
  notifyStatus: s.OpenClawNotifyStatus;
  createdAt: Date;
  acknowledgedAt: Date | null;
  resultAt: Date | null;
  resultAwb: string | null;
  resultNote: string | null;
  resultSource: "openclaw" | "tracking" | "user" | null;
}
export interface BoardRow {
  orderId: string;
  storeId: string;
  orderNumber: string;
  orderedAt: Date;
  items: string; // "Sterilizer Dryer ×2, One Step Food Maker +1 more"
  stage: OrderStage;
  reason: string;
  partial: boolean;
  partialNote: string | null; // "part already shipped" | "part waiting"
  late: boolean;
  lateText: string | null;
  needsAction: boolean;
  actionDueBy: Date | null;
  ageMs: number;
  tracking: TrackingInfo;
  firstAwbAt: Date | null;
  firstPickupAt: Date | null;
  lastDeliveredAt: Date | null;
  openclaw: OpenClawItemView | null; // latest item for the order
  canSendToOpenClaw: boolean; // eligibility only; UI also checks openclaw.send
  /** ALEX has this order right now: an open request, or ALEX reported it processed (AWB not seen yet). */
  withAlex: boolean;
  /** "What to do" in plain words (who + action); null when nobody has to act. */
  nextStep: string | null;
  /** "Pre-order – stock arrived Sat 12 Dec" when the order became ready long after it was placed. */
  readyNote: string | null;
}
/** Orders per stage: in total and per store id (stores with none are absent). */
export type StageCounts = Record<OrderStage, { all: number; byStore: Record<string, number> }>;
export interface BoardResult {
  rows: BoardRow[];
  total: number;
  page: number;
  pageSize: number;
  stageCounts: StageCounts; // same filters minus stage/lateOnly/page
  lateCount: number;
  /** Late orders per stage (same rows as stageCounts). */
  lateByStage: Record<OrderStage, number>;
  needsActionCount: number;
  /** New orders in `base`: how many ALEX has right now, and how many nobody has sent yet. */
  newAlex: { withAlex: number; notSent: number };
  /**
   * Date range for DELIVERED and CANCELLED orders only; open orders are shown from the whole
   * operations window. `clamped`: the asked range started before the window and was moved.
   */
  range: { from: string; to: string; clamped: boolean } | null;
  /** The operations window: only orders placed on or after `startDate` (UAE) are shown. */
  window: { days: number; startDate: string };
  /** True when more closed orders matched than the board loads (open orders are never capped). */
  capped: boolean;
  banners: { demo: boolean; trackingUnverified: boolean; staleStores: string[]; freshness: FreshnessItem[] };
  openclaw: { mode: OpenClawMode; reason?: string };
}

export interface FreshnessItem {
  kind: "shopify" | "smsa" | "geohaul";
  /** Oldest last successful update among the sources of this kind in scope. */
  at: Date | null;
  /** "Live" | "Stale" | "Not connected" | "Coverage incomplete" | "Error" | "Demo" (worst of the kind). */
  label: string;
}

/** Internal: a derived row plus what the OpenClaw hand-off needs (never sent to the browser). */
export interface DerivedOrder {
  row: BoardRow;
  shopifyOrderId: string;
  /** componentSku ×stillOwedQty of `ready` items */
  pending: { sku: string; qty: number }[];
  hasOpenOpenClawItem: boolean;
  /** Time of the latest verified out-for-delivery scan, if any (order timeline). */
  outForDeliveryAt: Date | null;
  /** The order's AWBs as the board sees them (master rows, else pieces), with booking time. */
  awbs: { awb: string; at: Date }[];
  /** Stage reason / next step before any ALEX wording (for roles without openclaw.view). */
  plain: { reason: string; nextStep: string | null };
  /**
   * Facts for the operations board column (src/domain/kanban.ts placeOrder). Built from the
   * raw derivation (never role-filtered); carries no ALEX text and no customer data.
   */
  kanban: KanbanOrderInput;
  /** Component SKU × units still part of the order (not cancelled), for customer-free card summaries. */
  skuQty: { sku: string; qty: number }[];
}

/**
 * Role view of a derived order (never mutates the cached derivation). Without openclaw.view
 * (Logistics) the server drops every ALEX detail: no item, no "ALEX has it" wording. The New
 * next step is worded per role (§A.5).
 */
export function forActor(d: DerivedOrder, actor: Pick<Actor, "role">): DerivedOrder {
  const seesAlex = can(actor.role, "openclaw.view");
  const step = (x: string | null) => (x === NEXT_STEP.newOrder && !can(actor.role, "openclaw.send") && can(actor.role, "tracking.update") ? NEW_ORDER_STEP.logistics : x);
  if (seesAlex) {
    const nextStep = step(d.row.nextStep);
    return nextStep === d.row.nextStep ? d : { ...d, row: { ...d.row, nextStep } };
  }
  return {
    ...d,
    hasOpenOpenClawItem: false,
    row: { ...d.row, openclaw: null, withAlex: false, reason: d.plain.reason, nextStep: step(d.plain.nextStep) },
  };
}

/** Items with no answer from ALEX within this many hours expire; the order can be sent again. */
export const OPENCLAW_ITEM_EXPIRE_HOURS = 24;
/** pending/sent (never acknowledged) for longer than OPENCLAW_ITEM_EXPIRE_HOURS. */
export function isStaleOpenItem(i: { status: s.OpenClawItemStatus; createdAt: Date }, now: Date) {
  return (i.status === "pending" || i.status === "sent") && now.getTime() - i.createdAt.getTime() > OPENCLAW_ITEM_EXPIRE_HOURS * 3_600_000;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (v: string | undefined) => (v && DATE_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? v : undefined);

function chunks<T>(xs: T[], n = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}
async function inChunks<T>(ids: string[], load: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunks(ids)) out.push(...(await load(part)));
  return out;
}

/** SQL: the order still has open items or a parcel picked up but not delivered. */
export function openOrderCondition(): SQL {
  const statuses = sql.join(OPEN_STATUSES.map((x) => sql`${x}`), sql`, `);
  return sql`(exists (select 1 from obligations ob where ob.order_id = ${s.orders.id} and ob.status in (${statuses})) or exists (select 1 from parcels p where p.order_id = ${s.orders.id} and p.match_status = 'matched' and p.reference_only = false and p.handover_at is not null and p.delivered_at is null))`;
}

/** SQL: order number (with or without '#') or AWB, exact. */
export function searchCondition(q: string): SQL {
  const n = q.trim().replace(/^#/, "");
  return or(sql`regexp_replace(${s.orders.orderNumber}, '^#', '') = ${n}`, sql`exists (select 1 from parcels p where p.order_id = ${s.orders.id} and upper(p.awb) = upper(${n}))`)!;
}

const cleanTitle = (t: string) => t.replace(/\s*\((placeholder[^)]*|bundle)\)\s*$/i, "").trim();

export interface DeriveOptions {
  /**
   * false: also orders placed before the operations window. ONLY for internal housekeeping
   * that closes ALEX items from tracking (refreshOpenClawItems) — never for anything shown.
   */
  window?: boolean;
}

/**
 * Loads and derives orders matching `where` within `storeIds` (test orders excluded), placed
 * inside the operations window. Orders with neither items nor a matched parcel are left out
 * (e.g. gift cards).
 */
export async function deriveOrders(db: DB, storeIds: string[], where: SQL | undefined, now: Date, opts: DeriveOptions = {}): Promise<DerivedOrder[]> {
  return (await deriveOrdersCapped(db, storeIds, where, now, undefined, opts)).orders;
}

/** Like deriveOrders; with `cap`, loads at most `cap` orders (newest first) and says whether more matched. */
export async function deriveOrdersCapped(db: DB, storeIds: string[], where: SQL | undefined, now: Date, cap?: number, opts: DeriveOptions = {}): Promise<{ orders: DerivedOrder[]; capped: boolean }> {
  if (!storeIds.length) return { orders: [], capped: false };
  const inWindow = opts.window === false ? undefined : gte(s.orders.sourceCreatedAt, opsWindowStart(now));
  const q = db
    .select({ id: s.orders.id, storeId: s.orders.storeId, orderNumber: s.orders.orderNumber, shopifyOrderId: s.orders.shopifyOrderId, createdAt: s.orders.sourceCreatedAt, cancelledAt: s.orders.cancelledAt })
    .from(s.orders)
    .where(and(inArray(s.orders.storeId, storeIds), eq(s.orders.test, false), inWindow, where))
    .orderBy(desc(s.orders.sourceCreatedAt));
  const orders = cap != null ? await q.limit(cap + 1) : await q;
  let capped = false;
  if (cap != null && orders.length > cap) {
    log.warn("order board cap reached for closed orders", { cap });
    orders.length = cap;
    capped = true;
  }
  if (!orders.length) return { orders: [], capped };
  const ids = orders.map((o) => o.id);
  const [obs, parcels, mappings, cases, items] = await Promise.all([
    inChunks(ids, (part) =>
      db
        .select({ id: s.obligations.id, orderId: s.obligations.orderId, status: s.obligations.status, stillOwedQty: s.obligations.stillOwedQty, orderedQty: s.obligations.orderedQty, canceledQty: s.obligations.canceledQty, dueBy: s.obligations.dueBy, handedOverAt: s.obligations.handedOverAt, blockedReasons: s.obligations.blockedReasons, componentSku: s.obligations.componentSku, componentTitle: s.obligations.componentTitle, firstEligibleAt: s.obligations.firstEligibleAt, isPreorder: s.orderLines.isPreorder })
        .from(s.obligations)
        .leftJoin(s.orderLines, eq(s.orderLines.id, s.obligations.lineId))
        .where(inArray(s.obligations.orderId, part)),
    ),
    inChunks(ids, (part) =>
      db
        .select({ id: s.parcels.id, orderId: s.parcels.orderId, awb: s.parcels.awb, pieceId: s.parcels.pieceId, parentParcelId: s.parcels.parentParcelId, carrier: s.parcels.carrier, physicalState: s.parcels.physicalState, bookedAt: s.parcels.bookedAt, createdAt: s.parcels.createdAt, handoverAt: s.parcels.handoverAt, deliveredAt: s.parcels.deliveredAt, exceptionOpen: s.parcels.exceptionOpen, latestEventAt: s.parcels.latestEventAt, latestEventCode: s.parcels.latestEventCode, latestEventDescription: s.parcels.latestEventDescription })
        .from(s.parcels)
        .where(and(inArray(s.parcels.orderId, part), eq(s.parcels.matchStatus, "matched"), eq(s.parcels.referenceOnly, false))),
    ),
    db.select({ carrier: s.statusMappings.carrier, rawCode: s.statusMappings.rawCode }).from(s.statusMappings).where(eq(s.statusMappings.verified, true)),
    inChunks(ids, (part) =>
      db
        .select({ orderId: s.reviewCases.orderId, title: s.reviewCases.title, openedAt: s.reviewCases.openedAt })
        .from(s.reviewCases)
        .where(and(inArray(s.reviewCases.orderId, part), inArray(s.reviewCases.status, ["open", "in_progress"]))),
    ),
    inChunks(ids, (part) =>
      db
        .select({ i: s.openclawRequestItems, notifyStatus: s.openclawRequests.notifyStatus })
        .from(s.openclawRequestItems)
        .innerJoin(s.openclawRequests, eq(s.openclawRequests.id, s.openclawRequestItems.requestId))
        .where(inArray(s.openclawRequestItems.orderId, part))
        .orderBy(desc(s.openclawRequestItems.createdAt)),
    ),
  ]);
  const holds = await inChunks(ids, (part) =>
    db
      .select({ orderId: s.holds.orderId, obligationId: s.holds.obligationId, reasonCode: s.holds.reasonCode, reason: s.holds.reason })
      .from(s.holds)
      .where(and(eq(s.holds.active, true), or(inArray(s.holds.orderId, part), inArray(s.holds.obligationId, db.select({ id: s.obligations.id }).from(s.obligations).where(inArray(s.obligations.orderId, part)))))),
  );
  // Latest verified out-for-delivery scan per order (timeline only).
  const parcelIds = parcels.map((p) => p.id);
  // Parcels some item is linked to (packing / manifest). A parcel without any link is an AWB
  // created outside this app (e.g. by ALEX) that the items do not know about yet.
  const allocatedIds = new Set(
    parcelIds.length
      ? (
          await inChunks(parcelIds, (part) =>
            db
              .selectDistinct({ parcelId: s.allocations.parcelId })
              .from(s.allocations)
              .where(and(inArray(s.allocations.parcelId, part), eq(s.allocations.status, "active"))),
          )
        ).map((x) => x.parcelId)
      : [],
  );
  const ofd = parcelIds.length
    ? await inChunks(parcelIds, (part) =>
        db
          .select({ parcelId: s.carrierEvents.parcelId, at: sql<Date>`max(${s.carrierEvents.occurredAt})` })
          .from(s.carrierEvents)
          .where(and(inArray(s.carrierEvents.parcelId, part), eq(s.carrierEvents.mappedStatus, "out_for_delivery"), eq(s.carrierEvents.mappingVerified, true)))
          .groupBy(s.carrierEvents.parcelId),
      )
    : [];
  const verified = new Set(mappings.map((m) => `${m.carrier}|${m.rawCode}`));
  const group = <T, K>(xs: T[], key: (x: T) => K) => {
    const m = new Map<K, T[]>();
    for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
    return m;
  };
  const obsBy = group(obs, (o) => o.orderId);
  const parcelsBy = group(parcels, (p) => p.orderId);
  const casesBy = group(cases, (c) => c.orderId);
  const itemsBy = group(items, (i) => i.i.orderId);
  const obOrder = new Map(obs.map((o) => [o.id, o.orderId]));
  const holdsBy = group(holds, (h) => h.orderId ?? (h.obligationId ? obOrder.get(h.obligationId) : null) ?? "");
  const ofdBy = new Map(ofd.map((x) => [x.parcelId, new Date(x.at)]));

  const out: DerivedOrder[] = [];
  for (const o of orders) {
    const oObs = obsBy.get(o.id) ?? [];
    const all = parcelsBy.get(o.id) ?? [];
    const masters = all.filter((p) => p.pieceId === "");
    const oParcels = masters.length ? masters : all;
    if (!oObs.length && !oParcels.length) continue;
    const linked = (p: (typeof all)[number]) => allocatedIds.has(p.id) || (!!p.parentParcelId && allocatedIds.has(p.parentParcelId)) || all.some((x) => x.parentParcelId === p.id && allocatedIds.has(x.id));
    const stageParcels: StageParcel[] = oParcels.map((p) => ({ ...p, latestVerified: !!p.latestEventCode && verified.has(`${p.carrier}|${p.latestEventCode}`), allocated: linked(p) }));
    const oCases = (casesBy.get(o.id) ?? []).sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
    const oHolds = holdsBy.get(o.id) ?? [];
    const res = deriveOrderStage(
      {
        cancelledAt: o.cancelledAt,
        orderedAt: o.createdAt,
        obligations: oObs,
        parcels: stageParcels,
        openCaseTitles: oCases.map((c) => c.title),
        activeHoldReasons: oHolds.map((h) => h.reason || h.reasonCode),
      },
      now,
    );

    // Tracking cell: the parcel with the most recent activity, "+N more" for the rest.
    const activity = (p: (typeof stageParcels)[number]) => (p.latestEventAt ?? p.bookedAt ?? p.createdAt).getTime();
    const primary = [...stageParcels].sort((a, b) => activity(b) - activity(a))[0] ?? null;
    const tracking: TrackingInfo = primary
      ? {
          awb: primary.awb,
          moreAwbs: stageParcels.length - 1,
          carrier: primary.carrier,
          words: primary.latestEventAt ? PARCEL_WORDS[primary.physicalState] : "No tracking updates yet",
          carrierText: primary.latestEventDescription,
          unconfirmed: !!primary.latestEventAt && !primary.latestVerified,
          updatedAt: primary.latestEventAt,
          link: publicTrackingUrl({ carrier: primary.carrier, storeId: o.storeId, awb: primary.awb }),
        }
      : { awb: null, moreAwbs: 0, carrier: null, words: "No AWB yet", carrierText: null, unconfirmed: false, updatedAt: null, link: null };

    const live = oObs.filter((x) => x.status !== "canceled_refunded");
    const lines = live.map((x) => ({ title: cleanTitle(x.componentTitle) || x.componentSku, qty: Math.max(0, x.orderedQty - x.canceledQty) })).filter((x) => x.qty > 0);
    const shown = lines.slice(0, 2).map((x) => (x.qty > 1 ? `${x.title} ×${x.qty}` : x.title));
    const itemsText = lines.length ? `${shown.join(", ")}${lines.length > 2 ? ` +${lines.length - 2} more` : ""}` : "—";

    const ts = (xs: (Date | null)[]) => xs.filter((d): d is Date => !!d).map((d) => d.getTime());
    const awbTimes = ts(oParcels.map((p) => p.bookedAt ?? p.createdAt));
    const pickTimes = ts(oParcels.map((p) => p.handoverAt));
    const delTimes = ts(oParcels.map((p) => p.deliveredAt));
    const oItems = itemsBy.get(o.id) ?? [];
    const latest = oItems[0] ?? null;
    const hasOpen = oItems.some((x) => s.OPENCLAW_OPEN_ITEM_STATUSES.includes(x.i.status) && !isStaleOpenItem(x.i, now));
    // ALEX said it processed the order but its AWB is not in Shopify/SMSA data yet: never offer
    // it again meanwhile (duplicate AWB risk). Stage stays New: only real data moves a stage.
    const reported =
      res.stage === "new"
        ? oItems.find((x) => x.i.status === "processed" && x.i.resultSource === "openclaw" && !!x.i.resultAt && now.getTime() - x.i.resultAt.getTime() < OPENCLAW_REPORTED_HOLD_HOURS * 3_600_000)
        : undefined;
    const withAlex = res.stage === "new" && (hasOpen || !!reported);
    let reason = res.reason;
    let nextStep = res.nextStep;
    if (reported) {
      reason = reported.i.resultAwb ? `ALEX reported AWB ${reported.i.resultAwb} – waiting to see it in Shopify/SMSA` : "ALEX says it is processed – waiting to see the AWB";
      nextStep = "Nothing to do now – the order moves on when the AWB shows up in Shopify or SMSA.";
    } else if (withAlex) {
      nextStep = res.late ? "Operations Specialist: ALEX has it but it is late – check with ALEX today." : "Nothing to do now – ALEX has it. If no AWB shows up within a day, check with ALEX.";
    }
    const ofdTimes = oParcels.map((p) => ofdBy.get(p.id)).filter((d): d is Date => !!d).map((d) => d.getTime());
    const openItem = oItems.find((x) => s.OPENCLAW_OPEN_ITEM_STATUSES.includes(x.i.status) && !isStaleOpenItem(x.i, now));
    const firstAwbAt = awbTimes.length ? new Date(Math.min(...awbTimes)) : null;
    const firstPickupAt = pickTimes.length ? new Date(Math.min(...pickTimes)) : null;
    const lastDeliveredAt = delTimes.length ? new Date(Math.max(...delTimes)) : null;
    const skuQty = new Map<string, number>();
    for (const x of live) skuQty.set(x.componentSku, (skuQty.get(x.componentSku) ?? 0) + Math.max(0, x.orderedQty - x.canceledQty));

    out.push({
      row: {
        orderId: o.id,
        storeId: o.storeId,
        orderNumber: o.orderNumber,
        orderedAt: o.createdAt,
        items: itemsText,
        stage: res.stage,
        reason,
        partial: res.partial,
        partialNote: res.partialNote,
        late: res.late,
        lateText: res.lateText,
        // A New order ALEX already has is not "needs action" unless it is running late.
        needsAction: res.needsAction && !(withAlex && !res.late),
        actionDueBy: res.actionDueBy,
        ageMs: Math.max(0, now.getTime() - o.createdAt.getTime()),
        tracking,
        firstAwbAt,
        firstPickupAt,
        lastDeliveredAt,
        openclaw: latest
          ? {
              itemId: latest.i.id,
              requestId: latest.i.requestId,
              status: isStaleOpenItem(latest.i, now) ? "expired" : latest.i.status,
              notifyStatus: latest.notifyStatus,
              createdAt: latest.i.createdAt,
              acknowledgedAt: latest.i.acknowledgedAt,
              resultAt: latest.i.resultAt,
              resultAwb: latest.i.resultAwb,
              resultNote: latest.i.resultNote,
              resultSource: latest.i.resultSource,
            }
          : null,
        canSendToOpenClaw: res.stage === "new" && !withAlex,
        withAlex,
        nextStep,
        readyNote: res.readyNote,
      },
      shopifyOrderId: o.shopifyOrderId,
      pending: live.filter((x) => x.status === "ready" && x.stillOwedQty > 0).map((x) => ({ sku: x.componentSku, qty: x.stillOwedQty })),
      hasOpenOpenClawItem: hasOpen,
      outForDeliveryAt: ofdTimes.length ? new Date(Math.max(...ofdTimes)) : null,
      awbs: oParcels.map((p) => ({ awb: p.awb, at: p.bookedAt ?? p.createdAt })),
      plain: { reason: res.reason, nextStep: res.nextStep },
      kanban: {
        stage: res.stage,
        late: res.late,
        withAlex,
        orderedAt: o.createdAt,
        alexSince: withAlex ? (openItem?.i.createdAt ?? reported?.i.createdAt ?? null) : null,
        firstAwbAt,
        firstPickupAt,
        lastDeliveredAt,
        obligations: oObs.map((x) => ({ status: x.status, blockedReasons: x.blockedReasons, firstEligibleAt: x.firstEligibleAt })),
        parcels: stageParcels.map((p) => ({ physicalState: p.physicalState, handoverAt: p.handoverAt, deliveredAt: p.deliveredAt, exceptionOpen: p.exceptionOpen, bookedAt: p.bookedAt ?? p.createdAt })),
      },
      skuQty: [...skuQty].filter(([, q]) => q > 0).map(([sku, qty]) => ({ sku, qty })),
    });
  }
  return { orders: out, capped };
}

/**
 * Every open order of the operations window in these stores, derived once per request (React `cache`): the sidebar
 * badge, the home page and Needs action share one pass. Callers must not mutate the result.
 */
const openOrdersCached = cache((db: DB, storesKey: string, nowMs: number) => deriveOrders(db, storesKey ? storesKey.split(",") : [], openOrderCondition(), new Date(nowMs)));
export function openOrders(db: DB, storeIds: string[], now: Date): Promise<DerivedOrder[]> {
  return openOrdersCached(db, [...storeIds].sort().join(","), now.getTime());
}

/** One `now` per request, so the layout and the page share the cached derivation. */
export const requestNow = cache(() => new Date());

/** The home card "Not delivered yet": picked up (or with a problem) but not delivered. */
export const NOT_DELIVERED_STAGES: OrderStage[] = ["on_the_way", "out_for_delivery", "problem"];

const emptyCounts = (): StageCounts => Object.fromEntries(STAGE_ORDER.map((st) => [st, { all: 0, byStore: {} }])) as StageCounts;

/** A.4 sort: late, problem, new, rest; oldest order first within each group. */
export function needsActionSort(a: BoardRow, b: BoardRow) {
  return needsActionRank(a) - needsActionRank(b) || a.orderedAt.getTime() - b.orderedAt.getTime();
}

const FRESH_RANK: Record<string, number> = { Live: 0, Demo: 0, "Coverage incomplete": 2, Stale: 3, Error: 3, "Not connected": 4 };

/**
 * The "Live tracking from SMSA isn't confirmed yet" banner. Only live SMSA accounts count:
 * GeoHaul has no API here (its progress is Shopify's own fulfilment status). SMSA tracking is
 * confirmed either by the owner (SMSA_ENDPOINT_VERIFIED) or by observation: verified mappings
 * exist for SMSA's pickup and delivered scans and every live SMSA account has completed a
 * tracking round.
 */
async function smsaTrackingUnconfirmed(db: DB, conns: (typeof s.sourceConnections.$inferSelect)[]): Promise<boolean> {
  const smsaLive = conns.filter((c) => c.kind === "smsa" && c.mode === "live");
  if (!smsaLive.length) return false;
  const smsaFlag = process.env.SMSA_ENDPOINT_VERIFIED === "true" || process.env.SMSA_ENDPOINT_VERIFIED === "1";
  if (smsaFlag && smsaLive.every((c) => c.endpointVerified)) return false;
  if (!smsaLive.every((c) => c.lastSuccessAt)) return true;
  const verified = await db
    .select({ status: s.statusMappings.mappedStatus })
    .from(s.statusMappings)
    .where(and(eq(s.statusMappings.carrier, "smsa"), eq(s.statusMappings.verified, true), inArray(s.statusMappings.mappedStatus, ["picked_up", "delivered"])));
  const statuses = new Set(verified.map((v) => v.status));
  return !(statuses.has("picked_up") && statuses.has("delivered"));
}

export async function boardBanners(db: DB, storeIds: string[], now: Date): Promise<BoardResult["banners"]> {
  const conns = await db.select().from(s.sourceConnections);
  // A carrier connection counts for the stores its carrier account ships for (GeoHaul: KSA).
  const accountStores = new Map((await db.select({ id: s.carrierAccounts.id, storeIds: s.carrierAccounts.storeIds }).from(s.carrierAccounts)).map((a) => [a.id, a.storeIds ?? []]));
  const servesScope = (c: (typeof conns)[number]) => (accountStores.get(c.carrierAccountId ?? c.id) ?? []).some((x) => storeIds.includes(x));
  const fresh: FreshnessItem[] = (["shopify", "smsa", "geohaul"] as const).flatMap((kind) => {
    const cs = conns.filter((c) => c.kind === kind && (kind !== "shopify" || (c.storeId && storeIds.includes(c.storeId))) && (kind !== "geohaul" || servesScope(c)));
    if (!cs.length) return [];
    const labels = cs.map((c) => freshness(c, now).label);
    const worst = labels.sort((a, b) => (FRESH_RANK[b] ?? 1) - (FRESH_RANK[a] ?? 1))[0];
    const ats = cs.map((c) => c.lastSuccessAt).filter((d): d is Date => !!d);
    return [{ kind, label: worst, at: ats.length ? new Date(Math.min(...ats.map((d) => d.getTime()))) : null }];
  });
  return {
    demo: isDemoMode() || conns.some((c) => c.mode === "demo"),
    trackingUnverified: await smsaTrackingUnconfirmed(db, conns),
    staleStores: conns
      .filter((c) => c.kind === "shopify" && c.storeId && storeIds.includes(c.storeId))
      .filter((c) => {
        const f = freshness(c);
        return f.label === "Stale" || f.label === "Coverage incomplete" || c.status === "coverage_incomplete";
      })
      .map((c) => c.storeId!)
      .sort(),
    freshness: fresh,
  };
}

/** Rows matching the filters (all pages), sorted, plus the counts the board shows. */
export async function boardSelection(db: DB, actor: Actor, f: BoardFilters, now = new Date()) {
  const stores = storeScope(actor, f.store);
  const q = f.q?.trim().slice(0, 60);
  const ignoreDates = !!f.needsAction || !!q || !!f.orderIds;
  const today = localDate(now, OPS_TZ);
  const windowDate = opsWindowStartDate(now);
  let from = validDate(f.from) ?? addDays(today, -(DEFAULT_RANGE_DAYS - 1));
  let to = validDate(f.to) ?? today;
  if (from > to) [from, to] = [to, from];
  // The range never reaches before the operations window (the date inputs' `min` is only a hint).
  let clamped = false;
  if (from < windowDate) [from, clamped] = [windowDate, true];
  if (to < windowDate) [to, clamped] = [windowDate, true];
  const fromUtc = zonedToUtc(from, "00:00", OPS_TZ);
  const toUtc = zonedToUtc(addDays(to, 1), "00:00", OPS_TZ);

  // Open orders: the whole operations window, never capped. Closed (delivered / cancelled): only the date range.
  let derived: DerivedOrder[];
  let capped = false;
  if (f.orderIds || q) {
    const conds: SQL[] = [];
    if (f.orderIds) conds.push(f.orderIds.length ? inArray(s.orders.id, f.orderIds.slice(0, BOARD_CANDIDATE_CAP)) : sql`false`);
    if (q) conds.push(searchCondition(q));
    if (f.needsAction) conds.push(openOrderCondition());
    const r = await deriveOrdersCapped(db, stores, and(...conds), now, boardLimits.closedCap);
    derived = r.orders;
    capped = r.capped;
  } else if (f.needsAction) {
    derived = await openOrders(db, stores, now);
  } else {
    const [open, closed] = await Promise.all([
      openOrders(db, stores, now),
      deriveOrdersCapped(db, stores, and(gte(s.orders.sourceCreatedAt, fromUtc), lt(s.orders.sourceCreatedAt, toUtc), not(openOrderCondition())), now, boardLimits.closedCap),
    ]);
    derived = [...open, ...closed.orders];
    capped = closed.capped;
  }

  const inRange = (r: BoardRow) => ignoreDates || OPEN_STAGES.includes(r.stage) || (r.orderedAt >= fromUtc && r.orderedAt < toUtc);
  let base = derived.filter((d) => inRange(d.row)).map((d) => forActor(d, actor));
  if (f.needsAction) base = base.filter((d) => d.row.needsAction);
  // ALEX filters only for roles that may see ALEX (ignored for Logistics).
  const seesAlex = can(actor.role, "openclaw.view");
  if (f.withOpenClaw && seesAlex) base = base.filter((d) => !!d.row.openclaw);
  if (f.alexState && seesAlex) base = base.filter((d) => d.row.withAlex === (f.alexState === "with"));

  const stage = f.stage ?? "all";
  let selected = base.filter((d) => (stage === "all" ? true : stage === "open" ? OPEN_STAGES.includes(d.row.stage) : stage === "not_delivered" ? NOT_DELIVERED_STAGES.includes(d.row.stage) : d.row.stage === stage));
  if (f.lateOnly) selected = selected.filter((d) => d.row.late);
  selected.sort(f.lateOnly || f.needsAction ? (a, b) => needsActionSort(a.row, b.row) : (a, b) => b.row.orderedAt.getTime() - a.row.orderedAt.getTime());
  return { stores, base, selected, capped, range: ignoreDates ? null : { from, to, clamped }, window: { days: opsWindowDays(), startDate: windowDate } };
}

export async function orderBoard(db: DB, actor: Actor, f: BoardFilters, now = new Date()): Promise<BoardResult> {
  const pageSize = Math.max(1, Math.min(100, Math.floor(f.pageSize ?? 50)));
  const { stores, base, selected, capped, range, window } = await boardSelection(db, actor, f, now);
  const stageCounts = emptyCounts();
  const lateByStage = Object.fromEntries(STAGE_ORDER.map((st) => [st, 0])) as Record<OrderStage, number>;
  for (const { row: r } of base) {
    stageCounts[r.stage].all++;
    const by = stageCounts[r.stage].byStore;
    by[r.storeId] = (by[r.storeId] ?? 0) + 1;
    if (r.late) lateByStage[r.stage]++;
  }
  const total = selected.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, Math.floor(f.page ?? 1)), pages);
  const cfg = openclawConfig();
  const fresh = base.filter((d) => d.row.stage === "new");
  return {
    rows: selected.slice((page - 1) * pageSize, page * pageSize).map((d) => d.row),
    total,
    page,
    pageSize,
    stageCounts,
    lateCount: base.filter((d) => d.row.late).length,
    lateByStage,
    needsActionCount: base.filter((d) => d.row.needsAction).length,
    newAlex: { withAlex: fresh.filter((d) => d.row.withAlex).length, notSent: fresh.filter((d) => !d.row.withAlex).length },
    range,
    window,
    capped,
    banners: await boardBanners(db, stores, now),
    openclaw: { mode: cfg.mode, ...(cfg.reason ? { reason: cfg.reason } : {}) },
  };
}

/**
 * The three home-page action cards (docs/OPS_DASHBOARD.md §K). Every open order is in exactly
 * one card or in `waiting` (hold / pre-order), so the four add up to `openTotal`.
 */
export interface ActionCards {
  notProcessed: { n: number; late: number; withAlex: number; notSent: number };
  waitingPickup: { n: number; late: number };
  notDelivered: { n: number; late: number; problem: number };
  waiting: number;
  openTotal: number;
}
export function actionCards(b: Pick<BoardResult, "stageCounts" | "lateByStage" | "newAlex">): ActionCards {
  const c = (st: OrderStage) => b.stageCounts[st].all;
  const l = (st: OrderStage) => b.lateByStage[st];
  return {
    notProcessed: { n: c("new"), late: l("new"), withAlex: b.newAlex.withAlex, notSent: b.newAlex.notSent },
    waitingPickup: { n: c("awb_created"), late: l("awb_created") },
    notDelivered: { n: c("on_the_way") + c("out_for_delivery") + c("problem"), late: l("on_the_way") + l("out_for_delivery") + l("problem"), problem: c("problem") },
    waiting: c("waiting"),
    openTotal: OPEN_STAGES.reduce((a, st) => a + c(st), 0),
  };
}

/** Sidebar badge: equals `orderBoard({ needsAction: true }).total` for the same store. */
export async function needsActionCount(db: DB, actor: Actor, store: StoreFilter, now = new Date()): Promise<number> {
  const rows = await openOrders(db, storeScope(actor, store), now);
  return rows.filter((d) => d.row.needsAction).length;
}

export interface OrderSummary {
  row: BoardRow;
  timeline: { key: "placed" | "awb" | "pickup" | "out_for_delivery" | "delivered"; label: string; at: Date | null; done: boolean }[];
  openclawItems: OpenClawItemView[];
  /** The order's column on the operations board (src/domain/kanban.ts); null when not shown there. */
  board: KanbanPlacement | null;
}

/** Plain summary panel for one order (null when missing, a test order, out of scope or placed before the window). */
export async function orderSummary(db: DB, actor: Actor, orderId: string, now = new Date()): Promise<OrderSummary | null> {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return null;
  const [raw] = await deriveOrders(db, storeScope(actor, "all"), eq(s.orders.id, orderId), now);
  if (!raw) return null;
  const d = forActor(raw, actor);
  const r = d.row;
  const delivered = r.stage === "delivered" ? r.lastDeliveredAt : null;
  const items = !can(actor.role, "openclaw.view")
    ? []
    : await db
    .select({ i: s.openclawRequestItems, notifyStatus: s.openclawRequests.notifyStatus })
    .from(s.openclawRequestItems)
    .innerJoin(s.openclawRequests, eq(s.openclawRequests.id, s.openclawRequestItems.requestId))
    .where(eq(s.openclawRequestItems.orderId, orderId))
    .orderBy(desc(s.openclawRequestItems.createdAt));
  return {
    row: r,
    timeline: [
      { key: "placed", label: "Order placed", at: r.orderedAt, done: true },
      { key: "awb", label: "AWB created", at: r.firstAwbAt, done: !!r.firstAwbAt },
      { key: "pickup", label: "Picked up by carrier", at: r.firstPickupAt, done: !!r.firstPickupAt },
      { key: "out_for_delivery", label: "Out for delivery", at: d.outForDeliveryAt, done: !!d.outForDeliveryAt || !!delivered },
      { key: "delivered", label: "Delivered", at: delivered, done: !!delivered },
    ],
    openclawItems: items.map(({ i, notifyStatus }) => ({ itemId: i.id, requestId: i.requestId, status: isStaleOpenItem(i, now) ? "expired" : i.status, notifyStatus, createdAt: i.createdAt, acknowledgedAt: i.acknowledgedAt, resultAt: i.resultAt, resultAwb: i.resultAwb, resultNote: i.resultNote, resultSource: i.resultSource })),
    board: placeOrder(raw.kanban, now),
  };
}

/**
 * Admin / Owner only (Sources page): how many still-open orders in these stores were placed
 * before the operations window and are therefore hidden. A count only — no order data.
 */
export async function hiddenOpenOrdersCount(db: DB, storeIds: string[], now: Date): Promise<number> {
  if (!storeIds.length) return 0;
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(s.orders)
    .where(and(inArray(s.orders.storeId, storeIds), eq(s.orders.test, false), lt(s.orders.sourceCreatedAt, opsWindowStart(now)), openOrderCondition()));
  return r?.n ?? 0;
}
