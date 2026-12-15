/**
 * The 3D funnel (docs/PIVOT.md "3D funnel"): the game score and levels, the ring sizes, the
 * particle counts and board links (pure, src/domain/funnel.ts), and the /funnel page against
 * the demo data (same numbers as funnelSummary, no customer data, flat funnel for no-script).
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb } from "./helpers";
import {
  barWidthPct,
  boardHref,
  cardsToLevel,
  DEFAULT_SHAPE,
  exceptionTray,
  FLOW_STAGES,
  flowParticleCount,
  FUNNEL_LEVELS,
  funnelGame,
  funnelLevel,
  funnelScore,
  funnelSegments,
  radiusAtY,
  seeded,
  segmentWeight,
  stageSentence,
  stuckParticleCount,
  stuckPenalty,
  stuckToneOf,
  type FunnelStageInput,
} from "@/domain/funnel";
import { KANBAN_META, KANBAN_STAGES, type KanbanStage } from "@/domain/kanban";

const h = vi.hoisted(() => ({ user: null as null | { id: string; email: string; name: string; role: string; storeIds: string[] } }));
vi.mock("@/auth/session", async (orig) => ({ ...(await orig<typeof import("@/auth/session")>()), getCurrentUser: async () => h.user, requireUser: async () => h.user }));
vi.mock("@/auth/actor", async (orig) => ({
  ...(await orig<typeof import("@/auth/actor")>()),
  requireActor: async () => {
    if (!h.user) throw new Error("not signed in");
    return { user: h.user, actor: { id: h.user.id, name: h.user.name, role: h.user.role, storeIds: h.user.storeIds } };
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() }), headers: async () => new Headers() }));
vi.mock("@/services/board", async (orig) => {
  const { ANCHOR: at } = await import("./helpers");
  return { ...(await orig<typeof import("@/services/board")>()), requestNow: () => at };
});

import FunnelPage from "@/app/(app)/funnel/page";
import { funnelSummary } from "@/services/kanban";

const stage = (st: KanbanStage, total: number, stuck = 0, oldestStuckHours: number | null = null): FunnelStageInput => ({
  stage: st,
  label: KANBAN_META[st].label,
  tone: KANBAN_META[st].tone,
  total,
  stuck,
  oldestStuckHours,
});
const all = (over: Partial<Record<KanbanStage, [number, number?]>> = {}) => KANBAN_STAGES.map((st) => stage(st, over[st]?.[0] ?? 0, over[st]?.[1] ?? 0));

describe("funnel score", () => {
  it("starts at 100 and clear with nothing stuck", () => {
    const g = funnelGame(all({ new: [5], delivered: [40] }));
    expect(g).toMatchObject({ score: 100, penalty: 0, stuck: 0, clear: true, next: null, cardsToNext: null });
    expect(g.level).toMatchObject({ n: 5, name: "Clear funnel" });
  });

  it("weights stuck cards by stage: exception 3, team stages 2, carrier stages 1, pre-order half", () => {
    const st = all({ exception: [2, 2], ready: [10, 3], picked_up: [4, 1], preorder_hold: [5, 5], delivered: [50] });
    expect(stuckPenalty(st)).toBe(2 * 3 + 3 * 2 + 1 * 1 + 5 * 0.5);
    expect(funnelScore(st)).toBe(Math.floor(100 - 15.5));
  });

  it("is clamped to 0..100 and ignores bad counts", () => {
    expect(funnelScore(all({ exception: [80, 80] }))).toBe(0);
    expect(funnelScore([{ stage: "ready", stuck: -4 }, { stage: "new", stuck: Number.NaN }])).toBe(100);
    expect(funnelScore([{ stage: "ready", stuck: 2.9 }])).toBe(96);
  });

  it("levels: level 5 needs zero stuck, even when the score rounds to 100", () => {
    expect(funnelLevel(100, 0).n).toBe(5);
    expect(funnelLevel(100, 1).n).toBe(4);
    // A single pre-order hold costs half a point: the score floors to 99, not level 5.
    const g = funnelGame(all({ preorder_hold: [1, 1] }));
    expect(g.score).toBe(99);
    expect(g.level.n).toBe(4);
    expect(g.waitingOnStock).toBe(1);
    expect(g.clear).toBe(false);
    expect(g.cardsToNext).toBe(1);
    expect(funnelLevel(90, 3).name).toBe("Smooth flow");
    expect(funnelLevel(89, 3).name).toBe("Light traffic");
    expect(funnelLevel(70, 3).n).toBe(3);
    expect(funnelLevel(40, 3).n).toBe(2);
    expect(funnelLevel(39, 3).n).toBe(1);
    expect(funnelLevel(0, 99).name).toBe("Jammed");
    expect(FUNNEL_LEVELS.map((l) => l.n)).toEqual([5, 4, 3, 2, 1]);
  });

  it("cards to the next level: costliest stuck cards first", () => {
    // 6 exceptions (18) + 10 ready (20) = 38 → score 62, level 2. Level 3 needs 70: clear 3 exceptions (9).
    const st = all({ exception: [6, 6], ready: [10, 10] });
    const g = funnelGame(st);
    expect(g.score).toBe(62);
    expect(g.level.n).toBe(2);
    expect(g.next?.n).toBe(3);
    expect(g.cardsToNext).toBe(3);
    expect(cardsToLevel(st, FUNNEL_LEVELS[0])).toBe(16);
    // Clearing every card reaches 100 even from 0.
    expect(cardsToLevel(all({ exception: [50, 50] }), FUNNEL_LEVELS[1])).toBe(50 - Math.floor(10 / 3));
  });
});

describe("funnel sizing", () => {
  it("eight flow rings, top to bottom, Exception apart", () => {
    const segs = funnelSegments(all({ new: [10], ready: [40], delivered: [400], exception: [3, 3] }));
    expect(segs.map((s) => s.stage)).toEqual(FLOW_STAGES);
    expect(FLOW_STAGES).not.toContain("exception");
    for (let i = 1; i < segs.length; i++) expect(segs[i].y).toBeLessThan(segs[i - 1].y);
  });

  it("heights add up to the funnel height and grow with volume (square root, with a floor)", () => {
    const segs = funnelSegments(all({ new: [0], ready: [25], delivered: [100] }));
    const total = segs.reduce((a, s) => a + s.height, 0) + DEFAULT_SHAPE.gap * (segs.length - 1);
    expect(total).toBeCloseTo(DEFAULT_SHAPE.height, 6);
    const by = Object.fromEntries(segs.map((s) => [s.stage, s]));
    expect(by.delivered.height).toBeGreaterThan(by.ready.height);
    expect(by.ready.height).toBeGreaterThan(by.new.height);
    expect(by.new.height).toBeGreaterThan(0);
    // sqrt: a quarter of the volume gets more than a quarter of the variable height.
    expect(segmentWeight(25, 100, 0)).toBeCloseTo(0.5);
    expect(segmentWeight(0, 100)).toBeCloseTo(DEFAULT_SHAPE.minShare);
    expect(segmentWeight(100, 100)).toBe(1);
    expect(by.delivered.share).toBe(1);
    expect(by.ready.share).toBe(0.25);
  });

  it("radii follow one taper: wide at the top, narrow at the bottom, rings join", () => {
    const segs = funnelSegments(all({ new: [3], ready: [9], in_transit: [2], delivered: [30] }));
    expect(segs[0].topRadius).toBeCloseTo(DEFAULT_SHAPE.topRadius);
    expect(segs[segs.length - 1].bottomRadius).toBeCloseTo(DEFAULT_SHAPE.bottomRadius);
    for (const s of segs) {
      expect(s.bottomRadius).toBeLessThan(s.topRadius);
      expect(radiusAtY(s.y + s.height / 2)).toBeCloseTo(s.topRadius);
      expect(radiusAtY(s.y - s.height / 2)).toBeCloseTo(s.bottomRadius);
    }
    expect(radiusAtY(99)).toBeCloseTo(DEFAULT_SHAPE.topRadius, 9);
    expect(radiusAtY(-99)).toBeCloseTo(DEFAULT_SHAPE.bottomRadius, 9);
  });

  it("an empty funnel still has equal rings", () => {
    const segs = funnelSegments(all());
    const hs = new Set(segs.map((s) => s.height.toFixed(6)));
    expect(hs.size).toBe(1);
    expect(segs.every((s) => s.share === 0)).toBe(true);
  });

  it("exception tray and flat bars", () => {
    expect(exceptionTray(0, 100).radius).toBeCloseTo(0.35);
    expect(exceptionTray(100, 100).radius).toBeCloseTo(0.8);
    expect(exceptionTray(500, 100).radius).toBeCloseTo(0.8);
    expect(exceptionTray(5, 0).radius).toBeCloseTo(0.8);
    expect(barWidthPct(0, 100)).toBe(0);
    expect(barWidthPct(1, 1000)).toBe(4);
    expect(barWidthPct(50, 100)).toBe(50);
    expect(barWidthPct(100, 100)).toBe(100);
    expect(barWidthPct(3, 0)).toBe(0);
  });

  it("particles: one sphere per stuck card up to a cap; flow grows with healthy cards", () => {
    expect(stuckParticleCount(0)).toBe(0);
    expect(stuckParticleCount(7)).toBe(7);
    expect(stuckParticleCount(500)).toBe(24);
    expect(stuckParticleCount(500, 10)).toBe(10);
    expect(flowParticleCount(all())).toBe(0);
    // All stuck: nothing healthy flows.
    expect(flowParticleCount(all({ exception: [9, 9], ready: [3, 3] }))).toBe(0);
    expect(flowParticleCount(all({ ready: [1] }))).toBe(6);
    expect(flowParticleCount(all({ ready: [100, 0] }))).toBe(50);
    expect(flowParticleCount(all({ delivered: [100_000] }))).toBe(140);
    const a = seeded(3);
    const b = seeded(3);
    const xs = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(xs);
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
  });
});

describe("funnel text and links", () => {
  it("board links use ?stage= and ?stuck=1 (only when something is stuck)", () => {
    expect(boardHref("ready", 3)).toBe("/?stage=ready&stuck=1");
    expect(boardHref("delivered", 0)).toBe("/?stage=delivered");
    expect(boardHref("preorder_hold", 1)).toBe("/?stage=preorder_hold&stuck=1");
  });

  it("pre-order hold is amber, everything else red; sentences carry every number", () => {
    expect(stuckToneOf("preorder_hold")).toBe("amber");
    expect(stuckToneOf("exception")).toBe("red");
    expect(stageSentence(stage("ready", 12, 3, 30))).toBe("Ready to process: 12 cards, 3 stuck, oldest stuck 30 h.");
    expect(stageSentence(stage("in_transit", 1, 1, 130))).toBe("In transit: 1 card, 1 stuck, oldest stuck 5 days.");
    expect(stageSentence(stage("new", 4))).toBe("New: 4 cards, none stuck.");
    expect(stageSentence(stage("delivered", 90))).toBe("Delivered: 90 cards.");
  });
});

describe("/funnel page", () => {
  let db: DB;
  beforeAll(async () => {
    db = await demoDb();
    // The page reads the app's database.
    const client = await import("@/db/client");
    vi.spyOn(client, "getDb").mockReturnValue(db);
  });

  it("shows the same numbers as funnelSummary, the game panel and the flat funnel; no customer data", async () => {
    const maya = await actorFor(db, "ops@demo.local");
    h.user = { id: maya.id!, email: "ops@demo.local", name: maya.name, role: maya.role, storeIds: maya.storeIds };
    const sum = await funnelSummary(db, maya, { now: ANCHOR });
    const html = renderToStaticMarkup((await FunnelPage()) as never);

    expect(html).toContain("Stuck in the funnel");
    expect(html).toContain("Goal: <span class=\"font-semibold\">0 stuck</span>");
    const game = funnelGame(sum.stages);
    expect(html).toContain(`Level ${game.level.n} · ${game.level.name}`);
    expect(html).toContain(`>${sum.totals.stuck}</div>`);
    expect(html).toContain(`last ${sum.window.days} days`);
    // Flat funnel (rendered before scripts run): every stage, its sentence and its board link.
    for (const s of sum.stages) {
      expect(html).toContain(stageSentence(s).replace(/&/g, "&amp;"));
      expect(html).toContain(`href="${boardHref(s.stage, s.stuck).replace(/&/g, "&amp;")}"`);
    }
    // Stuck chips only for stages with stuck cards.
    const stuckStages = sum.stages.filter((s) => s.stuck > 0);
    expect(stuckStages.length).toBeGreaterThan(0);
    for (const s of stuckStages) expect(html).toContain(`${s.stuck} stuck</span>`);
    // No order numbers, phones or names reach the page.
    expect(html).not.toMatch(/#\d{3,}\b/);
    expect(html).not.toMatch(/\+9\d{6,}/);
    expect(html).not.toContain("three");
  });

  it("Logistics (no ALEX access) sees the funnel too", async () => {
    const priya = await actorFor(db, "dispatch@demo.local");
    h.user = { id: priya.id!, email: "dispatch@demo.local", name: priya.name, role: priya.role, storeIds: priya.storeIds };
    const html = renderToStaticMarkup((await FunnelPage()) as never);
    expect(html).toContain("Stuck in the funnel");
    expect(html).not.toContain("Not permitted");
  });
});
