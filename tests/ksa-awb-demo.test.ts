/**
 * The demo's KSA AWB check queue (docs/PIVOT.md "KSA AWB check"; src/fixtures/demo.ts #1020–#1024).
 * GeoHaul's Shopify fulfilments reach the app through the fixture Shopify source → sync →
 * writer, like live data; nothing is inserted directly. The queue must show them with sensible
 * prefills, and confirming one removes it (idempotently).
 *
 * The read-only checks share one demo DB; every test that confirms something gets a fresh one,
 * so each runs on its own (e.g. with -t).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, order, schema as s } from "./helpers";
import { awbsInCheckQueue, confirmAwbContents, listUnconfirmedAwbs, unconfirmedAwbCount, type UnconfirmedAwb } from "@/services/awb-contents";
import { awbContentsView } from "@/components/orders/awb-contents-line";
import type { Actor } from "@/services/actor";

const h = vi.hoisted(() => ({ user: null as null | { id: string; email: string; name: string; role: string; storeIds: string[] } }));
vi.mock("@/auth/session", async (orig) => ({ ...(await orig<typeof import("@/auth/session")>()), getCurrentUser: async () => h.user, requireUser: async () => h.user }));
vi.mock("@/auth/actor", async (orig) => ({
  ...(await orig<typeof import("@/auth/actor")>()),
  requireActor: async () => {
    if (!h.user) throw new Error("not signed in");
    return { user: h.user, actor: { id: h.user.id, name: h.user.name, role: h.user.role, storeIds: h.user.storeIds } };
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() }), headers: async () => new Headers() }));

let db: DB;
let priya: Actor;
let maya: Actor;
const DEMO_AWBS = ["GH7101", "GH7102", "GH7103", "GH7104", "GH7105", "GH7106", "GH7107"];

const byAwb = (rows: UnconfirmedAwb[]) => new Map(rows.map((r) => [r.awb, r]));
const owedOf = (r: UnconfirmedAwb) => r.owed.map((o) => [o.sku, o.stillOwed, o.open]);
const queue = async (actor: Actor = priya) => byAwb((await listUnconfirmedAwbs(db, actor, { now: ANCHOR })).rows);

async function load() {
  db = await demoDb();
  priya = await actorFor(db, "dispatch@demo.local");
  maya = await actorFor(db, "ops@demo.local");
}

describe("demo KSA AWB check queue (read only)", () => {
  beforeAll(load);

  it("lists the demo's seven GeoHaul AWBs, oldest first, with their Shopify status", async () => {
    const list = await listUnconfirmedAwbs(db, priya, { now: ANCHOR });
    expect(list.storeIds).toEqual(["ksa"]);
    expect(list.canConfirm).toBe(true);
    expect(list.total).toBe(7);
    expect(list.rows.map((r) => r.awb)).toEqual(["GH7103", "GH7102", "GH7105", "GH7104", "GH7101", "GH7106", "GH7107"]);
    expect(await unconfirmedAwbCount(db, priya, { now: ANCHOR })).toBe(7);
    // Every one is a GeoHaul parcel, including the fulfilment whose tracking company is "Other".
    expect(list.rows.every((r) => r.storeId === "ksa" && r.carrier === "geohaul" && r.carrierAccountId === "geohaul-ksa")).toBe(true);
    const m = byAwb(list.rows);
    expect([m.get("GH7102")!.shopifyStatus, m.get("GH7102")!.physicalState]).toEqual(["IN_TRANSIT", "in_transit"]);
    expect([m.get("GH7103")!.shopifyStatus, m.get("GH7103")!.physicalState]).toEqual(["DELIVERED", "delivered"]);
    expect([m.get("GH7101")!.shopifyStatus, m.get("GH7101")!.physicalState]).toEqual(["LABEL_PRINTED", "booked"]);
    // The AWB time is Shopify's fulfilment time, not the seed time.
    expect(m.get("GH7103")!.bookedAt!.getTime()).toBeLessThan(m.get("GH7101")!.bookedAt!.getTime());
    // No personal data on the rows.
    expect(JSON.stringify(list)).not.toMatch(/Synthetic address|\+000000000|Riyadh|Jeddah|Dammam/);
  });

  it("prefills each AWB from its own fulfilment (bundle lines become component SKUs)", async () => {
    const m = byAwb((await listUnconfirmedAwbs(db, priya, { now: ANCHOR })).rows);
    // #1020 one SKU, one AWB.
    expect(m.get("GH7101")).toMatchObject({ orderNumber: "#1020", prefill: [{ sku: "STR-0001", qty: 1 }], prefillShared: false });
    // #1021 formula maker + accessories, one AWB.
    expect(m.get("GH7102")).toMatchObject({ orderNumber: "#1021", prefillShared: false });
    expect(m.get("GH7102")!.prefill).toEqual([
      { sku: "FPA-0001", qty: 1 },
      { sku: "STR-0001", qty: 1 },
      { sku: "TAB-0001", qty: 2 },
    ]);
    // #1022 two fulfilments, each prefilled with only its own line items.
    expect(m.get("GH7103")!.prefill).toEqual([
      { sku: "FDM-0001", qty: 1 },
      { sku: "STR-0001", qty: 1 },
    ]);
    expect(m.get("GH7104")!.prefill).toEqual([{ sku: "FDM-0001", qty: 1 }]);
    expect(owedOf(m.get("GH7104")!)).toEqual([
      ["FDM-0001", 2, 2],
      ["STR-0001", 1, 1],
    ]);
    // #1023 the line is the bundle; the AWB holds its components.
    const bundleOrder = await order(db, "ksa", "#1023");
    const lines = await db.select().from(s.orderLines).where(eq(s.orderLines.orderId, bundleOrder.id));
    expect(lines.map((l) => l.sku)).toEqual(["BND-BWP-TAB-W"]);
    expect(m.get("GH7105")!.prefill).toEqual([
      { sku: "BRZ0103", qty: 1 },
      { sku: "TAB-0001", qty: 1 },
    ]);
    // #1024 one fulfilment, two AWBs: the fulfilment split evenly between them, flagged as shared.
    expect(m.get("GH7106")).toMatchObject({ orderNumber: "#1024", prefill: [{ sku: "STR-0001", qty: 1 }], prefillShared: true, otherAwbs: ["GH7107"] });
    expect(m.get("GH7107")).toMatchObject({ orderNumber: "#1024", prefill: [{ sku: "STR-0001", qty: 1 }], prefillShared: true, otherAwbs: ["GH7106"] });
    expect(m.get("GH7101")!.otherAwbs).toEqual([]);
    expect([...m.get("GH7103")!.otherAwbs, ...m.get("GH7104")!.otherAwbs]).toEqual(["GH7104", "GH7103"]);
  });
});

describe("demo board: #1022 (first parcel delivered, second only booked)", () => {
  beforeAll(load);

  it("sits in AWB created, timed from GH7104's AWB, not as a stuck pickup", async () => {
    const { loadKanban } = await import("@/services/kanban");
    const board = await loadKanban(db, maya, { now: ANCHOR, cardLimit: 500 });
    const cards = board.columns.flatMap((c) => c.cards.map((x) => ({ ...x, column: c.stage })));
    const ksa1022 = cards.find((c) => c.type === "order" && c.storeId === "ksa" && "orderNumber" in c && c.orderNumber === "#1022")!;
    expect(ksa1022).toMatchObject({ column: "awb_created", stage: "awb_created", stuck: false });
    const gh7104 = (await db.select().from(s.parcels).where(eq(s.parcels.awb, "GH7104")))[0];
    expect(ksa1022.since).toEqual(gh7104.bookedAt);
  });
});

describe("demo KSA AWB check: confirming (fresh demo per test)", () => {
  beforeEach(load);

  it("confirming an AWB removes it from the queue; repeating it is a no-op; too many is refused", async () => {
    const m = byAwb((await listUnconfirmedAwbs(db, priya, { now: ANCHOR })).rows);
    const gh7102 = m.get("GH7102")!;
    await expect(confirmAwbContents(db, priya, gh7102.parcelId, [{ sku: "TAB-0001", qty: 3 }], { now: ANCHOR })).rejects.toThrow(/Only 2 × TAB-0001 still owed on order #1021/);

    const one = m.get("GH7101")!;
    const r = await confirmAwbContents(db, priya, one.parcelId, one.prefill, { now: ANCHOR });
    expect(r).toEqual({ status: "confirmed", allocations: 1, awb: "GH7101", orderNumber: "#1020" });
    const again = await confirmAwbContents(db, priya, one.parcelId, one.prefill, { now: ANCHOR });
    expect(again).toEqual({ status: "already_confirmed", allocations: 0, awb: "GH7101", orderNumber: "#1020" });
    const allocs = await db.select().from(s.allocations).where(and(eq(s.allocations.parcelId, one.parcelId), eq(s.allocations.status, "active")));
    expect(allocs.map((a) => [a.qty, a.source])).toEqual([[1, "logistics_confirmation"]]);

    const after = await listUnconfirmedAwbs(db, priya, { now: ANCHOR });
    expect(after.total).toBe(6);
    expect(after.rows.map((x) => x.awb)).not.toContain("GH7101");
  });

  it("the second AWB of a split order can only take what the first did not", async () => {
    const m = byAwb((await listUnconfirmedAwbs(db, maya, { now: ANCHOR })).rows);
    const first = m.get("GH7103")!;
    expect((await confirmAwbContents(db, maya, first.parcelId, first.prefill, { now: ANCHOR })).status).toBe("confirmed");
    const second = byAwb((await listUnconfirmedAwbs(db, maya, { now: ANCHOR })).rows).get("GH7104")!;
    // The first AWB was delivered: its units are no longer owed.
    expect(owedOf(second)).toEqual([["FDM-0001", 1, 1]]);
    expect(second.prefill).toEqual([{ sku: "FDM-0001", qty: 1 }]);
    await expect(confirmAwbContents(db, maya, second.parcelId, [{ sku: "STR-0001", qty: 1 }], { now: ANCHOR })).rejects.toThrow(/STR-0001 on order #1022 is not owed any more/);
    expect((await confirmAwbContents(db, maya, second.parcelId, second.prefill, { now: ANCHOR })).status).toBe("confirmed");
    const left = (await listUnconfirmedAwbs(db, maya, { now: ANCHOR })).rows.map((x) => x.awb);
    // Both #1022 AWBs are done; every other demo AWB is still waiting.
    expect(left.filter((a) => DEMO_AWBS.includes(a))).toEqual(["GH7102", "GH7105", "GH7101", "GH7106", "GH7107"]);
    const ev = await db.select().from(s.evidence).where(inArray(s.evidence.parcelId, [first.parcelId, second.parcelId]));
    expect(ev.every((e) => e.kind === "packing_manifest" && e.reviewStatus === "accepted")).toBe(true);
  });

  it("#1024 (one fulfilment, two AWBs): confirming GH7106 with its prefill leaves GH7107 its share", async () => {
    const gh7106 = (await queue()).get("GH7106")!;
    expect((await confirmAwbContents(db, priya, gh7106.parcelId, gh7106.prefill, { now: ANCHOR })).status).toBe("confirmed");
    const m = await queue();
    expect(m.has("GH7106")).toBe(false);
    expect(m.get("GH7107")).toMatchObject({ prefill: [{ sku: "STR-0001", qty: 1 }], otherAwbs: [] });
    expect(owedOf(m.get("GH7107")!)).toEqual([["STR-0001", 2, 1]]);
    // GH7107 takes the rest: nothing else waits on the order, so no acknowledgement is needed.
    expect((await confirmAwbContents(db, priya, m.get("GH7107")!.parcelId, m.get("GH7107")!.prefill, { now: ANCHOR })).status).toBe("confirmed");
    const after = await queue();
    expect(after.has("GH7106") || after.has("GH7107")).toBe(false);
  });

  it("#1024: GH7106 cannot take both units while GH7107 is unchecked, unless nothing went in GH7107", async () => {
    const m = await queue();
    const gh7106 = m.get("GH7106")!;
    const both = [{ sku: "STR-0001", qty: 2 }];
    await expect(confirmAwbContents(db, priya, gh7106.parcelId, both, { now: ANCHOR })).rejects.toThrow(
      "Nothing would be left for AWB GH7107 of order #1024, which is not checked yet. Keep in GH7106 only what is in it, or confirm that nothing went in GH7107.",
    );
    expect(await db.select().from(s.allocations).where(eq(s.allocations.parcelId, gh7106.parcelId))).toEqual([]);
    expect([...(await queue()).keys()]).toEqual(expect.arrayContaining(["GH7106", "GH7107"]));

    // The coordinator says GH7107 is an empty label: both units go in GH7106, GH7107 leaves the queue.
    expect((await confirmAwbContents(db, priya, gh7106.parcelId, both, { now: ANCHOR, othersEmpty: true })).status).toBe("confirmed");
    const after = await queue();
    expect(after.has("GH7106") || after.has("GH7107")).toBe(false);
    const [log] = await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "awb_contents_confirm"), eq(s.auditLog.entityId, gh7106.parcelId)));
    expect(log.newValue).toMatchObject({ awb: "GH7106", lines: both, othersEmpty: ["GH7107"] });
  });
});

describe("order page: what is in each AWB", () => {
  beforeEach(load);

  const userOf = async (email: string) => {
    const a = await actorFor(db, email);
    return { id: a.id!, email, name: a.name, role: a.role, storeIds: a.storeIds };
  };
  const page = async (email: string, store: string, num: string) => {
    const { default: OrderPage } = await import("@/app/(app)/orders/[id]/page");
    h.user = await userOf(email);
    const o = await order(db, store, num);
    return renderToStaticMarkup((await OrderPage({ params: Promise.resolve({ id: o.id }) })) as never);
  };
  /** The parcel card of `awb` (from its AWB to the next card). */
  const card = (html: string, awb: string) => {
    const i = html.indexOf(`<span class="font-mono text-sm font-semibold text-ink">${awb}</span>`);
    expect(i).toBeGreaterThan(-1);
    const next = html.indexOf('<li class="rounded-lg border border-line p-4"', i);
    return html.slice(i, next < 0 ? undefined : next);
  };
  const LINK = 'href="/awb-check"';

  it("links an unchecked AWB to the KSA AWB check only while that list shows it, and only for users who can confirm", async () => {
    const before = await page("dispatch@demo.local", "ksa", "#1024");
    for (const awb of ["GH7106", "GH7107"]) {
      expect(card(before, awb)).toContain("Contents not recorded yet.");
      expect(card(before, awb)).toContain(LINK);
    }
    // Warehouse cannot confirm: the line, but no link.
    const warehouse = await page("warehouse.ksa@demo.local", "ksa", "#1024");
    expect(card(warehouse, "GH7106")).toContain("Contents not recorded yet.");
    expect(warehouse).not.toContain(LINK);

    // GH7106 takes everything, GH7107 declared empty: GH7107 is not in the list any more, so no link.
    const id = (await queue()).get("GH7106")!.parcelId;
    await confirmAwbContents(db, priya, id, [{ sku: "STR-0001", qty: 2 }], { now: ANCHOR, othersEmpty: true });
    const after = await page("dispatch@demo.local", "ksa", "#1024");
    expect(card(after, "GH7106")).toMatch(/In this AWB: .*STR-0001.*× 2.* · confirmed by /);
    expect(card(after, "GH7107")).toContain("Contents not recorded yet.");
    expect(after).not.toContain(LINK);
    expect(await awbsInCheckQueue(db, priya, [id], { now: ANCHOR })).toEqual(new Set());
  });

  it("a label copy gets no contents line and no link", async () => {
    const { parcelId } = (await queue()).get("GH7101")!;
    expect(await awbsInCheckQueue(db, priya, [parcelId], { now: ANCHOR })).toEqual(new Set([parcelId]));
    await db.update(s.parcels).set({ referenceOnly: true }).where(eq(s.parcels.id, parcelId));
    expect(await awbsInCheckQueue(db, priya, [parcelId], { now: ANCHOR })).toEqual(new Set());
    const html = card(await page("dispatch@demo.local", "ksa", "#1020"), "GH7101");
    expect(html).not.toContain("Contents not recorded yet.");
    expect(html).not.toContain(LINK);
  });

  it("awbContentsView (pure)", () => {
    const base = { parcel: { id: "p1", referenceOnly: false }, pieceIds: ["p1a"], skuOfObligation: new Map([["o1", "STR-0001"], ["o2", "FDM-0001"]]), byOfEvidence: new Map([["e1", "Logistics"]]), inCheckQueue: new Set<string>() };
    const alloc = (parcelId: string, obligationId: string, qty: number, extra: Partial<{ status: string; source: string; confirmedAt: Date; evidenceId: string | null }> = {}) => ({ parcelId, obligationId, qty, status: "active", source: "packing_manifest", confirmedAt: ANCHOR, evidenceId: null, ...extra });
    expect(awbContentsView({ ...base, allocations: [] })).toEqual({ kind: "missing", checkLink: false });
    expect(awbContentsView({ ...base, allocations: [], inCheckQueue: new Set(["p1"]) })).toEqual({ kind: "missing", checkLink: true });
    expect(awbContentsView({ ...base, parcel: { id: "p1", referenceOnly: true }, allocations: [alloc("p1", "o1", 1)], inCheckQueue: new Set(["p1"]) })).toEqual({ kind: "none" });
    expect(
      awbContentsView({
        ...base,
        allocations: [alloc("p1", "o1", 1), alloc("p1a", "o1", 1, { source: "logistics_confirmation", evidenceId: "e1" }), alloc("p1", "o2", 1, { status: "released" }), alloc("p9", "o2", 3)],
      }),
    ).toEqual({ kind: "lines", lines: [["STR-0001", 2]], confirmedAt: ANCHOR, confirmedBy: "Logistics" });
  });
});
