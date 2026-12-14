/**
 * "Update AWB" → Shopify tracking, the write path (docs/ROLES_AND_TRACKING.md §C, §F, owner
 * decisions §I). PGlite demo database, a mocked Shopify Admin API (tests/support/shopify-mock.ts),
 * a fake clock; no network. The live gate is forced: kill switch on, the store's connection
 * set to "live", and an order imported from the API with a real-looking GID.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { actorFor, demoDb, order, schema as s } from "./helpers";
import { MockShop, fGid, foGid, throttled, userErrors, type MF, type MFo } from "./support/shopify-mock";
import { ForbiddenError } from "@/auth/rbac";
import { ValidationError, type Actor } from "@/services/actor";
import { ALLOWED_MUTATIONS, OPS, THIRD_PARTY_SCOPES, TRACKING_READ_SCOPES, TRACKING_WRITE_SCOPES, ShopifyTrackingWriter, TrackingWriteBlocked, makeDeadline, trackingWriterFor } from "@/adapters/shopify/tracking-write";
import { clearShopifyTokenCache } from "@/adapters/shopify/token";
import { ShopifyGraphqlSource, isMutationDocument } from "@/adapters/shopify/adapter";
import { listTrackingUpdates, previewTrackingUpdate, pushTrackingUpdate, retryTrackingUpdate, sweepExpiredTrackingLocks, TRACKING_LOCK_MS, type TrackingDeps } from "@/services/tracking";
import { sendOrdersToOpenClaw } from "@/services/openclaw";
import { handlePost, authenticate } from "@/agent/api";
import * as A from "@/services/actions";
import { ACTIONS } from "@/alex/actions";

const CLIENT_SECRET = "shpss_CLIENT-SECRET-never-logged-4411";
const GEOHAUL = "https://app.geohaulexpress.com/public/track?awb=";
const noSleep = async () => {};

let db: DB;
let priya: Actor; // Logistics
let maya: Actor; // Operations Specialist
let lena: Actor; // Admin / Owner
let gidSeq = 7_000_000;
let awbSeq = 0;
/** A fresh, unique AWB per call. */
const nextAwb = (prefix = "GH") => `${prefix}${String(80_000_000 + ++awbSeq)}`;

beforeAll(async () => {
  db = await demoDb();
  priya = await actorFor(db, "dispatch@demo.local");
  maya = await actorFor(db, "ops@demo.local");
  lena = await actorFor(db, "lead@demo.local");
});

let clock: { t: number };
let out: string[];
beforeEach(async () => {
  clearShopifyTokenCache();
  clock = { t: Date.now() };
  vi.stubEnv("SHOPIFY_TRACKING_WRITE_ENABLED", "true");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("DEMO_MODE", "false");
  vi.stubEnv("SMSA_PUBLIC_TRACK_URL", "");
  vi.stubEnv("GEOHAUL_PUBLIC_TRACK_URL", "");
  // Capture every log line (debug and up) to prove no secret or token is ever written.
  vi.stubEnv("LOG_LEVEL", "debug");
  out = [];
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => (out.push(String(c)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => (out.push(String(c)), true));
  await db.update(s.sourceConnections).set({ mode: "live" }).where(sql`${s.sourceConnections.id} in ('shopify-me','shopify-ksa')`);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // No token, client secret or access token may ever reach a log line.
  const text = out.join("");
  expect(text).not.toContain(CLIENT_SECRET);
  expect(text).not.toMatch(/shpat_mocktoken/);
});

/** A new order of the store (a copy of a demo order with no AWB), "imported from the API". */
async function freshOrder(storeId: "me" | "ksa") {
  const [base] = await db.select().from(s.orders).where(and(eq(s.orders.storeId, storeId), isNull(s.orders.cancelledAt))).orderBy(asc(s.orders.orderNumber)).limit(1);
  const { id: _id, ...rest } = base;
  const n = ++gidSeq;
  const shopifyOrderId = `gid://shopify/Order/${n}`;
  const [o] = await db.insert(s.orders).values({ ...rest, orderNumber: `#T${n}`, shopifyOrderId, importedVia: "api", test: false }).returning();
  return { ...o, shopifyOrderId };
}

const fo = (id: number, over: Partial<MFo> = {}): MFo => ({ id, lines: [{ id: id * 10 + 1, remaining: 1, sku: "BRZ0103" }], ...over });

async function setup(storeId: "me" | "ksa", fos: MFo[] = [fo(1)], fuls: MF[] = []) {
  const o = await freshOrder(storeId);
  const shop = new MockShop(o.shopifyOrderId);
  shop.fos = fos;
  shop.fuls = fuls;
  const deps: TrackingDeps = {
    writerFor: (id) => new ShopifyTrackingWriter({ storeId: id, shopDomain: `bb-${id}-test.myshopify.com`, apiVersion: "2026-10", clientId: "client-id-test", clientSecret: CLIENT_SECRET, fetchImpl: shop.fetch, sleep: noSleep }),
    now: () => clock.t,
    sleep: noSleep,
    skipReconcile: true,
  };
  return { o, shop, deps };
}

type Setup = Awaited<ReturnType<typeof setup>>;
const carrierOf = (o: { storeId: string }) => (o.storeId === "ksa" ? "geohaul" : "smsa") as "geohaul" | "smsa";

/** The UI flow: fresh preview in the confirm dialog, then "Yes, send to Shopify". */
async function confirmAndSend(t: Setup, awb: string, extra: { actor?: Actor; carrier?: "geohaul" | "smsa"; targetFulfillmentIds?: string[] } = {}) {
  const actor = extra.actor ?? priya;
  const carrier = extra.carrier ?? carrierOf(t.o);
  const p = await previewTrackingUpdate(db, actor, { orderId: t.o.id, carrier, awb, targetFulfillmentIds: extra.targetFulfillmentIds }, t.deps);
  const r = await pushTrackingUpdate(db, actor, { orderId: t.o.id, carrier, awb, plan: p.plan?.kind, planToken: p.planToken ?? undefined, reopen: p.reopen, targetFulfillmentIds: extra.targetFulfillmentIds }, t.deps);
  return { p, r };
}

const rowOf = async (orderId: string, awb: string) => (await db.select().from(s.shopifyTrackingUpdates).where(and(eq(s.shopifyTrackingUpdates.orderId, orderId), eq(s.shopifyTrackingUpdates.awb, awb))))[0];
const auditsOf = async (orderId: string) => (await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, orderId)).orderBy(asc(s.auditLog.id))).filter((a) => /tracking|shopify_/.test(a.action));
/** The root field a mutation document calls. */
const rootFields = (q: string) => [...q.matchAll(/mutation\s+\w+\([^)]*\)\s*\{\s*(\w+)\(/g)].map((m) => m[1]);

// ---------------------------------------------------------------- happy paths

describe("create", () => {
  it("GeoHaul create: exact request body, row sent/created, Shopify fulfillment and parcel recorded, audit in order", async () => {
    const t = await setup("ksa");
    const awb = nextAwb();
    const { p, r } = await confirmAndSend(t, awb);
    expect(p).toMatchObject({ mode: "live", company: "GeoHaul Express", trackingUrl: `${GEOHAUL}${awb}` });
    expect(p.plan?.kind).toBe("create");
    expect(r).toMatchObject({ ok: true, status: "sent" });

    const m = t.shop.mutations();
    expect(m.map((c) => c.op)).toEqual(["PushAwbCreate"]);
    expect(rootFields(m[0].query)).toEqual(["fulfillmentCreate"]);
    expect(m[0].variables).toEqual({
      fulfillment: { lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: foGid(1) }], trackingInfo: { company: "GeoHaul Express", number: awb, url: `${GEOHAUL}${encodeURIComponent(awb)}` }, notifyCustomer: true },
    });
    expect(JSON.stringify(m[0].variables)).not.toMatch(/fulfillmentOrderLineItems|originAddress|message/);
    // Every Admin API operation is from the allowlist.
    expect(new Set(t.shop.ops())).toEqual(new Set(["OrderFulfillmentState", "PushAwbCreate"]));

    const row = await rowOf(t.o.id, awb);
    expect(row).toMatchObject({ status: "sent", result: "created", plan: "create", customerNotified: true, trackingCompany: "GeoHaul Express", pushedBy: priya.id, lockedUntil: null, attempts: 1 });
    expect(row.shopifyFulfillmentIds).toEqual([fGid(900)]);
    const [ful] = await db.select().from(s.shopifyFulfillments).where(eq(s.shopifyFulfillments.shopifyFulfillmentId, fGid(900)));
    expect(ful).toMatchObject({ orderId: t.o.id, storeId: "ksa", trackingCompany: "GeoHaul Express", trackingNumbers: [awb] });
    const [parcel] = await db.select().from(s.parcels).where(eq(s.parcels.awb, awb));
    expect(parcel).toMatchObject({ orderId: t.o.id, matchStatus: "matched", matchBasis: "logistics_update", carrierAccountId: "geohaul-ksa" });

    const audits = await auditsOf(t.o.id);
    expect(audits.map((a) => a.action)).toEqual(["tracking_update_saved", "shopify_tracking_send", "shopify_tracking_sent"]);
    expect(audits[2].newValue).toMatchObject({ result: "created", customerNotified: true });
    expect(JSON.stringify(audits)).not.toMatch(/shpat_|SECRET/);
  });

  it("SMSA create: company “SMSA Express” and no url key; SMSA_PUBLIC_TRACK_URL (https only) adds the link", async () => {
    const t = await setup("me");
    const awb = nextAwb("29");
    await confirmAndSend(t, awb, { carrier: "smsa" });
    const [m] = t.shop.mutations();
    expect(m.variables.fulfillment.trackingInfo).toEqual({ company: "SMSA Express", number: awb });
    expect("url" in m.variables.fulfillment.trackingInfo).toBe(false);

    vi.stubEnv("SMSA_PUBLIC_TRACK_URL", "http://x.test/t?n=");
    const t2 = await setup("me");
    const awb2 = nextAwb("29");
    await confirmAndSend(t2, awb2, { carrier: "smsa" });
    expect("url" in t2.shop.mutations()[0].variables.fulfillment.trackingInfo).toBe(false);

    vi.stubEnv("SMSA_PUBLIC_TRACK_URL", "https://x.test/t?n=");
    const t3 = await setup("me");
    const awb3 = nextAwb("29");
    await confirmAndSend(t3, awb3, { carrier: "smsa" });
    expect(t3.shop.mutations()[0].variables.fulfillment.trackingInfo).toEqual({ company: "SMSA Express", number: awb3, url: `https://x.test/t?n=${awb3}` });
  });

  it("test orders are allowed (owner decision §I)", async () => {
    const t = await setup("ksa");
    await db.update(s.orders).set({ test: true }).where(eq(s.orders.id, t.o.id));
    t.shop.test = true;
    const { r } = await confirmAndSend(t, nextAwb());
    expect(r.status).toBe("sent");
    expect(t.shop.mutations()).toHaveLength(1);
  });
});

describe("update and mixed", () => {
  it("fully fulfilled with another AWB → update with notifyCustomer, old number in the audit", async () => {
    const t = await setup("ksa", [fo(1, { status: "CLOSED", lines: [{ id: 11, remaining: 0, sku: "BRZ0103" }] })], [{ id: 77, tracking: [{ company: "GeoHaul Express", number: "GH11111111", url: null }] }]);
    const awb = nextAwb();
    const { p, r } = await confirmAndSend(t, awb);
    expect(p.plan?.kind).toBe("update");
    expect(r.status).toBe("sent");
    const m = t.shop.mutations();
    expect(m.map((c) => c.op)).toEqual(["PushAwbUpdate"]);
    expect(rootFields(m[0].query)).toEqual(["fulfillmentTrackingInfoUpdate"]);
    expect(m[0].variables).toEqual({ fulfillmentId: fGid(77), trackingInfoInput: { company: "GeoHaul Express", number: awb, url: `${GEOHAUL}${awb}` }, notifyCustomer: true });
    const send = (await auditsOf(t.o.id)).find((a) => a.action === "shopify_tracking_send")!;
    expect(send.oldValue).toEqual({ trackingNumbers: ["GH11111111"] });
    expect(await rowOf(t.o.id, awb)).toMatchObject({ result: "updated", customerNotified: true, targetFulfillmentIds: [fGid(77)] });
  });

  it("a later AWB replaces an earlier sent one: the earlier row is superseded and its parcel unbound", async () => {
    const t = await setup("ksa");
    const a = nextAwb();
    await confirmAndSend(t, a);
    const b = nextAwb();
    const { p } = await confirmAndSend(t, b);
    expect(p.plan?.kind).toBe("update");
    expect(t.shop.mutations().map((c) => c.op)).toEqual(["PushAwbCreate", "PushAwbUpdate"]);
    expect((await rowOf(t.o.id, a)).status).toBe("superseded");
    expect((await rowOf(t.o.id, b)).status).toBe("sent");
    const [parcelA] = await db.select().from(s.parcels).where(eq(s.parcels.awb, a));
    expect(parcelA).toMatchObject({ orderId: null, matchStatus: "unmatched" });
    expect((await auditsOf(t.o.id)).some((x) => x.action === "tracking_parcel_unbound")).toBe(true);
    // Re-entering A after it was superseded runs a normal plan (update), not the old row.
    const again = await confirmAndSend(t, a);
    expect(again.p).toMatchObject({ reopen: true });
    expect(again.r.status).toBe("sent");
    expect(t.shop.mutations().map((c) => c.op)).toEqual(["PushAwbCreate", "PushAwbUpdate", "PushAwbUpdate"]);
  });

  it("mixed fulfilled + unfulfilled → create for the rest AND update the earlier shipment, in one push", async () => {
    const t = await setup("ksa", [fo(1, { status: "CLOSED", lines: [{ id: 11, remaining: 0, sku: "A" }] }), fo(2)], [{ id: 50, loc: 1, tracking: [{ company: "GeoHaul Express", number: "GH22222222", url: null }] }]);
    const awb = nextAwb();
    const { p, r } = await confirmAndSend(t, awb);
    expect(p.plan).toMatchObject({ kind: "create_update", emails: 2 });
    expect(r.status).toBe("sent");
    expect(t.shop.mutations().map((c) => [c.op, c.variables.fulfillment?.lineItemsByFulfillmentOrder ?? c.variables.fulfillmentId])).toEqual([
      ["PushAwbCreate", [{ fulfillmentOrderId: foGid(2) }]],
      ["PushAwbUpdate", fGid(50)],
    ]);
    for (const m of t.shop.mutations()) expect(m.variables.notifyCustomer ?? m.variables.fulfillment.notifyCustomer).toBe(true);
    expect(await rowOf(t.o.id, awb)).toMatchObject({ result: "created_updated", status: "sent" });
  });
});

describe("no refusals (§I.3)", () => {
  it("two locations → one fulfillment per location, each with the same tracking", async () => {
    const t = await setup("ksa", [fo(1, { loc: 1, locName: "Riyadh" }), fo(2, { loc: 2, locName: "Jeddah" })]);
    const awb = nextAwb();
    const { p, r } = await confirmAndSend(t, awb);
    expect(p.plan).toMatchObject({ kind: "create", emails: 2 });
    expect(p.plan?.creates.map((c) => c.locationName)).toEqual(["Riyadh", "Jeddah"]);
    expect(r.status).toBe("sent");
    const m = t.shop.mutations();
    expect(m.map((c) => c.variables.fulfillment.lineItemsByFulfillmentOrder)).toEqual([[{ fulfillmentOrderId: foGid(1) }], [{ fulfillmentOrderId: foGid(2) }]]);
    for (const c of m) expect(c.variables.fulfillment).toMatchObject({ trackingInfo: { company: "GeoHaul Express", number: awb }, notifyCustomer: true });
    expect((await rowOf(t.o.id, awb)).shopifyFulfillmentIds).toHaveLength(2);
  });

  it("on hold → fulfillmentOrderReleaseHold first (audited), then fulfil", async () => {
    const t = await setup("ksa", [fo(1, { status: "ON_HOLD", holds: [{ id: 5, reason: "OTHER", displayReason: "Check <b>address</b>" }] })]);
    const { p, r } = await confirmAndSend(t, nextAwb());
    expect(p.plan?.holdReasons).toEqual(["Check <b>address</b>"]);
    expect(p.plan?.notes.join(" ")).not.toMatch(/release the hold/); // said once, by the dialog's fixed paragraph
    expect(r.status).toBe("sent");
    const m = t.shop.mutations();
    expect(m.map((c) => c.op)).toEqual(["ReleaseHold", "PushAwbCreate"]);
    expect(rootFields(m[0].query)).toEqual(["fulfillmentOrderReleaseHold"]);
    expect(m[0].variables).toEqual({ id: foGid(1), holdIds: ["gid://shopify/FulfillmentHold/5"] });
    expect((await auditsOf(t.o.id)).map((a) => a.action)).toContain("shopify_hold_released");
  });

  it("scheduled → fulfillmentOrderOpen first (audited), then fulfil", async () => {
    const t = await setup("ksa", [fo(1, { status: "SCHEDULED", fulfillAt: "2026-12-30T00:00:00Z" })]);
    const { p, r } = await confirmAndSend(t, nextAwb());
    expect(p.plan?.opens).toBe(1);
    expect(r.status).toBe("sent");
    const m = t.shop.mutations();
    expect(m.map((c) => c.op)).toEqual(["OpenFulfillmentOrder", "PushAwbCreate"]);
    expect(rootFields(m[0].query)).toEqual(["fulfillmentOrderOpen"]);
    expect((await auditsOf(t.o.id)).map((a) => a.action)).toContain("shopify_fulfillment_order_opened");
  });

  it("third-party (3PL) fulfillment orders, pickup and unknown locations are attempted", async () => {
    const t = await setup("ksa", [
      fo(1, { loc: 9, locName: "3PL warehouse", supported: ["REQUEST_FULFILLMENT"] }),
      fo(2, { loc: 1, method: "PICK_UP" }),
      fo(3, { loc: null, locName: "Somewhere" }),
    ]);
    const { r } = await confirmAndSend(t, nextAwb());
    expect(r.status).toBe("sent");
    expect(t.shop.mutations().flatMap((c) => c.variables.fulfillment.lineItemsByFulfillmentOrder.map((x: { fulfillmentOrderId: string }) => x.fulfillmentOrderId)).sort()).toEqual([foGid(1), foGid(2), foGid(3)]);
  });

  it("pickup refused by Shopify → its userErrors are shown as data, failed with Retry", async () => {
    const t = await setup("ksa", [fo(1, { method: "PICK_UP" })]);
    t.shop.hooks.PushAwbCreate = () => userErrors("fulfillmentCreate", "Pickup orders can't have tracking <script>alert(1)</script>");
    const { r } = await confirmAndSend(t, nextAwb());
    expect(r).toMatchObject({ ok: false, status: "failed", code: "user_error" });
    expect(r.message).toContain("Pickup orders can't have tracking <script>alert(1)</script>");
  });

  it("paginates fulfillment orders and their lines instead of refusing", async () => {
    const t = await setup("ksa", [fo(1, { lines: [1, 2, 3].map((i) => ({ id: 100 + i, remaining: 1, sku: `S${i}` })) }), fo(2), fo(3)]);
    t.shop.foPage = 1;
    t.shop.linePage = 1;
    const { p, r } = await confirmAndSend(t, nextAwb());
    expect(p.plan?.creates[0].items.map((i) => i.sku)).toEqual(["S1", "S2", "S3", "BRZ0103", "BRZ0103"]);
    expect(t.shop.ops()).toEqual(expect.arrayContaining(["OrderFulfillmentOrdersPage", "FulfillmentOrderLinesPage"]));
    expect(r.status).toBe("sent");
    expect(t.shop.mutations()[0].variables.fulfillment.lineItemsByFulfillmentOrder).toHaveLength(3);
  });

  it("the same AWB already on Shopify (e.g. ALEX fulfilled it) → no write, no second email", async () => {
    const awb = nextAwb();
    const t = await setup("ksa", [fo(1, { status: "CLOSED", lines: [] })], [{ id: 60, tracking: [{ company: "GeoHaul Express", number: awb.toLowerCase(), url: null }] }]);
    const { p, r } = await confirmAndSend(t, awb);
    expect(p.plan?.kind).toBe("noop");
    expect(r.status).toBe("sent");
    expect(t.shop.mutations()).toHaveLength(0);
    expect(await rowOf(t.o.id, awb)).toMatchObject({ result: "already_on_shopify", customerNotified: false });
    expect((await auditsOf(t.o.id)).map((a) => a.action)).toContain("shopify_tracking_noop");
  });

  it("only cancelled and not-found stay messages; the AWB is still saved in the app", async () => {
    const t = await setup("ksa");
    t.shop.cancelledAt = "2026-12-01T00:00:00Z";
    const awb = nextAwb();
    const { p, r } = await confirmAndSend(t, awb);
    expect(p.plan?.blocked?.code).toBe("cancelled");
    expect(r).toMatchObject({ ok: false, status: "blocked", code: "cancelled" });
    expect(r.message).toMatch(/cancelled on Shopify.*saved in the app/);
    expect(t.shop.mutations()).toHaveLength(0);
    expect(await rowOf(t.o.id, awb)).toMatchObject({ status: "blocked", lastErrorCode: "cancelled" });
    expect((await db.select().from(s.parcels).where(eq(s.parcels.awb, awb)))[0]?.orderId).toBe(t.o.id);

    const t2 = await setup("ksa");
    t2.shop.exists = false;
    const { r: r2 } = await confirmAndSend(t2, nextAwb());
    expect(r2).toMatchObject({ status: "blocked", code: "not_found" });
    expect(r2.message).toMatch(/can't find this order/);
    expect(t2.shop.mutations()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- failures

describe("Shopify answers", () => {
  it("userErrors: failed/user_error, message trimmed to 200 characters and stored as plain text", async () => {
    const t = await setup("ksa");
    t.shop.hooks.PushAwbCreate = () => userErrors("fulfillmentCreate", `Invalid <script>x()</script>\u0007 ${"a".repeat(400)}`);
    const awb = nextAwb();
    const { r } = await confirmAndSend(t, awb);
    expect(r).toMatchObject({ status: "failed", code: "user_error" });
    const row = await rowOf(t.o.id, awb);
    expect(row.status).toBe("failed");
    expect(row.lastError!.length).toBeLessThanOrEqual(200);
    expect(row.lastError).toContain("<script>x()</script>");
    expect(row.lastError).not.toContain("\u0007");
    expect(t.shop.mutations()).toHaveLength(1);
    const failed = (await auditsOf(t.o.id)).find((a) => a.action === "shopify_tracking_failed")!;
    expect(failed.newValue).toMatchObject({ code: "user_error", status: "failed" });
  });

  it("THROTTLED once, then OK: two mutation calls and sent; throttled twice: failed/throttled", async () => {
    const t = await setup("ksa");
    t.shop.hooks.PushAwbCreate = (_c, n) => (n === 1 ? throttled() : undefined);
    const { r } = await confirmAndSend(t, nextAwb());
    expect(r.status).toBe("sent");
    expect(t.shop.mutations()).toHaveLength(2);

    const t2 = await setup("ksa");
    t2.shop.hooks.PushAwbCreate = () => throttled();
    const { r: r2 } = await confirmAndSend(t2, nextAwb());
    expect(r2).toMatchObject({ status: "failed", code: "throttled" });
    expect(t2.shop.mutations()).toHaveLength(2);
  });

  it("HTTP 401 on the mutation: the token is refreshed once and the request resent", async () => {
    const t = await setup("ksa");
    t.shop.hooks.PushAwbCreate = (_c, n) => (n === 1 ? new Response("{}", { status: 401 }) : undefined);
    const { r } = await confirmAndSend(t, nextAwb());
    expect(r.status).toBe("sent");
    expect(t.shop.mutations()).toHaveLength(2);
    expect(t.shop.tokenPosts).toBe(2);
    const [a, b] = t.shop.mutations();
    expect(a.token).not.toBe(b.token);
  });

  it("timeout on the mutation and the re-read shows the AWB → sent, exactly one mutation", async () => {
    const t = await setup("ksa");
    t.shop.hooks.PushAwbCreate = (call, _n, shop) => (shop.answer(call), "timeout");
    const awb = nextAwb();
    const { r } = await confirmAndSend(t, awb);
    expect(r.status).toBe("sent");
    expect(t.shop.mutations()).toHaveLength(1);
    expect(t.shop.ops().slice(-2)).toEqual(["PushAwbCreate", "OrderFulfillmentState"]);
    expect(await rowOf(t.o.id, awb)).toMatchObject({ status: "sent", customerNotified: true });
  });

  it("timeout / 5xx with no change, or a failing re-read → needs_check (never failed); Retry waits 60 s and re-reads first", async () => {
    const t = await setup("ksa");
    t.shop.hooks.PushAwbCreate = () => "timeout";
    const awb = nextAwb();
    const { r } = await confirmAndSend(t, awb);
    expect(r).toMatchObject({ status: "needs_check", code: "unknown_outcome" });
    expect(t.shop.mutations()).toHaveLength(1);
    const row = await rowOf(t.o.id, awb);
    expect(row).toMatchObject({ status: "needs_check", lastErrorCode: "unknown_outcome", lockedUntil: null });

    // Retry within 60 s is refused without any Shopify call.
    const before = t.shop.requestCount;
    const early = await retryTrackingUpdate(db, priya, { updateId: row.id }, t.deps);
    expect(early).toMatchObject({ ok: false, code: "wait" });
    expect(t.shop.requestCount).toBe(before);

    // After 60 s: the dialog's fresh preview, then Retry re-reads before the one mutation.
    clock.t += 61_000;
    delete t.shop.hooks.PushAwbCreate;
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    const n = t.shop.calls.length;
    const res = await retryTrackingUpdate(db, priya, { updateId: row.id, plan: p.plan?.kind, planToken: p.planToken ?? undefined }, t.deps);
    expect(res.status).toBe("sent");
    expect(t.shop.ops().slice(n)).toEqual(["OrderFulfillmentState", "PushAwbCreate"]);
    expect(t.shop.mutations()).toHaveLength(2);
    expect((await auditsOf(t.o.id)).map((a) => a.action)).toContain("shopify_tracking_retry");

    const t2 = await setup("ksa");
    t2.shop.hooks.PushAwbCreate = () => new Response("bad gateway", { status: 502 });
    expect((await confirmAndSend(t2, nextAwb())).r).toMatchObject({ status: "needs_check", code: "unknown_outcome" });
    expect(t2.shop.mutations()).toHaveLength(1);

    const t3 = await setup("ksa");
    t3.shop.hooks.PushAwbCreate = () => "network";
    t3.shop.hooks.OrderFulfillmentState = (_c, n2) => (n2 >= 3 ? "network" : undefined);
    expect((await confirmAndSend(t3, nextAwb())).r).toMatchObject({ status: "needs_check", code: "unknown_outcome" });
    expect(t3.shop.mutations()).toHaveLength(1);
  });

  it("deadline: a mutation is not started with less than 17 s left (failed/shopify_slow, nothing sent)", async () => {
    const t = await setup("ksa");
    const awb = nextAwb();
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    t.shop.onRead = () => {
      clock.t += 35_000;
    };
    const r = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb, plan: p.plan?.kind, planToken: p.planToken! }, t.deps);
    expect(r).toMatchObject({ status: "failed", code: "shopify_slow" });
    expect(t.shop.mutations()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- safety gates

describe("safety gates: the AWB is saved in the app, Shopify is never called", () => {
  async function gated(prepare: (t: Setup) => Promise<void> | void) {
    const t = await setup("ksa");
    await prepare(t);
    const awb = nextAwb();
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    const r = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    const row = await rowOf(t.o.id, awb);
    return { t, p, r, row, awb };
  }

  it("kill switch off (default) → saved/disabled, zero requests", async () => {
    vi.stubEnv("SHOPIFY_TRACKING_WRITE_ENABLED", "");
    const { t, p, r, row } = await gated(() => {});
    expect(p).toMatchObject({ mode: "off", gate: { code: "disabled" }, plan: null });
    expect(r).toMatchObject({ ok: true, status: "saved", code: "disabled" });
    expect(row).toMatchObject({ status: "saved", lastErrorCode: "disabled" });
    expect(t.shop.requestCount).toBe(0);
    expect((await auditsOf(t.o.id)).map((a) => a.action)).toEqual(["tracking_update_saved", "shopify_tracking_blocked"]);
  });

  it("demo mode and the embedded demo database → saved/demo, zero requests; the writer itself refuses", async () => {
    vi.stubEnv("DEMO_MODE", "true");
    const a = await gated(() => {});
    expect(a.r).toMatchObject({ status: "saved", code: "demo" });
    expect(a.p.mode).toBe("demo");
    expect(a.t.shop.requestCount).toBe(0);
    expect(() => trackingWriterFor("ksa")).toThrow(TrackingWriteBlocked);

    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("DEMO_EMBEDDED_DB", "true");
    for (const k of ["DATABASE_URL", "POSTGRES_URL", "DIRECT_URL", "POSTGRES_URL_NON_POOLING"]) vi.stubEnv(k, "");
    const b = await gated(() => {});
    expect(b.r).toMatchObject({ status: "saved", code: "demo" });
    expect(b.t.shop.requestCount).toBe(0);
    expect(() => trackingWriterFor("ksa")).toThrow(TrackingWriteBlocked);
  });

  it("preview deployments, a store that is not connected live, and file-imported orders → saved, zero requests", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    const a = await gated(() => {});
    expect(a.r.code).toBe("not_production");
    expect(a.t.shop.requestCount).toBe(0);
    vi.stubEnv("VERCEL_ENV", "production");

    const b = await gated(async () => {
      await db.update(s.sourceConnections).set({ mode: "demo" }).where(eq(s.sourceConnections.id, "shopify-ksa"));
    });
    expect(b.r.code).toBe("connection_not_live");
    expect(b.t.shop.requestCount).toBe(0);
    await db.update(s.sourceConnections).set({ mode: "live" }).where(eq(s.sourceConnections.id, "shopify-ksa"));

    const c = await gated(async (t) => {
      await db.update(s.orders).set({ importedVia: "fixture" }).where(eq(s.orders.id, t.o.id));
    });
    expect(c.r.code).toBe("not_api_order");
    expect(c.t.shop.requestCount).toBe(0);
  });

  it("store credentials not configured → connection_not_live (no writer exists)", async () => {
    const t = await setup("ksa");
    const awb = nextAwb();
    const r = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, { ...t.deps, writerFor: undefined });
    expect(r).toMatchObject({ status: "saved", code: "connection_not_live" });
  });

  it("scope missing → saved/scope_missing with only the token request; a token older than 5 minutes is refreshed once", async () => {
    const a = await gated((t) => {
      t.shop.scope = "read_orders,read_all_orders";
    });
    expect(a.r).toMatchObject({ status: "saved", code: "scope_missing" });
    expect(a.r.message).toMatch(/hasn't approved fulfillment access for KSA/);
    expect(a.t.shop.calls).toHaveLength(0);
    expect(a.t.shop.tokenPosts).toBe(1); // fresh token: not refreshed

    clock.t += 6 * 60_000;
    const r = await pushTrackingUpdate(db, priya, { orderId: a.t.o.id, carrier: "geohaul", awb: a.awb }, a.t.deps);
    expect(r.code).toBe("scope_missing");
    expect(a.t.shop.tokenPosts).toBe(2);
    expect(a.t.shop.calls).toHaveLength(0);
  });

  it("a live gate without a confirmed plan sends nothing", async () => {
    const t = await setup("ksa");
    const r = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb: nextAwb() }, t.deps);
    expect(r).toMatchObject({ ok: false, code: "plan_required" });
    expect(t.shop.mutations()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- idempotency

describe("idempotency", () => {
  it("double click: two concurrent sends of the same AWB make exactly one mutation; a repeat after sent makes no request", async () => {
    const t = await setup("ksa");
    const awb = nextAwb();
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    const input = { orderId: t.o.id, carrier: "geohaul" as const, awb, plan: p.plan?.kind, planToken: p.planToken! };
    const [a, b] = await Promise.all([pushTrackingUpdate(db, priya, input, t.deps), pushTrackingUpdate(db, priya, input, t.deps)]);
    expect(t.shop.mutations()).toHaveLength(1);
    expect([a.status, b.status]).toContain("sent");
    for (const x of [a, b]) expect(["sent", "busy"]).toContain(x.status);
    const n = t.shop.requestCount;
    const again = await pushTrackingUpdate(db, priya, input, t.deps);
    expect(again).toMatchObject({ status: "sent", message: "Already sent to Shopify." });
    expect(t.shop.requestCount).toBe(n);
    expect(await db.select().from(s.shopifyTrackingUpdates).where(eq(s.shopifyTrackingUpdates.orderId, t.o.id))).toHaveLength(1);
  });

  it("while one AWB is sending (lock = claim + 120 s), a second AWB for the order is refused", async () => {
    const t = await setup("ksa");
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inMutation = new Promise<void>((r) => (entered = r));
    t.shop.hooks.PushAwbCreate = async () => {
      entered();
      await hold;
      return undefined;
    };
    const a = nextAwb();
    const first = confirmAndSend(t, a);
    await inMutation;
    const row = await rowOf(t.o.id, a);
    expect(row.status).toBe("sending");
    expect(row.lockedUntil!.getTime() - row.lastAttemptAt!.getTime()).toBe(TRACKING_LOCK_MS);
    const b = nextAwb();
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb: b }, t.deps);
    const second = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb: b, plan: p.plan?.kind, planToken: p.planToken! }, t.deps);
    expect(second).toMatchObject({ ok: false, status: "busy" });
    expect(second.message).toMatch(/Another AWB for this order is being sent/);
    // The same AWB again while sending: "Already being sent".
    const same = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb: a }, t.deps);
    expect(same).toMatchObject({ ok: false, status: "busy" });
    release();
    expect((await first).r.status).toBe("sent");
    expect(t.shop.mutations()).toHaveLength(1);
  });

  it("Shopify changed since the preview → plan_changed, nothing written (push and retry)", async () => {
    const t = await setup("ksa");
    const awb = nextAwb();
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    t.shop.fos.push(fo(2, { loc: 2 }));
    const r = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb, plan: p.plan?.kind, planToken: p.planToken! }, t.deps);
    expect(r).toMatchObject({ ok: false, status: "plan_changed" });
    expect(t.shop.mutations()).toHaveLength(0);
    const row = await rowOf(t.o.id, awb);
    expect(row).toMatchObject({ status: "saved", attempts: 0, lockedUntil: null });

    const rr = await retryTrackingUpdate(db, priya, { updateId: row.id, plan: p.plan?.kind, planToken: p.planToken! }, t.deps);
    expect(rr.status).toBe("plan_changed");
    expect(t.shop.mutations()).toHaveLength(0);
  });

  it("crash after the claim: the sweep (or Retry after expiry) moves it on; Retry re-reads first and sends once", async () => {
    const t = await setup("ksa");
    const awb = nextAwb();
    await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb, saveOnly: true }, t.deps);
    const row = await rowOf(t.o.id, awb);
    // The process died right after claiming: status sending, lock set, no outcome.
    const claimAt = new Date(clock.t);
    await db.update(s.shopifyTrackingUpdates).set({ status: "sending", attempts: 1, lastAttemptAt: claimAt, lockedUntil: new Date(clock.t + TRACKING_LOCK_MS) }).where(eq(s.shopifyTrackingUpdates.id, row.id));
    expect(await sweepExpiredTrackingLocks(db, new Date(clock.t + 1_000))).toBe(0);
    clock.t += TRACKING_LOCK_MS + 1_000;
    // Without the sweep, Retry accepts the expired "sending" row.
    const card = await listTrackingUpdates(db, priya, t.o.id, new Date(clock.t));
    expect(card.history.find((h) => h.id === row.id)?.canRetry).toBe(true);
    expect(await sweepExpiredTrackingLocks(db, new Date(clock.t))).toBe(1);
    expect(await rowOf(t.o.id, awb)).toMatchObject({ status: "needs_check", lastErrorCode: "unknown_outcome" });
    const expired = (await auditsOf(t.o.id)).find((a) => a.action === "shopify_tracking_failed");
    expect(expired?.newValue).toMatchObject({ code: "lock_expired" });
    expect(t.shop.requestCount).toBe(0); // the sweep never calls Shopify

    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    const n = t.shop.calls.length;
    const res = await retryTrackingUpdate(db, priya, { updateId: row.id, plan: p.plan?.kind, planToken: p.planToken! }, t.deps);
    expect(res.status).toBe("sent");
    expect(t.shop.ops().slice(n)).toEqual(["OrderFulfillmentState", "PushAwbCreate"]);
    expect(t.shop.mutations()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- permissions and input

describe("permissions, store scope and input", () => {
  it("Logistics, the Operations Specialist and the Admin / Owner may; Warehouse and Customer Service may not", async () => {
    const t = await setup("ksa");
    for (const a of [priya, maya, lena]) {
      const p = await previewTrackingUpdate(db, a, { orderId: t.o.id, carrier: "geohaul", awb: nextAwb() }, t.deps);
      expect(p.mode).toBe("live");
    }
    for (const email of ["warehouse.ksa@demo.local", "cs.ksa@demo.local", "alex.openclaw@demo.local"]) {
      const a = await actorFor(db, email);
      const n = t.shop.requestCount;
      await expect(previewTrackingUpdate(db, a, { orderId: t.o.id, carrier: "geohaul", awb: nextAwb() }, t.deps), email).rejects.toBeInstanceOf(ForbiddenError);
      await expect(pushTrackingUpdate(db, a, { orderId: t.o.id, carrier: "geohaul", awb: nextAwb() }, t.deps), email).rejects.toBeInstanceOf(ForbiddenError);
      await expect(listTrackingUpdates(db, a, t.o.id), email).rejects.toBeInstanceOf(ForbiddenError);
      expect(t.shop.requestCount).toBe(n);
    }
  });

  it("store scoping: an ME-only Logistics user is forbidden on a KSA order (preview, push, retry, list)", async () => {
    const t = await setup("ksa");
    const awb = nextAwb();
    await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb, saveOnly: true }, t.deps);
    const row = await rowOf(t.o.id, awb);
    const meOnly: Actor = { ...priya, storeIds: ["me"] };
    const n = t.shop.requestCount;
    await expect(previewTrackingUpdate(db, meOnly, { orderId: t.o.id, carrier: "geohaul", awb: nextAwb() }, t.deps)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(pushTrackingUpdate(db, meOnly, { orderId: t.o.id, carrier: "geohaul", awb: nextAwb() }, t.deps)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(retryTrackingUpdate(db, meOnly, { updateId: row.id }, t.deps)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listTrackingUpdates(db, meOnly, t.o.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(t.shop.requestCount).toBe(n);
  });

  it("AWB validation is server-side: bad values and the order number are refused with no request", async () => {
    const t = await setup("ksa");
    const orderNo = t.o.orderNumber.replace(/^#/, "");
    for (const bad of ["12 34", "<x>", "-ABC123", "A".repeat(41), orderNo.length >= 6 ? orderNo : "AB-12"]) {
      await expect(pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb: bad }, t.deps), bad).rejects.toBeInstanceOf(ValidationError);
      await expect(previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb: bad }, t.deps), bad).rejects.toBeInstanceOf(ValidationError);
    }
    // The order number itself (the rule compares without '#').
    await db.update(s.orders).set({ orderNumber: "#7654321" }).where(eq(s.orders.id, t.o.id));
    await expect(pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb: "7654321" }, t.deps)).rejects.toThrow(/order number/);
    await db.update(s.orders).set({ orderNumber: t.o.orderNumber }).where(eq(s.orders.id, t.o.id));
    // GeoHaul never ships ME orders.
    const me = await setup("me");
    await expect(pushTrackingUpdate(db, priya, { orderId: me.o.id, carrier: "geohaul", awb: nextAwb() }, me.deps)).rejects.toBeInstanceOf(ValidationError);
    expect(t.shop.requestCount + me.shop.requestCount).toBe(0);
    expect(await db.select().from(s.shopifyTrackingUpdates).where(eq(s.shopifyTrackingUpdates.orderId, t.o.id))).toHaveLength(0);
  });

  it("an AWB already linked to another order is refused; the other order's number only when the user sees its store", async () => {
    const ksa = await setup("ksa");
    const awb = nextAwb("SM");
    await pushTrackingUpdate(db, priya, { orderId: ksa.o.id, carrier: "smsa", awb, saveOnly: true }, ksa.deps);
    const me = await setup("me");
    const meOnly: Actor = { ...priya, storeIds: ["me"] };
    await expect(pushTrackingUpdate(db, meOnly, { orderId: me.o.id, carrier: "smsa", awb }, me.deps)).rejects.toThrow(`AWB ${awb} is already linked to another order.`);
    await expect(pushTrackingUpdate(db, priya, { orderId: me.o.id, carrier: "smsa", awb }, me.deps)).rejects.toThrow(`KSA order ${ksa.o.orderNumber}`);
    expect(me.shop.requestCount).toBe(0);
  });
});

// ---------------------------------------------------------------- ALEX and the allowlist

describe("ALEX never triggers a Shopify write (§I.1)", () => {
  it("an AWB that ALEX reports is recorded only: no Shopify request, no tracking row", async () => {
    const t = await setup("ksa");
    // A real New demo order (ALEX needs something to ship), imported from the API.
    const real = await order(db, "ksa", "#1016");
    await db.update(s.orders).set({ importedVia: "api", shopifyOrderId: t.o.shopifyOrderId.replace(/\d+$/, "6100001016") }).where(eq(s.orders.id, real.id));
    t.o = { ...real, importedVia: "api", shopifyOrderId: t.o.shopifyOrderId.replace(/\d+$/, "6100001016") };
    t.shop = new MockShop(t.o.shopifyOrderId);
    t.shop.fos = [fo(1)];
    t.deps.writerFor = (id) => new ShopifyTrackingWriter({ storeId: id, shopDomain: `bb-${id}-test.myshopify.com`, apiVersion: "2026-10", clientId: "client-id-test", clientSecret: CLIENT_SECRET, fetchImpl: t.shop.fetch, sleep: noSleep });
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const { requestId } = await sendOrdersToOpenClaw(db, maya, { orderIds: [t.o.id] });
    const alexUser = await actorFor(db, "alex.openclaw@demo.local");
    const tok = await A.createApiToken(db, lena, { label: "ALEX", userId: alexUser.id!, scopes: ["process"] });
    const auth = await authenticate(db, `Bearer ${tok.token}`);
    const awb = nextAwb();
    const res = (await handlePost(db, auth, ["process-requests", requestId, "items", t.o.id, "result"], { contentType: "application/json", contentLength: null, bodyText: JSON.stringify({ status: "processed", awb }) })) as { item: { awb: string } };
    expect(res.item.awb).toBe(awb);
    expect(t.shop.requestCount).toBe(0);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(await db.select().from(s.shopifyTrackingUpdates).where(eq(s.shopifyTrackingUpdates.orderId, t.o.id))).toHaveLength(0);
    // When Logistics later enters the same AWB that ALEX already put on Shopify: no-op, no email.
    t.shop.fos = [fo(1, { status: "CLOSED", lines: [] })];
    t.shop.fuls = [{ id: 70, tracking: [{ company: "GeoHaul Express", number: awb, url: `${GEOHAUL}${awb}` }] }];
    const { r } = await confirmAndSend(t, awb);
    expect(r.status).toBe("sent");
    expect(t.shop.mutations()).toHaveLength(0);
  });

  it("the in-app Alex assistant has no tracking or Shopify action", () => {
    expect(ACTIONS.map((a) => a.kind).filter((k) => /track|shopify|fulfil|awb/i.test(k))).toEqual([]);
  });
});

function srcFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? srcFiles(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
  });
}

describe("mutation allowlist", () => {
  const WRITER = join("src", "adapters", "shopify", "tracking-write.ts");

  it("only tracking-write.ts holds a GraphQL mutation document or names a Shopify write mutation", () => {
    const docs: string[] = [];
    const names: string[] = [];
    for (const f of srcFiles("src")) {
      if (f === WRITER) continue;
      const text = readFileSync(f, "utf8");
      if (/\bmutation(\s+[A-Z_]\w*)?\s*[({]/.test(text)) docs.push(f);
      if (/\b(fulfillmentCreate|fulfillmentTrackingInfoUpdate|fulfillmentOrderReleaseHold|fulfillmentOrderOpen|fulfillment(Cancel|EventCreate|Order(Cancel|Move|Split|Merge|Hold|Close|Reschedule|SubmitFulfillmentRequest|LineItemsPreparedForPickup))|orderCancel|orderClose|orderUpdate|refundCreate|orderEdit\w*|inventory(Adjust|Set|Move|Activate|Deactivate)\w*)\b/.test(text)) names.push(f);
    }
    expect(docs).toEqual([]);
    expect(names).toEqual([]);
  });

  it("the writer's mutation documents call exactly the four allowed mutations, nothing else", () => {
    const text = readFileSync(WRITER, "utf8");
    const roots = [...text.matchAll(/mutation\s+\w+\([^)]*\)\s*\{\s*(\w+)\(/g)].map((m) => m[1]);
    expect(roots.sort()).toEqual([...ALLOWED_MUTATIONS].sort());
    expect([...ALLOWED_MUTATIONS].sort()).toEqual(["fulfillmentCreate", "fulfillmentOrderOpen", "fulfillmentOrderReleaseHold", "fulfillmentTrackingInfoUpdate"]);
    expect(text.match(/notifyCustomer: (true|false|\w+)/g)?.filter((x) => !/: (true|Boolean)$/.test(x))).toEqual([]);
  });

  it("every allowlisted document stays under Shopify's 1,000-point single-query cost (conservative estimate)", () => {
    // Shopify checks the REQUESTED cost before running a query: objects 1, connections 2 + first × node,
    // mutations 10. This estimate over-counts (pageInfo per node) so it is an upper bound.
    const estimate = (doc: string) => {
      const src = doc.slice(doc.indexOf("{"));
      let pos = 0;
      const ws = () => {
        while (pos < src.length && /\s/.test(src[pos])) pos++;
      };
      const selection = (): number => {
        pos++;
        let total = 0;
        for (;;) {
          ws();
          if (src[pos] === "}") return pos++, total;
          const name = /^[A-Za-z_]\w*/.exec(src.slice(pos))?.[0];
          if (!name) throw new Error(`cannot parse at ${src.slice(pos, pos + 20)}`);
          pos += name.length;
          ws();
          let first: number | null = null;
          if (src[pos] === "(") {
            const end = src.indexOf(")", pos);
            const m = /\b(?:first|last):\s*(\d+)/.exec(src.slice(pos, end));
            if (m) first = Number(m[1]);
            pos = end + 1;
            ws();
          }
          if (src[pos] === "{") {
            const child = selection();
            total += first !== null ? 2 + first * child : 1 + child;
          }
        }
      };
      return selection() + (/^\s*mutation/.test(doc) ? 10 : 0);
    };
    const costs = Object.fromEntries(Object.entries(OPS).map(([k, v]) => [k, estimate(v)]));
    for (const [op, c] of Object.entries(costs)) expect(c, op).toBeLessThan(1_000);
    // The estimator does catch an oversized page (the earlier first: 25 fulfillment orders).
    expect(estimate(OPS.OrderFulfillmentState.replace("fulfillmentOrders(first: 5,", "fulfillmentOrders(first: 25,"))).toBeGreaterThan(1_000);
  });

  it("MAX_COST_EXCEEDED is reported as a plain read error, nothing is written", async () => {
    const t = await setup("ksa");
    t.shop.hooks.OrderFulfillmentState = () => new Response(JSON.stringify({ errors: [{ message: "Query cost is 3000, which exceeds the single query max cost limit (1000).", extensions: { code: "MAX_COST_EXCEEDED", cost: 3000, maxCost: 1000 } }] }), { status: 200, headers: { "content-type": "application/json" } });
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb: nextAwb() }, t.deps);
    expect(p.readError).toMatchObject({ code: "shopify_error" });
    expect(p.readError?.message).toMatch(/too large/);
    expect(t.shop.mutations()).toHaveLength(0);
  });

  it("the writer refuses an operation that is not in its allowlist, before any request", async () => {
    const shop = new MockShop("gid://shopify/Order/1");
    const w = new ShopifyTrackingWriter({ storeId: "ksa", shopDomain: "bb-x.myshopify.com", apiVersion: "2026-10", clientId: "c", clientSecret: CLIENT_SECRET, fetchImpl: shop.fetch, sleep: noSleep });
    const send = (w as unknown as { send: (op: string, v: unknown, d: unknown, m: boolean) => Promise<unknown> }).send.bind(w);
    await expect(send("orderCancel", {}, makeDeadline(20_000), true)).rejects.toThrow("Operation not allowed");
    expect(shop.requestCount).toBe(0);
    await expect(w.createFulfillment({ fulfillmentOrderIds: ["gid://shopify/Order/1"], tracking: { company: "x", number: "ABC123" } }, makeDeadline(50_000))).rejects.toThrow(/Invalid/);
    await expect(w.updateTracking({ fulfillmentId: "1; drop", tracking: { company: "x", number: "ABC123" } }, makeDeadline(50_000))).rejects.toThrow(/Invalid/);
    expect(shop.requestCount).toBe(0);
  });

  it("the read adapter refuses any mutation, also after a leading # comment, with no request", async () => {
    expect(isMutationDocument("# harmless\nmutation X { orderCancel(orderId: 1) { job { id } } }")).toBe(true);
    expect(isMutationDocument("query Orders { orders(first: 1) { nodes { id } } }")).toBe(false);
    const fetchImpl = vi.fn();
    const src = new ShopifyGraphqlSource({ storeId: "me", shopDomain: "bb-me.myshopify.com", apiVersion: "2026-10", accessToken: "shpat_static", normalize: {} as never, fetchImpl: fetchImpl as never });
    const gql = (src as unknown as { gql: (q: string, v: Record<string, unknown>) => Promise<unknown> }).gql.bind(src);
    await expect(gql("# just a comment\n mutation X { fulfillmentCreate(fulfillment: {}) { userErrors { message } } }", {})).rejects.toThrow(/refuses mutations/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("scopes: merchant-managed and third-party fulfillment orders, never order or inventory writes", () => {
    const all = [...TRACKING_WRITE_SCOPES, ...TRACKING_READ_SCOPES, ...THIRD_PARTY_SCOPES];
    expect(all).toEqual(expect.arrayContaining(["write_merchant_managed_fulfillment_orders", "read_merchant_managed_fulfillment_orders", "read_third_party_fulfillment_orders", "write_third_party_fulfillment_orders"]));
    expect(all.filter((x) => /write_orders|write_fulfillments|inventory|refund|cancel/.test(x))).toEqual([]);
  });
});

// ---------------------------------------------------------------- review fixes

describe("reopen, unclear outcomes and honest messages", () => {
  it("a forged reopen on a sent row changes nothing unless Shopify no longer shows the AWB", async () => {
    const t = await setup("ksa");
    const awb = nextAwb();
    await confirmAndSend(t, awb);
    const sent = await rowOf(t.o.id, awb);
    expect(sent).toMatchObject({ status: "sent", customerNotified: true });
    expect(sent.shopifyFulfillmentIds).toHaveLength(1);
    const keep = { status: "sent", result: sent.result, customerNotified: true, shopifyFulfillmentIds: sent.shopifyFulfillmentIds, attempts: sent.attempts };

    // (a) no plan token / kill switch off: no reset, no Shopify write.
    const a = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb, reopen: true }, t.deps);
    expect(a).toMatchObject({ status: "sent" });
    expect(await rowOf(t.o.id, awb)).toMatchObject(keep);
    vi.stubEnv("SHOPIFY_TRACKING_WRITE_ENABLED", "");
    await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb, reopen: true, planToken: "0".repeat(32) }, t.deps);
    expect(await rowOf(t.o.id, awb)).toMatchObject(keep);
    vi.stubEnv("SHOPIFY_TRACKING_WRITE_ENABLED", "true");

    // (b) live gate, forged token: the fresh read still shows the AWB → row untouched.
    const b = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb, reopen: true, plan: "create", planToken: "0".repeat(32) }, t.deps);
    expect(b).toMatchObject({ status: "sent" });
    expect(await rowOf(t.o.id, awb)).toMatchObject({ ...keep, lockedUntil: null });
    expect(t.shop.mutations()).toHaveLength(1);
    expect((await auditsOf(t.o.id)).map((x) => x.action)).not.toContain("tracking_update_reopened");

    // A genuine reopen: the shipment was cancelled on Shopify, so the AWB is sent again.
    t.shop.fuls[0].status = "CANCELLED";
    t.shop.fos[0].status = "OPEN";
    t.shop.fos[0].lines[0].remaining = 1;
    const again = await confirmAndSend(t, awb);
    expect(again.p).toMatchObject({ reopen: true, plan: { kind: "create" } });
    expect(again.r.status).toBe("sent");
    expect(t.shop.mutations()).toHaveLength(2);
    expect((await auditsOf(t.o.id)).map((x) => x.action)).toContain("tracking_update_reopened");
  });

  it("an unconfirmed create that did run: Retry still fulfils the other location (no false no-op)", async () => {
    const t = await setup("ksa", [fo(1, { loc: 1, locName: "Riyadh" }), fo(2, { loc: 2, locName: "Jeddah" })]);
    let failReads = false;
    t.shop.hooks.PushAwbCreate = (call, n, shop) => {
      if (n !== 1) return undefined;
      shop.answer(call); // Shopify ran it …
      failReads = true; // … and the confirming re-read fails.
      return "timeout";
    };
    t.shop.hooks.OrderFulfillmentState = () => (failReads ? "network" : undefined);
    const awb = nextAwb();
    const { r } = await confirmAndSend(t, awb);
    expect(r).toMatchObject({ status: "needs_check", code: "unknown_outcome" });
    expect((await rowOf(t.o.id, awb)).shopifyFulfillmentIds).toEqual([]);

    failReads = false;
    clock.t += 61_000;
    const row = await rowOf(t.o.id, awb);
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    expect(p.plan).toMatchObject({ kind: "create" });
    expect(p.plan?.creates.map((g) => g.locationName)).toEqual(["Jeddah"]);
    const res = await retryTrackingUpdate(db, priya, { updateId: row.id, plan: p.plan?.kind, planToken: p.planToken! }, t.deps);
    expect(res.status).toBe("sent");
    expect(t.shop.mutations().map((m) => m.variables.fulfillment.lineItemsByFulfillmentOrder[0].fulfillmentOrderId)).toEqual([foGid(1), foGid(2)]);
    const done = await rowOf(t.o.id, awb);
    expect(done).toMatchObject({ status: "sent", customerNotified: true, result: "created" });
    expect(done.shopifyFulfillmentIds).toHaveLength(2);
  });

  it("an unconfirmed create that did run on a one-location order: Retry records it as sent, customer emailed, nothing resent", async () => {
    const t = await setup("ksa");
    let failReads = false;
    t.shop.hooks.PushAwbCreate = (call, _n, shop) => (shop.answer(call), (failReads = true), "timeout");
    t.shop.hooks.OrderFulfillmentState = () => (failReads ? "network" : undefined);
    const awb = nextAwb();
    await confirmAndSend(t, awb);
    failReads = false;
    clock.t += 61_000;
    const row = await rowOf(t.o.id, awb);
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    expect(p.plan?.kind).toBe("noop");
    const res = await retryTrackingUpdate(db, priya, { updateId: row.id, plan: p.plan?.kind, planToken: p.planToken! }, t.deps);
    expect(res.status).toBe("sent");
    expect(t.shop.mutations()).toHaveLength(1);
    expect(await rowOf(t.o.id, awb)).toMatchObject({ status: "sent", customerNotified: true, result: "created" });
  });

  it("a released hold is named when the create then fails; 'shopify slow' after progress does not say nothing was sent", async () => {
    const t = await setup("ksa", [fo(1, { status: "ON_HOLD", holds: [{ id: 5, reason: "OTHER", displayReason: "Check" }] })]);
    t.shop.hooks.PushAwbCreate = () => userErrors("fulfillmentCreate", "Nope");
    const { r } = await confirmAndSend(t, nextAwb());
    expect(r).toMatchObject({ status: "failed", code: "user_error" });
    expect(r.message).toMatch(/hold on 1 fulfillment order\(s\) was released/);
    expect(r.message).not.toMatch(/Nothing was sent/);

    const t2 = await setup("ksa", [fo(1, { loc: 1 }), fo(2, { loc: 2 })]);
    const awb = nextAwb();
    const p = await previewTrackingUpdate(db, priya, { orderId: t2.o.id, carrier: "geohaul", awb }, t2.deps);
    t2.shop.hooks.PushAwbCreate = (call, n, shop) => {
      if (n === 1) clock.t += 34_000; // the first create is slow: too little time left for the second
      return json(shop.answer(call));
    };
    const r2 = await pushTrackingUpdate(db, priya, { orderId: t2.o.id, carrier: "geohaul", awb, plan: p.plan?.kind, planToken: p.planToken! }, t2.deps);
    expect(r2).toMatchObject({ status: "failed", code: "shopify_slow" });
    expect(r2.message).toMatch(/Part was already sent \(1 shipment/);
    expect(r2.message).not.toMatch(/nothing was sent/i);
  });

  it("a confirmed live send that meets a closed gate is not reported as success", async () => {
    const t = await setup("ksa");
    const awb = nextAwb();
    const p = await previewTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb }, t.deps);
    vi.stubEnv("SHOPIFY_TRACKING_WRITE_ENABLED", "");
    const r = await pushTrackingUpdate(db, priya, { orderId: t.o.id, carrier: "geohaul", awb, plan: p.plan?.kind, planToken: p.planToken! }, t.deps);
    expect(r).toMatchObject({ ok: false, status: "saved", code: "disabled" });
    expect(r.message).toMatch(/^Not sent to Shopify/);
    expect(await rowOf(t.o.id, awb)).toMatchObject({ status: "saved" });
    expect(t.shop.mutations()).toHaveLength(0);
  });
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
