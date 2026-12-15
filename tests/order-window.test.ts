/**
 * The operations window, tested at its widest setting (OPS_WINDOW_DAYS=90; the default is 60,
 * see the first describe): an order placed 91 days ago is invisible to operations (board,
 * counts, queue, search, exports, ALEX tools, agent API) and refused by actions; one placed
 * 89 days ago is still tracked. Old orders are never deleted.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, order, schema as s } from "./helpers";
import { needsActionCount, orderBoard, type BoardRow } from "@/services/board";
import { countOrdersBeforeWindow, findOrders, orderDetail, preorderRows, queueCount, queueLines, reviewCaseRows, sourcesDetail } from "@/services/queries";
import { ordersCsv } from "@/exports/documents";
import * as T from "@/agent/tools";
import { handle } from "@/agent/api";
import { placeHold } from "@/services/actions";
import { previewTrackingUpdate } from "@/services/tracking";
import { inOpsWindow, opsWindowDays, opsWindowStart, opsWindowStartDate, tooOldMessage } from "@/domain/window";

const DAY = 86_400_000;
const OLD = new Date(+ANCHOR - 91 * DAY);
const RECENT = new Date(+ANCHOR - 89 * DAY);

let db: DB;
let oldId: string; // ME #1026 (open, new) moved to 91 days ago
let recentId: string; // KSA #1016 (open, new) moved to 89 days ago
let oldAwbOrderId: string; // ME #1023 (out for delivery, has an AWB) moved to 91 days ago
let oldAwb: string;

// These tests check the window machinery at its widest setting (90 days); the default is 60.
const WIDE = "90";
beforeAll(async () => {
  process.env.OPS_WINDOW_DAYS = WIDE;
  db = await demoDb();
  // Agent API and a few defaults read the clock: pin it to the demo anchor.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ANCHOR);
  oldId = (await order(db, "me", "#1026")).id;
  recentId = (await order(db, "ksa", "#1016")).id;
  oldAwbOrderId = (await order(db, "me", "#1023")).id;
  await db.update(s.orders).set({ sourceCreatedAt: OLD }).where(eq(s.orders.id, oldId));
  await db.update(s.orders).set({ sourceCreatedAt: OLD }).where(eq(s.orders.id, oldAwbOrderId));
  await db.update(s.orders).set({ sourceCreatedAt: RECENT }).where(eq(s.orders.id, recentId));
  const [p] = await db.select().from(s.parcels).where(and(eq(s.parcels.orderId, oldAwbOrderId), eq(s.parcels.pieceId, "")));
  oldAwb = p.awb;
});
afterAll(() => {
  vi.useRealTimers();
  delete process.env.OPS_WINDOW_DAYS;
});

const ALL = { from: "2026-01-01", to: "2026-12-31" };

async function boardRows(email: string): Promise<BoardRow[]> {
  const a = await actorFor(db, email);
  const first = await orderBoard(db, a, { ...ALL, pageSize: 100 }, ANCHOR);
  const rows = [...first.rows];
  for (let p = 2; p <= Math.ceil(first.total / 100); p++) rows.push(...(await orderBoard(db, a, { ...ALL, pageSize: 100, page: p }, ANCHOR)).rows);
  return rows;
}

describe("operations window helper", () => {
  afterEach(() => {
    process.env.OPS_WINDOW_DAYS = WIDE;
  });

  it("is today and the 89 days before it: starts at 00:00 UAE time, 89 days before today", () => {
    expect(opsWindowStartDate(ANCHOR)).toBe("2026-09-11");
    expect(opsWindowStart(ANCHOR).toISOString()).toBe("2026-09-10T20:00:00.000Z");
    expect(+OLD).toBeLessThan(+opsWindowStart(ANCHOR));
    expect(+RECENT).toBeGreaterThan(+opsWindowStart(ANCHOR));
  });

  it("never keeps an order older than 90 days, at any time of the UAE day; always keeps one under 89 days", () => {
    const MIN = 60_000;
    // Every 30 minutes across a whole UAE day (and its edges).
    const day0 = Date.parse("2026-12-08T20:00:00Z"); // 00:00 UAE on 9 Dec
    for (let t = day0; t <= day0 + DAY; t += 30 * MIN) {
      for (const now of [new Date(t), new Date(t + MIN - 1), new Date(t - 1)]) {
        expect(inOpsWindow(new Date(+now - 90 * DAY - MIN), now)).toBe(false); // 90 days + 1 minute
        expect(inOpsWindow(new Date(+now - 90 * DAY), now)).toBe(false); // exactly 90 days
        expect(inOpsWindow(new Date(+now - 89 * DAY), now)).toBe(true);
        expect(inOpsWindow(new Date(+now - 89 * DAY + MIN), now)).toBe(true);
        // The start is fixed for the UAE day and is never more than 90 days back.
        expect(+now - +opsWindowStart(now)).toBeLessThan(90 * DAY);
        expect(+now - +opsWindowStart(now)).toBeGreaterThanOrEqual(89 * DAY);
      }
    }
    // 23:30 UAE on 14 Dec: an order placed 00:30 UAE on 15 Sep (90 days 23 hours ago) is out;
    // one placed 00:30 UAE on 16 Sep (89 days 23 hours ago) is in.
    const late = new Date("2026-12-14T19:30:00Z");
    expect(inOpsWindow(new Date("2026-09-14T20:30:00Z"), late)).toBe(false);
    expect(inOpsWindow(new Date("2026-09-15T20:30:00Z"), late)).toBe(true);
    // Exactly 00:00 UAE on the first day is in; one minute before is out.
    expect(inOpsWindow(opsWindowStart(late), late)).toBe(true);
    expect(inOpsWindow(new Date(+opsWindowStart(late) - MIN), late)).toBe(false);
  });

  it("reads OPS_WINDOW_DAYS, clamped to 30..90 (never wider than 90 days); 60 days when unset", () => {
    expect(opsWindowDays()).toBe(90);
    delete process.env.OPS_WINDOW_DAYS;
    // The owner's rule for the board, funnel and POD (docs/PIVOT.md): the last 60 days.
    expect(opsWindowDays()).toBe(60);
    expect(opsWindowStartDate(ANCHOR)).toBe("2026-10-11");
    expect(inOpsWindow(new Date(+ANCHOR - 61 * DAY), ANCHOR)).toBe(false);
    expect(inOpsWindow(new Date(+ANCHOR - 59 * DAY), ANCHOR)).toBe(true);
    process.env.OPS_WINDOW_DAYS = "60";
    expect(opsWindowDays()).toBe(60);
    // The owner's rule: never show orders older than 90 days, whatever the setting says.
    process.env.OPS_WINDOW_DAYS = "120";
    expect(opsWindowDays()).toBe(90);
    process.env.OPS_WINDOW_DAYS = "5";
    expect(opsWindowDays()).toBe(30);
    process.env.OPS_WINDOW_DAYS = "9999";
    expect(opsWindowDays()).toBe(90);
    process.env.OPS_WINDOW_DAYS = "abc";
    expect(opsWindowDays()).toBe(60);
  });
});

describe("a 91-day-old order is out, an 89-day-old one is in", () => {
  it("is kept in the database (nothing is deleted)", async () => {
    expect((await order(db, "me", "#1026")).id).toBe(oldId);
  });

  it("board rows and stage counts", async () => {
    const rows = await boardRows("lead@demo.local");
    expect(rows.some((r) => r.orderId === oldId)).toBe(false);
    expect(rows.some((r) => r.orderId === oldAwbOrderId)).toBe(false);
    expect(rows.find((r) => r.orderId === recentId)).toBeTruthy();
    const lead = await actorFor(db, "lead@demo.local");
    const b = await orderBoard(db, lead, ALL, ANCHOR);
    const sum = Object.values(b.stageCounts).reduce((a, c) => a + c.all, 0);
    expect(sum).toBe(rows.length);
    const open = await orderBoard(db, lead, { ...ALL, stage: "open", pageSize: 100 }, ANCHOR);
    expect(open.rows.some((r) => r.orderId === oldId)).toBe(false);
  });

  it("board date filters are clamped to the window start", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const b = await orderBoard(db, lead, ALL, ANCHOR);
    expect(b.range?.from).toBe("2026-09-11");
    expect(b.range?.clamped).toBe(true);
    expect(b.window).toEqual({ days: 90, startDate: "2026-09-11" });
  });

  it("needs-action count, queue lines and queue counts", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const rows = await boardRows("lead@demo.local");
    expect(await needsActionCount(db, lead, "all", ANCHOR)).toBe(rows.filter((r) => r.needsAction).length);
    const lines = await queueLines(db, lead, { bucket: "open", store: "all" }, ANCHOR);
    expect(lines.some((l) => l.orderId === oldId)).toBe(false);
    expect(lines.some((l) => l.orderId === recentId)).toBe(true);
    const c = await queueCount(db, lead, { bucket: "open", store: "all" }, ANCHOR);
    expect(c.lines).toBe(lines.length);
    expect(c.orders).toBe(new Set(lines.map((l) => l.orderId)).size);
  });

  it("search finds the recent order and explains the old one", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    expect((await findOrders(db, lead, "#1026", ANCHOR)).some((o) => o.id === oldId)).toBe(false);
    expect(await countOrdersBeforeWindow(db, lead, "#1026", ANCHOR)).toBeGreaterThan(0);
    expect((await findOrders(db, lead, oldAwb, ANCHOR)).length).toBe(0);
    expect((await findOrders(db, lead, "#1016", ANCHOR)).some((o) => o.id === recentId)).toBe(true);
  });

  it("order page says the order is too old", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    expect(await orderDetail(db, lead, oldId, ANCHOR)).toEqual({ tooOld: true });
    expect(await orderDetail(db, lead, recentId, ANCHOR)).toMatchObject({ tooOld: false });
    expect(tooOldMessage()).toBe("This order is older than 90 days and is no longer tracked here.");
  });

  it("CSV export", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const { csv } = await ordersCsv(db, lead, { store: "all", bucket: "open", now: ANCHOR });
    const names = csv.split("\n").slice(1).map((l) => l.split(",").slice(0, 2).join(" "));
    expect(names).not.toContain("ME #1026");
    expect(names).toContain("KSA #1016");
  });

  it("ALEX tools", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    expect(await T.toolGetOrder(db, lead, { orderNumber: "1026", store: "me" }, ANCHOR)).toEqual({ found: false, note: tooOldMessage() });
    expect(await T.toolGetOrder(db, lead, { orderNumber: "1016", store: "ksa" }, ANCHOR)).toMatchObject({ found: true, orderId: recentId });
    expect(await T.toolAwb(db, lead, { awb: oldAwb }, ANCHOR)).toMatchObject({ found: false, note: tooOldMessage() });
    const q = await T.toolListQueue(db, lead, { bucket: "open", store: "all", limit: 50 }, ANCHOR);
    expect(JSON.stringify(q)).not.toContain(oldId);
  });

  it("agent API", async () => {
    const alex = await actorFor(db, "alex.openclaw@demo.local");
    const old = (await handle(db, alex, ["orders", "1026"], new URLSearchParams("store=me"))) as Record<string, unknown>;
    expect(old).toMatchObject({ found: false, note: tooOldMessage() });
    expect(JSON.stringify(old)).not.toContain(oldId);
    const recent = (await handle(db, alex, ["orders", "1016"], new URLSearchParams("store=ksa"))) as Record<string, unknown>;
    expect(recent).toMatchObject({ found: true, orderId: recentId });
    const queue = await handle(db, alex, ["queue"], new URLSearchParams("bucket=open"));
    expect(JSON.stringify(queue)).not.toContain(oldId);
    expect(await handle(db, alex, ["awb", oldAwb], new URLSearchParams())).toMatchObject({ found: false });
  });

  it("review cases and pre-orders hide the old order", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const cases = await reviewCaseRows(db, lead, { store: "all" }, ANCHOR);
    expect(cases.some((r) => r.c.orderId === oldId || r.c.orderId === oldAwbOrderId)).toBe(false);
    const pre = await preorderRows(db, lead, "all", ANCHOR);
    expect(JSON.stringify(pre)).not.toContain(oldId);
  });

  it("carrier health on Sources does not count the old order's parcel", async () => {
    const [p] = await db.select().from(s.parcels).where(and(eq(s.parcels.orderId, oldAwbOrderId), eq(s.parcels.pieceId, "")));
    const count = async (now: Date) => (await sourcesDetail(db, now)).carrierHealth.find((h) => h.account === p.carrierAccountId)?.parcels ?? 0;
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(s.parcels).where(and(eq(s.parcels.carrierAccountId, p.carrierAccountId), eq(s.parcels.pieceId, "")));
    const [{ old }] = await db
      .select({ old: sql<number>`count(*)::int` })
      .from(s.parcels)
      .where(and(eq(s.parcels.carrierAccountId, p.carrierAccountId), eq(s.parcels.pieceId, ""), inArray(s.parcels.orderId, [oldId, oldAwbOrderId])));
    expect(old).toBeGreaterThan(0);
    // Every parcel of the account except those of the two orders moved to 91 days ago.
    expect(await count(ANCHOR)).toBe(n - old);
    // Judged 200 days earlier, those orders are inside the window and their parcels count again.
    expect(await count(new Date(+ANCHOR - 200 * DAY))).toBe(n);
  });

  it("actions on an old order are refused in plain words", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    await expect(placeHold(db, lead, { orderId: oldId, reasonCode: "customer_request", reason: "Customer asked to wait", at: ANCHOR })).rejects.toThrow(tooOldMessage());
    const writerFor = vi.fn();
    await expect(previewTrackingUpdate(db, lead, { orderId: oldAwbOrderId, carrier: "geohaul", awb: "2901999999" }, { writerFor, now: () => +ANCHOR })).rejects.toThrow(tooOldMessage());
    expect(writerFor).not.toHaveBeenCalled();
    // The recent one is still actionable.
    const h = await placeHold(db, lead, { orderId: recentId, reasonCode: "customer_request", reason: "Customer asked to wait", at: ANCHOR });
    expect(h).toBeTruthy();
  });
});

describe("history and changes of orders older than 90 days", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("Requests to ALEX: an old order is not listed, not given to the agent, and never sent again", async () => {
    const { listOpenClawRequests, agentListProcessRequests, retryOpenClawNotify, notifyOpenClaw } = await import("@/services/openclaw");
    const lead = await actorFor(db, "lead@demo.local");
    const alex = await actorFor(db, "alex.openclaw@demo.local");
    // Free both orders of any open item first (one open item per order).
    await db.update(s.openclawRequestItems).set({ status: "cancelled" }).where(eq(s.openclawRequestItems.orderId, oldId));
    await db.update(s.openclawRequestItems).set({ status: "cancelled" }).where(eq(s.openclawRequestItems.orderId, recentId));
    const old = await order(db, "me", "#1026");
    const recent = await order(db, "ksa", "#1016");
    const mk = async (o: typeof old, key: string) => {
      const [r] = await db
        .insert(s.openclawRequests)
        .values({ requestedBy: lead.id, requestedByName: lead.name, storeIds: [o.storeId], itemCount: 1, idempotencyKey: key, notifyStatus: "failed", notifyHttpStatus: 503, notifyError: "ALEX is busy", notifyAttempts: 1, createdAt: new Date(+ANCHOR - 2 * 3_600_000) })
        .returning();
      await db.insert(s.openclawRequestItems).values({ requestId: r.id, orderId: o.id, storeId: o.storeId, orderNumber: o.orderNumber, pendingSummary: "FPA-0001 ×1", status: "pending", createdAt: new Date(+ANCHOR - 2 * 3_600_000) });
      return r;
    };
    const oldReq = await mk(old, "bbd-process-window-old");
    const recentReq = await mk(recent, "bbd-process-window-recent");

    const page = await listOpenClawRequests(db, lead, { pageSize: 100, now: ANCHOR });
    expect(page.requests.some((r) => r.id === oldReq.id)).toBe(false);
    expect(page.requests.some((r) => r.id === recentReq.id)).toBe(true);
    expect(JSON.stringify(page)).not.toContain(oldId);

    const agent = JSON.stringify(await agentListProcessRequests(db, alex, { status: "all", store: "all", limit: 50 }, ANCHOR));
    expect(agent).not.toContain(oldId);
    expect(agent).toContain(recentId);
    expect(await agentListProcessRequests(db, alex, { status: "all", store: "all", limit: 50, id: oldReq.id }, ANCHOR)).toBeNull();

    // Retry (and the worker's notify) never sends the old order to ALEX.
    vi.stubEnv("OPENCLAW_HOOK_URL", "https://gw.example.test/hooks/agent");
    vi.stubEnv("OPENCLAW_HOOK_TOKEN", "test-hook-token-123456");
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, runId: "r1" }), { status: 200 })) as unknown as typeof fetch;
    await expect(retryOpenClawNotify(db, lead, { requestId: oldReq.id }, { now: ANCHOR, fetchImpl })).rejects.toThrow(tooOldMessage());
    const out = await notifyOpenClaw(db, oldReq.id, { now: ANCHOR, fetchImpl });
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/older than 90 days/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("review cases of an old order cannot be assigned or resolved", async () => {
    const { assignCase, resolveCase } = await import("@/services/actions");
    const lead = await actorFor(db, "lead@demo.local");
    const [oldCase, recentCase] = await db
      .insert(s.reviewCases)
      .values([
        { type: "manual", storeId: "me", orderId: oldId, title: "Old order case", dedupeKey: "window-test-old" },
        { type: "manual", storeId: "ksa", orderId: recentId, title: "Recent order case", dedupeKey: "window-test-recent" },
      ] as never)
      .returning();
    await expect(assignCase(db, lead, { caseId: oldCase.id, ownerUserId: lead.id })).rejects.toThrow(tooOldMessage());
    await expect(resolveCase(db, lead, { caseId: oldCase.id, resolution: "Closed from a crafted form post", dismiss: true })).rejects.toThrow(tooOldMessage());
    const [still] = await db.select().from(s.reviewCases).where(eq(s.reviewCases.id, oldCase.id));
    expect(still).toMatchObject({ status: "open", ownerUserId: null });
    expect((await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, oldCase.id))).length).toBe(0);
    // The recent one still works.
    await assignCase(db, lead, { caseId: recentCase.id, ownerUserId: lead.id });
  });
});
