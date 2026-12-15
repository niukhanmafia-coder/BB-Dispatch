/**
 * Pre-order SKUs (docs/PIVOT.md "Pre-orders"): marking a SKU holds its still-owed items as
 * pre-orders (reason "SKU marked pre-order"); releasing the SKU sends them back to Ready.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, obligations, order, schema as s } from "./helpers";
import { addPreorderSku, heldOrdersBySku, listPreorderSkus, releasePreorderSku, updatePreorderSkuEta } from "@/services/preorder-skus";
import { indexMarks, itemKeepsOrderWithAlex, markFor, normalizeSku, shouldHoldForSku, shouldReopen, SKU_PREORDER_REASON } from "@/domain/preorder-skus";
import { cancelOpenClawItem, sendOrdersToOpenClaw } from "@/services/openclaw";
import { reconcile } from "@/reconcile/engine";
import { loadKanban } from "@/services/kanban";
import type { Actor } from "@/services/actor";

let db: DB;
let lead: Actor;
let maya: Actor;
let priya: Actor;
let noura: Actor;
beforeAll(async () => {
  db = await demoDb();
  lead = await actorFor(db, "lead@demo.local");
  maya = await actorFor(db, "ops@demo.local");
  priya = await actorFor(db, "dispatch@demo.local");
  noura = await actorFor(db, "cs.ksa@demo.local");
});

const stageOf = async (store: string, n: string) => {
  const b = await loadKanban(db, lead, { cardLimit: 10_000 });
  return b.columns.flatMap((c) => c.cards).find((c) => c.type === "order" && c.storeId === store && c.orderNumber === n)?.stage;
};
const preordersOf = async (store: string, n: string) => {
  const obs = await obligations(db, store, n);
  const rows = await db.select().from(s.preorders);
  return rows.filter((r) => obs.some((o) => o.id === r.obligationId));
};

describe("pure helpers", () => {
  it("markings: store's own first, then all stores; SKUs compared upper case", () => {
    const marks = indexMarks([
      { id: "a", sku: "str-0001", storeId: null, eta: null, createdAt: ANCHOR },
      { id: "k", sku: "STR-0001", storeId: "ksa", eta: "2026-12-20", createdAt: ANCHOR },
    ]);
    expect(markFor(marks, " Str-0001 ", "ksa")?.id).toBe("k");
    expect(markFor(marks, "STR-0001", "me")?.id).toBe("a");
    expect(markFor(marks, "FDM-0001", "me")).toBeNull();
    expect(normalizeSku(" abc-1 ")).toBe("ABC-1");
  });

  it("holds only still-owed items with nothing packed and no AWB on the order", () => {
    const ok = { demand: 1, stillOwed: 1, packed: 0, orderHasAwb: false, withAlex: false, test: false, cancelled: false };
    expect(shouldHoldForSku(ok)).toBe(true);
    expect(shouldHoldForSku({ ...ok, packed: 1 })).toBe(false);
    expect(shouldHoldForSku({ ...ok, orderHasAwb: true })).toBe(false);
    expect(shouldHoldForSku({ ...ok, stillOwed: 0 })).toBe(false);
    expect(shouldHoldForSku({ ...ok, cancelled: true })).toBe(false);
    expect(shouldHoldForSku({ ...ok, test: true })).toBe(false);
    expect(shouldHoldForSku({ ...ok, withAlex: true })).toBe(false);
  });

  it("an order is with ALEX while its hand-off item is open, or ALEX reported it processed in the last 72 h", () => {
    const now = ANCHOR;
    const h = (n: number) => new Date(now.getTime() - n * 3_600_000);
    for (const status of ["pending", "sent", "acknowledged"]) expect(itemKeepsOrderWithAlex({ status, resultSource: null, resultAt: null }, now)).toBe(true);
    expect(itemKeepsOrderWithAlex({ status: "processed", resultSource: "openclaw", resultAt: h(10) }, now)).toBe(true);
    expect(itemKeepsOrderWithAlex({ status: "processed", resultSource: "openclaw", resultAt: h(73) }, now)).toBe(false);
    expect(itemKeepsOrderWithAlex({ status: "processed", resultSource: "tracking", resultAt: h(1) }, now)).toBe(false);
    for (const status of ["failed", "cancelled", "expired"]) expect(itemKeepsOrderWithAlex({ status, resultSource: "openclaw", resultAt: h(1) }, now)).toBe(false);
  });

  it("re-holds only when the SKU was marked again after the release", () => {
    const rel = { reason: SKU_PREORDER_REASON, reservationStatus: "released", releasedAt: new Date("2026-12-05T00:00:00Z") };
    expect(shouldReopen(rel, { createdAt: new Date("2026-12-06T00:00:00Z") })).toBe(true);
    expect(shouldReopen(rel, { createdAt: new Date("2026-12-04T00:00:00Z") })).toBe(false);
    expect(shouldReopen({ ...rel, reason: "Preorder at sale" }, { createdAt: new Date("2026-12-06T00:00:00Z") })).toBe(false);
  });
});

describe("pre-order SKUs", () => {
  let sku: string;
  let markId: string;

  it("permissions: Logistics and Customer Service cannot mark; an all-stores marking needs every store", async () => {
    await expect(addPreorderSku(db, priya, { sku: "STR-0001", storeId: "ksa" })).rejects.toThrow(/Not permitted/);
    await expect(addPreorderSku(db, noura, { sku: "STR-0001", storeId: "ksa" })).rejects.toThrow(/Not permitted/);
    await expect(addPreorderSku(db, { ...maya, storeIds: ["me"] }, { sku: "STR-0001", storeId: "ksa" })).rejects.toThrow(/store ksa/);
    await expect(addPreorderSku(db, { ...maya, storeIds: ["me"] }, { sku: "STR-0001", storeId: null })).rejects.toThrow(/store ksa/);
    await expect(addPreorderSku(db, maya, { sku: "bad sku!", storeId: "ksa" })).rejects.toThrow(/Enter a SKU/);
    await expect(addPreorderSku(db, maya, { sku: "STR-0001", storeId: "ksa", eta: "2026-02-30" })).rejects.toThrow(/ETA/);
    expect(await db.select().from(s.preorderSkus)).toEqual([]);
  });

  it("marking a SKU holds a Ready order as Pre-order hold (its store only), with the marking's ETA", async () => {
    expect(["ready", "sent_to_alex"]).toContain(await stageOf("ksa", "#1016"));
    const obs = await obligations(db, "ksa", "#1016");
    const ready = obs.find((o) => o.status === "ready")!;
    sku = ready.componentSku;
    const meBefore = (await db.select().from(s.obligations).where(and(eq(s.obligations.storeId, "me"), eq(s.obligations.componentSku, sku), eq(s.obligations.status, "ready")))).map((o) => o.id);

    const r = await addPreorderSku(db, maya, { sku: sku.toLowerCase(), storeId: "ksa", eta: "2026-12-20", note: "Container\u0007 late" });
    expect(r.created).toBe(true);
    markId = r.id;
    const [m] = await db.select().from(s.preorderSkus).where(eq(s.preorderSkus.id, markId));
    expect(m).toMatchObject({ sku: sku.toUpperCase(), storeId: "ksa", eta: "2026-12-20", note: "Container late", active: true });

    const [ob] = await db.select().from(s.obligations).where(eq(s.obligations.id, ready.id));
    expect(ob.status).toBe("preorder");
    expect(ob.firstEligibleAt).toBeNull(); // the SLA clock starts again at release
    const pre = await preordersOf("ksa", "#1016");
    expect(pre.find((p) => p.obligationId === ready.id)).toMatchObject({ reason: SKU_PREORDER_REASON, reservationStatus: "unreserved", currentPromisedDate: "2026-12-20", units: ready.stillOwedQty });
    expect(await stageOf("ksa", "#1016")).toBe("preorder_hold");
    // ME items of the same SKU are untouched.
    for (const id of meBefore) expect((await db.select().from(s.obligations).where(eq(s.obligations.id, id)))[0].status).toBe("ready");
    // Audited without personal data.
    const a = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "preorder_sku_add"));
    expect(a).toHaveLength(1);
    expect(JSON.stringify(a[0].newValue)).not.toContain("Container");
  });

  it("orders that already have an AWB are never pulled back", async () => {
    const before = (await obligations(db, "ksa", "#1018")).map((o) => o.status);
    for (const o of await obligations(db, "ksa", "#1018")) await addPreorderSku(db, maya, { sku: o.componentSku, storeId: "ksa" }).catch(() => undefined);
    expect((await obligations(db, "ksa", "#1018")).map((o) => o.status)).toEqual(before);
    expect(await stageOf("ksa", "#1018")).toBe("awb_created");
    // Clean up those extra markings (other than the one under test).
    for (const m of await db.select().from(s.preorderSkus).where(eq(s.preorderSkus.active, true))) if (m.id !== markId) await releasePreorderSku(db, maya, { id: m.id });
  });

  it("adding the same SKU and store again updates the ETA instead of a second marking", async () => {
    const r = await addPreorderSku(db, maya, { sku, storeId: "ksa", eta: "2026-12-22" });
    expect(r).toEqual({ id: markId, created: false });
    expect((await db.select().from(s.preorderSkus).where(and(eq(s.preorderSkus.active, true), eq(s.preorderSkus.sku, sku.toUpperCase())))).length).toBe(1);
    expect((await preordersOf("ksa", "#1016")).find((p) => p.reason === SKU_PREORDER_REASON)?.currentPromisedDate).toBe("2026-12-22");
  });

  it("lists the SKU with held orders, units, oldest wait and ETA overdue", async () => {
    await updatePreorderSkuEta(db, maya, { id: markId, eta: "2026-12-01", note: "Delayed" });
    expect((await preordersOf("ksa", "#1016")).find((p) => p.reason === SKU_PREORDER_REASON)?.currentPromisedDate).toBe("2026-12-01");
    const list = await listPreorderSkus(db, maya, { now: ANCHOR });
    const row = list.find((x) => x.id === markId)!;
    expect(row).toMatchObject({ sku: sku.toUpperCase(), storeId: "ksa", eta: "2026-12-01", note: "Delayed", active: true, etaOverdue: true });
    expect(row.held.orders).toBeGreaterThanOrEqual(1);
    expect(row.held.units).toBeGreaterThanOrEqual(1);
    expect(row.held.oldestWaitDays).not.toBeNull();

    const held = await heldOrdersBySku(db, maya, { now: ANCHOR });
    const g = held.find((h) => h.sku === sku.toUpperCase())!;
    const o1016 = await order(db, "ksa", "#1016");
    expect(g.orders.find((o) => o.orderId === o1016.id)).toMatchObject({ orderNumber: "#1016", storeId: "ksa", source: "sku", eta: "2026-12-01" });
    expect(g).toMatchObject({ etaOverdue: true, markingIds: [markId] });
    expect(g.units).toBe(g.orders.reduce((a, o) => a + o.units, 0));
    // Shopify pre-order lines are listed too (demo has some), marked as such.
    expect(held.some((h) => h.orders.some((o) => o.source === "shopify"))).toBe(true);
    // Store scope: a ME-only view does not list KSA orders.
    const meOnly = await heldOrdersBySku(db, { ...maya, storeIds: ["me"] }, { now: ANCHOR });
    expect(meOnly.flatMap((h) => h.orders).every((o) => o.storeId === "me")).toBe(true);
    expect(await listPreorderSkus(db, { ...maya, storeIds: ["me"] }, { now: ANCHOR })).toEqual([]);
    // Logistics can read the page.
    await expect(heldOrdersBySku(db, priya, { now: ANCHOR })).resolves.toBeTruthy();
  });

  it("releasing the SKU releases the held items: the order is Ready again", async () => {
    await expect(releasePreorderSku(db, priya, { id: markId })).rejects.toThrow(/Not permitted/);
    const r = await releasePreorderSku(db, maya, { id: markId });
    expect(r.released).toBeGreaterThanOrEqual(1);
    expect(["ready", "sent_to_alex"]).toContain(await stageOf("ksa", "#1016"));
    const pre = (await preordersOf("ksa", "#1016")).find((p) => p.reason === SKU_PREORDER_REASON)!;
    expect(pre.reservationStatus).toBe("released");
    const ob = (await db.select().from(s.obligations).where(eq(s.obligations.id, pre.obligationId)))[0];
    expect(ob.status).toBe("ready");
    expect(ob.firstEligibleAt).not.toBeNull();
    await expect(releasePreorderSku(db, maya, { id: markId })).rejects.toThrow(/already released/);
    expect((await listPreorderSkus(db, maya, { now: ANCHOR })).find((x) => x.id === markId)).toBeUndefined();
    expect((await listPreorderSkus(db, maya, { now: ANCHOR, includeReleased: true })).find((x) => x.id === markId)).toMatchObject({ active: false, etaOverdue: false });
  });

  it("marking it again later holds the order again; an all-stores marking covers every store", async () => {
    const again = await addPreorderSku(db, lead, { sku, storeId: null, eta: "2026-12-30" });
    expect(again.created).toBe(true);
    expect(await stageOf("ksa", "#1016")).toBe("preorder_hold");
    // A store marking released while the all-stores marking is active keeps the hold.
    const ksaMark = await addPreorderSku(db, maya, { sku, storeId: "ksa", eta: "2026-12-31" });
    expect(ksaMark.created).toBe(true);
    expect((await releasePreorderSku(db, maya, { id: ksaMark.id })).released).toBe(0);
    expect(await stageOf("ksa", "#1016")).toBe("preorder_hold");
    await expect(releasePreorderSku(db, { ...maya, storeIds: ["me"] }, { id: again.id })).rejects.toThrow(/store ksa/);
    await releasePreorderSku(db, lead, { id: again.id });
    expect(["ready", "sent_to_alex"]).toContain(await stageOf("ksa", "#1016"));
  });

  it("an order already sent to ALEX is not pulled back; it is held once ALEX's item is cancelled", async () => {
    const board = await loadKanban(db, lead, { cardLimit: 10_000 });
    const card = board.columns.find((c) => c.stage === "ready")!.cards.find((c) => c.type === "order" && c.storeId === "me");
    expect(card).toBeTruthy();
    const orderId = card!.id;
    const [o] = await db.select({ orderNumber: s.orders.orderNumber }).from(s.orders).where(eq(s.orders.id, orderId));
    await sendOrdersToOpenClaw(db, maya, { orderIds: [orderId] });
    expect(await stageOf("me", o.orderNumber)).toBe("sent_to_alex");
    const ready = (await obligations(db, "me", o.orderNumber)).find((x) => x.status === "ready")!;

    const mark = await addPreorderSku(db, maya, { sku: ready.componentSku, storeId: "me" });
    expect((await db.select().from(s.obligations).where(eq(s.obligations.id, ready.id)))[0].status).toBe("ready");
    expect((await preordersOf("me", o.orderNumber)).filter((p) => p.reason === SKU_PREORDER_REASON && p.reservationStatus !== "released")).toEqual([]);
    expect(await stageOf("me", o.orderNumber)).toBe("sent_to_alex");

    // ALEX's item is cancelled: the order is back with the team, and the marking now holds it.
    const [item] = await db.select().from(s.openclawRequestItems).where(eq(s.openclawRequestItems.orderId, orderId));
    await cancelOpenClawItem(db, maya, { itemId: item.id, reason: "Stock not here yet" });
    await reconcile(db);
    expect((await db.select().from(s.obligations).where(eq(s.obligations.id, ready.id)))[0].status).toBe("preorder");
    expect(await stageOf("me", o.orderNumber)).toBe("preorder_hold");
    await releasePreorderSku(db, maya, { id: mark.id });
  });
});
