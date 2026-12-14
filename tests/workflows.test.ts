/**
 * Workflows, sync resilience, imports, RBAC, Alex without AI and the agent API.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { and, count, eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, obligations, order, schema as s } from "./helpers";
import { runShopifySync, freshness } from "@/sync/engine";
import { FixtureShopifySource } from "@/adapters/shopify/fixture";
import { DEFAULT_NORMALIZE } from "@/adapters/shopify/normalize";
import { httpJson, SourceHttpError } from "@/adapters/http";
import { SmsaSource } from "@/adapters/smsa/adapter";
import { buildDemo } from "@/fixtures/demo";
import { importManifest, importShopifyOrdersCsv, manifestRowsFromCsv } from "@/services/imports";
import * as A from "@/services/actions";
import { ForbiddenError } from "@/auth/rbac";
import { ValidationError } from "@/services/actor";
import { askAlex, generateBrief } from "@/alex/alex";
import * as T from "@/alex/tools";
import { authenticate, handle, AgentError } from "@/agent/api";
import { reconcile } from "@/reconcile/engine";

let db: DB;
beforeAll(async () => {
  db = await demoDb();
});

const countOf = async (table: typeof s.orders | typeof s.carrierEvents | typeof s.allocations) => (await db.select({ n: count() }).from(table))[0].n;
const ksaSource = (failMode: "throttle" | "unavailable" | "schema" | null, failAfterPages = 0) =>
  new FixtureShopifySource("ksa", buildDemo(ANCHOR).shopify.ksa, { ...DEFAULT_NORMALIZE, storeId: "ksa", codApprovedTag: "cod-approved" }, failMode, failAfterPages);

describe("sync resilience", () => {
  it("a throttled feed fails without advancing the watermark or erasing data, then shows stale", async () => {
    const [before] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-ksa"));
    const orders = await countOf(s.orders);
    const r = await runShopifySync(db, ksaSource("throttle"), { connectionId: "shopify-ksa", kind: "incremental" });
    expect(r.status).toBe("failed");
    expect(r.watermarkAdvanced).toBe(false);
    const [after] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-ksa"));
    expect(after.completedWatermark?.getTime()).toBe(before.completedWatermark?.getTime());
    expect(after.lastSuccessAt?.getTime()).toBe(before.lastSuccessAt?.getTime());
    expect(after.lastError).toMatch(/429/);
    expect(await countOf(s.orders)).toBe(orders);
    const later = new Date((after.lastSuccessAt ?? ANCHOR).getTime() + (after.staleAfterMinutes + 5) * 60000);
    expect(freshness(after, later).label).toBe("Stale");
  });
  it("a run that dies midway keeps what it wrote but holds the watermark", async () => {
    const [before] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-ksa"));
    const r = await runShopifySync(db, ksaSource("unavailable", 1), { connectionId: "shopify-ksa", kind: "backfill", pageSize: 5 });
    expect(r.status).toBe("failed");
    const [after] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-ksa"));
    expect(after.completedWatermark?.getTime()).toBe(before.completedWatermark?.getTime());
  });
  it("schema-invalid records are rejected: run is partial and coverage is marked incomplete", async () => {
    const r = await runShopifySync(db, ksaSource("schema"), { connectionId: "shopify-ksa", kind: "backfill" });
    expect(r.status).toBe("partial");
    expect(r.recordsRejected).toBeGreaterThan(0);
    expect(r.watermarkAdvanced).toBe(false);
    const [c] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-ksa"));
    expect(c.status).toBe("coverage_incomplete");
  });
  it("re-running a full backfill is idempotent (no duplicate orders, lines or obligations)", async () => {
    const before = { orders: await countOf(s.orders), obs: (await db.select({ n: count() }).from(s.obligations))[0].n };
    const r = await runShopifySync(db, ksaSource(null), { connectionId: "shopify-ksa", kind: "backfill" });
    expect(r.status).toBe("succeeded");
    await reconcile(db, { now: ANCHOR, force: true });
    expect(await countOf(s.orders)).toBe(before.orders);
    expect((await db.select({ n: count() }).from(s.obligations))[0].n).toBe(before.obs);
  });
});

describe("HTTP retries are bounded", () => {
  const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  it("retries 429 with Retry-After, then succeeds", async () => {
    let n = 0;
    const r = await httpJson({ url: "https://x.test", fetchImpl: async () => (++n <= 2 ? res(429, {}, { "retry-after": "1" }) : res(200, { ok: 1 })), sleep: async () => {} });
    expect(r.retries).toBe(2);
    expect(r.data).toEqual({ ok: 1 });
  });
  it("gives up after maxRetries on persistent 5xx", async () => {
    let n = 0;
    await expect(httpJson({ url: "https://x.test", maxRetries: 3, fetchImpl: async () => (n++, res(503)), sleep: async () => {} })).rejects.toBeInstanceOf(SourceHttpError);
    expect(n).toBe(4);
  });
  it("does not retry auth failures", async () => {
    let n = 0;
    await expect(httpJson({ url: "https://x.test", fetchImpl: async () => (n++, res(401)), sleep: async () => {} })).rejects.toBeInstanceOf(SourceHttpError);
    expect(n).toBe(1);
  });
  it("SMSA adapter: local scan times are converted with ScanTimeZone; a failed call is not evidence", async () => {
    const ok = new SmsaSource({
      connectionId: "smsa-ksa", carrierAccountId: "smsa-ksa", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Riyadh", sleep: async () => {},
      fetchImpl: async () => res(200, [{ AWB: "123", Reference: "KSA-1001", Scans: [{ ScanType: "PU", ScanDescription: "Picked up", ScanDateTime: "2026-12-08T10:00:00", ScanTimeZone: "+03:00", City: "Riyadh" }] }]),
    });
    const r = await ok.trackAwbs(["123", "999"]);
    expect(r.shipments[0].events[0].occurredAt.toISOString()).toBe("2026-12-08T07:00:00.000Z");
    expect(r.notFound).toEqual(["999"]);
    const down = new SmsaSource({ connectionId: "smsa-ksa", carrierAccountId: "smsa-ksa", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Riyadh", sleep: async () => {}, fetchImpl: async () => res(500) });
    const d = await down.trackAwbs(["123"]);
    expect(d.shipments).toEqual([]);
    expect(d.errors[0].awb).toBe("123");
  });
});

describe("imports", () => {
  it("manifest import reports bad rows (partial) and re-importing the same rows changes nothing", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const csv = [
      "carrier_account,awb,piece_id,store,order_number,sku,qty,shopify_line_id,declared_value,declared_currency,packed_at",
      "smsa-uae,2901010999,,me,#1010,FDM-0001,1,,,,",
      "smsa-uae,,,me,#1010,STR-0001,1,,,,",
      "smsa-uae,2901010998,,me,#9999,STR-0001,1,,,,",
    ].join("\n");
    const parsed = manifestRowsFromCsv(csv);
    const r1 = await importManifest(db, lead, { filename: "m.csv", rows: parsed.rows, parseErrors: parsed.errors });
    expect(r1.status).toBe("partial");
    expect(r1.rowsRejected).toBeGreaterThanOrEqual(2);
    const allocs = await countOf(s.allocations);
    await importManifest(db, lead, { filename: "m.csv", rows: parsed.rows, parseErrors: parsed.errors });
    expect(await countOf(s.allocations)).toBe(allocs);
  });
  it("Shopify Orders CSV import states its limits, never overwrites API-synced orders and skips orders older than 90 days", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const meOrder = await order(db, "me", "#1008");
    const id = meOrder.shopifyOrderId.split("/").pop();
    const csv = [
      "Name,Id,Created at,Financial Status,Lineitem quantity,Lineitem name,Lineitem sku,Shipping Country",
      `#1008,${id},2026-12-01 10:00:00 +0400,paid,1,Whatever,STR-0001,AE`,
      "#0902,,2026-11-01 10:00:00 +0400,paid,1,Bottle Washer Pro – White,BRZ0103,AE",
      "#0901,,2026-08-01 10:00:00 +0400,paid,1,Bottle Washer Pro – White,BRZ0103,AE",
    ].join("\n");
    const r = await importShopifyOrdersCsv(db, lead, { storeId: "me", filename: "orders_export.csv", csv }, ANCHOR);
    expect(r.limitsNote).toBeTruthy();
    expect(r.rowsAccepted).toBe(1);
    expect(r.errors.some((e) => /already synced/.test(e.message))).toBe(true);
    // Placed before the 90-day window (window starts 10 Sep 2026 for the 9 Dec anchor): skipped, not imported.
    expect(r.errors).toContainEqual(expect.objectContaining({ message: "#0901: placed more than 90 days ago — skipped" }));
    expect((await db.select().from(s.orders).where(and(eq(s.orders.storeId, "me"), eq(s.orders.orderNumber, "#0901")))).length).toBe(0);
    expect((await order(db, "me", "#0902")).importedVia).toBe("csv_import");
    const again = await order(db, "me", "#1008");
    expect(again.importedVia).not.toBe("csv_import");
  });
});

describe("RBAC and store scope", () => {
  it("Customer Service cannot record packing; Warehouse cannot approve restock", async () => {
    const cs = await actorFor(db, "cs@demo.local");
    const wh = await actorFor(db, "warehouse.me@demo.local");
    const ob = (await obligations(db, "me", "#1009"))[0];
    await expect(A.recordPacking(db, cs, { obligationId: ob.id, carrierAccountId: "smsa-uae", awb: "2900000001", qty: 1 })).rejects.toBeInstanceOf(ForbiddenError);
    const [p] = await db.select().from(s.restockProposals).where(eq(s.restockProposals.status, "proposed")).limit(1);
    if (p) await expect(A.decideRestockProposal(db, wh, { proposalId: p.id, decision: "approved" })).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("a store-scoped user cannot act on the other store", async () => {
    const whMe = await actorFor(db, "warehouse.me@demo.local");
    const ksaOb = (await obligations(db, "ksa", "#1001"))[0];
    await expect(A.placeHold(db, whMe, { obligationId: ksaOb.id, reasonCode: "other", reason: "x" })).rejects.toThrow();
  });
  it("the person who submitted evidence cannot review it", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const parcel = (await db.select().from(s.parcels).where(and(eq(s.parcels.storeId, "me"), sql`${s.parcels.handoverAt} is null`, eq(s.parcels.pieceId, ""))).limit(1))[0];
    await A.submitHandoverProof(db, lead, { parcelId: parcel.id, handoverAt: new Date(ANCHOR.getTime() - 3600000), summary: "Signed pickup sheet" });
    const [ev] = await db.select().from(s.evidence).where(and(eq(s.evidence.parcelId, parcel.id), eq(s.evidence.reviewStatus, "pending")));
    await expect(A.reviewEvidence(db, lead, { evidenceId: ev.id, decision: "accepted" })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("workflows", () => {
  it("hold → on hold; release → back in the queue; all audited", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const ob = (await obligations(db, "me", "#1010"))[0];
    await A.placeHold(db, lead, { obligationId: ob.id, reasonCode: "customer_request", reason: "Customer asked to wait" });
    expect((await obligations(db, "me", "#1010"))[0].status).toBe("on_hold");
    const [h] = await db.select().from(s.holds).where(and(eq(s.holds.obligationId, ob.id), eq(s.holds.active, true)));
    await A.releaseHold(db, lead, { holdId: h.id, note: "Customer confirmed" });
    expect((await obligations(db, "me", "#1010"))[0].status).not.toBe("on_hold");
    const audit = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, h.id));
    expect(audit.length).toBeGreaterThanOrEqual(2);
  });
  it("preorder: ETA changes keep the original promise; release starts the SLA clock", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    // A non-washer preorder (the Black washer is out of stock, so it would correctly stay blocked).
    const [{ p: pre }] = await db
      .select({ p: s.preorders })
      .from(s.preorders)
      .innerJoin(s.obligations, eq(s.obligations.id, s.preorders.obligationId))
      .where(sql`${s.preorders.reservationStatus} <> 'released' and ${s.preorders.originalPromisedDate} is not null and ${s.obligations.isWasher} = false`)
      .limit(1);
    const original = pre.originalPromisedDate;
    await A.updatePreorderEta(db, lead, { obligationId: pre.obligationId, currentPromisedDate: "2027-01-20", reason: "Supplier delay" });
    await A.releasePreorder(db, lead, { obligationId: pre.obligationId });
    const [after] = await db.select().from(s.preorders).where(eq(s.preorders.id, pre.id));
    expect(after.originalPromisedDate).toBe(original);
    expect(after.currentPromisedDate).toBe("2027-01-20");
    const [ob] = await db.select().from(s.obligations).where(eq(s.obligations.id, pre.obligationId));
    expect(ob.status).not.toBe("preorder");
    expect(ob.dueBy).not.toBeNull();
  });
  it("split fulfillment on a 1-unit, 2-SKU bundle records owed components", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    // Find any open bundle line without an active split.
    const rows = await db.execute(sql`select ob.line_id from obligations ob where ob.is_bundle_component and ob.still_owed_qty > 0 and ob.booked_qty = 0 and ob.status in ('ready','blocked')
      and not exists (select 1 from fulfillment_splits f where f.line_id = ob.line_id and f.status <> 'voided')
      group by ob.line_id having count(*) >= 2 and bool_and(ob.still_owed_qty > 0) limit 1`);
    const list = (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as { line_id: string }[];
    if (!list.length) return;
    const obs = await db.select().from(s.obligations).where(eq(s.obligations.lineId, list[0].line_id));
    const shipSku = obs.find((o) => !o.isWasher)!.componentSku;
    const r = await A.recordSplit(db, lead, { lineId: list[0].line_id, shipNow: obs.map((o) => ({ componentSku: o.componentSku, qty: o.componentSku === shipSku ? 1 : 0 })), reason: "Washer out of stock" });
    expect(r.plan.deferred.length).toBe(1);
    const [split] = await db.select().from(s.fulfillmentSplits).where(eq(s.fulfillmentSplits.lineId, list[0].line_id));
    expect(split.deferred[0].qty).toBe(1);
  });
});

describe("Alex works read-only, without AI, with resolvable links and minimal data", () => {
  it("answers deterministically when no API key is configured", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const r = await askAlex(db, lead, "what is overdue?", { store: "all" });
    expect(r.answer.length).toBeGreaterThan(20);
    const b = await generateBrief(db, lead, { slot: "adhoc", store: "all" });
    expect(b.mode).toBe("deterministic");
    expect(b.summary).toMatch(/\/queue|\/orders\//);
  });
  it("every link in tool output resolves to a real record in the user's stores", async () => {
    const wh = await actorFor(db, "warehouse.me@demo.local");
    const out = await T.toolListQueue(db, wh, { bucket: "open", store: "all", limit: 50 });
    expect(out.rows.length).toBeGreaterThan(0);
    for (const row of out.rows) {
      const id = row.link.replace("/orders/", "");
      const [o] = await db.select().from(s.orders).where(eq(s.orders.id, id));
      expect(o?.storeId).toBe("me");
      expect(row).toMatchObject({ store: "ME" });
      for (const k of ["order", "sku", "qtyOwed", "owner", "dueBy", "reason", "link"]) expect(row).toHaveProperty(k);
    }
    expect(out.freshness.length).toBeGreaterThan(0);
  });
  it("tool payloads carry no customer contact, address, payment or ID fields", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const json = JSON.stringify([await T.toolGetOrder(db, lead, { orderNumber: "1006", store: "me" }), await T.toolListQueue(db, lead, { bucket: "open", store: "all", limit: 50 })]);
    expect(json).not.toMatch(/"(email|phone|address1|address|firstName|lastName|customer|gateway|consigneeId)"\s*:/i);
  });
});

describe("agent API", () => {
  it("authenticates hashed bearer tokens, scopes by user, and rejects revoked/malformed tokens", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const wh = await actorFor(db, "warehouse.me@demo.local");
    const t = await A.createApiToken(db, lead, { label: "test agent", userId: wh.id! });
    const stored = await db.select().from(s.apiTokens).where(eq(s.apiTokens.id, t.id));
    expect(stored[0].tokenHash).not.toContain(t.token);
    const { actor } = await authenticate(db, `Bearer ${t.token}`);
    expect(actor.storeIds).toEqual(["me"]);
    const summary = (await handle(db, actor, ["summary"], new URLSearchParams())) as { freshness: unknown[] };
    expect(summary.freshness.length).toBeGreaterThan(0);
    await expect(handle(db, actor, ["queue"], new URLSearchParams("bucket=nope"))).rejects.toBeInstanceOf(AgentError);
    await A.revokeApiToken(db, lead, { tokenId: t.id });
    await expect(authenticate(db, `Bearer ${t.token}`)).rejects.toMatchObject({ status: 401 });
    await expect(authenticate(db, "Bearer nope")).rejects.toMatchObject({ status: 401 });
  });
});

describe("worker", () => {
  it("schedules each slot once (dedupe), runs jobs and retries failures with backoff", async () => {
    const { schedule, workOnce, enqueue } = await import("@/worker/jobs");
    const at = new Date("2026-12-09T05:40:00Z"); // 09:40 GST Wednesday → morning brief window
    expect(await schedule(db, at, 30)).toEqual(["sync_all", "brief 09:30"]);
    expect(await schedule(db, new Date(at.getTime() + 60000), 30)).toEqual([]);
    await enqueue(db, "bogus" as never, {}, { maxAttempts: 1 });
    while (await workOnce(db, "test-worker")) {}
    const jobs = await db.select().from(s.jobs);
    expect(jobs.filter((j) => j.type !== "bogus").every((j) => j.status === "done")).toBe(true);
    expect(jobs.find((j) => j.type === "bogus")?.status).toBe("failed");
    const briefs = await db.select().from(s.alexBriefs).where(eq(s.alexBriefs.runSlot, "09:30"));
    expect(briefs.length).toBe(1);
  });
});
