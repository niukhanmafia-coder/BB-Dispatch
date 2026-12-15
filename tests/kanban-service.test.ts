/**
 * Operations board and funnel numbers against the full demo (docs/PIVOT.md): every card in one
 * column, totals add up, store scope, task cards (ALEX roles only), no customer data on cards.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, schema as s } from "./helpers";
import { funnelSummary, loadKanban, type KanbanBoard, type KanbanCard } from "@/services/kanban";
import { orderBoard } from "@/services/board";
import { KANBAN_STAGES } from "@/domain/kanban";
import { opsWindowStartDate } from "@/domain/window";
import { localDate, OPS_TZ } from "@/domain/time";

const H = 3_600_000;
let db: DB;
beforeAll(async () => {
  db = await demoDb();
});

const cardsOf = (b: KanbanBoard): KanbanCard[] => b.columns.flatMap((c) => c.cards);
const orderCard = (b: KanbanBoard, store: string, n: string) => cardsOf(b).find((c) => c.type === "order" && c.storeId === store && c.orderNumber === n);

describe("loadKanban: order cards", () => {
  it("nine columns in order; totals add up; one column per order; cancelled and test orders are not shown", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const b = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 10_000 });
    expect(b.columns.map((c) => c.stage)).toEqual(KANBAN_STAGES);
    expect(b.tasksVisible).toBe(true);
    for (const c of b.columns) {
      expect(c.total).toBe(c.cards.length + c.more);
      expect(c.total).toBe(c.orders + c.tasks);
      expect(c.stuck).toBe(c.cards.filter((x) => x.stuck).length);
      expect(c.cards.every((x) => x.stage === c.stage)).toBe(true);
    }
    expect(b.totals.cards).toBe(b.columns.reduce((a, c) => a + c.total, 0));
    const ids = cardsOf(b).map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);

    // Same orders as the old board over the whole window, minus cancelled.
    const old = await orderBoard(db, lead, { from: opsWindowStartDate(ANCHOR), to: localDate(ANCHOR, OPS_TZ), pageSize: 100 }, ANCHOR);
    const notCancelled = Object.entries(old.stageCounts).filter(([st]) => st !== "cancelled").reduce((a, [, v]) => a + v.all, 0);
    expect(b.columns.reduce((a, c) => a + c.orders, 0)).toBe(notCancelled);
    expect(orderCard(b, "me", "#1015")).toBeUndefined(); // cancelled
    expect(cardsOf(b).some((c) => c.type === "order" && c.orderNumber === "#1099")).toBe(false); // Shopify test order
  });

  it("maps the demo scenarios to the spec columns", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const b = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 10_000 });
    expect(orderCard(b, "me", "#1023")?.stage).toBe("in_transit"); // out for delivery
    expect(orderCard(b, "ksa", "#1013")?.stage).toBe("in_transit");
    expect(["picked_up", "in_transit"]).toContain(orderCard(b, "me", "#1024")?.stage);
    expect(orderCard(b, "ksa", "#1015")?.stage).toBe("delivered");
    expect(orderCard(b, "ksa", "#1018")?.stage).toBe("awb_created");
    expect(["ready", "sent_to_alex"]).toContain(orderCard(b, "ksa", "#1016")?.stage);
    expect(["exception", "new"]).toContain(orderCard(b, "me", "#1025")?.stage);
    // A late Ready order is stuck with the SLA reason.
    const late = orderCard(b, "ksa", "#1017")!;
    expect(late).toMatchObject({ stuck: true, late: true });
    expect(["ready", "sent_to_alex"]).toContain(late.stage);
    // Exception cards are always stuck, delivered never; stuck cards are listed first.
    const ex = b.columns.find((c) => c.stage === "exception")!;
    expect(ex.cards.every((c) => c.stuck)).toBe(true);
    expect(b.columns.find((c) => c.stage === "delivered")!.stuck).toBe(0);
    for (const c of b.columns) {
      const firstCalm = c.cards.findIndex((x) => !x.stuck);
      if (firstCalm >= 0) expect(c.cards.slice(firstCalm).some((x) => x.stuck)).toBe(false);
    }
  });

  it("order cards carry no customer data, only order number, store, items and counts", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const b = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 10_000 });
    const c = cardsOf(b).find((x) => x.type === "order")!;
    expect(Object.keys(c).sort()).toEqual(["ageHours", "awb", "id", "itemCount", "items", "late", "orderNumber", "orderedAt", "reason", "since", "skus", "stage", "storeId", "stuck", "stuckReason", "stuckTone", "type"].sort());
    const json = JSON.stringify(cardsOf(b));
    for (const k of ["shippingCity", "city", "phone", "email", "address", "recipient", "customer"]) expect(json).not.toContain(`"${k}"`);
  });

  it("store scope and card limit", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const all = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 10_000 });
    const ksa = await loadKanban(db, lead, { now: ANCHOR, store: "ksa", cardLimit: 10_000 });
    expect(cardsOf(ksa).every((c) => c.storeId === "ksa")).toBe(true);
    expect(ksa.totals.cards).toBe(cardsOf(all).filter((c) => c.storeId === "ksa").length);
    const faisal = await actorFor(db, "warehouse.ksa@demo.local"); // KSA only
    const own = await loadKanban(db, faisal, { now: ANCHOR, store: "me" });
    expect(own.totals.cards).toBe(0);
    const small = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 1 });
    expect(small.totals).toEqual(all.totals);
    for (const c of small.columns) expect(c.cards.length).toBe(Math.min(1, c.total));
  });
});

describe("loadKanban: task cards", () => {
  it("shows open tasks to ALEX roles only, moves them with their parcel, hides done / cancelled", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const base = { storeId: "ksa", kind: "foc_awb" as const, title: "FOC AWB", lines: [{ sku: "STR-0001", qty: 1 }], createdByName: "Lena", createdAt: new Date(ANCHOR.getTime() - 30 * H) };
    const [parcel] = await db.insert(s.parcels).values({ carrierAccountId: "geohaul-ksa", carrier: "geohaul", awb: "GH9000000001", pieceId: "", storeId: "ksa", physicalState: "in_transit", handoverAt: new Date(ANCHOR.getTime() - 10 * H), source: "manual" }).returning();
    const tasks = await db
      .insert(s.opsTasks)
      .values([
        { ...base, title: "new task", stage: "new", stageChangedAt: new Date(ANCHOR.getTime() - 2 * H) },
        { ...base, title: "with alex", stage: "sent_to_alex", stageChangedAt: new Date(ANCHOR.getTime() - 5 * H), notifyStatus: "sent" },
        { ...base, title: "tracked", stage: "awb_created", awb: "GH9000000001", parcelId: parcel.id, stageChangedAt: new Date(ANCHOR.getTime() - 20 * H) },
        { ...base, title: "failed", stage: "exception", resultStatus: "failed", resultNote: "Address incomplete" },
        { ...base, title: "done", stage: "done" },
        { ...base, title: "cancelled", stage: "cancelled" },
        { ...base, title: "too old", stage: "new", createdAt: new Date(ANCHOR.getTime() - 400 * 24 * H) },
      ])
      .returning();
    const tracked = tasks.find((t) => t.title === "tracked")!;
    await db.insert(s.documents).values({ ownerType: "task", ownerId: tracked.id, storeId: "ksa", kind: "awb_label", filename: "label.pdf", mime: "application/pdf", sizeBytes: 8, sha256: "a".repeat(64), content: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]) });

    const b = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 10_000 });
    const t = cardsOf(b).filter((c) => c.type === "task");
    const byTitle = (x: string) => t.find((c) => c.type === "task" && c.title === x);
    expect(t.map((c) => (c.type === "task" ? c.title : "")).sort()).toEqual(["failed", "new task", "tracked", "with alex"]);
    expect(byTitle("new task")).toMatchObject({ stage: "new", stuck: false, ageHours: 2 });
    expect(byTitle("with alex")).toMatchObject({ stage: "sent_to_alex", stuck: true, notifyStatus: "sent" });
    expect(byTitle("tracked")).toMatchObject({ stage: "in_transit", awb: "GH9000000001", documentCount: 1, ageHours: 10, stuck: false });
    expect(byTitle("failed")).toMatchObject({ stage: "exception", stuck: true, resultNote: "Address incomplete" });
    const code = byTitle("new task");
    expect(code?.type === "task" && /^T-\d+$/.test(code.code)).toBe(true);
    expect(b.columns.find((c) => c.stage === "sent_to_alex")!.tasks).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(t)).not.toContain("recipient");

    // Logistics: no ALEX access, so no task cards; the order cards stay the same.
    const priya = await actorFor(db, "dispatch@demo.local");
    const pb = await loadKanban(db, priya, { now: ANCHOR, cardLimit: 10_000 });
    expect(pb.tasksVisible).toBe(false);
    expect(cardsOf(pb).some((c) => c.type === "task")).toBe(false);
    expect(pb.columns.map((c) => c.orders)).toEqual(b.columns.map((c) => c.orders));

    await db.delete(s.documents).where(eq(s.documents.ownerId, tracked.id));
    await db.delete(s.opsTasks);
  });

  it("needs queue.view", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    await expect(loadKanban(db, { ...lead, role: "openclaw_agent" as never }, { now: ANCHOR })).resolves.toBeTruthy(); // the agent role has queue.view
    await expect(loadKanban(db, { ...lead, role: "nobody" as never }, { now: ANCHOR })).rejects.toThrow(/Not permitted/);
  });
});

describe("funnelSummary", () => {
  it("same numbers as the board: per stage, stuck and the oldest stuck age", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const b = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 10_000 });
    const f = await funnelSummary(db, lead, { now: ANCHOR });
    expect(f.stages.map((x) => x.stage)).toEqual(KANBAN_STAGES);
    f.stages.forEach((x, i) => {
      const c = b.columns[i];
      expect(x).toMatchObject({ total: c.total, stuck: c.stuck, orders: c.orders, tasks: c.tasks, oldestStuckHours: c.oldestStuckHours, label: c.label });
    });
    expect(f.totals.cards).toBe(b.totals.cards);
    expect(f.totals.stuck).toBe(b.totals.stuck);
    expect(f.totals.stuck).toBeGreaterThan(0);
    expect(f.totals.oldestStuckHours).toBe(Math.max(...cardsOf(b).filter((c) => c.stuck).map((c) => c.ageHours)));
    expect(f.window.startDate).toBe(opsWindowStartDate(ANCHOR));
  });
});
