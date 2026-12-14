/**
 * Resumable, time-budgeted sync (Vercel Hobby: 60 s functions). PGlite + mocked fetch; no
 * network. Covers: Shopify passes continued across budget-limited runs (cursor saved,
 * watermark only at the end, no duplicates), the first-import window (last N days + every
 * open unfulfilled order of any age), an expired cursor, the tick's total budget, the
 * Sources page "Sync now" rule, and carrier sync batches.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { count, eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { freshDb, schema as s } from "./helpers";
import { bootstrapConfig } from "@/services/bootstrap";
import { MAX_REREAD_ATTEMPTS, runCarrierSync, runShopifySync } from "@/sync/engine";
import { FixtureShopifySource } from "@/adapters/shopify/fixture";
import { DEFAULT_NORMALIZE } from "@/adapters/shopify/normalize";
import { ShopifyGraphqlSource, nextPageSize } from "@/adapters/shopify/adapter";
import { ORDER_QUERY, ORDERS_PAGE_SIZE, ORDERS_QUERY, OPEN_UNFULFILLED_SEARCH, buildOrdersSearch } from "@/adapters/shopify/query";
import { estimateQueryCost } from "@/adapters/shopify/cost";
import { SmsaSource } from "@/adapters/smsa/adapter";
import { budgetedHttpOptions, httpJson, SourceHttpError, SyncBudgetError } from "@/adapters/http";
import type { ShopifySource } from "@/adapters/types";
import { describeOutcome, syncAll, syncNowButton, syncProgressText } from "@/services/sync";
import { enqueue, jobTypesFor, runJob, workOnce } from "@/worker/jobs";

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

/** 20 recent orders (some fulfilled), 3 old open unfulfilled, 2 old fulfilled. */
function storeNodes() {
  const nodes = [];
  for (let i = 1; i <= 20; i++) nodes.push(node(i, { created: NOW - (40 - i) * DAY, updated: NOW - (30 - i) * DAY, fulfilled: i % 3 === 0 }));
  for (let i = 21; i <= 23; i++) nodes.push(node(i, { created: NOW - 400 * DAY, updated: NOW - 300 * DAY + i * 60000 }));
  for (let i = 24; i <= 25; i++) nodes.push(node(i, { created: NOW - 500 * DAY, updated: NOW - 300 * DAY, fulfilled: true }));
  return nodes;
}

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
  it("continues across budget-limited runs: cursor saved, watermark only at the end, no duplicates, open old orders included", async () => {
    const nodes = storeNodes();
    const { source, clock } = timed(new FixtureShopifySource("me", nodes, normalize), 10_000);
    // 25 s budget, 10 s per page: two pages per run.
    const run = () => runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry", pageSize: 5, budgetMs: 25_000, clock });

    const first = await run();
    expect(first.status).toBe("partial");
    expect(first.inProgress).toBe(true);
    expect(first.notes).toContain("Imported 10 orders so far — continuing on the next sync");
    let c = await conn("shopify-me");
    // Open unfulfilled orders (what dispatch needs now) come first.
    expect(c.syncPassStep).toBe("initial_open");
    expect(c.syncCursor).toBeTruthy();
    expect(c.syncPassQuery).toBe(OPEN_UNFULFILLED_SEARCH);
    expect(c.syncPassRecords).toBe(10);
    expect(c.completedWatermark).toBeNull();
    expect(c.status).toBe("coverage_incomplete");
    expect(syncProgressText(c)).toBe("Importing open unfulfilled orders of any age: 10 orders so far — continuing on the next sync.");
    expect(describeOutcome(first, "Continue sync")).toMatch(/^Imported 10 orders so far — continuing on the next sync\. Press “Continue sync”/);
    expect(describeOutcome(first)).toBe("Imported 10 orders so far — continuing on the next sync. It carries on with the 15-minute schedule.");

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
    expect(outcomes.some((o) => o.notes.some((n) => n.startsWith("Finished open unfulfilled orders of any age; now importing orders updated since")))).toBe(true);

    c = await conn("shopify-me");
    // 20 recent + 3 old open unfulfilled; the 2 old fulfilled orders are outside the window.
    expect(await orderCount()).toBe(23);
    const maxRecent = Math.max(...nodes.slice(0, 20).map((n) => new Date(n.updatedAt).getTime()));
    expect(c.completedWatermark?.getTime()).toBe(maxRecent);
    expect(c.syncPassStep).toBeNull();
    expect(c.syncCursor).toBeNull();
    expect(c.lastSuccessAt).not.toBeNull();
    expect(c.oldestCoveredAt!.getTime()).toBeGreaterThan(NOW - 91 * DAY);
    expect(c.coverageNotes).toMatch(/^First Shopify import: orders from \d{4}-\d{2}-\d{2}, plus all open unfulfilled orders of any age\.$/);
    const runs = await db.select().from(s.syncRuns).where(eq(s.syncRuns.connectionId, "shopify-me"));
    expect(runs.filter((r) => r.watermarkAdvanced)).toHaveLength(1);

    // Re-running is idempotent, and the next pass is incremental from the watermark (minus overlap).
    const again = await run();
    expect(again.status).toBe("succeeded");
    expect(await orderCount()).toBe(23);
    const lastRun = (await db.select().from(s.syncRuns).where(eq(s.syncRuns.id, again.runId)))[0];
    expect(lastRun.cursorFrom?.getTime()).toBe(maxRecent - 15 * 60000);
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
    expect(await orderCount()).toBe(23);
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
    const v = body.variables as { first: number; after: string | null; query: string | null };
    if (hooks.badCursor && v.after === hooks.badCursor) return json({ errors: [{ message: "Invalid cursor for current pagination sort.", extensions: { code: "BAD_REQUEST" } }] });
    const q = v.query ?? "";
    const since = /updated_at:>='([^']+)'/.exec(q)?.[1];
    const list = nodes
      .filter((n) => (!since || n.updatedAt >= new Date(since).toISOString()) && (!q.includes(OPEN_UNFULFILLED_SEARCH) || n.displayFulfillmentStatus !== "FULFILLED"))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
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
  it("reads every open unfulfilled order of any age first, then the last N days, with valid search strings", async () => {
    const nodes = storeNodes();
    const { source, sent } = mockShop(nodes);
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "retry", initialDays: 90 });
    expect(r.status).toBe("succeeded");
    const queries = [...new Set(sent.filter((x) => x.op === "Orders").map((x) => x.variables.query))];
    expect(queries).toHaveLength(2);
    expect(queries[0]).toBe("status:open -fulfillment_status:fulfilled");
    expect(queries[1]).toMatch(/^updated_at:>='\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z'$/);
    expect(new Date(/'(.+)'/.exec(queries[1])![1]).getTime()).toBeGreaterThan(NOW - 91 * DAY);
    expect(sent.every((x) => x.op !== "Orders" || x.variables.first <= 50)).toBe(true);
    // The three 400-day-old open unfulfilled orders are in; the old fulfilled ones are not.
    const numbers = (await db.select({ n: s.orders.orderNumber }).from(s.orders)).map((x) => x.n);
    expect(numbers).toEqual(expect.arrayContaining(["#T21", "#T22", "#T23"]));
    expect(numbers).not.toContain("#T24");
    expect(await orderCount()).toBe(23);
    const c = await conn("shopify-me");
    expect(c.status).toBe("connected");
    expect(c.completedWatermark?.getTime()).toBe(Math.max(...nodes.slice(0, 20).map((n) => new Date(n.updatedAt).getTime())));
  });

  it("search strings and page cost stay within Shopify's limits; the page size adapts to the reported cost", () => {
    expect(buildOrdersSearch({ updatedSince: new Date("2026-09-15T06:00:00Z") })).toBe("updated_at:>='2026-09-15T06:00:00.000Z'");
    expect(buildOrdersSearch({ updatedSince: null, openUnfulfilled: true })).toBe("status:open -fulfillment_status:fulfilled");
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
      .set({ syncPassStep: "initial_open", syncCursor: "stale-cursor", syncPassSince: new Date(NOW - 90 * DAY), syncPassStartedAt: new Date(NOW - DAY), syncPassRecords: 7, syncPassIssues: 0 })
      .where(eq(s.sourceConnections.id, "shopify-me"));
    const r = await runShopifySync(db, source, { connectionId: "shopify-me", kind: "incremental" });
    expect(r.status).toBe("succeeded");
    expect(r.notes.some((n) => /no longer accepted the saved position for open unfulfilled orders of any age, so that step restarted from its beginning/.test(n))).toBe(true);
    const orders = sent.filter((x) => x.op === "Orders");
    expect(orders[0].variables.after).toBe("stale-cursor");
    expect(orders[1].variables.after).toBeNull();
    expect(await orderCount()).toBe(23);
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
    expect(syncNowButton({ ...base, syncPassStep: "initial_open" }, { "Shopify ME": true })).toEqual({ label: "Continue sync" });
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
    const page = readFileSync("src/app/(app)/sources/page.tsx", "utf8");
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
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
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
    expect(await orderCount()).toBe(22);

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
    expect(await orderCount()).toBe(23);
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
    expect(await orderCount()).toBe(23);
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
  it("with little time left the AI brief is not claimed (it waits for the next tick); the sync job still can be", async () => {
    expect(jobTypesFor(20_000)).toContain("sync_all");
    expect(jobTypesFor(20_000)).not.toContain("brief");
    expect(jobTypesFor(50_000)).toContain("brief");
    expect(jobTypesFor(4_000)).toEqual([]);
    await enqueue(db, "brief", { slot: "09:30" }, { dedupeKey: "brief:test" });
    expect(await workOnce(db, "test", { deadline: Date.now() + 20_000 })).toBe(false);
    const [job] = await db.select().from(s.jobs).where(eq(s.jobs.dedupeKey, "brief:test"));
    expect(job.status).toBe("queued");
    expect(job.attempts).toBe(0);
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
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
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
