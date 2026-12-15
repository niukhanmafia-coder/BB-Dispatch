/**
 * The 3D funnel's pure parts (docs/PIVOT.md "3D funnel"): the game score, the segment sizes of
 * the funnel, how many stuck / flowing particles to draw, and the board link of a stage.
 * No DB, no DOM, no three.js: the funnel page and its client components use these, and
 * tests/funnel.test.ts covers them.
 *
 * Shape: the eight flow stages (New → Delivered) are stacked top to bottom as rings of a
 * funnel that narrows by position. Each ring's HEIGHT reflects its volume (square-root scaled,
 * with a minimum, so a small stage stays visible next to a big Delivered ring). Exception is
 * not part of the flow: it is drawn as a separate tray beside the funnel.
 */
import { KANBAN_STAGES, type KanbanStage, type KanbanTone } from "./kanban";

/** What the funnel needs per stage (a subset of FunnelStage from src/services/kanban.ts). */
export interface FunnelStageInput {
  stage: KanbanStage;
  label: string;
  tone: KanbanTone;
  total: number;
  stuck: number;
  oldestStuckHours: number | null;
}

/** The flow stages, top (wide) to bottom (narrow). */
export const FLOW_STAGES: KanbanStage[] = KANBAN_STAGES.filter((s) => s !== "exception");

// --------------------------------------------------------------------------- score

/**
 * Points a stuck card costs, by stage. Stages the team moves itself cost the most; carrier
 * stages less; pre-order hold least (it clears when stock arrives); Exception most (a person
 * must fix it). Delivered is never stuck.
 */
export const STUCK_POINTS: Record<KanbanStage, number> = {
  exception: 3,
  new: 2,
  ready: 2,
  sent_to_alex: 2,
  awb_created: 2,
  picked_up: 1,
  in_transit: 1,
  preorder_hold: 0.5,
  delivered: 0,
};

export interface FunnelLevel {
  /** 1 (jammed) to 5 (clear). */
  n: number;
  name: string;
  /** Lowest score of this level. */
  min: number;
}

/** Highest first. Level 5 also needs zero stuck cards (see funnelLevel). */
export const FUNNEL_LEVELS: FunnelLevel[] = [
  { n: 5, name: "Clear funnel", min: 100 },
  { n: 4, name: "Smooth flow", min: 90 },
  { n: 3, name: "Light traffic", min: 70 },
  { n: 2, name: "Slowing down", min: 40 },
  { n: 1, name: "Jammed", min: 0 },
];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const count = (v: number) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** Points lost to stuck cards (never negative). */
export function stuckPenalty(stages: Pick<FunnelStageInput, "stage" | "stuck">[]): number {
  return stages.reduce((a, s) => a + count(s.stuck) * (STUCK_POINTS[s.stage] ?? 0), 0);
}

/** 100 minus the stuck penalty, rounded down to a whole number, clamped to 0..100. */
export function funnelScore(stages: Pick<FunnelStageInput, "stage" | "stuck">[]): number {
  return clamp(Math.floor(100 - stuckPenalty(stages)), 0, 100);
}

/** Level for a score. Level 5 ("Clear funnel") only with nothing stuck at all. */
export function funnelLevel(score: number, stuck: number): FunnelLevel {
  const lvl = FUNNEL_LEVELS.find((l) => score >= l.min) ?? FUNNEL_LEVELS[FUNNEL_LEVELS.length - 1];
  if (lvl.n === 5 && count(stuck) > 0) return FUNNEL_LEVELS[1];
  return lvl;
}

export interface FunnelGame {
  score: number;
  penalty: number;
  stuck: number;
  /** Stuck cards in Pre-order hold (amber: waiting on stock). */
  waitingOnStock: number;
  level: FunnelLevel;
  /** Zero stuck: the goal. */
  clear: boolean;
  /** The next level up, or null at level 5. */
  next: FunnelLevel | null;
  /** Fewest stuck cards to clear (costliest first) to reach `next`; null at level 5. */
  cardsToNext: number | null;
}

/**
 * Fewest stuck cards that must be cleared, costliest first, to reach `target` (score and, for
 * level 5, zero stuck). Stages listed with their stuck counts.
 */
export function cardsToLevel(stages: Pick<FunnelStageInput, "stage" | "stuck">[], target: FunnelLevel): number {
  const cards = stages.flatMap((s) => Array.from({ length: count(s.stuck) }, () => STUCK_POINTS[s.stage] ?? 0)).sort((a, b) => b - a);
  if (target.n === 5) return cards.length;
  let penalty = cards.reduce((a, p) => a + p, 0);
  let n = 0;
  while (Math.floor(100 - penalty) < target.min && n < cards.length) penalty -= cards[n++];
  return n;
}

/** Score, level and the "next level" hint for the funnel's game panel. */
export function funnelGame(stages: Pick<FunnelStageInput, "stage" | "stuck">[]): FunnelGame {
  const stuck = stages.reduce((a, s) => a + count(s.stuck), 0);
  const score = funnelScore(stages);
  const level = funnelLevel(score, stuck);
  const next = FUNNEL_LEVELS.find((l) => l.n === level.n + 1) ?? null;
  return {
    score,
    penalty: stuckPenalty(stages),
    stuck,
    waitingOnStock: count(stages.find((s) => s.stage === "preorder_hold")?.stuck ?? 0),
    level,
    clear: stuck === 0,
    next,
    cardsToNext: next ? cardsToLevel(stages, next) : null,
  };
}

// --------------------------------------------------------------------------- sizing

export interface FunnelShape {
  /** Total height of the stacked flow rings (world units). */
  height: number;
  /** Radius at the top of New and at the bottom of Delivered. */
  topRadius: number;
  bottomRadius: number;
  /** Gap between rings. */
  gap: number;
  /** Share of the height every ring gets regardless of volume (0..1 of an equal share). */
  minShare: number;
}

export const DEFAULT_SHAPE: FunnelShape = { height: 4.4, topRadius: 2.2, bottomRadius: 0.45, gap: 0.08, minShare: 0.35 };

export interface FunnelSegment {
  stage: KanbanStage;
  /** Vertical centre (top of the funnel is height / 2, bottom is -height / 2). */
  y: number;
  height: number;
  topRadius: number;
  bottomRadius: number;
  /** total / largest stage total (0..1), linear. */
  share: number;
}

/** Relative weight of a ring's height: a fixed minimum plus the square-rooted volume share. */
export function segmentWeight(total: number, maxTotal: number, minShare = DEFAULT_SHAPE.minShare): number {
  const v = maxTotal > 0 ? Math.sqrt(count(total) / maxTotal) : 0;
  return minShare + (1 - minShare) * v;
}

/**
 * Rings of the flow stages, top to bottom. Heights follow segmentWeight and add up to
 * shape.height (minus the gaps); radii follow one straight taper from topRadius to
 * bottomRadius, so the rings join into one funnel.
 */
export function funnelSegments(stages: Pick<FunnelStageInput, "stage" | "total">[], shape: FunnelShape = DEFAULT_SHAPE): FunnelSegment[] {
  const flow = FLOW_STAGES.map((stage) => ({ stage, total: count(stages.find((s) => s.stage === stage)?.total ?? 0) }));
  const max = Math.max(0, ...flow.map((f) => f.total));
  const weights = flow.map((f) => segmentWeight(f.total, max, shape.minShare));
  const sum = weights.reduce((a, w) => a + w, 0);
  const usable = shape.height - shape.gap * (flow.length - 1);
  const radiusAt = (fromTop: number) => shape.topRadius - (shape.topRadius - shape.bottomRadius) * clamp(fromTop / shape.height, 0, 1);
  let top = 0;
  return flow.map((f, i) => {
    const h = (weights[i] / sum) * usable;
    const seg: FunnelSegment = {
      stage: f.stage,
      y: shape.height / 2 - top - h / 2,
      height: h,
      topRadius: radiusAt(top),
      bottomRadius: radiusAt(top + h),
      share: max > 0 ? f.total / max : 0,
    };
    top += h + shape.gap;
    return seg;
  });
}

/** Funnel radius at height y (for particles flowing down the inside). */
export function radiusAtY(y: number, shape: FunnelShape = DEFAULT_SHAPE): number {
  const fromTop = shape.height / 2 - y;
  return shape.topRadius - (shape.topRadius - shape.bottomRadius) * clamp(fromTop / shape.height, 0, 1);
}

/** Exception tray beside the funnel: radius grows with its volume (square root), within bounds. */
export function exceptionTray(total: number, maxTotal: number): { radius: number; height: number } {
  const denom = Math.max(maxTotal, count(total));
  const v = denom > 0 ? Math.sqrt(count(total) / denom) : 0;
  return { radius: 0.35 + 0.45 * v, height: 0.28 };
}

/** Width (percent) of a stage's bar in the flat funnel: linear share, at least 4% when not empty. */
export function barWidthPct(total: number, maxTotal: number): number {
  const t = count(total);
  if (t === 0 || maxTotal <= 0) return 0;
  return clamp(Math.round((t / maxTotal) * 1000) / 10, 4, 100);
}

// --------------------------------------------------------------------------- particles

/** Stuck spheres drawn in a ring: one per stuck card up to `cap` (the label carries the real number). */
export function stuckParticleCount(stuck: number, cap = 24): number {
  return Math.min(count(stuck), cap);
}

/** Healthy cards flowing down the funnel: grows with the square root of non-stuck cards, capped. */
export function flowParticleCount(stages: Pick<FunnelStageInput, "stage" | "total" | "stuck">[], cap = 140): number {
  const moving = stages.filter((s) => s.stage !== "exception").reduce((a, s) => a + Math.max(0, count(s.total) - count(s.stuck)), 0);
  if (moving === 0) return 0;
  return Math.min(cap, Math.max(6, Math.round(Math.sqrt(moving) * 5)));
}

/** Small deterministic random generator (same layout on every render). */
export function seeded(seed: number): () => number {
  let a = (seed >>> 0) + 0x6d2b79f5;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --------------------------------------------------------------------------- text and links

/** Stuck colour of a stage: amber for pre-order hold (waiting on stock), red elsewhere. */
export function stuckToneOf(stage: KanbanStage): "red" | "amber" {
  return stage === "preorder_hold" ? "amber" : "red";
}

/** Colour of each column tone in the funnel (3D materials and flat bars). */
export const TONE_HEX: Record<KanbanTone, string> = {
  neutral: "#a1a1aa",
  amber: "#f59e0b",
  blue: "#3451d1",
  violet: "#7c6cf0",
  teal: "#14897d",
  green: "#10b981",
  red: "#dc2626",
};
export const STUCK_HEX = { red: "#ef4444", amber: "#f59e0b" } as const;

/** Board link for a stage: its column, filtered to stuck cards when there are any. */
export function boardHref(stage: KanbanStage, stuck: number): string {
  const q = new URLSearchParams({ stage });
  if (count(stuck) > 0) q.set("stuck", "1");
  return `/?${q.toString()}`;
}

/** "30 h" under two days, else "3 days" (same wording as the board). */
export function ageWords(h: number | null): string | null {
  if (h == null) return null;
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} days`;
}

/** One plain sentence per stage, for labels and screen readers. */
export function stageSentence(s: FunnelStageInput): string {
  const cards = `${s.total} ${s.total === 1 ? "card" : "cards"}`;
  if (s.stage === "delivered") return `${s.label}: ${cards}.`;
  if (!s.stuck) return `${s.label}: ${cards}, none stuck.`;
  const oldest = ageWords(s.oldestStuckHours);
  return `${s.label}: ${cards}, ${s.stuck} stuck${oldest ? `, oldest stuck ${oldest}` : ""}.`;
}
