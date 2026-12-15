/**
 * Operations board (kanban) and the 3D funnel's numbers (docs/PIVOT.md).
 *
 * ORDER cards reuse the board read path (src/services/board.ts): open orders of the operations
 * window (never capped) plus closed orders of the window (capped like the board), each placed
 * in a column by src/domain/kanban.ts placeOrder. TASK cards come from ops_tasks (roles with
 * openclaw.view only); a task whose AWB is tracked moves with its parcel.
 *
 * Cards carry no customer data: order number, store, product titles / SKUs and counts only.
 * Task recipients are never read here.
 */
import { and, count, eq, gte, inArray, not, notInArray } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { can } from "@/auth/rbac";
import { KANBAN_META, KANBAN_STAGES, placeOrder, placeTask, taskCode, type KanbanPlacement, type KanbanStage, type KanbanTone, type StuckTone } from "@/domain/kanban";
import { opsWindowDays, opsWindowStart, opsWindowStartDate } from "@/domain/window";
import { requireCan, type Actor } from "./actor";
import { boardLimits, deriveOrdersCapped, forActor, openOrderCondition, openOrders } from "./board";
import { storeScope, type StoreFilter } from "./queries";

/** Cards returned per column by default (totals always count every card). */
export const KANBAN_CARD_LIMIT = 100;
const SKU_SHOWN = 5;

interface CardBase {
  id: string;
  storeId: string;
  stage: KanbanStage;
  /** When the card entered its column (best known). */
  since: Date;
  ageHours: number;
  stuck: boolean;
  stuckReason: string | null;
  stuckTone: StuckTone | null;
  awb: string | null;
}

export interface KanbanOrderCard extends CardBase {
  type: "order";
  orderNumber: string;
  orderedAt: Date;
  /** Product titles, e.g. "Sterilizer Dryer ×2, One Step Food Maker +1 more". */
  items: string;
  /** Units still part of the order (not cancelled), all components. */
  itemCount: number;
  /** Up to 5 component SKUs × units. */
  skus: { sku: string; qty: number }[];
  /** Late per the dispatch SLA. */
  late: boolean;
  /** Plain stage reason for this role (no ALEX wording for roles without openclaw.view). */
  reason: string;
}

export interface KanbanTaskCard extends CardBase {
  type: "task";
  /** "T-12" */
  code: string;
  kind: s.OpsTaskKind;
  title: string;
  lines: s.OpsTaskLine[];
  documentCount: number;
  createdAt: Date;
  notifyStatus: s.OpenClawNotifyStatus | null;
  /** Reported by ALEX: DATA, render as plain text. */
  resultNote: string | null;
}

export type KanbanCard = KanbanOrderCard | KanbanTaskCard;

export interface KanbanColumn {
  stage: KanbanStage;
  label: string;
  help: string;
  tone: KanbanTone;
  /** Every card in this column (orders + tasks). */
  total: number;
  orders: number;
  tasks: number;
  stuck: number;
  /** Oldest stuck card's hours in this column (null when none is stuck). */
  oldestStuckHours: number | null;
  /** Stuck first (oldest first), then the rest oldest first; Delivered newest first. At most `cardLimit`. */
  cards: KanbanCard[];
  /** Cards not returned because of `cardLimit`. */
  more: number;
}

export interface KanbanBoard {
  columns: KanbanColumn[];
  totals: { cards: number; stuck: number };
  /** The operations window the board covers. */
  window: { days: number; startDate: string };
  /** True when more closed orders matched than the board loads. */
  capped: boolean;
  /** False for roles without openclaw.view: task cards are not loaded. */
  tasksVisible: boolean;
}

export interface KanbanOptions {
  store?: StoreFilter;
  now?: Date;
  cardLimit?: number;
}

const placed = (p: KanbanPlacement) => ({ stage: p.stage, since: p.since, ageHours: p.ageHours, stuck: p.stuck, stuckReason: p.stuckReason, stuckTone: p.stuckTone });

async function orderCards(db: DB, actor: Actor, stores: string[], now: Date): Promise<{ cards: KanbanOrderCard[]; capped: boolean }> {
  const [open, closed] = await Promise.all([openOrders(db, stores, now), deriveOrdersCapped(db, stores, not(openOrderCondition()), now, boardLimits.closedCap)]);
  const cards: KanbanOrderCard[] = [];
  for (const d of [...open, ...closed.orders]) {
    const p = placeOrder(d.kanban, now);
    if (!p) continue;
    const r = forActor(d, actor).row;
    cards.push({
      type: "order",
      id: r.orderId,
      storeId: r.storeId,
      ...placed(p),
      awb: r.tracking.awb,
      orderNumber: r.orderNumber,
      orderedAt: r.orderedAt,
      items: r.items,
      itemCount: d.skuQty.reduce((a, x) => a + x.qty, 0),
      skus: d.skuQty.slice(0, SKU_SHOWN),
      late: r.late,
      reason: r.reason,
    });
  }
  return { cards, capped: closed.capped };
}

async function taskCards(db: DB, stores: string[], now: Date): Promise<KanbanTaskCard[]> {
  const rows = await db
    .select({ t: s.opsTasks, parcel: { physicalState: s.parcels.physicalState, handoverAt: s.parcels.handoverAt, deliveredAt: s.parcels.deliveredAt, exceptionOpen: s.parcels.exceptionOpen } })
    .from(s.opsTasks)
    .leftJoin(s.parcels, eq(s.parcels.id, s.opsTasks.parcelId))
    .where(and(inArray(s.opsTasks.storeId, stores), notInArray(s.opsTasks.stage, ["done", "cancelled"]), gte(s.opsTasks.createdAt, opsWindowStart(now))));
  if (!rows.length) return [];
  const docs = await db
    .select({ ownerId: s.documents.ownerId, n: count() })
    .from(s.documents)
    .where(and(eq(s.documents.ownerType, "task"), inArray(s.documents.ownerId, rows.map((r) => r.t.id))))
    .groupBy(s.documents.ownerId);
  const docCount = new Map(docs.map((d) => [d.ownerId, Number(d.n)]));
  const cards: KanbanTaskCard[] = [];
  for (const { t, parcel } of rows) {
    const p = placeTask({ stage: t.stage, stageChangedAt: t.stageChangedAt, parcel: t.parcelId && parcel?.physicalState ? { physicalState: parcel.physicalState as s.CanonicalStatus, handoverAt: parcel.handoverAt, deliveredAt: parcel.deliveredAt, exceptionOpen: !!parcel.exceptionOpen } : null }, now);
    if (!p) continue;
    cards.push({
      type: "task",
      id: t.id,
      storeId: t.storeId,
      ...placed(p),
      awb: t.awb,
      code: taskCode(t.seq),
      kind: t.kind,
      title: t.title,
      lines: t.lines,
      documentCount: docCount.get(t.id) ?? 0,
      createdAt: t.createdAt,
      notifyStatus: t.notifyStatus,
      resultNote: t.resultNote,
    });
  }
  return cards;
}

/** Every card of the board, unsorted, plus whether closed orders were capped. */
async function allCards(db: DB, actor: Actor, opts: KanbanOptions) {
  requireCan(actor, "queue.view");
  const now = opts.now ?? new Date();
  const stores = storeScope(actor, opts.store);
  const tasksVisible = can(actor.role, "openclaw.view");
  const [orders, tasks] = await Promise.all([orderCards(db, actor, stores, now), tasksVisible ? taskCards(db, stores, now) : Promise.resolve([])]);
  return { cards: [...orders.cards, ...tasks] as KanbanCard[], capped: orders.capped, tasksVisible, now };
}

function sortCards(stage: KanbanStage, cards: KanbanCard[]) {
  if (stage === "delivered") return cards.sort((a, b) => b.since.getTime() - a.since.getTime());
  return cards.sort((a, b) => Number(b.stuck) - Number(a.stuck) || a.since.getTime() - b.since.getTime());
}

function summarise(stage: KanbanStage, cards: KanbanCard[]) {
  const stuck = cards.filter((c) => c.stuck);
  return {
    stage,
    label: KANBAN_META[stage].label,
    help: KANBAN_META[stage].help,
    tone: KANBAN_META[stage].tone,
    total: cards.length,
    orders: cards.filter((c) => c.type === "order").length,
    tasks: cards.filter((c) => c.type === "task").length,
    stuck: stuck.length,
    oldestStuckHours: stuck.length ? Math.max(...stuck.map((c) => c.ageHours)) : null,
  };
}

/**
 * The operations board for `actor` (queue.view): one column per KanbanStage in display order,
 * with per-column totals and stuck counts over the whole operations window.
 */
export async function loadKanban(db: DB, actor: Actor, opts: KanbanOptions = {}): Promise<KanbanBoard> {
  const { cards, capped, tasksVisible, now } = await allCards(db, actor, opts);
  const limit = Math.max(0, Math.floor(opts.cardLimit ?? KANBAN_CARD_LIMIT));
  const columns: KanbanColumn[] = KANBAN_STAGES.map((stage) => {
    const mine = sortCards(stage, cards.filter((c) => c.stage === stage));
    return { ...summarise(stage, mine), cards: mine.slice(0, limit), more: Math.max(0, mine.length - limit) };
  });
  return {
    columns,
    totals: { cards: cards.length, stuck: cards.filter((c) => c.stuck).length },
    window: { days: opsWindowDays(), startDate: opsWindowStartDate(now) },
    capped,
    tasksVisible,
  };
}

export interface FunnelStage {
  stage: KanbanStage;
  label: string;
  tone: KanbanTone;
  total: number;
  orders: number;
  tasks: number;
  stuck: number;
  oldestStuckHours: number | null;
}

export interface FunnelSummary {
  stages: FunnelStage[];
  totals: { cards: number; stuck: number; oldestStuckHours: number | null };
  window: { days: number; startDate: string };
  capped: boolean;
}

/** Per-stage counts, stuck counts and the oldest stuck age for the 3D funnel (same rules as the board). */
export async function funnelSummary(db: DB, actor: Actor, opts: Omit<KanbanOptions, "cardLimit"> = {}): Promise<FunnelSummary> {
  const { cards, capped, now } = await allCards(db, actor, opts);
  const stages = KANBAN_STAGES.map((stage) => {
    const { help: _help, ...rest } = summarise(stage, cards.filter((c) => c.stage === stage));
    return rest;
  });
  const stuck = cards.filter((c) => c.stuck);
  return {
    stages,
    totals: { cards: cards.length, stuck: stuck.length, oldestStuckHours: stuck.length ? Math.max(...stuck.map((c) => c.ageHours)) : null },
    window: { days: opsWindowDays(), startDate: opsWindowStartDate(now) },
    capped,
  };
}
