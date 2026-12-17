/**
 * Resumable, time-budgeted sync (Vercel Hobby: 60 s functions). PGlite + mocked fetch; no
 * network. Covers: Shopify passes continued across budget-limited runs (cursor saved,
 * watermark only at the end, no duplicates), the operations window (only orders placed in the
 * last 90 days are fetched, upserted or re-read; no any-age pass), an expired cursor, the
 * tick's total budget, the Sources page "Sync now" rule, and carrier sync batches.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { count, eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { freshDb, schema as s } from "./helpers";
import { bootstrapConfig } from "@/services/bootstrap";
import { MAX_REREAD_ATTEMPTS, runCarrierSync, runShopifySync } from "@/sync/engine";
import { FixtureShopifySource } from "@/adapters/shopify/fixture";
import { DEFAULT_NORMALIZE } from "@/adapters/shopify/normalize";
import { ShopifyGraphqlSource, nextPageSize } from "@/adapters/shopify/adapter";
import { ORDER_QUERY, ORDERS_BY_ID_QUERY, ORDERS_PAGE_SIZE, ORDERS_QUERY, buildOrdersSearch } from "@/adapters/shopify/query";
import { reconcile } from "@/reconcile/engine";
import { cleanTrackingNumber } from "@/domain/awb";
import { carrierFromCompany, fulfillmentCarrier, isOtherCarrierCompany, loadRoutingContext } from "@/sync/writer";
import { opsWindowStart } from "@/domain/window";
import { estimateQueryCost } from "@/adapters/shopify/cost";
import { SmsaSource } from "@/adapters/smsa/adapter";
import { budgetedHttpOptions, httpJson, SourceHttpError, SyncBudgetError } from "@/adapters/http";
import type { ShopifySource } from "@/adapters/types";
import { describeOutcome, syncAll, syncNowButton, syncProgressText } from "@/services/sync";
import { enqueue, jobTypesFor, runJob, workOnce } from "@/worker/jobs";

// These tests check the import window at its widest setting (90 days); the default is 60.
beforeAll(() => {
  process.env.OPS_WINDOW_DAYS = "90";
});
afterAll(() => {
  delete process.env.OPS_WINDOW_DAYS;
});

const DAY = 86400000;
const NOW = Date.now();
const normalize = { ...DEFAULT_NORMALIZE, storeId: "me", codApprovedTag: "cod-approved" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A schema-valid Admin GraphQL order node (synthetic; no customer data). */
function node(n: number, o: { created: number; updated: number; fulfilled?: boolean; lines?: number }) {
  const lines = o.lines ?? 1;
  const lineId = (i: number) => `gid://shopify/LineItem/7${n}${i}`;
  return {
    id: `gid://shopify/Order/7${String(n).padStart(6, "0")}`,
    name: `#T${n}`,
    createdAt: new Date(o.created).toISOString(),
    updatedAt: new Date(o.updated).toISOString(),
    processedAt: new Date(o.created).toISOString(),
    test: false,
    cancelledAt: null,
    cancelReason: null,
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: o.fulfilled ? "FULFILLED" : "UNFULFILLED",
    paymentGatewayNames: ["shopify_payments"],
    tags: [],
    customAttributes: [],
    shippingAddress: { countryCodeV2: "AE", city: "Dubai", address1: "Synthetic 1", phone: "+000" },
    transactions: [],
    lineItems: {
      pageInfo: { hasNextPage: false },
      nodes: Array.from({ length: lines }, (_, i) => ({
        id: lineId(i),
        sku: "BRZ0103",
        name: "Bottle Washer Pro – White",
        quantity: 1,
        currentQuantity: 1,
        unfulfilledQuantity: o.fulfilled ? 0 : 1,
        requiresShipping: true,
        variant: { id: "gid://shopify/ProductVariant/1" },
        originalUnitPriceSet: null,
        sellingPlan: null,
        customAttributes: [],
        lineItemGroup: null,
      })),
    },
    refunds: [],
    fulfillments: o.fulfilled
      ? [{ id: `gid://shopify/Fulfillment/7${n}`, status: "SUCCESS", createdAt: new Date(o.updated).toISOString(), trackingInfo: [], fulfillmentLineItems: { nodes: [{ quantity: 1, lineItem: { id: lineId(0) } }] } }]
      : [],
  };
}

/**
 * 20 recent orders (some fulfilled) and #T26 placed 89 days ago: inside the 90-day window (21).
 * Outside it: 3 old open unfulfilled (400 days), 2 old fulfilled (500 days) and #T27 placed 91
 * days ago but changed 2 days ago (an updated_at-only search would return it).
 */
function storeNodes() {
  const nodes = [];
  for (let i = 1; i <= 20; i++) nodes.push(node(i, { created: NOW - (40 - i) * DAY, updated: NOW - (30 - i) * DAY, fulfilled: i % 3 === 0 }));
  for (let i = 21; i <= 23; i++) nodes.push(node(i, { created: NOW - 400 * DAY, updated: NOW - 300 * DAY + i * 60000 }));
  for (let i = 24; i <= 25; i++) nodes.push(node(i, { created: NOW - 500 * DAY, updated: NOW - 300 * DAY, fulfilled: true }));
  nodes.push(node(26, { created: NOW - 89 * DAY, updated: NOW - 5 * DAY }));
  nodes.push(node(27, { created: NOW - 91 * DAY, updated: NOW - 2 * DAY }));
  return nodes;
}
const IN_WINDOW = 21;
/** Newest updatedAt among the orders placed inside the window (the watermark after the first import). */
const windowMaxUpdated = (nodes: ReturnType<typeof node>[]) =>
  Math.max(...nodes.filter((n) => new Date(n.createdAt) >= opsWindowStart(new Date())).map((n) => new Date(n.updatedAt).getTime()));

/** A fake clock that moves `stepMs` every time the source fetches a page. */
function timed(source: ShopifySource, stepMs: number) {
  const clock = { t: 1_000_000 };
  const wrapped: ShopifySource = {
    storeId: source.storeId,
    mode: source.mode,
    checkConnection: () => source.checkConnection(),
    fetchOrdersPage: async (a) => {
      clock.t += stepMs;
      return source.fetchOrdersPage(a);
    },
  };
  return { source: wrapped, clock: () => clock.t };
}

let db: DB;
beforeEach(async () => {
  db = await freshDb();
  await bootstrapConfig(db, { mode: "live" });
});

const conn = async (id: string) => (await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, id)))[0];
const orderCount = async () => (await db.select({ n: count() }).from(s.orders))[0].n;

describe("Shopify sync is resumable and time-budgeted", () => {
  it("continues across budget-limited runs: cursor saved, watermark only at the end, no duplicates, only the last 90 days", async () => {
    const nodes = storeNodes();
    const { source, clock } = timed(new FixtureShopifySource("me", nodes, normalize), 10_000);
    // 25 s budget, 10 s per page: two pages per run.
    const run = () => runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry", pageSize: 5, budgetMs: 25_000, clock });

    const first = await run();
    expect(first.status).toBe("partial");
    expect(first.inProgress).toBe(true);
    expect(first.notes).toContain("Imported 10 orders so far — continuing on the next sync");
    let c = await conn("shopify-me");
    // One step only: orders placed in the operations window (no any-age pass).
    expect(c.syncPassStep).toBe("initial_recent");
    expect(c.syncCursor).toBeTruthy();
    // Newest-first: the saved search carries its sort, so a saved oldest-first position is never reused.
    expect(c.syncPassQuery).toMatch(/^created_at:>='\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z' \| newest first$/);
    const passStartedAt = c.syncPassStartedAt!.getTime();
    expect(c.syncPassSince!.getTime()).toBe(opsWindowStart(new Date()).getTime());
    expect(c.syncPassRecords).toBe(10);
    expect(c.completedWatermark).toBeNull();
    expect(c.status).toBe("coverage_incomplete");
    expect(syncProgressText(c)).toMatch(/^Importing orders placed since \d{4}-\d{2}-\d{2}: 10 orders so far — continuing on the next sync\.$/);
    expect(first.notes[0]).toMatch(/^First import: orders placed in the last 90 days \(since \d{4}-\d{2}-\d{2}\), most recently changed first; older orders are not imported$/);
    // The first pages hold the most recently changed orders (new orders, fresh tracking).
    const firstTen = (await db.select({ u: s.orders.sourceUpdatedAt }).from(s.orders)).map((x) => x.u.getTime()).sort((a, b) => a - b);
    const newestTen = nodes.filter((n) => new Date(n.createdAt) >= opsWindowStart(new Date())).map((n) => new Date(n.updatedAt).getTime()).sort((a, b) => b - a).slice(0, 10).sort((a, b) => a - b);
    expect(firstTen).toEqual(newestTen);
    expect(describeOutcome(first, "Continue sync")).toMatch(/^Imported 10 orders so far — continuing on the next sync\. Press “Continue sync”/);
    expect(describeOutcome(first)).toBe("Imported 10 orders so far — continuing on the next sync. It carries on with the automatic sync.");

    const outcomes = [first];
    for (let i = 0; i < 10 && outcomes.at(-1)!.inProgress; i++) {
      const before = await conn("shopify-me");
      const o = await run();
      outcomes.push(o);
      if (o.inProgress) {
        const after = await conn("shopify-me");
        // The watermark never moves while a pass is unfinished.
        expect(after.completedWatermark).toBeNull();
        expect(after.syncPassRecords).toBeGreaterThan(before.syncPassRecords ?? 0);
      }
    }
    const last = outcomes.at(-1)!;
    expect(outcomes.length).toBeGreaterThan(2);
    expect(last.status).toBe("succeeded");
    expect(last.inProgress).toBe(false);
    expect(outcomes.flatMap((o) => o.notes).some((n) => /any age|unfulfilled/.test(n))).toBe(false);

    c = await conn("shopify-me");
    // 20 recent + the 89-day-old order; every order placed more than 90 days ago is left out.
    expect(await orderCount()).toBe(IN_WINDOW);
    const numbers = (await db.select({ n: s.orders.orderNumber }).from(s.orders)).map((x) => x.n);
    expect(numbers).toContain("#T26");
    for (const old of ["#T21", "#T22", "#T23", "#T24", "#T25", "#T27"]) expect(numbers).not.toContain(old);
    // Newest-first pass: the watermark is the pass's start (orders changed during it are re-read by the next incremental).
    expect(c.completedWatermark?.getTime()).toBe(passStartedAt);
    expect(c.completedWatermark!.getTime()).toBeGreaterThan(windowMaxUpdated(nodes));
    expect(c.syncPassStep).toBeNull();
    expect(c.syncCursor).toBeNull();
    expect(c.lastSuccessAt).not.toBeNull();
    expect(c.oldestCoveredAt!.getTime()).toBeGreaterThan(NOW - 91 * DAY);
    expect(c.coverageNotes).toMatch(/^First Shopify import: orders placed since \d{4}-\d{2}-\d{2} \(last 90 days\)\.$/);
    const runs = await db.select().from(s.syncRuns).where(eq(s.syncRuns.connectionId, "shopify-me"));
    expect(runs.filter((r) => r.watermarkAdvanced)).toHaveLength(1);

    // Re-running is idempotent, and the next pass is incremental from the watermark (minus overlap).
    const again = await run();
    expect(again.status).toBe("succeeded");
    expect(await orderCount()).toBe(IN_WINDOW);
    const lastRun = (await db.select().from(s.syncRuns).where(eq(s.syncRuns.id, again.runId)))[0];
    expect(lastRun.cursorFrom?.getTime()).toBe(passStartedAt - 15 * 60000);
  });

  it("a run that is killed mid-pass resumes after the last saved page", async () => {
    const nodes = storeNodes();
    const fx = new FixtureShopifySource("me", nodes, normalize, "throttle", 2);
    const r1 = await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "incremental", pageSize: 5 });
    expect(r1.status).toBe("failed");
    const c = await conn("shopify-me");
    expect(c.syncCursor).toBe("10");
    expect(c.syncPassRecords).toBe(10);
    expect(c.completedWatermark).toBeNull();
    const seenCursors: (string | null)[] = [];
    const ok = new FixtureShopifySource("me", nodes, normalize);
    const spy: ShopifySource = { storeId: "me", mode: "demo", checkConnection: () => ok.checkConnection(), fetchOrdersPage: (a) => (seenCursors.push(a.cursor), ok.fetchOrdersPage(a)) };
    const r2 = await runShopifySync(db, spy, { connectionId: "shopify-me", kind: "incremental", pageSize: 5 });
    expect(seenCursors[0]).toBe("10");
    expect(r2.status).toBe("succeeded");
    expect(await orderCount()).toBe(IN_WINDOW);
  });

  it("a pass that runs out of time before its first page saves nothing wrong and says it continues", async () => {
    const r = await runShopifySync(db, new FixtureShopifySource("me", storeNodes(), normalize), { connectionId: "shopify-me", kind: "retry", budgetMs: 1000 });
    expect(r.status).toBe("partial");
    expect(r.inProgress).toBe(true);
    expect(r.notes.at(-1)).toBe("Imported 0 orders so far — continuing on the next sync");
    expect((await conn("shopify-me")).completedWatermark).toBeNull();
  });
});

// ---------------------------------------------------------------- live adapter (mocked fetch)

interface Sent {
  op: string;
  variables: Record<string, any>;
}
function mockShop(nodes: ReturnType<typeof node>[], hooks: { badCursor?: string; full?: Record<string, unknown>; requestedCost?: number; throttleOrder?: (call: number) => boolean } = {}) {
  let orderCalls = 0;
  const sent: Sent[] = [];
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const op = /query\s+(\w+)/.exec(body.query)?.[1] ?? "?";
    sent.push({ op, variables: body.variables });
    if (/\bmutation\b/.test(body.query)) throw new Error("mutation sent");
    const cost = { requestedQueryCost: hooks.requestedCost ?? 300, actualQueryCost: 50, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1900, restoreRate: 100 } };
    if (op === "Identity") return json({ data: { shop: { name: "T", myshopifyDomain: "t.myshopify.com", currencyCode: "AED", ianaTimezone: "Asia/Dubai" }, currentAppInstallation: { accessScopes: [{ handle: "read_orders" }, { handle: "read_all_orders" }] } } });
    if (op === "Order") {
      orderCalls++;
      // Shopify's cost bucket is empty: refilling it would take 10 s (1000 / 2 / 50 per s).
      if (hooks.throttleOrder?.(orderCalls)) return json({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }], extensions: { cost: { requestedQueryCost: 713, throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 0, restoreRate: 50 } } } });
      return json({ data: { order: hooks.full?.[body.variables.id] ?? null }, extensions: { cost } });
    }
    if (op === "OrdersById") {
      const ids = body.variables.ids as string[];
      return json({ data: { nodes: ids.map((id) => nodes.find((n) => n.id === id) ?? null) }, extensions: { cost } });
    }
    const v = body.variables as { first: number; after: string | null; query: string | null; reverse?: boolean };
    if (hooks.badCursor && v.after === hooks.badCursor) return json({ errors: [{ message: "Invalid cursor for current pagination sort.", extensions: { code: "BAD_REQUEST" } }] });
    const q = v.query ?? "";
    const since = /updated_at:>='([^']+)'/.exec(q)?.[1];
    const placed = /created_at:>='([^']+)'/.exec(q)?.[1];
    const list = nodes
      .filter((n) => (!since || n.updatedAt >= new Date(since).toISOString()) && (!placed || n.createdAt >= new Date(placed).toISOString()))
      .sort((a, b) => (v.reverse ? -1 : 1) * a.updatedAt.localeCompare(b.updatedAt));
    const start = v.after ? Number(v.after.replace("c", "")) : 0;
    const page = list.slice(start, start + v.first);
    const next = start + page.length;
    const edges = page.map((n, i) => ({ cursor: `c${start + i + 1}`, node: n }));
    return json({ data: { orders: { pageInfo: { hasNextPage: next < list.length, endCursor: page.length ? `c${next}` : null }, edges } }, extensions: { cost } });
  };
  const source = new ShopifyGraphqlSource({ storeId: "me", shopDomain: "t.myshopify.com", apiVersion: "2026-10", accessToken: "test-token", normalize, fetchImpl, sleep: async () => {} });
  return { source, sent };
}

describe("first import window (live adapter, mocked Shopify)", () => {
  it("the first import reads only orders placed in the last 90 days (one created_at search, no any-age pass)", async () => {
    const nodes = storeNodes();
    const { source, sent } = mockShop(nodes);
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry" });
    expect(r.status).toBe("succeeded");
    const queries = [...new Set(sent.filter((x) => x.op === "Orders").map((x) => x.variables.query))];
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/^created_at:>='\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z'$/);
    const start = new Date(/'(.+)'/.exec(queries[0])![1]).getTime();
    expect(start).toBe(opsWindowStart(new Date()).getTime());
    expect(start).toBeGreaterThan(NOW - 90 * DAY);
    expect(start).toBeLessThanOrEqual(NOW - 89 * DAY);
    expect(sent.some((x) => /status:open|fulfillment_status/.test(String(x.variables.query ?? "")))).toBe(false);
    expect(sent.every((x) => x.op !== "Orders" || x.variables.first <= 50)).toBe(true);
    // 89 days old: in. 91, 400 and 500 days old (open or not): out.
    const numbers = (await db.select({ n: s.orders.orderNumber }).from(s.orders)).map((x) => x.n);
    expect(numbers).toContain("#T26");
    for (const old of ["#T21", "#T22", "#T23", "#T24", "#T25", "#T27"]) expect(numbers).not.toContain(old);
    expect(await orderCount()).toBe(IN_WINDOW);
    const c = await conn("shopify-me");
    expect(c.status).toBe("connected");
    expect(c.completedWatermark!.getTime()).toBeGreaterThan(windowMaxUpdated(nodes));
    expect(c.completedWatermark!.getTime()).toBeLessThanOrEqual(Date.now());
    // Newest first on the wire (Shopify `reverse: true`).
    expect(sent.filter((x) => x.op === "Orders").every((x) => x.variables.reverse === true)).toBe(true);

    // Incremental: changed since the watermark AND placed in the window. #T27 (91 days old,
    // changed 2 days ago) is newer than the watermark but is still not fetched.
    sent.length = 0;
    const r2 = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r2.status).toBe("succeeded");
    const inc = [...new Set(sent.filter((x) => x.op === "Orders").map((x) => x.variables.query))];
    expect(inc).toHaveLength(1);
    expect(inc[0]).toMatch(/^created_at:>='[^']+' updated_at:>='[^']+'$/);
    expect(await orderCount()).toBe(IN_WINDOW);
    expect((await db.select({ n: s.orders.orderNumber }).from(s.orders)).map((x) => x.n)).not.toContain("#T27");
  });

  it("migration 0011 re-reads every order of the window once (new carrier rules), then incremental syncs resume", async () => {
    const nodes = storeNodes();
    const { source, sent } = mockShop(nodes);
    expect((await runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry" })).status).toBe("succeeded");
    const before = await conn("shopify-me");
    // An order whose Shopify data did not change since: an incremental sync never reads it again.
    await db.update(s.orders).set({ financialStatus: "STALE" }).where(eq(s.orders.orderNumber, "#T3"));
    await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect((await db.select().from(s.orders).where(eq(s.orders.orderNumber, "#T3")))[0].financialStatus).toBe("STALE");

    // Apply the data migration as the deploy does.
    const file = readFileSync(join(process.cwd(), "drizzle", "0011_reread_shopify_window.sql"), "utf8");
    for (const stmt of file.split("--> statement-breakpoint")) if (stmt.trim()) await db.execute(sql.raw(stmt));
    const started = await conn("shopify-me");
    expect(started.syncPassStep).toBe("full");
    // A carrier connection or a store still importing is left alone.
    expect((await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.kind, "smsa"))).every((c) => c.syncPassStep !== "full")).toBe(true);

    // The next ordinary sync tick continues the full pass: every order of the window is read again.
    sent.length = 0;
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.status).toBe("succeeded");
    const queries = [...new Set(sent.filter((x) => x.op === "Orders").map((x) => x.variables.query))];
    expect(queries).toEqual([expect.stringMatching(/^created_at:>='[^']+'$/)]);
    expect((await db.select().from(s.orders).where(eq(s.orders.orderNumber, "#T3")))[0].financialStatus).toBe("PAID");
    expect(await orderCount()).toBe(IN_WINDOW);
    const after = await conn("shopify-me");
    expect(after.syncPassStep).toBeNull();
    expect(after.completedWatermark!.getTime()).toBeGreaterThanOrEqual(before.completedWatermark!.getTime());

    // Applying it again on a store with a pass in progress changes nothing.
    await db.update(s.sourceConnections).set({ syncPassStep: "incremental" }).where(eq(s.sourceConnections.id, "shopify-me"));
    for (const stmt of file.split("--> statement-breakpoint")) if (stmt.trim()) await db.execute(sql.raw(stmt));
    expect((await conn("shopify-me")).syncPassStep).toBe("incremental");
  });

  it("an order placed before the window is never upserted, even if a source returns it", async () => {
    // A source that ignores the created_at floor (returns every order).
    const fx = new FixtureShopifySource("me", storeNodes(), normalize);
    const leaky: ShopifySource = { storeId: "me", mode: "live", checkConnection: () => fx.checkConnection(), fetchOrdersPage: (a) => fx.fetchOrdersPage({ ...a, createdSince: null }) };
    const r = await runShopifySync(db, leaky, { connectionId: "shopify-me", kind: "retry", pageSize: 50 });
    expect(r.status).toBe("succeeded");
    expect(r.recordsSeen).toBe(27);
    expect(r.recordsUpserted).toBe(IN_WINDOW);
    expect(await orderCount()).toBe(IN_WINDOW);
  });

  it("an order on the re-read list that turns out to be older than 90 days is dropped, not imported", async () => {
    const old = node(27, { created: NOW - 91 * DAY, updated: NOW - 2 * DAY });
    const { source, sent } = mockShop([], { full: { [old.id]: old } });
    await db
      .update(s.sourceConnections)
      .set({ completedWatermark: new Date(NOW - DAY), syncRetryOrders: [{ id: old.id, label: "#T27", reason: "rejected: schema", attempts: 0, firstSeenAt: new Date(NOW - DAY).toISOString() }], status: "coverage_incomplete" })
      .where(eq(s.sourceConnections.id, "shopify-me"));
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(sent.filter((x) => x.op === "Order")).toHaveLength(1);
    expect(r.notes).toContain("Order #T27 was placed more than 90 days ago; not imported and removed from the re-read list");
    expect(await orderCount()).toBe(0);
    const c = await conn("shopify-me");
    expect(c.syncRetryOrders).toBeNull();
    expect(c.status).toBe("connected");
  });

  it("a first import saved mid-way by the old version (any-age step) continues as the 90-day import from its start", async () => {
    const nodes = storeNodes();
    const { source, sent } = mockShop(nodes);
    await db
      .update(s.sourceConnections)
      .set({ syncPassStep: "initial_open", syncCursor: "c3", syncPassQuery: "status:open -fulfillment_status:fulfilled", syncPassSince: opsWindowStart(new Date()), syncPassStartedAt: new Date(NOW - DAY), syncPassRecords: 3, syncPassIssues: 0 })
      .where(eq(s.sourceConnections.id, "shopify-me"));
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.status).toBe("succeeded");
    const orders = sent.filter((x) => x.op === "Orders");
    expect(orders[0].variables.after).toBeNull();
    expect(orders.every((x) => /^created_at:>='[^']+'$/.test(x.variables.query))).toBe(true);
    expect(await orderCount()).toBe(IN_WINDOW);
    expect((await conn("shopify-me")).syncPassStep).toBeNull();
  });

  it("a pass saved long ago (failed runs since) searches and writes only today's window; its old position is dropped", async () => {
    const nodes = storeNodes();
    // #T28: placed 120 days ago, inside the window the day the pass was saved.
    nodes.push(node(28, { created: NOW - 120 * DAY, updated: NOW - 3 * DAY }));
    const { source, sent } = mockShop(nodes);
    const oldSince = opsWindowStart(new Date(NOW - 35 * DAY));
    const oldQuery = buildOrdersSearch({ updatedSince: null, createdSince: oldSince });
    await db
      .update(s.sourceConnections)
      .set({ syncPassStep: "initial_recent", syncCursor: "c2", syncPassQuery: oldQuery, syncPassSince: oldSince, syncPassStartedAt: new Date(NOW - 35 * DAY), syncPassRecords: 2, syncPassIssues: 0 })
      .where(eq(s.sourceConnections.id, "shopify-me"));
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.status).toBe("succeeded");
    expect(r.notes.some((n) => /window moved on, so orders placed since \d{4}-\d{2}-\d{2} restarted from its beginning/.test(n))).toBe(true);
    const orders = sent.filter((x) => x.op === "Orders");
    expect(orders[0].variables.after).toBeNull();
    const today = opsWindowStart(new Date()).toISOString();
    expect(orders.every((x) => x.variables.query === `created_at:>='${today}'`)).toBe(true);
    const numbers = (await db.select({ n: s.orders.orderNumber }).from(s.orders)).map((x) => x.n);
    expect(numbers).not.toContain("#T28");
    expect(numbers).not.toContain("#T27");
    expect(await orderCount()).toBe(IN_WINDOW);

    // The writer's floor is today's window too, even when a source ignores the search.
    await db.delete(s.orders);
    const fx = new FixtureShopifySource("me", nodes, normalize);
    const leaky: ShopifySource = { storeId: "me", mode: "live", checkConnection: () => fx.checkConnection(), fetchOrdersPage: (a) => fx.fetchOrdersPage({ ...a, createdSince: null }) };
    await db
      .update(s.sourceConnections)
      .set({ completedWatermark: null, syncPassStep: "incremental", syncCursor: null, syncPassQuery: null, syncPassSince: new Date(NOW - 200 * DAY), syncPassStartedAt: new Date(NOW - 35 * DAY), syncPassRecords: 0, syncPassIssues: 0 })
      .where(eq(s.sourceConnections.id, "shopify-me"));
    await runShopifySync(db, leaky, { connectionId: "shopify-me", kind: "incremental", pageSize: 50 });
    const written = await db.select({ n: s.orders.orderNumber, at: s.orders.sourceCreatedAt }).from(s.orders);
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((o) => o.at >= opsWindowStart(new Date()))).toBe(true);
  });

  it("search strings and page cost stay within Shopify's limits; the page size adapts to the reported cost", () => {
    expect(buildOrdersSearch({ updatedSince: new Date("2026-09-15T06:00:00Z") })).toBe("updated_at:>='2026-09-15T06:00:00.000Z'");
    expect(buildOrdersSearch({ updatedSince: null, createdSince: new Date("2026-09-15T20:00:00Z") })).toBe("created_at:>='2026-09-15T20:00:00.000Z'");
    expect(buildOrdersSearch({ updatedSince: new Date("2026-12-14T06:00:00Z"), createdSince: new Date("2026-09-15T20:00:00Z") })).toBe("created_at:>='2026-09-15T20:00:00.000Z' updated_at:>='2026-12-14T06:00:00.000Z'");
    expect(buildOrdersSearch({ updatedSince: null })).toBeNull();
    expect(ORDERS_PAGE_SIZE).toBeGreaterThan(1);
    expect(estimateQueryCost(ORDERS_QUERY, { first: ORDERS_PAGE_SIZE })).toBeLessThan(1000);
    expect(estimateQueryCost(ORDERS_QUERY, { first: ORDERS_PAGE_SIZE + 1 })).toBeGreaterThanOrEqual(950);
    expect(estimateQueryCost(ORDER_QUERY)).toBeLessThan(1000);
    expect(ORDERS_QUERY).not.toMatch(/\bmutation\b/);
    // Cheaper than estimated → grow (at most 2× per page, cap 50); dearer → shrink.
    expect(nextPageSize(6, 50)).toBe(12);
    expect(nextPageSize(40, 100)).toBe(50);
    expect(nextPageSize(6, 1200)).toBe(4);
    expect(nextPageSize(6, null)).toBe(6);
  });

  it("an order with more lines than the list query reads is re-read on its own, not left incomplete", async () => {
    // Fulfilled, so it is read once (by the time-window step only).
    const big = node(1, { created: NOW - 2 * DAY, updated: NOW - DAY, lines: 12, fulfilled: true });
    const listed = { ...big, lineItems: { pageInfo: { hasNextPage: true }, nodes: big.lineItems.nodes.slice(0, 10) } };
    const { source, sent } = mockShop([listed as ReturnType<typeof node>], { full: { [big.id]: big } });
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry" });
    expect(r.status).toBe("succeeded");
    expect(sent.filter((x) => x.op === "Order")).toHaveLength(1);
    const lines = await db.select({ n: count() }).from(s.orderLines);
    expect(lines[0].n).toBe(12);
  });

  it("an expired saved cursor restarts that step (with a note) instead of failing for good", async () => {
    const nodes = storeNodes();
    const { source, sent } = mockShop(nodes, { badCursor: "stale-cursor" });
    await db
      .update(s.sourceConnections)
      .set({ syncPassStep: "initial_recent", syncCursor: "stale-cursor", syncPassSince: opsWindowStart(new Date()), syncPassStartedAt: new Date(NOW - DAY), syncPassRecords: 7, syncPassIssues: 0 })
      .where(eq(s.sourceConnections.id, "shopify-me"));
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.status).toBe("succeeded");
    expect(r.notes.some((n) => /no longer accepted the saved position for orders placed since \d{4}-\d{2}-\d{2}, so that step restarted from its beginning/.test(n))).toBe(true);
    const orders = sent.filter((x) => x.op === "Orders");
    expect(orders[0].variables.after).toBe("stale-cursor");
    expect(orders[1].variables.after).toBeNull();
    expect(await orderCount()).toBe(IN_WINDOW);
    expect((await conn("shopify-me")).syncCursor).toBeNull();
  });

  it("the HTTP limits shrink with the time left, and refuse to start a call that cannot finish", () => {
    const now = 1_000_000;
    expect(budgetedHttpOptions(undefined, now)).toEqual({});
    expect(budgetedHttpOptions(now + 60_000, now)).toMatchObject({ timeoutMs: 20000, maxRetries: 4 });
    expect(budgetedHttpOptions(now + 8_000, now)).toMatchObject({ timeoutMs: 8000, maxRetries: 0 });
    expect(() => budgetedHttpOptions(now + 2_000, now)).toThrow(SyncBudgetError);
  });
});

// ---------------------------------------------------------------- tick / syncAll budget

describe("one tick never exceeds its total budget", () => {
  it("syncAll runs Shopify ME, Shopify KSA, then carriers, and skips the rest with a note when time is used", async () => {
    const clock = { t: 5_000_000 };
    const tick = () => (clock.t += 3_000); // every budget check costs 3 s of fake time
    const r = await syncAll(db, { deadline: clock.t + 20_000, clock: tick, skipReconcile: true });
    expect(Object.keys(r.results)[0]).toBe("shopify-me");
    expect(r.results["shopify-me"]).not.toBeNull();
    expect(r.skipped.length).toBeGreaterThan(0);
    expect(r.skipped).not.toContain("shopify-me");
    for (const id of r.skipped) expect(r.results[id]).toBeNull();
    expect(r.notes[0]).toMatch(/^No time left in this run for .+ — they continue on the next sync$/);
    const order = Object.keys(r.results);
    expect(order.indexOf("shopify-me")).toBeLessThan(order.indexOf("shopify-ksa"));
    expect(order.indexOf("shopify-ksa")).toBeLessThan(order.indexOf("smsa-uae"));
  });

  it("the tick's sync job keeps time back for the reconcile: with too little left it skips every source", async () => {
    const started = Date.now();
    const res = (await runJob(db, { type: "sync_all", payload: {} }, { deadline: Date.now() + 11_000 })) as { connections: Record<string, string>; notes: string[] };
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(Object.values(res.connections).every((v) => v === "skipped")).toBe(true);
    expect(res.notes[0]).toMatch(/continue on the next sync/);
  });
});

// ---------------------------------------------------------------- Sources page button

describe("Sync now on the Sources page", () => {
  const base = { id: "shopify-me", kind: "shopify" as const, mode: "live" as const, storeId: "me", carrierAccountId: null, syncPassStep: null };
  it("shows for not-connected live connections whose credentials are configured (names only)", () => {
    expect(syncNowButton(base, { "Shopify ME": true })).toEqual({ label: "Sync now" });
    expect(syncNowButton(base, { "Shopify ME": false, "Shopify KSA": true })).toBeNull();
    expect(syncNowButton({ ...base, id: "shopify-ksa", storeId: "ksa" }, { "Shopify KSA": true })).toEqual({ label: "Sync now" });
    expect(syncNowButton({ ...base, id: "smsa-ksa", kind: "smsa", storeId: null, carrierAccountId: "smsa-ksa" }, { "SMSA KSA": true })).toEqual({ label: "Sync now" });
    expect(syncNowButton({ ...base, id: "smsa-uae", kind: "smsa", storeId: null, carrierAccountId: "smsa-uae" }, { "SMSA KSA": true })).toBeNull();
    expect(syncNowButton({ ...base, id: "geohaul-ksa", kind: "geohaul", storeId: null, carrierAccountId: "geohaul-ksa" }, { GeoHaul: false })).toBeNull();
  });
  it("says Continue sync while a pass is in progress; hidden for the warehouse and disabled sources; demo needs no credentials", () => {
    expect(syncNowButton({ ...base, syncPassStep: "initial_recent" }, { "Shopify ME": true })).toEqual({ label: "Continue sync" });
    expect(syncNowButton({ ...base, id: "warehouse", kind: "warehouse", storeId: null }, { "Shopify ME": true })).toBeNull();
    expect(syncNowButton({ ...base, mode: "disabled" }, { "Shopify ME": true })).toBeNull();
    expect(syncNowButton({ ...base, mode: "demo" }, {})).toEqual({ label: "Sync now" });
  });
  it("the bootstrapped production rows (not_connected, live) get the button once credentials exist", async () => {
    const rows = await db.select().from(s.sourceConnections);
    const all = { "Shopify ME": true, "Shopify KSA": true, "SMSA UAE": true, "SMSA KSA": true, GeoHaul: false };
    const shown = rows.filter((c) => c.status === "not_connected" && syncNowButton(c, all)).map((c) => c.id).sort();
    expect(shown).toEqual(["shopify-ksa", "shopify-me", "smsa-ksa", "smsa-uae"]);
  });
  it("the page uses the helper and the permission check, not the old status-gated Retry", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync("src/app/(app)/settings/page.tsx", "utf8");
    expect(page).toContain('perm("sync.retry") && syncNowButton(c, secrets)');
    expect(page).not.toContain('c.status !== "not_connected" && (');
    expect(page).not.toContain('submit="Retry"');
    // Users without the permission are not told to press a button they do not have.
    expect(page).toContain('perm("sync.retry") ? "press Sync now." : "ask an admin to press Sync now."');
  });
});

// ---------------------------------------------------------------- carriers

describe("carrier sync is time-budgeted", () => {
  it("stops between batches, then the next run checks the AWBs not yet asked first and completes", async () => {
    const awbs = Array.from({ length: 120 }, (_, i) => `29${String(i).padStart(8, "0")}`);
    await db.insert(s.parcels).values(awbs.map((awb) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", source: "manual" as const })));
    const clock = { offset: 0 };
    const bulkBatches: string[][] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      const batch = JSON.parse(String(init?.body)) as string[];
      bulkBatches.push(batch);
      clock.offset += 10_000;
      return json(batch.map((a) => ({ AWB: a, Reference: null, Pieces: 1, Scans: [] })));
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, batchSize: 40, sleep: async () => {} });
    const opts = { kind: "incremental" as const, batchSize: 40, budgetMs: 25_000, clock: () => Date.now() + clock.offset };

    const r1 = await runCarrierSync(db, smsa, opts);
    expect(r1.status).toBe("partial");
    expect(r1.inProgress).toBe(true);
    expect(r1.notes).toContain("Checked 80 of 120 parcels — continuing on the next sync");
    expect(bulkBatches).toHaveLength(2);
    const c1 = await conn("smsa-uae");
    expect(c1.lastSuccessAt).toBeNull();
    expect(c1.lastError).toBeNull();

    const r2 = await runCarrierSync(db, smsa, opts);
    expect(bulkBatches[2].sort()).toEqual(awbs.filter((a) => !bulkBatches[0].includes(a) && !bulkBatches[1].includes(a)).sort());
    expect(r2.status).toBe("succeeded");
    expect(r2.inProgress).toBe(false);
    expect(bulkBatches).toHaveLength(3);
    expect((await conn("smsa-uae")).lastSuccessAt).not.toBeNull();
    const unchecked = await db.select({ n: count() }).from(s.parcels).where(eq(s.parcels.carrierAccountId, "smsa-uae"));
    expect(unchecked[0].n).toBe(120);
  });
});

// ---------------------------------------------------------------- review follow-ups

describe("orders that cannot be read completely never block the import", () => {
  it("a permanently rejected order goes on the re-read list; the first import still completes and the next pass is incremental", async () => {
    const nodes: Record<string, unknown>[] = storeNodes();
    const good = nodes[4];
    nodes[4] = { ...good, lineItems: undefined }; // fails the schema on every read
    const fx = new FixtureShopifySource("me", nodes, normalize);
    const r1 = await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "retry", pageSize: 50 });
    expect(r1.inProgress).toBe(false);
    expect(r1.status).toBe("partial");
    expect(r1.needsReread).toBe(1);
    let c = await conn("shopify-me");
    expect(c.syncPassStep).toBeNull();
    expect(c.completedWatermark).not.toBeNull();
    expect(c.lastSuccessAt).not.toBeNull();
    expect(c.status).toBe("coverage_incomplete");
    // Re-read on its own once already, with the time left after the pass.
    expect(c.syncRetryOrders).toEqual([expect.objectContaining({ id: (good as { id: string }).id, attempts: 1 })]);
    expect(c.lastError).toMatch(/^1 order\(s\) could not be read completely and are re-read on their own: /);
    expect(describeOutcome(r1)).toMatch(/1 order\(s\) could not be read completely/);
    expect(await orderCount()).toBe(IN_WINDOW - 1);

    // Next run: an incremental pass from the watermark (not a new 90-day import), and a re-read by ID.
    const r2 = await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "incremental", pageSize: 50 });
    const run2 = (await db.select().from(s.syncRuns).where(eq(s.syncRuns.id, r2.runId)))[0];
    expect(run2.cursorFrom!.getTime()).toBe(c.completedWatermark!.getTime() - 15 * 60000);
    expect(r2.notes.some((n) => n.startsWith("First import"))).toBe(false);
    c = await conn("shopify-me");
    expect(c.syncRetryOrders![0].attempts).toBe(2);

    // Automatic re-reads stop after a few attempts; the order stays listed.
    for (let i = 0; i < MAX_REREAD_ATTEMPTS + 1; i++) await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "incremental", pageSize: 50 });
    c = await conn("shopify-me");
    expect(c.syncRetryOrders![0].attempts).toBe(MAX_REREAD_ATTEMPTS);

    // Once Shopify returns it readable (here: it changed), it is imported and leaves the list.
    nodes[4] = { ...good, updatedAt: new Date().toISOString() };
    const r3 = await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "incremental", pageSize: 50 });
    expect(r3.status).toBe("succeeded");
    c = await conn("shopify-me");
    expect(c.syncRetryOrders).toBeNull();
    expect(c.lastError).toBeNull();
    expect(c.status).toBe("connected");
    expect(await orderCount()).toBe(IN_WINDOW);
  });

  it("a page cut short while re-reading large orders keeps the orders read so far, and the pass moves forward every run", async () => {
    const full: Record<string, unknown> = {};
    const listed = [1, 2, 3].map((n) => {
      const big = node(n, { created: NOW - 2 * DAY, updated: NOW - DAY + n * 60000, lines: 12, fulfilled: true });
      full[big.id] = big;
      return { ...big, lineItems: { pageInfo: { hasNextPage: true }, nodes: big.lineItems.nodes.slice(0, 10) } } as ReturnType<typeof node>;
    });
    // Every second re-read finds Shopify's cost bucket empty (a 10 s wait the run cannot afford).
    const { source } = mockShop(listed, { full, throttleOrder: (call) => call % 2 === 0 });
    const opts = { connectionId: "shopify-me", kind: "retry" as const, pageSize: 3, budgetMs: 12_000 };
    await db.update(s.sourceConnections).set({ completedWatermark: new Date(NOW - 10 * DAY) }).where(eq(s.sourceConnections.id, "shopify-me"));
    const runs = [];
    for (let i = 0; i < 5; i++) {
      const r = await runShopifySync(db, source, opts);
      runs.push(r);
      expect(await orderCount()).toBe(Math.min(3, i + 1));
      if (!r.inProgress) break;
      expect((await conn("shopify-me")).syncCursor).toBe(`c${i + 1}`);
    }
    expect(runs).toHaveLength(3);
    expect(runs.at(-1)!.status).toBe("succeeded");
    expect((await db.select({ n: count() }).from(s.orderLines))[0].n).toBe(36);
    expect((await conn("shopify-me")).syncRetryOrders).toBeNull();
  });
});

describe("one sync per source at a time", () => {
  it("two syncs of the same source started together: exactly one runs, the other is skipped", async () => {
    const nodes = storeNodes();
    const a = new FixtureShopifySource("me", nodes, normalize);
    const b = new FixtureShopifySource("me", nodes, normalize);
    const [r1, r2] = await Promise.all([
      runShopifySync(db, a, { connectionId: "shopify-me", kind: "retry", pageSize: 50 }),
      runShopifySync(db, b, { connectionId: "shopify-me", kind: "retry", pageSize: 50 }),
    ]);
    expect([r1.skipped, r2.skipped].filter(Boolean)).toHaveLength(1);
    expect(a.calls + b.calls).toBeGreaterThan(0);
    expect(Math.min(a.calls, b.calls)).toBe(0);
    const runs = await db.select().from(s.syncRuns).where(eq(s.syncRuns.connectionId, "shopify-me"));
    expect(runs).toHaveLength(1);
    expect(await orderCount()).toBe(IN_WINDOW);
    // The lock is released when the run ends.
    expect((await runShopifySync(db, a, { connectionId: "shopify-me", kind: "retry", pageSize: 50 })).skipped).toBeFalsy();
  });

  it("a run row left 'running' by a function that was killed is closed after 90 s, so the source is not stuck", async () => {
    await db.insert(s.syncRuns).values({ connectionId: "shopify-me", kind: "incremental", status: "running", startedAt: new Date(Date.now() - 5 * 60000) });
    const r = await runShopifySync(db, new FixtureShopifySource("me", storeNodes(), normalize), { connectionId: "shopify-me", kind: "retry", pageSize: 50 });
    expect(r.skipped).toBeFalsy();
    const runs = await db.select().from(s.syncRuns).where(eq(s.syncRuns.connectionId, "shopify-me"));
    expect(runs.filter((x) => x.status === "running")).toHaveLength(0);
    expect(runs.filter((x) => x.status === "failed" && /time limit/.test(x.error ?? ""))).toHaveLength(1);
  });
});

describe("hard time limits on every source call", () => {
  it("a call that hangs gives up at the run's deadline (not 5 × 20 s later)", async () => {
    const hanging = (_u: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    const t0 = Date.now();
    await expect(httpJson({ url: "https://x.test", fetchImpl: hanging, deadline: t0 + 300 })).rejects.toBeInstanceOf(SyncBudgetError);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("retries stop when the next one could not finish before the deadline", async () => {
    const clock = { t: 1_000_000 };
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      clock.t += 1000;
      return json({ error: "unavailable" }, 503);
    };
    const err = await httpJson({ url: "https://x.test", fetchImpl, now: () => clock.t, sleep: async (ms) => void (clock.t += ms), deadline: clock.t + 8000, maxRetries: 4, baseDelayMs: 500 }).catch((e) => e);
    expect(err).toBeInstanceOf(SourceHttpError);
    expect(String(err.message)).toMatch(/no time left to retry in this run/);
    expect(calls).toBeLessThan(5);
    expect(clock.t).toBeLessThanOrEqual(1_000_000 + 8000);
  });

  it("the connection check and token request take the run's deadline; out of time is a pause, not an error", async () => {
    // The token endpoint never answers.
    const fetchImpl = (_u: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    const src = new ShopifyGraphqlSource({ storeId: "me", shopDomain: "t.myshopify.com", apiVersion: "2026-10", clientId: "id", clientSecret: "secret", normalize, fetchImpl, sleep: async () => {} });
    await expect(src.checkConnection({ deadline: Date.now() + 1000 })).rejects.toBeInstanceOf(SyncBudgetError);
    const t0 = Date.now();
    const r = await runShopifySync(db, src, { connectionId: "shopify-me", kind: "retry", deadline: t0 + 4500 });
    expect(Date.now() - t0).toBeLessThan(7000);
    expect(r.status).toBe("partial");
    expect(r.inProgress).toBe(true);
    const c = await conn("shopify-me");
    expect(c.status).not.toBe("error");
  });
});

describe("page size and time", () => {
  it("the page size that worked is saved, and the next run starts from it", async () => {
    const { source, sent } = mockShop(storeNodes(), { requestedCost: 300 });
    await runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry", maxPages: 1 });
    const grown = nextPageSize(ORDERS_PAGE_SIZE, 300);
    expect(grown).toBeGreaterThan(ORDERS_PAGE_SIZE);
    const c = await conn("shopify-me");
    expect(c.syncPageSize).toBe(grown);
    expect(c.syncOrderMs).toBeGreaterThan(0);
    sent.length = 0;
    await runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry", maxPages: 1 });
    expect(sent.find((x) => x.op === "Orders")!.variables.first).toBe(grown);
  });

  it("a bigger next page is only started when its expected time fits", async () => {
    const nodes = storeNodes();
    const fx = new FixtureShopifySource("me", nodes, normalize);
    const sizes: number[] = [];
    const clock = { t: 0 };
    const grow: ShopifySource = {
      storeId: "me",
      mode: "demo",
      checkConnection: () => fx.checkConnection(),
      fetchOrdersPage: async (a) => {
        sizes.push(a.pageSize);
        clock.t += a.pageSize * 1000; // 1 s per order
        return { ...(await fx.fetchOrdersPage(a)), suggestedPageSize: a.pageSize * 2 };
      },
    };
    await runShopifySync(db, grow, { connectionId: "shopify-me", kind: "retry", pageSize: 2, budgetMs: 15_000, clock: () => clock.t });
    // 2 (2 s) → 4 (4 s) → 8 would end at 14 s + … : each page fits what was left when it started.
    let used = 0;
    for (const n of sizes) used += n * 1000;
    expect(used).toBeLessThanOrEqual(15_000);
    expect(sizes[1]).toBeGreaterThan(sizes[0]);
  });
});

describe("tick jobs only start when they can finish", () => {
  it("with little time left the sync is not claimed (it waits for the next tick); a short job still can be", async () => {
    expect(jobTypesFor(20_000)).toContain("sync_all");
    expect(jobTypesFor(12_000)).not.toContain("sync_all");
    expect(jobTypesFor(12_000)).toContain("prune");
    expect(jobTypesFor(4_000)).toEqual([]);
    await enqueue(db, "sync_all", {}, { dedupeKey: "sync:test" });
    await workOnce(db, "test", { deadline: Date.now() + 12_000 });
    const [job] = await db.select().from(s.jobs).where(eq(s.jobs.dedupeKey, "sync:test"));
    expect(job.status).toBe("queued");
    expect(job.attempts).toBe(0);
  });

  it("a job of the removed assistant left in the queue is closed at once, even late in a tick", async () => {
    await enqueue(db, "brief" as never, { slot: "09:30" }, { dedupeKey: "brief:test" });
    while (await workOnce(db, "test", { deadline: Date.now() + 4_000 })) {}
    const [job] = await db.select().from(s.jobs).where(eq(s.jobs.dedupeKey, "brief:test"));
    expect(job.status).toBe("done");
  });
});

describe("carrier rounds always complete", () => {
  it("500 AWBs, 100 per run, runs 15 minutes apart: the round completes after 5 runs and asks each AWB once", async () => {
    const awbs = Array.from({ length: 500 }, (_, i) => `31${String(i).padStart(8, "0")}`);
    await db.insert(s.parcels).values(awbs.map((awb) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", source: "manual" as const })));
    const clock = { offset: 0 };
    const asked: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      const batch = JSON.parse(String(init?.body)) as string[];
      asked.push(...batch);
      clock.offset += 10_000;
      return json(batch.map((a) => ({ AWB: a, Reference: null, Pieces: 1, Scans: [] })));
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, batchSize: 50, sleep: async () => {} });
    const opts = { kind: "incremental" as const, batchSize: 50, budgetMs: 25_000, clock: () => Date.now() + clock.offset };
    const fifteenMinutesPass = async () => {
      await db.execute(sql`update parcels set last_tracked_at = last_tracked_at - interval '15 minutes' where last_tracked_at is not null`);
      await db.execute(sql`update source_connections set sync_pass_started_at = sync_pass_started_at - interval '15 minutes' where id = 'smsa-uae' and sync_pass_started_at is not null`);
    };
    const results = [];
    for (let i = 0; i < 8; i++) {
      const r = await runCarrierSync(db, smsa, opts);
      results.push(r);
      if (!r.inProgress) break;
      expect((await conn("smsa-uae")).lastSuccessAt).toBeNull();
      await fifteenMinutesPass();
    }
    expect(results).toHaveLength(5);
    expect(results.at(-1)!.status).toBe("succeeded");
    expect(new Set(asked).size).toBe(500);
    expect(asked).toHaveLength(500);
    const c = await conn("smsa-uae");
    expect(c.lastSuccessAt).not.toBeNull();
    expect(c.syncPassStep).toBeNull();
    expect(results.at(-1)!.notes).toContain("Round complete: 500 parcel(s) checked");
  });

  it("an unreadable SMSA answer is one error — not also 'not returned' — and does not hold the round open", async () => {
    await db.insert(s.parcels).values(["3300000001", "3300000002"].map((awb) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", source: "manual" as const })));
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      const batch = JSON.parse(String(init?.body)) as string[];
      return json(batch.map((a) => (a === "3300000001" ? { AWB: a, Scans: "not-a-list" } : { AWB: a, Reference: null, Pieces: 1, Scans: [] })));
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
    const tr = await smsa.trackAwbs(["3300000001", "3300000002"]);
    expect(tr.errors.map((e) => e.awb)).toEqual(["3300000001"]);
    expect(tr.notFound).toEqual([]);
    const r = await runCarrierSync(db, smsa, { kind: "incremental" });
    expect(r.inProgress).toBe(false);
    expect(r.recordsRejected).toBe(1);
    expect(r.notes.filter((n) => n.includes("3300000001"))).toHaveLength(1);
    expect((await conn("smsa-uae")).lastError).toMatch(/1 AWB answer\(s\) could not be read/);
  });

  it("parcels of orders placed more than 90 days ago are not tracked any more; recent ones and fresh unmatched AWBs are", async () => {
    const [oldOrder, recentOrder] = await db
      .insert(s.orders)
      .values([
        { storeId: "me", shopifyOrderId: "gid://shopify/Order/9100", orderNumber: "#9100", sourceCreatedAt: new Date(NOW - 91 * DAY), sourceUpdatedAt: new Date(NOW - 91 * DAY) },
        { storeId: "me", shopifyOrderId: "gid://shopify/Order/8900", orderNumber: "#8900", sourceCreatedAt: new Date(NOW - 89 * DAY), sourceUpdatedAt: new Date(NOW - 89 * DAY) },
      ])
      .returning({ id: s.orders.id });
    const parcel = (awb: string, extra: Partial<typeof s.parcels.$inferInsert>) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", source: "manual" as const, ...extra });
    await db.insert(s.parcels).values([
      parcel("3500000091", { orderId: oldOrder.id, storeId: "me", matchStatus: "matched", bookedAt: new Date(NOW - 5 * DAY) }),
      parcel("3500000089", { orderId: recentOrder.id, storeId: "me", matchStatus: "matched", bookedAt: new Date(NOW - 88 * DAY) }),
      parcel("3500000000", {}), // added today, no order yet
      parcel("3500000100", { bookedAt: new Date(NOW - 100 * DAY), createdAt: new Date(NOW - 100 * DAY) }), // no order, booked 100 days ago
    ]);
    const asked: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      const batch = JSON.parse(String(init?.body)) as string[];
      asked.push(...batch);
      return json(batch.map((a) => ({ AWB: a, Reference: null, Pieces: 1, Scans: [] })));
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
    const r = await runCarrierSync(db, smsa, { kind: "incremental" });
    expect(r.status).toBe("succeeded");
    expect(asked.sort()).toEqual(["3500000000", "3500000089"]);
    expect(r.notes).toContain("Round complete: 2 parcel(s) checked");
    // Nothing is deleted: the old order's parcel is still there, just not asked.
    const kept = await db.select({ awb: s.parcels.awb, lastTrackedAt: s.parcels.lastTrackedAt }).from(s.parcels).where(eq(s.parcels.awb, "3500000091"));
    expect(kept).toHaveLength(1);
    expect(kept[0].lastTrackedAt).toBeNull();
  });

  it("a carrier that lists shipments by date: parcels of orders older than 90 days are skipped, not written", async () => {
    const [oldOrder, recentOrder] = await db
      .insert(s.orders)
      .values([
        { storeId: "me", shopifyOrderId: "gid://shopify/Order/9500", orderNumber: "#9500", sourceCreatedAt: new Date(NOW - 95 * DAY), sourceUpdatedAt: new Date(NOW - 95 * DAY) },
        { storeId: "me", shopifyOrderId: "gid://shopify/Order/8800", orderNumber: "#8800", sourceCreatedAt: new Date(NOW - 10 * DAY), sourceUpdatedAt: new Date(NOW - 10 * DAY) },
      ])
      .returning({ id: s.orders.id });
    const parcel = (awb: string, extra: Partial<typeof s.parcels.$inferInsert>) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", source: "manual" as const, ...extra });
    await db.insert(s.parcels).values([
      parcel("GH00000095", { orderId: oldOrder.id, storeId: "me", matchStatus: "matched", bookedAt: new Date(NOW - 94 * DAY), physicalState: "delivered", deliveredAt: new Date(NOW - 80 * DAY) }),
      parcel("GH00000010", { orderId: recentOrder.id, storeId: "me", matchStatus: "matched", bookedAt: new Date(NOW - 9 * DAY) }),
      parcel("GH00000100", { bookedAt: new Date(NOW - 100 * DAY), createdAt: new Date(NOW - 100 * DAY) }), // unmatched, booked 100 days ago
    ]);
    const scan = (awb: string) => ({ awb, pieceId: "", rawCode: "OFD", rawDescription: "Out for delivery", occurredAt: new Date(NOW - 3_600_000), sourceTimezone: "Asia/Riyadh", sourceLocalTime: null, tzAssumed: false, location: null, sourceEventId: `${awb}-1` });
    const shipment = (awb: string, bookedAt: Date | null) => ({ awb, pieceId: "", parentAwb: null, reference: null, pieceCount: 1, bookedAt, destinationCountry: "AE", declaredValue: null, declaredCurrency: null, events: [scan(awb)] });
    const sinceAsked: Date[] = [];
    const lister = {
      connectionId: "smsa-uae",
      carrierAccountId: "smsa-uae",
      carrier: "geohaul" as const,
      mode: "live" as const,
      capabilities: { trackByAwb: false, listByDate: true, trackByReference: false },
      checkConnection: async () => ({ ok: true, status: "connected" as const, coverageNotes: [], endpointVerified: true }),
      trackAwbs: async () => ({ shipments: [], notFound: [], errors: [] }),
      // A listing returns every shipment with a new scan, whatever its order's age.
      listShipments: async (a: { since: Date; cursor: string | null }) => {
        sinceAsked.push(a.since);
        return {
          shipments: [shipment("GH00000095", new Date(NOW - 94 * DAY)), shipment("GH00000010", new Date(NOW - 9 * DAY)), shipment("GH00000100", new Date(NOW - 100 * DAY)), shipment("GH00000777", new Date(NOW - 98 * DAY)), shipment("GH00000001", new Date(NOW - DAY))],
          nextCursor: null,
        };
      },
    };
    const r = await runCarrierSync(db, lister, { kind: "incremental" });
    expect(r.status).toBe("succeeded");
    expect(+sinceAsked[0]).toBe(+opsWindowStart(new Date()));
    expect(r.notes).toContain("3 parcel(s) of orders older than 90 days skipped (not tracked any more)");
    const rows = await db.select({ awb: s.parcels.awb, physicalState: s.parcels.physicalState, lastTrackedAt: s.parcels.lastTrackedAt }).from(s.parcels);
    const byAwb = Object.fromEntries(rows.map((x) => [x.awb, x]));
    // The old order's parcel keeps its state and is not stamped; no scan was written for it.
    expect(byAwb.GH00000095.physicalState).toBe("delivered");
    expect(byAwb.GH00000095.lastTrackedAt).toBeNull();
    expect(byAwb.GH00000100.lastTrackedAt).toBeNull();
    expect(byAwb.GH00000777).toBeUndefined(); // unknown and booked 98 days ago: not added
    expect(byAwb.GH00000010.lastTrackedAt).not.toBeNull();
    expect(byAwb.GH00000001).toBeDefined(); // new and recent: added
    const events = await db.select({ awb: s.parcels.awb }).from(s.carrierEvents).innerJoin(s.parcels, eq(s.parcels.id, s.carrierEvents.parcelId));
    expect(new Set(events.map((e) => e.awb))).toEqual(new Set(["GH00000010", "GH00000001"]));
  });

  it("a carrier round that keeps continuing uses today's window, not the window of the day it started", async () => {
    const [order] = await db
      .insert(s.orders)
      .values({ storeId: "me", shopifyOrderId: "gid://shopify/Order/9200", orderNumber: "#9200", sourceCreatedAt: new Date(NOW - 92 * DAY), sourceUpdatedAt: new Date(NOW - 92 * DAY) })
      .returning({ id: s.orders.id });
    await db.insert(s.parcels).values({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb: "3600000092", pieceId: "", source: "manual" as const, orderId: order.id, storeId: "me", matchStatus: "matched", bookedAt: new Date(NOW - 91 * DAY) });
    // A round that began 14 days ago (failures kept it open): back then the order was inside the window.
    await db.update(s.sourceConnections).set({ syncPassStep: "carrier_round", syncPassStartedAt: new Date(NOW - 14 * DAY), syncPassRecords: 0, syncPassIssues: 0 }).where(eq(s.sourceConnections.id, "smsa-uae"));
    const asked: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      const batch = JSON.parse(String(init?.body)) as string[];
      asked.push(...batch);
      return json(batch.map((a) => ({ AWB: a, Reference: null, Pieces: 1, Scans: [] })));
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
    const r = await runCarrierSync(db, smsa, { kind: "incremental" });
    expect(r.status).toBe("succeeded");
    expect(asked).toEqual([]);
  });

  it("a failed carrier call keeps those AWBs due: the round stays open and they are asked again", async () => {
    await db.insert(s.parcels).values([{ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb: "3400000001", pieceId: "", source: "manual" as const }]);
    let fail = true;
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      if (fail) return json({ message: "bad gateway" }, 502);
      const batch = JSON.parse(String(init?.body)) as string[];
      return json(batch.map((a) => ({ AWB: a, Reference: null, Pieces: 1, Scans: [] })));
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
    const r1 = await runCarrierSync(db, smsa, { kind: "incremental" });
    expect(r1.inProgress).toBe(true);
    expect((await conn("smsa-uae")).lastSuccessAt).toBeNull();
    fail = false;
    const r2 = await runCarrierSync(db, smsa, { kind: "incremental" });
    expect(r2.status).toBe("succeeded");
    expect((await conn("smsa-uae")).lastSuccessAt).not.toBeNull();
  });
});

describe("an SMSA outage is not a finished round", () => {
  it("SMSA answering HTTP 400 to every call leaves the parcels due and says so", async () => {
    const awbs = Array.from({ length: 30 }, (_, i) => `34${String(i).padStart(8, "0")}`);
    await db.insert(s.parcels).values(awbs.map((awb) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", source: "manual" as const })));
    let calls = 0;
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      calls++;
      return json({ Message: "Bad request" }, 400);
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
    const r = await runCarrierSync(db, smsa, { kind: "incremental" as const });
    expect(r.status).toBe("partial");
    expect(r.watermarkAdvanced).toBe(false);
    // The first batch is split down until three AWBs are refused one by one; then no more calls.
    expect(calls).toBe(9);
    const c = await conn("smsa-uae");
    expect(c.lastSuccessAt).toBeNull();
    expect(c.lastError).toMatch(/^Partial: 30 AWB\(s\) could not be asked .* First problem: HTTP 400: SMSA refused every tracking call, even for one AWB/);
    const tracked = await db.select({ n: count() }).from(s.parcels).where(sql`last_tracked_at is not null and carrier_account_id = 'smsa-uae'`);
    expect(tracked[0].n).toBe(0);
  });
});

describe("one AWB SMSA refuses does not hold the others back", () => {
  it("refused AWB sorted first: the other parcels are tracked and the round completes", async () => {
    const awbs = Array.from({ length: 60 }, (_, i) => `35${String(i).padStart(8, "0")}`);
    await db.insert(s.parcels).values(awbs.map((awb) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", source: "manual" as const })));
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      const batch = JSON.parse(String(init?.body)) as string[];
      if (batch.includes(awbs[0])) return json({ Message: "Invalid AWB" }, 400);
      return json(batch.map((a) => ({ AWB: a, Reference: null, Pieces: 1, Scans: [] })));
    };
    // A new source each run, as in production.
    const smsa = () => new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
    const r = await runCarrierSync(db, smsa(), { kind: "incremental" as const });
    expect(r.inProgress).toBe(false);
    expect(r.watermarkAdvanced).toBe(true);
    const tracked = await db.select({ n: count() }).from(s.parcels).where(sql`last_tracked_at is not null and carrier_account_id = 'smsa-uae'`);
    expect(tracked[0].n).toBe(60);
    const c = await conn("smsa-uae");
    expect(c.lastError).toBe("Last round: 1 AWB answer(s) could not be read (see Recent sync runs). First problem: SMSA refused this AWB (HTTP 400). SMSA sent: JSON object with keys Message; Message says an AWB is not valid");
  });

  it("an SMSA outage costs a few calls per run, however many parcels are due", async () => {
    const awbs = Array.from({ length: 300 }, (_, i) => `36${String(i).padStart(8, "0")}`);
    await db.insert(s.parcels).values(awbs.map((awb) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", source: "manual" as const })));
    let calls = 0;
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      calls++;
      return json({ Message: "Bad request" }, 400);
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
    const r = await runCarrierSync(db, smsa, { kind: "incremental" as const });
    expect(r.status).toBe("partial");
    expect(calls).toBe(9);
    expect((await conn("smsa-uae")).lastError).toMatch(/^Partial: 300 AWB\(s\) could not be asked/);
  });
});

describe("a refused AWB alone in a run does not stall the round", () => {
  it("the account's last answered parcel settles it: the AWB is recorded and the round completes", async () => {
    const bad = "3700000001";
    const control = "3700000099";
    const day = 86400000;
    await db.insert(s.parcels).values([
      { carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb: bad, pieceId: "", source: "manual" as const },
      { carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb: control, pieceId: "", source: "manual" as const, lastTrackedAt: new Date(Date.now() - 20 * 60000), latestEventAt: new Date(Date.now() - day) },
    ]);
    const asked: string[][] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      const batch = JSON.parse(String(init?.body)) as string[];
      asked.push(batch);
      if (batch.includes(bad)) return json({ Message: "Invalid AWB" }, 400);
      return json(batch.map((a) => ({ AWB: a, Reference: null, Pieces: 1, Scans: [] })));
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
    const r = await runCarrierSync(db, smsa, { kind: "incremental" as const, freshMinutes: 60 });
    expect(asked).toEqual([[bad], [control]]);
    expect(r.inProgress).toBe(false);
    const [p] = await db.select().from(s.parcels).where(eq(s.parcels.awb, bad));
    expect(p.lastTrackedAt).not.toBeNull();
  });
});

// ---------------------------------------------------------------- Shopify freshness (newest first, frozen window, re-check)

describe("Shopify freshness: newest first, frozen window, re-check of open orders", () => {
  const today = () => opsWindowStart(new Date());
  const yesterday = () => opsWindowStart(new Date(Date.now() - DAY));
  const setPass = (v: Partial<typeof s.sourceConnections.$inferInsert>) => db.update(s.sourceConnections).set({ syncPassStartedAt: new Date(NOW - DAY), syncPassRecords: 2, syncPassIssues: 0, ...v }).where(eq(s.sourceConnections.id, "shopify-me"));

  it("a first import continued the next day keeps its page position and search; orders placed before today's window are still not written", async () => {
    const nodes = storeNodes();
    // Placed after yesterday's window start but before today's: the frozen search returns it.
    const edge = node(29, { created: yesterday().getTime() + 3600000, updated: NOW - DAY });
    nodes.push(edge);
    const { source, sent } = mockShop(nodes);
    const q = `${buildOrdersSearch({ updatedSince: null, createdSince: yesterday() })}`;
    await setPass({ syncPassStep: "initial_recent", syncCursor: "c2", syncPassQuery: `${q} | newest first`, syncPassSince: yesterday(), syncPassCreatedSince: yesterday() });
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.status).toBe("succeeded");
    const orders = sent.filter((x) => x.op === "Orders");
    expect(orders[0].variables.after).toBe("c2");
    expect(orders.every((x) => x.variables.query === q && x.variables.reverse === true)).toBe(true);
    expect(r.notes.some((n) => /restarted from its beginning/.test(n))).toBe(false);
    const numbers = (await db.select({ n: s.orders.orderNumber }).from(s.orders)).map((x) => x.n);
    expect(numbers).not.toContain("#T29");
    expect(numbers).not.toContain("#T27");
  });

  it("a full re-read continued the next day keeps its page position (migration 0011 pass)", async () => {
    const { source, sent } = mockShop(storeNodes());
    const q = buildOrdersSearch({ updatedSince: null, createdSince: yesterday() });
    await setPass({ syncPassStep: "full", syncCursor: "c3", syncPassQuery: `${q} | newest first`, syncPassSince: null, syncPassCreatedSince: yesterday(), completedWatermark: new Date(NOW - 2 * DAY) });
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.status).toBe("succeeded");
    const orders = sent.filter((x) => x.op === "Orders");
    expect(orders[0].variables.after).toBe("c3");
    expect(orders[0].variables.query).toBe(q);
  });

  it("an import saved by the oldest-first version restarts once, newest first, counting from zero", async () => {
    const nodes = storeNodes();
    const { source, sent } = mockShop(nodes);
    const q = buildOrdersSearch({ updatedSince: null, createdSince: today() });
    await setPass({ syncPassStep: "initial_recent", syncCursor: "c2", syncPassQuery: q, syncPassSince: today(), syncPassRecords: 1290 });
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.status).toBe("succeeded");
    expect(r.notes.some((n) => /now reads the most recently changed orders first, so orders placed since \d{4}-\d{2}-\d{2} restarted from its beginning/.test(n))).toBe(true);
    const orders = sent.filter((x) => x.op === "Orders");
    expect(orders[0].variables.after).toBeNull();
    expect(orders[0].variables.reverse).toBe(true);
    expect(r.passRecords).toBe(IN_WINDOW);
    expect(await orderCount()).toBe(IN_WINDOW);
    // Restarted now: its watermark is the restart, not the old import's start a day ago.
    expect((await conn("shopify-me")).completedWatermark!.getTime()).toBeGreaterThanOrEqual(NOW);
  });

  it("an order changed (tracking added) while a newest-first import runs is picked up by the first incremental", async () => {
    const nodes = storeNodes();
    const fx = new FixtureShopifySource("me", nodes, normalize);
    const { source, clock } = timed(fx, 10_000);
    const run = () => runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry", pageSize: 5, budgetMs: 15_000, clock });
    const r1 = await run();
    expect(r1.inProgress).toBe(true);
    // The newest order (#T20) was on the first page. It now gets a tracking number in Shopify.
    const t20 = nodes.find((n) => n.name === "#T20")!;
    Object.assign(t20, {
      updatedAt: new Date().toISOString(),
      displayFulfillmentStatus: "FULFILLED",
      fulfillments: [{ id: "gid://shopify/Fulfillment/720", status: "SUCCESS", createdAt: new Date().toISOString(), trackingInfo: [{ company: "SMSA Express", number: "231234567890" }], fulfillmentLineItems: { nodes: [{ quantity: 1, lineItem: { id: t20.lineItems.nodes[0].id } }] } }],
    });
    for (let i = 0; i < 10 && (await conn("shopify-me")).syncPassStep; i++) await run();
    const c = await conn("shopify-me");
    expect(c.completedWatermark).not.toBeNull();
    // The import did not see the change (its page was already read) …
    expect(await db.select().from(s.parcels).where(eq(s.parcels.awb, "231234567890"))).toHaveLength(0);
    // The watermark is the import's start: before the change, so the incremental reads it.
    expect(c.completedWatermark!.getTime()).toBeLessThanOrEqual((await db.select().from(s.syncRuns).where(eq(s.syncRuns.id, r1.runId)))[0].startedAt.getTime());
    expect(new Date(t20.updatedAt).getTime()).toBeGreaterThan(c.completedWatermark!.getTime());
    // … the next incremental reads everything changed since the import started.
    await runShopifySync(db, fx, { connectionId: "shopify-me", kind: "incremental" });
    const [p] = await db.select().from(s.parcels).where(eq(s.parcels.awb, "231234567890"));
    expect(p?.carrierAccountId).toBe("smsa-uae");
    expect(p?.source).toBe("shopify_tracking");
  });

  it("a slow page saved long ago cannot stop later runs from reading: one page still fits a short share", async () => {
    await db.update(s.sourceConnections).set({ syncOrderMs: 20_000, syncPageSize: 14 }).where(eq(s.sourceConnections.id, "shopify-me"));
    const { source, clock } = timed(new FixtureShopifySource("me", storeNodes(), normalize), 500);
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry", budgetMs: 8_000, clock });
    expect(r.recordsSeen).toBeGreaterThan(0);
    expect((await conn("shopify-me")).syncOrderMs!).toBeLessThan(20_000);
  });

  it("list pages hold at least 12 orders (small nested sizes); larger orders are still read complete", () => {
    expect(ORDERS_PAGE_SIZE).toBeGreaterThanOrEqual(12);
    expect(estimateQueryCost(ORDERS_BY_ID_QUERY, { ids: ORDERS_PAGE_SIZE })).toBeLessThan(1000);
    expect(ORDERS_BY_ID_QUERY).not.toMatch(/\bmutation\b/);
  });

  it("tracking added later to an existing fulfilment (same Order.updatedAt) is found by the re-check, cleaned, and linked to its order", async () => {
    const nodes = storeNodes();
    const { source, sent } = mockShop(nodes);
    expect((await runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry" })).status).toBe("succeeded");
    // #T3 was fulfilled without a tracking number. Its tracking is added later; Shopify keeps its updatedAt.
    const t3 = nodes.find((n) => n.name === "#T3")!;
    (t3.fulfillments[0] as { trackingInfo: unknown[] }).trackingInfo = [{ company: "SMSA Express", number: " 2312 3456 7890 " }];
    const t6 = nodes.find((n) => n.name === "#T6")!;
    (t6.fulfillments[0] as { trackingInfo: unknown[] }).trackingInfo = [{ company: "Aramex", number: "AR123" }];
    const t9 = nodes.find((n) => n.name === "#T9")!;
    (t9.fulfillments[0] as { trackingInfo: unknown[] }).trackingInfo = [{ company: "Other", number: "290000000001" }, { company: "Other", number: "290000000002" }];
    const t12 = nodes.find((n) => n.name === "#T12")!;
    (t12.fulfillments[0] as { trackingInfo: unknown[] }).trackingInfo = [{ company: "SMSA Express", number: "https://smsaexpress.com/track/290000000003" }];
    sent.length = 0;
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.status).toBe("succeeded");
    // The incremental's own search does not return them (unchanged updatedAt) …
    const listed = sent.filter((x) => x.op === "Orders");
    expect(listed.length).toBeGreaterThan(0);
    // … the re-check reads the open orders by ID.
    const byId = sent.filter((x) => x.op === "OrdersById").flatMap((x) => x.variables.ids as string[]);
    expect(byId).toEqual(expect.arrayContaining([t3.id, t6.id, t9.id, t12.id]));
    expect(r.notes.some((n) => /^Re-checked \d+ open order\(s\) for tracking changes; \d+ updated$/.test(n))).toBe(true);
    const parcels = await db.select().from(s.parcels);
    const byAwb = new Map(parcels.map((p) => [p.awb, p]));
    expect(byAwb.get("231234567890")?.carrierAccountId).toBe("smsa-uae");
    // Two numbers on one fulfilment ("Other" → the store's default carrier): two parcels.
    expect(byAwb.get("290000000001")?.carrierAccountId).toBe("smsa-uae");
    expect(byAwb.get("290000000002")?.carrierAccountId).toBe("smsa-uae");
    // A named carrier this app does not track, and a link pasted as the number: no parcel.
    expect(byAwb.has("AR123")).toBe(false);
    expect(parcels.some((p) => p.awb.includes("HTTPS") || p.awb.includes("/"))).toBe(false);
    await reconcile(db);
    const [linked] = await db.select().from(s.parcels).where(eq(s.parcels.awb, "231234567890"));
    expect(linked.orderId).toBe((await db.select().from(s.orders).where(eq(s.orders.orderNumber, "#T3")))[0].id);
    expect(linked.matchBasis).toBe("shopify_tracking");

    // Checked orders are not asked again within the re-check interval; orders that are done are never asked.
    sent.length = 0;
    await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(sent.filter((x) => x.op === "OrdersById")).toHaveLength(0);
    await db.update(s.orders).set({ shopifyCheckedAt: null });
    await db.update(s.parcels).set({ physicalState: "delivered" });
    await db.update(s.orders).set({ cancelledAt: new Date() }).where(eq(s.orders.orderNumber, "#T6"));
    sent.length = 0;
    await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    const again = sent.filter((x) => x.op === "OrdersById").flatMap((x) => x.variables.ids as string[]);
    expect(again).not.toContain(t3.id); // fulfilled, tracked, its parcel delivered
    expect(again).not.toContain(t6.id); // cancelled
    expect(again).not.toContain(nodes.find((n) => n.name === "#T1")!.id); // no fulfilment at all
  });

  it("the re-check stops at the run's deadline", async () => {
    const nodes = storeNodes();
    const { source, sent } = mockShop(nodes);
    await runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry" });
    sent.length = 0;
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental", budgetMs: 1000 });
    expect(sent.filter((x) => x.op === "OrdersById")).toHaveLength(0);
    expect(r.notes.some((n) => /Re-checked/.test(n))).toBe(false);
  });
});

describe("tracking numbers typed into Shopify", () => {
  it("are cleaned the same way for parcels and matching; links and text are not AWBs", () => {
    expect(cleanTrackingNumber(" 2312 3456 7890 ")).toBe("231234567890");
    expect(cleanTrackingNumber("#231234567890")).toBe("231234567890");
    expect(cleanTrackingNumber("2312-3456-7890")).toBe("231234567890");
    expect(cleanTrackingNumber("ab-12")).toBe("AB-12");
    expect(cleanTrackingNumber("https://smsaexpress.com/track/1")).toBeNull();
    expect(cleanTrackingNumber("AWB: 1234")).toBeNull();
    expect(cleanTrackingNumber("")).toBeNull();
    expect(carrierFromCompany("SMSA Express")).toBe("smsa");
    expect(carrierFromCompany("SMSAExpress")).toBe("smsa");
    expect(carrierFromCompany("سمسا")).toBe("smsa");
    expect(isOtherCarrierCompany("Aramex")).toBe(true);
    expect(isOtherCarrierCompany("DHL Express")).toBe(true);
    expect(isOtherCarrierCompany("Other")).toBe(false);
    expect(isOtherCarrierCompany("SMSA Express")).toBe(false);
  });

  it("KSA 'Other' still goes to GeoHaul; ME 'Other' or empty to SMSA UAE; a named other carrier to none", async () => {
    const ctx = await loadRoutingContext(db);
    expect(fulfillmentCarrier(ctx, "ksa", { trackingCompany: "Other", trackingNumbers: ["GH1"] })).toBe("geohaul");
    expect(fulfillmentCarrier(ctx, "me", { trackingCompany: "Other", trackingNumbers: ["1"] })).toBe("smsa");
    expect(fulfillmentCarrier(ctx, "me", { trackingCompany: null, trackingNumbers: ["1"] })).toBe("smsa");
    expect(fulfillmentCarrier(ctx, "me", { trackingCompany: "Aramex", trackingNumbers: ["1"] })).toBeNull();
    expect(fulfillmentCarrier(ctx, "me", { trackingCompany: null, trackingNumbers: ["https://x.y/z"] })).toBeNull();
  });
});
