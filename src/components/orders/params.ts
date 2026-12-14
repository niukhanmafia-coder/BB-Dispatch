/** URL state of the Orders board (everything lives in the query string, so links and reloads keep it). */
import type { BoardFilters } from "@/services/board";
import { OPEN_STAGES, STAGE_ORDER, type OrderStage } from "@/domain/order-stage";

export interface BoardParams {
  stage?: string;
  q?: string;
  from?: string;
  to?: string;
  late?: string;
  alex?: string;
  page?: string;
  store?: string;
}

export const BOARD_KEYS: (keyof BoardParams)[] = ["stage", "q", "from", "to", "late", "alex", "page", "store"];

export function readParams(sp: Record<string, string | string[] | undefined>): BoardParams {
  const out: BoardParams = {};
  for (const k of BOARD_KEYS) {
    const v = sp[k];
    const s = Array.isArray(v) ? v[0] : v;
    if (s) out[k] = s.slice(0, 60);
  }
  return out;
}

export function stageParam(v: string | undefined): OrderStage | "all" | "open" | "not_delivered" {
  if (v === "open" || v === "all" || v === "not_delivered") return v;
  return STAGE_ORDER.includes(v as OrderStage) ? (v as OrderStage) : "all";
}

/** Link to `base` with the current params, some replaced (undefined removes). Page resets unless given. */
export function boardHref(base: string, p: BoardParams, over: Partial<BoardParams> = {}): string {
  const merged: BoardParams = { ...p, page: undefined, ...over };
  const u = new URLSearchParams();
  for (const k of BOARD_KEYS) {
    const v = merged[k];
    if (v && !(k === "stage" && v === "all") && !(k === "page" && v === "1")) u.set(k, v);
  }
  const qs = u.toString();
  return qs ? `${base}?${qs}` : base;
}

export function toFilters(p: BoardParams, store: BoardFilters["store"], extra: Partial<BoardFilters> = {}): BoardFilters {
  return {
    store,
    stage: stageParam(p.stage),
    q: p.q || undefined,
    from: p.from || undefined,
    to: p.to || undefined,
    lateOnly: p.late === "1",
    withOpenClaw: p.alex === "1",
    alexState: p.alex === "with" ? "with" : p.alex === "none" ? "none" : undefined,
    page: Math.max(1, Number.parseInt(p.page ?? "1", 10) || 1),
    pageSize: 50,
    ...extra,
  };
}

export const isOpenStage = (s: OrderStage) => OPEN_STAGES.includes(s);
