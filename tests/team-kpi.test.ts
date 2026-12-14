/** Team performance (docs/OPS_DASHBOARD.md §B.4, §F): pure helpers and the demo numbers. */
import { beforeAll, describe, expect, it } from "vitest";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb } from "./helpers";
import { durationUnit, formatDuration, isPeriod, lastDays, mean, periodRange, trendDays } from "@/domain/team-kpi";
import { teamPerformance } from "@/services/team";

describe("team KPI helpers", () => {
  it("formats durations in plain words", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(NaN)).toBe("—");
    expect(formatDuration(45 * 60_000)).toBe("45 min");
    expect(formatDuration(5.2 * 3_600_000)).toBe("5.2 h");
    // Store splits in the headline's unit: "ME 9.4 days · KSA 1.7 days", not "KSA 41.8 h".
    expect(formatDuration(41.8 * 3_600_000, durationUnit(5.6 * 86_400_000))).toBe("1.7 days");
    expect(formatDuration(18.3 * 3_600_000, "h")).toBe("18.3 h");
    expect(formatDuration(2.1 * 86_400_000)).toBe("2.1 days");
    expect(formatDuration(-5)).toBe("0 min");
  });

  it("averages, null for nothing", () => {
    expect(mean([])).toBeNull();
    expect(mean([1, 2, 3])).toBe(2);
  });

  it("periods start at 00:00 GST and end now", () => {
    const today = periodRange("today", ANCHOR);
    expect(today.from.toISOString()).toBe("2026-12-08T20:00:00.000Z"); // 00:00 GST 9 Dec
    expect(today.to).toBe(ANCHOR);
    expect(today.days).toEqual(["2026-12-09"]);
    const w = periodRange("7d", ANCHOR);
    expect(w.days).toEqual(lastDays(7, ANCHOR));
    expect(w.days[0]).toBe("2026-12-03");
    expect(periodRange("30d", ANCHOR).days.length).toBe(30);
    expect(trendDays("7d", ANCHOR).length).toBe(7);
    expect(trendDays("today", ANCHOR).length).toBe(14);
    expect(trendDays("30d", ANCHOR).at(-1)).toBe("2026-12-09");
    expect(isPeriod("14d")).toBe(true);
    expect(isPeriod("90d")).toBe(false);
  });
});

describe("team performance on the demo", () => {
  let db: DB;
  beforeAll(async () => {
    db = await demoDb();
  });

  it("last 14 days has received, processed, shipped and delivered orders in both stores", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const t = await teamPerformance(db, lead, { store: "all", period: "14d" }, ANCHOR);
    for (const k of ["received", "processed", "shipped", "delivered"] as const) {
      expect(t[k].byStore.me, `ME ${k}`).toBeGreaterThan(0);
      expect(t[k].byStore.ksa, `KSA ${k}`).toBeGreaterThan(0);
      expect(Object.keys(t[k].byStore).sort()).toEqual(["ksa", "me"]);
      expect(t[k].all).toBe(t[k].byStore.me + t[k].byStore.ksa);
    }
    expect(t.timeToProcess.n).toBeGreaterThan(0);
    expect(t.timeToProcess.avgMs).toBeGreaterThan(0);
    expect(t.timeToPickup.n).toBeGreaterThan(0);
    expect(t.deliveryTime.n).toBeGreaterThan(0);
    expect(t.pendingNow.all).toBeGreaterThan(0);
    expect(t.lateNow.all).toBeGreaterThan(0);
    expect(t.problemsNow.all).toBeGreaterThan(0);
  });

  it("the 14-day trend adds up to the 14-day totals", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const t = await teamPerformance(db, lead, { store: "all", period: "14d" }, ANCHOR);
    expect(t.trend.length).toBe(14);
    for (const k of ["received", "processed", "shipped", "delivered"] as const) expect(t.trend.reduce((a, d) => a + d[k], 0), k).toBe(t[k].all);
  });

  it("store filter narrows the numbers", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const all = await teamPerformance(db, lead, { store: "all", period: "14d" }, ANCHOR);
    const ksa = await teamPerformance(db, lead, { store: "ksa", period: "14d" }, ANCHOR);
    expect(ksa.received.all).toBe(all.received.byStore.ksa);
    expect(ksa.received.byStore.me ?? 0).toBe(0);
  });

  it("the people table names the packers, Priya and ALEX (OpenClaw)", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const t = await teamPerformance(db, lead, { store: "all", period: "14d" }, ANCHOR);
    const names = (t.people ?? []).map((p) => p.name);
    for (const n of ["Omar (Warehouse DXB)", "Faisal (Warehouse RUH)", "Priya (Logistics)", "ALEX (OpenClaw)"]) expect(names).toContain(n);
    const by = (n: string) => t.people!.find((p) => p.name === n)!;
    expect(by("Omar (Warehouse DXB)").awbsRecorded).toBeGreaterThan(0);
    expect(by("Faisal (Warehouse RUH)").awbsRecorded).toBeGreaterThan(0);
    expect(by("Priya (Logistics)").awbsRecorded).toBeGreaterThan(0);
    expect(by("ALEX (OpenClaw)").processedByOpenClaw).toBeGreaterThan(0);
    expect(by("Maya (Operations Specialist)").sentToOpenClaw).toBeGreaterThan(0);
    for (const p of t.people!) expect(Object.keys(p).sort()).toEqual(["awbsRecorded", "followUps", "holdsPlaced", "lastActiveAt", "name", "problemsFixed", "processedByOpenClaw", "role", "sentToOpenClaw", "userId"]);
  });

  it("only managers see the per-person table", async () => {
    for (const email of ["warehouse.me@demo.local", "dispatch@demo.local", "cs@demo.local"]) {
      const a = await actorFor(db, email);
      const t = await teamPerformance(db, a, { store: "all", period: "14d" }, ANCHOR);
      expect(t.people, email).toBeNull();
      expect(t.received.all).toBeGreaterThan(0);
    }
    const maya = await actorFor(db, "ops@demo.local");
    expect((await teamPerformance(db, maya, { store: "all", period: "7d" }, ANCHOR)).people).not.toBeNull();
  });

  it("a one-store user only gets that store", async () => {
    const omar = await actorFor(db, "warehouse.me@demo.local");
    const t = await teamPerformance(db, omar, { store: "all", period: "14d" }, ANCHOR);
    expect(t.received.byStore.ksa ?? 0).toBe(0);
    expect(t.received.byStore.me).toBeGreaterThan(0);
  });
});
