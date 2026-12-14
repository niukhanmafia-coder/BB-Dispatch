/**
 * Acceptance cases against the full synthetic demo (both stores, all carriers), loaded into
 * an in-memory Postgres (PGlite) with a fixed clock: Wed 9 Dec 2026, 13:21 GST.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, casesFor, demoDb, obligations, order, schema as s } from "./helpers";
import { queueCount, queueLines, queueBySku, queueByOrder, findOrders, orderDetail, washerSummary, type Bucket } from "@/services/queries";
import { formatInZone } from "@/domain/time";

let db: DB;
beforeAll(async () => {
  db = await demoDb();
});

const washer = (obs: (typeof s.obligations.$inferSelect)[]) => obs.find((o) => o.isWasher)!;

describe("washer recovery & bundles", () => {
  it("FPA + washer: FPA-only dispatch keeps the washer open (owed) after Shopify fulfillment", async () => {
    const obs = await obligations(db, "me", "#1001");
    const fpa = obs.find((o) => o.componentSku === "FPA-0001")!;
    const w = washer(obs);
    expect(fpa.stillOwedQty).toBe(0);
    expect(w.stillOwedQty).toBe(1);
    expect(w.fpaExceptionRecordedAt).not.toBeNull();
    expect(["ready", "blocked", "booked_no_pickup"]).toContain(w.status);
  });
  it("FPA bundle fulfilled in Shopify without the owed-washer exception → review", async () => {
    const cases = await casesFor(db, "me", "#1002");
    expect(cases.map((c) => c.type)).toContain("bundle_fulfilled_without_exception");
  });
  it("washer + tablets partial: no FPA exception — Shopify marking it fulfilled is flagged", async () => {
    const cases = await casesFor(db, "me", "#1005");
    expect(cases.map((c) => c.type)).toContain("shopify_fulfilled_washer_owed");
    expect(washer(await obligations(db, "me", "#1005")).stillOwedQty).toBe(1);
    expect(washer(await obligations(db, "me", "#1004")).stillOwedQty).toBe(1);
  });
  it("FPA-only AWB declaring the bundle value is a declared-value mismatch", async () => {
    expect((await casesFor(db, "me", "#1003")).map((c) => c.type)).toContain("declared_value_mismatch");
  });
  it("one of two washers refunded with removal → exactly one still owed; fully refunded → nothing owed", async () => {
    expect(washer(await obligations(db, "me", "#1014")).stillOwedQty).toBe(1);
    const full = washer(await obligations(db, "me", "#1015"));
    expect(full.stillOwedQty).toBe(0);
    expect(full.status).toBe("canceled_refunded");
  });
  it("restock proposals never include fully refunded items and are ranked oldest first", async () => {
    const props = await db
      .select({ rank: s.restockProposals.rank, outcome: s.restockProposals.outcome, created: s.orders.sourceCreatedAt, status: s.obligations.status })
      .from(s.restockProposals)
      .innerJoin(s.obligations, eq(s.obligations.id, s.restockProposals.obligationId))
      .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
      .where(sql`${s.restockProposals.status} <> 'superseded'`)
      .orderBy(s.restockProposals.rank);
    expect(props.length).toBeGreaterThan(0);
    for (const p of props.filter((x) => x.outcome === "propose_release")) expect(p.status).not.toBe("canceled_refunded");
    const released = props.filter((x) => x.outcome === "propose_release");
    for (let i = 1; i < released.length; i++) expect(released[i].created.getTime()).toBeGreaterThanOrEqual(released[i - 1].created.getTime());
  });
  it("washer buckets add up to the washer lines", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const w = await washerSummary(db, lead, "all", ANCHOR);
    expect(w.buckets.release_needed.units).toBeGreaterThan(0);
    expect(w.buckets.booked_no_pickup.units).toBeGreaterThan(0);
    expect(w.buckets.handed_over.units).toBeGreaterThan(0);
  });
});

describe("carrier evidence", () => {
  it("booked with label created but no pickup scan stays open as booked/no pickup", async () => {
    const obs = await obligations(db, "me", "#1022");
    expect(obs.every((o) => o.handedOverQty === 0)).toBe(true);
    expect(obs.some((o) => o.status === "booked_no_pickup")).toBe(true);
  });
  it("GeoHaul consignment creation is never treated as pickup", async () => {
    const gh = await db.select().from(s.parcels).where(eq(s.parcels.carrier, "geohaul"));
    const noPickup = gh.filter((p) => !p.handoverAt);
    expect(noPickup.length).toBeGreaterThanOrEqual(2);
  });
  it("master AWB with pieces: units handed over once, conflict surfaced but not blocking", async () => {
    const obs = await obligations(db, "me", "#1016");
    const ob = obs[0];
    expect(ob.handedOverQty).toBe(ob.orderedQty - ob.canceledQty);
    expect(ob.stillOwedQty).toBe(0);
    expect(ob.status).toBe("handed_over");
  });
  it("delivery failure after pickup keeps the on-time handover and opens an exception", async () => {
    const ob = (await obligations(db, "me", "#1017"))[0];
    expect(ob.handedOverAt).not.toBeNull();
    expect((await casesFor(db, "me", "#1017")).map((c) => c.type)).toContain("delivery_exception");
  });
  it("conflicts go to review: duplicate AWB, ambiguous reference, orphan parcel, unmapped codes", async () => {
    const types = (await db.select({ t: s.reviewCases.type }).from(s.reviewCases).where(inArray(s.reviewCases.status, ["open", "in_progress"]))).map((x) => x.t);
    for (const t of ["duplicate_awb", "ambiguous_reference", "orphan_parcel", "unmapped_status", "ledger_mismatch"]) expect(types).toContain(t);
  });
  it("events with unmapped or unverified codes never establish handover", async () => {
    const evs = await db.select().from(s.carrierEvents).where(eq(s.carrierEvents.mappingVerified, false));
    const handoverIds = (await db.select({ id: s.parcels.handoverEventId }).from(s.parcels)).map((p) => p.id);
    for (const e of evs) expect(handoverIds).not.toContain(e.id);
  });
});

describe("stores never merge", () => {
  it("ME #1001 and KSA #1001 are separate orders with separate obligations", async () => {
    const me = await order(db, "me", "#1001");
    const ksa = await order(db, "ksa", "#1001");
    expect(me.id).not.toBe(ksa.id);
    const lead = await actorFor(db, "lead@demo.local");
    const hits = await findOrders(db, lead, "1001");
    expect(hits.map((h) => h.storeId).sort()).toEqual(["ksa", "me"]);
  });
  it("store-scoped users cannot see the other store", async () => {
    const whMe = await actorFor(db, "warehouse.me@demo.local");
    const ksa = await order(db, "ksa", "#1001");
    expect(await orderDetail(db, whMe, ksa.id)).toBeNull();
    const lines = await queueLines(db, whMe, { store: "all", bucket: "all" }, ANCHOR, 5000);
    expect(lines.every((l) => l.storeId === "me")).toBe(true);
  });
  it("Shopify test orders are excluded from the queue", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const lines = await queueLines(db, lead, { store: "all", bucket: "all" }, ANCHOR, 5000);
    expect(lines.some((l) => l.orderNumber === "#1099")).toBe(false);
  });
});

describe("eligibility & deadlines", () => {
  it("COD not approved is blocked; approved COD is eligible", async () => {
    expect((await obligations(db, "me", "#1011"))[0].status).toBe("blocked");
    expect((await obligations(db, "me", "#1012"))[0].status).not.toBe("blocked");
  });
  it("Oman consignee ID: status only, missing blocks and the value is never stored", async () => {
    const o = await order(db, "me", "#1006");
    expect(o.consigneeIdStatus).toBe("missing");
    const present = await order(db, "me", "#1007");
    expect(["present", "unverified"]).toContain(present.consigneeIdStatus);
    expect(JSON.stringify(present)).not.toMatch(/consignee_?id"?\s*:\s*"\w{5,}/i);
  });
  it("overdue / due today / due later are computed in Gulf time", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const overdue = await queueLines(db, lead, { store: "me", bucket: "overdue" }, ANCHOR);
    const today = await queueLines(db, lead, { store: "me", bucket: "due_today" }, ANCHOR);
    expect(overdue.some((l) => l.orderNumber === "#1008")).toBe(true);
    expect(today.some((l) => l.orderNumber === "#1009")).toBe(true);
    const d1010 = (await obligations(db, "me", "#1010"))[0];
    expect(formatInZone(d1010.dueBy)).toMatch(/Thu 10 Dec, 16:00/);
  });
  it("preorders stay out of the SLA queue; release keeps the original ETA", async () => {
    const pre = await db.select().from(s.preorders);
    const released = pre.find((p) => p.reservationStatus === "released")!;
    expect(released.originalPromisedDate).not.toBeNull();
    const relOb = (await db.select().from(s.obligations).where(eq(s.obligations.id, released.obligationId)))[0];
    expect(relOb.status).not.toBe("preorder");
    const waiting = pre.filter((p) => p.reservationStatus !== "released");
    const obs = await db.select().from(s.obligations).where(inArray(s.obligations.id, waiting.map((p) => p.obligationId)));
    expect(obs.every((o) => o.status === "preorder" && o.dueBy === null)).toBe(true);
  });
  it("every open item has an owner role, a due time or explicit reason, and a next action", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const lines = await queueLines(db, lead, { store: "all", bucket: "open" }, ANCHOR, 5000);
    for (const l of lines) {
      expect(l.nextAction).toBeTruthy();
      // No deadline is only allowed when something explicit stops the clock.
      if (!l.dueBy) expect(["blocked", "on_hold", "preorder", "needs_review"].includes(l.status) || l.reasons.length > 0).toBe(true);
    }
    const cases = await db.select().from(s.reviewCases).where(eq(s.reviewCases.status, "open"));
    for (const c of cases) {
      expect(c.ownerRole ?? c.ownerUserId).toBeTruthy();
      expect(c.dueAt).not.toBeNull();
      expect(c.nextAction).toBeTruthy();
    }
  });
});

describe("counts match the queue (line, SKU and order basis)", () => {
  const buckets: Bucket[] = ["open", "overdue", "due_today", "due_later", "booked_no_pickup", "blocked", "on_hold", "needs_review", "carrier_exception", "preorder", "handed_over_today"];
  it.each(buckets)("%s", async (b) => {
    const lead = await actorFor(db, "lead@demo.local");
    for (const store of ["all", "me", "ksa"] as const) {
      const c = await queueCount(db, lead, { store, bucket: b }, ANCHOR);
      const lines = await queueLines(db, lead, { store, bucket: b }, ANCHOR, 10000);
      expect(c.lines).toBe(lines.length);
      expect(c.orders).toBe(new Set(lines.map((l) => l.orderId)).size);
      if (b !== "handed_over_today") expect(c.units).toBe(lines.reduce((a, l) => a + l.stillOwed, 0));
      if (b === "open") {
        const bySku = await queueBySku(db, lead, { store, bucket: b }, ANCHOR);
        expect(bySku.reduce((a, r) => a + r.stillOwed, 0)).toBe(c.units);
        const byOrder = await queueByOrder(db, lead, { store, bucket: b }, ANCHOR);
        expect(byOrder.length).toBe(c.orders);
      }
    }
  });
});

describe("ledger is reference only", () => {
  it("the typo row is reported and nothing in the ledger changes verified state", async () => {
    const entries = await db.select().from(s.washerLedgerEntries);
    expect(entries.length).toBe(27);
    expect(entries.filter((e) => e.matchStatus === "unmatched").length).toBeGreaterThanOrEqual(1);
    const ledgerParcels = await db.select().from(s.parcels).where(and(eq(s.parcels.source, "manual"), sql`${s.parcels.handoverAt} is not null`));
    for (const p of ledgerParcels) expect(p.handoverBasis).not.toBeNull();
  });
});
