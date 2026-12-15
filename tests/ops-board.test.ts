/**
 * Orders board against the full demo (docs/OPS_DASHBOARD.md §F): every stage in both
 * stores, counts equal rows, store scope, search, paging and no customer data in rows.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, order } from "./helpers";
import { actionCards, boardLimits, needsActionCount, orderBoard, orderSummary, type BoardFilters, type BoardRow } from "@/services/board";
import { OPEN_STAGES, WORKING_STAGES, type OrderStage } from "@/domain/order-stage";
import type { StoreFilter } from "@/services/queries";

let db: DB;
beforeAll(async () => {
  db = await demoDb();
});
const ALL_DATES = { from: "2026-01-01", to: "2026-12-31" };

async function allRows(actorEmail: string, f: BoardFilters): Promise<BoardRow[]> {
  const a = await actorFor(db, actorEmail);
  const first = await orderBoard(db, a, { ...f, pageSize: 100, page: 1 }, ANCHOR);
  const rows = [...first.rows];
  for (let p = 2; p <= Math.ceil(first.total / 100); p++) rows.push(...(await orderBoard(db, a, { ...f, pageSize: 100, page: p }, ANCHOR)).rows);
  return rows;
}

describe("orders board", () => {
  it("shows every working stage in each store (ME and KSA)", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const b = await orderBoard(db, lead, ALL_DATES, ANCHOR);
    for (const st of WORKING_STAGES) {
      expect(b.stageCounts[st].byStore.me, `ME ${st}`).toBeGreaterThan(0);
      expect(b.stageCounts[st].byStore.ksa, `KSA ${st}`).toBeGreaterThan(0);
      // Only the two demo stores exist, and they add up to the total.
      expect(Object.keys(b.stageCounts[st].byStore).sort()).toEqual(["ksa", "me"]);
      expect(b.stageCounts[st].all).toBe(b.stageCounts[st].byStore.me + b.stageCounts[st].byStore.ksa);
    }
    expect(b.stageCounts.cancelled.all).toBeGreaterThan(0);
  });

  it("puts the demo scenarios in the expected stages", async () => {
    const rows = await allRows("lead@demo.local", ALL_DATES);
    const st = (store: string, n: string) => rows.find((r) => r.storeId === store && r.orderNumber === n)?.stage;
    expect(st("me", "#1023")).toBe("out_for_delivery");
    expect(st("ksa", "#1013")).toBe("out_for_delivery");
    expect(st("me", "#1024")).toBe("on_the_way");
    expect(st("ksa", "#1014")).toBe("on_the_way");
    expect(st("me", "#1025")).toBe("problem");
    expect(st("ksa", "#1015")).toBe("delivered");
    expect(st("me", "#1026")).toBe("new");
    expect(st("ksa", "#1016")).toBe("new");
    expect(st("ksa", "#1018")).toBe("awb_created");
    expect(st("me", "#1015")).toBe("cancelled");
    expect(rows.find((r) => r.storeId === "ksa" && r.orderNumber === "#1017")).toMatchObject({ stage: "new", late: true, needsAction: true });
    expect(rows.some((r) => r.orderNumber === "#1099")).toBe(false); // Shopify test order
  });

  it("tile counts equal the rows behind each tile, for every stage, store and range tested", async () => {
    const combos: { store: StoreFilter; from?: string; to?: string }[] = [{ store: "all" }, { store: "me" }, { store: "ksa" }, { store: "all", ...ALL_DATES }, { store: "ksa", from: "2026-12-01", to: "2026-12-09" }];
    for (const c of combos) {
      const lead = await actorFor(db, "lead@demo.local");
      const b = await orderBoard(db, lead, c, ANCHOR);
      let sum = 0;
      for (const st of [...WORKING_STAGES, "cancelled"] as OrderStage[]) {
        const t = await orderBoard(db, lead, { ...c, stage: st }, ANCHOR);
        expect(t.total, `${JSON.stringify(c)} ${st}`).toBe(b.stageCounts[st].all);
        expect(t.stageCounts).toEqual(b.stageCounts); // same filters minus stage
        sum += t.total;
      }
      expect(sum).toBe(b.total);
      const open = await orderBoard(db, lead, { ...c, stage: "open" }, ANCHOR);
      expect(open.total).toBe(OPEN_STAGES.reduce((a, st) => a + b.stageCounts[st].all, 0));
      const late = await orderBoard(db, lead, { ...c, lateOnly: true }, ANCHOR);
      expect(late.total).toBe(b.lateCount);
    }
  });

  it("needs-action count equals the needs-action list, sorted late first then oldest first", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    for (const store of ["all", "me", "ksa"] as const) {
      const list = await orderBoard(db, lead, { store, needsAction: true, pageSize: 100 }, ANCHOR);
      expect(await needsActionCount(db, lead, store, ANCHOR)).toBe(list.total);
      expect(list.range).toBeNull();
      expect(list.rows.every((r) => r.needsAction)).toBe(true);
      const rank = (r: BoardRow) => (r.late ? 0 : r.stage === "problem" ? 1 : r.stage === "new" ? 2 : 3);
      for (let i = 1; i < list.rows.length; i++) {
        const a = list.rows[i - 1];
        const b = list.rows[i];
        expect(rank(a) < rank(b) || (rank(a) === rank(b) && a.orderedAt <= b.orderedAt)).toBe(true);
      }
    }
  });

  it("store scope: a KSA-only user never sees ME orders", async () => {
    const noura = await actorFor(db, "cs.ksa@demo.local");
    const rows = await allRows("cs.ksa@demo.local", ALL_DATES);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.storeId === "ksa")).toBe(true);
    const meOnly = await orderBoard(db, noura, { ...ALL_DATES, store: "me" }, ANCHOR);
    expect(meOnly.total).toBe(0);
    const lead = await actorFor(db, "lead@demo.local");
    expect(await needsActionCount(db, noura, "all", ANCHOR)).toBe(await needsActionCount(db, lead, "ksa", ANCHOR));
    const me = await order(db, "me", "#1026");
    expect(await orderSummary(db, noura, me.id, ANCHOR)).toBeNull();
  });

  it("finds an order by number (with or without #) and by AWB, across dates", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    for (const q of ["#1023", "1023"]) {
      const r = await orderBoard(db, lead, { q, store: "me" }, ANCHOR);
      expect(r.rows.map((x) => x.orderNumber)).toEqual(["#1023"]);
    }
    const byAwb = await orderBoard(db, lead, { q: "3102013000" }, ANCHOR);
    expect(byAwb.rows.map((x) => `${x.storeId} ${x.orderNumber}`)).toEqual(["ksa #1013"]);
    const both = await orderBoard(db, lead, { q: "1001" }, ANCHOR);
    expect(both.rows.map((x) => x.storeId).sort()).toEqual(["ksa", "me"]); // same number, never merged
  });

  it("pages 50 at a time with correct totals", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const p1 = await orderBoard(db, lead, ALL_DATES, ANCHOR);
    expect(p1.pageSize).toBe(50);
    expect(p1.total).toBeGreaterThan(50);
    expect(p1.rows.length).toBe(50);
    const p2 = await orderBoard(db, lead, { ...ALL_DATES, page: 2 }, ANCHOR);
    expect(p2.rows.length).toBe(Math.min(50, p1.total - 50));
    expect(new Set([...p1.rows, ...p2.rows].map((r) => r.orderId)).size).toBe(p1.rows.length + p2.rows.length);
    for (let i = 1; i < p1.rows.length; i++) expect(p1.rows[i - 1].orderedAt >= p1.rows[i].orderedAt).toBe(true); // newest first
  });

  it("open orders are counted from the whole 60-day window; the date range only limits delivered and cancelled", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const b = await orderBoard(db, lead, {}, ANCHOR);
    expect(b.range).toEqual({ from: "2026-11-10", to: "2026-12-09", clamped: false });
    expect(b.window).toEqual({ days: 60, startDate: "2026-10-11" });
    const fromUtc = new Date("2026-11-09T20:00:00Z"); // 10 Nov 00:00 GST
    const open = await orderBoard(db, lead, { stage: "open", pageSize: 100 }, ANCHOR);
    const openRows = await allRows("lead@demo.local", { stage: "open" });
    expect(openRows.some((r) => r.orderedAt < fromUtc)).toBe(true); // washer cohort orders from ~60 days ago are included
    // Same open counts as the all-dates board and as Needs action's own derivation.
    const wide = await orderBoard(db, lead, ALL_DATES, ANCHOR);
    for (const st of OPEN_STAGES) expect(b.stageCounts[st]).toEqual(wide.stageCounts[st]);
    expect(open.total).toBe(OPEN_STAGES.reduce((a, st) => a + wide.stageCounts[st].all, 0));
    const needs = await orderBoard(db, lead, { needsAction: true, pageSize: 100 }, ANCHOR);
    expect(needs.stageCounts.problem.all).toBe(b.stageCounts.problem.all);
    // Closed orders outside the range are not shown.
    const closedRows = await allRows("lead@demo.local", { stage: "delivered" });
    expect(closedRows.every((r) => r.orderedAt >= fromUtc)).toBe(true);
  });

  it("the three home cards plus 'waiting' add up to every open order", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    for (const store of ["all", "me", "ksa"] as const) {
      const b = await orderBoard(db, lead, { store }, ANCHOR);
      const c = actionCards(b);
      const open = await orderBoard(db, lead, { store, stage: "open" }, ANCHOR);
      expect(c.notProcessed.n + c.waitingPickup.n + c.notDelivered.n + c.waiting).toBe(open.total);
      expect(c.openTotal).toBe(open.total);
      expect(c.notProcessed.withAlex + c.notProcessed.notSent).toBe(c.notProcessed.n);
      const nd = await orderBoard(db, lead, { store, stage: "not_delivered" }, ANCHOR);
      expect(nd.total).toBe(c.notDelivered.n);
      expect(c.notProcessed.late + c.waitingPickup.late + c.notDelivered.late + b.lateByStage.waiting).toBe(b.lateCount);
    }
  });

  it("never caps open orders; a capped closed list is flagged, not silent", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const before = await orderBoard(db, lead, ALL_DATES, ANCHOR);
    const naBefore = await needsActionCount(db, lead, "all", ANCHOR);
    const saved = boardLimits.closedCap;
    boardLimits.closedCap = 2;
    try {
      const b = await orderBoard(db, lead, ALL_DATES, ANCHOR);
      expect(b.capped).toBe(true);
      for (const st of OPEN_STAGES) expect(b.stageCounts[st]).toEqual(before.stageCounts[st]);
      expect(b.stageCounts.delivered.all + b.stageCounts.cancelled.all).toBeLessThan(before.stageCounts.delivered.all + before.stageCounts.cancelled.all);
      expect(await needsActionCount(db, lead, "all", ANCHOR)).toBe(naBefore);
      expect((await orderBoard(db, lead, { needsAction: true }, ANCHOR)).total).toBe(naBefore);
    } finally {
      boardLimits.closedCap = saved;
    }
    expect(before.capped).toBe(false);
  });

  it("tracking says plainly when there is no AWB, and quotes unconfirmed carrier words unchanged", async () => {
    const rows = await allRows("lead@demo.local", ALL_DATES);
    expect(rows.find((r) => r.storeId === "me" && r.orderNumber === "#1026")!.tracking).toMatchObject({ awb: null, words: "No AWB yet" });
    const gh = rows.find((r) => r.storeId === "ksa" && r.orderNumber === "#1008")!; // GH-COLLECT-REQ is an unverified code
    expect(gh.tracking.awb).toBe("GH7002");
    expect(gh.tracking.unconfirmed).toBe(true);
    expect(gh.tracking.carrierText).toBe("Collection requested");
    const ofd = rows.find((r) => r.storeId === "me" && r.orderNumber === "#1023")!;
    expect(ofd.tracking).toMatchObject({ awb: "2901023000", words: "Out for delivery", unconfirmed: false });
  });

  it("shows the demo banner, the stale KSA feed and the ALEX connection mode", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const b = await orderBoard(db, lead, {}, ANCHOR);
    expect(b.banners.demo).toBe(true);
    expect(b.banners.staleStores).toContain("ksa");
    expect(["not_configured", "demo"]).toContain(b.openclaw.mode);
  });

  it("board rows carry no customer data (allow-listed keys only)", async () => {
    const rows = await allRows("lead@demo.local", ALL_DATES);
    const allowed = ["orderId", "storeId", "orderNumber", "orderedAt", "items", "stage", "reason", "partial", "partialNote", "late", "lateText", "needsAction", "actionDueBy", "ageMs", "tracking", "firstAwbAt", "firstPickupAt", "lastDeliveredAt", "openclaw", "canSendToOpenClaw", "withAlex", "nextStep", "readyNote"];
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual([...allowed].sort());
      expect(Object.keys(r.tracking).sort()).toEqual(["awb", "carrier", "carrierText", "link", "moreAwbs", "unconfirmed", "updatedAt", "words"]);
    }
    // KSA parcels carry a GeoHaul tracking link for people; ME SMSA parcels do not (no SMSA URL configured).
    const gh = rows.find((r) => r.storeId === "ksa" && r.orderNumber === "#1008")!;
    expect(gh.tracking.link).toEqual({ url: "https://app.geohaulexpress.com/public/track?awb=GH7002", label: "Track on GeoHaul", carrier: "GeoHaul" });
    expect(rows.find((r) => r.storeId === "me" && r.orderNumber === "#1023")!.tracking.link).toBeNull();
    // Problems and late orders say what to do next.
    for (const r of rows.filter((x) => x.stage === "problem")) expect(r.nextStep, `${r.storeId} ${r.orderNumber}`).toMatch(/^[A-Z][A-Za-z /]+: /);
    const json = JSON.stringify(rows);
    expect(json).not.toMatch(/Synthetic address|\+000000000|Dubai|Riyadh|Muscat|Jeddah|12345678|1199\.00|599\.00/);
  });

  it("order summary has a plain timeline", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const o = await order(db, "ksa", "#1015");
    const sum = (await orderSummary(db, lead, o.id, ANCHOR))!;
    expect(sum.row.stage).toBe("delivered");
    expect(sum.timeline.map((t) => t.key)).toEqual(["placed", "awb", "pickup", "out_for_delivery", "delivered"]);
    expect(sum.timeline.filter((t) => t.key !== "out_for_delivery").every((t) => t.done && t.at)).toBe(true);
    const n = await order(db, "me", "#1026");
    const fresh = (await orderSummary(db, lead, n.id, ANCHOR))!;
    expect(fresh.timeline.filter((t) => t.done).map((t) => t.key)).toEqual(["placed"]);
    expect(fresh.row.canSendToOpenClaw).toBe(true);
    const ofd = (await orderSummary(db, lead, (await order(db, "me", "#1023")).id, ANCHOR))!;
    expect(ofd.timeline.find((t) => t.key === "out_for_delivery")?.done).toBe(true);
  });
});
