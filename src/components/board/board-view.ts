/**
 * Pure view logic for the operations board at "/" (docs/PIVOT.md "Kanban stages"): reading the
 * filter parameters, filtering the loaded board (stuck only, search by order number / task code
 * / AWB), the per-column slice that is rendered, and the score strip numbers.
 *
 * No DB and no React: the page loads the whole board once with loadKanban (every card of the
 * operations window), and this module decides what is shown. Cards move by data only.
 */
import { localDate } from "@/domain/time";
import { hoursWords, KANBAN_STAGES, type KanbanStage } from "@/domain/kanban";
import type { KanbanBoard, KanbanCard, KanbanColumn } from "@/services/kanban";
import { stageHelpFor, stageLabelFor, stuckReasonFor } from "./stage-style";

/** Cards rendered per column before the "Show more" fold, and the most rendered at all. */
export const COLUMN_FIRST = 30;
export const COLUMN_MAX = 120;
/** Delivered needs no work: only the newest few are rendered (search finds the rest). */
export const DELIVERED_MAX = 30;
/** Search text is cut to this length. */
export const SEARCH_MAX = 60;

export interface BoardParams {
  /** "all" or a store id the user has. */
  store: string;
  stuckOnly: boolean;
  /** Cleaned search text ("" = none). */
  q: string;
  /** One column only (the funnel links here with ?stage=), or null for every column. */
  stage: KanbanStage | null;
}

type Sp = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** Cleans free search text: no control characters, single spaces, at most SEARCH_MAX characters. */
export function cleanSearch(v: unknown): string {
  return String(v ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, SEARCH_MAX);
}

/**
 * Board filters from the URL. `fallbackStore` is the store switcher value; a store the user
 * does not have reads as "all" (every query also intersects with the user's stores). `stage`
 * must be one of KANBAN_STAGES (anything else is ignored).
 */
export function readBoardParams(sp: Sp, allowedStores: readonly string[], fallbackStore = "all"): BoardParams {
  const raw = one(sp.store).trim().toLowerCase() || fallbackStore;
  const store = raw !== "all" && allowedStores.includes(raw) ? raw : "all";
  const stuck = one(sp.stuck);
  const rawStage = one(sp.stage).trim().toLowerCase();
  const stage = (KANBAN_STAGES as string[]).includes(rawStage) ? (rawStage as KanbanStage) : null;
  return { store, stuckOnly: stuck === "1" || stuck === "on" || stuck === "true", q: cleanSearch(one(sp.q)), stage };
}

/** Letters and digits only, upper case: "#1001" → "1001", "t-12" → "T12", "gh 9191" → "GH9191". */
export const searchKey = (v: string | null | undefined) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Order number, task code or AWB contains the search (letters and digits compared, case ignored). */
export function cardMatches(card: KanbanCard, q: string): boolean {
  const k = searchKey(q);
  if (!k) return true;
  const keys = card.type === "order" ? [card.orderNumber, card.awb] : [card.code, card.awb];
  return keys.some((x) => !!x && searchKey(x).includes(k));
}

export interface BoardColumnView extends Omit<KanbanColumn, "cards" | "more"> {
  /** Cards matching the filters (all of them, in the column's order). */
  shown: KanbanCard[];
  /** Matching cards in this column (equals `total` without filters). */
  matching: number;
  /** Matching stuck cards. */
  matchingStuck: number;
  /** Matching cards not rendered because of COLUMN_MAX. */
  hidden: number;
}

export interface BoardView {
  columns: BoardColumnView[];
  filtered: boolean;
  /** Matching cards over all columns. */
  matching: number;
}

/** Applies the column ("stage"), "stuck only" and the search to a board loaded with every card. */
export function filterBoard(board: KanbanBoard, p: Pick<BoardParams, "stuckOnly" | "q"> & { stage?: KanbanStage | null }, maxPerColumn = COLUMN_MAX): BoardView {
  const cardFilter = p.stuckOnly || !!searchKey(p.q);
  const filtered = cardFilter || !!p.stage;
  let matching = 0;
  const shownColumns = p.stage ? board.columns.filter((c) => c.stage === p.stage) : board.columns;
  const columns = shownColumns.map(({ cards, more: _more, ...col }) => {
    const max = col.stage === "delivered" ? Math.min(maxPerColumn, DELIVERED_MAX) : maxPerColumn;
    const hit = cardFilter ? cards.filter((c) => (!p.stuckOnly || c.stuck) && cardMatches(c, p.q)) : cards;
    // Without card filters the column's own totals count every card, also any the loader did not return (`more`).
    const count = cardFilter ? hit.length : col.total;
    const stuck = cardFilter ? hit.filter((c) => c.stuck).length : col.stuck;
    matching += count;
    return { ...col, shown: hit.slice(0, max), matching: count, matchingStuck: stuck, hidden: Math.max(0, count - Math.min(hit.length, max)) };
  });
  return { columns, filtered, matching };
}

export interface ScoreStrip {
  stuck: number;
  cards: number;
  oldestStuckHours: number | null;
  oldestStuckStage: KanbanStage | null;
  oldestStuckLabel: string | null;
  /** Cards that reached Delivered today (Dubai calendar day). */
  deliveredToday: number;
}

/** The numbers on top of the board: stuck now, oldest stuck and delivered today (whole board, filters ignored). */
export function scoreStrip(board: KanbanBoard, now: Date): ScoreStrip {
  let oldest: KanbanColumn | null = null;
  for (const c of board.columns) if (c.oldestStuckHours != null && (oldest?.oldestStuckHours == null || c.oldestStuckHours > oldest.oldestStuckHours)) oldest = c;
  const today = localDate(now);
  const delivered = board.columns.find((c) => c.stage === "delivered");
  return {
    stuck: board.totals.stuck,
    cards: board.totals.cards,
    oldestStuckHours: oldest?.oldestStuckHours ?? null,
    oldestStuckStage: oldest?.stage ?? null,
    oldestStuckLabel: oldest?.label ?? null,
    deliveredToday: delivered ? delivered.cards.filter((c) => localDate(c.since) === today).length : 0,
  };
}

/**
 * The board as a person without ALEX access (Logistics) sees it: column labels, help and the
 * cards' stuck reasons do not name ALEX. Unchanged for everyone else.
 */
export function boardForRole(board: KanbanBoard, alex: boolean): KanbanBoard {
  if (alex) return board;
  return {
    ...board,
    columns: board.columns.map((c) => ({
      ...c,
      label: stageLabelFor(c.stage, c.label, false),
      help: stageHelpFor(c.stage, c.help, false),
      cards: c.cards.map((card) => (card.stuckReason ? { ...card, stuckReason: stuckReasonFor(card.stuckReason, false) } : card)),
    })),
  };
}

/** "5 h", "3 days" (re-exported so components share the wording). */
export { hoursWords };

/** Store flag text on cards: the store's country ("UAE", "KSA"), else the store code. */
export function storeFlag(storeId: string): string {
  return storeId === "me" ? "UAE" : storeId === "ksa" ? "KSA" : storeId.toUpperCase();
}

/** Board URL with the given filters (only non-default values). */
export function boardHref(p: Partial<BoardParams>): string {
  const q = new URLSearchParams();
  if (p.store && p.store !== "all") q.set("store", p.store);
  if (p.stuckOnly) q.set("stuck", "1");
  if (p.q) q.set("q", p.q);
  if (p.stage) q.set("stage", p.stage);
  const s = q.toString();
  return s ? `/?${s}` : "/";
}
