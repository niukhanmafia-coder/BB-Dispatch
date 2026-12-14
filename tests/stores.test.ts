/**
 * Adding stores (Admin / Owner): validation, what a new store gets, that it appears in every
 * store list and filter, that it never borrows the ME/KSA env credentials, and that ME and
 * KSA keep working exactly as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ANCHOR, actorFor, demoDb, schema as s } from "./helpers";
import type { DB } from "@/db/client";
import type { AddStoreInput } from "@/services/stores";

const KEYS = [
  "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET",
  "SHOPIFY_ME_SHOP_DOMAIN", "SHOPIFY_ME_ACCESS_TOKEN", "SHOPIFY_ME_CLIENT_ID", "SHOPIFY_ME_CLIENT_SECRET",
  "SHOPIFY_KSA_SHOP_DOMAIN", "SHOPIFY_KSA_ACCESS_TOKEN", "SHOPIFY_KSA_CLIENT_ID", "SHOPIFY_KSA_CLIENT_SECRET",
  "DEMO_MODE", "DEMO_EMBEDDED_DB",
] as const;

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  vi.resetModules();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.resetModules();
});

const UK: AddStoreInput = { id: "uk", name: "Baby Brezza UK", shopDomain: "Baby-Brezza-UK.myshopify.com", currency: "gbp", timezone: "Europe/London", country: "gb", countryLabel: "UK", warehouseId: "dxb", carrierAccountId: "smsa-uae" };

async function withUk(): Promise<{ db: DB; lead: Awaited<ReturnType<typeof actorFor>> }> {
  const db = await demoDb();
  const lead = await actorFor(db, "lead@demo.local");
  const { addStore } = await import("@/services/stores");
  await addStore(db, lead, UK);
  return { db, lead: { ...lead, storeIds: ["me", "ksa", "uk"] } };
}

describe("add a store", () => {
  it("validates every field in plain English", async () => {
    const db = await demoDb();
    const lead = await actorFor(db, "lead@demo.local");
    const { addStore } = await import("@/services/stores");
    const bad: [Partial<AddStoreInput>, RegExp][] = [
      [{ id: "1uk" }, /Store code/],
      [{ id: "u" }, /Store code/],
      [{ id: "all" }, /Store code/],
      [{ id: "uk!" }, /Store code/],
      [{ id: "me" }, /already exists/],
      [{ name: "" }, /Store name/],
      [{ shopDomain: "evil.myshopify.com.attacker.example" }, /Shopify address/],
      [{ shopDomain: "babybrezza.co.uk" }, /Shopify address/],
      [{ shopDomain: "https://bb-uk.myshopify.com" }, /Shopify address/],
      [{ currency: "pounds" }, /Currency/],
      [{ timezone: "Mars/Olympus" }, /Time zone/],
      [{ country: "GBR" }, /Country/],
      [{ orderPrefix: "UK #" }, /Order prefix/],
      [{ warehouseId: "nowhere" }, /warehouse/],
      [{ carrierAccountId: "nope" }, /carrier account/],
      [{ carrierAccountId: "smsa-ksa" }, /different warehouse/],
      [{ referencePrefix: "ME-X" }, /overlaps ME-/],
    ];
    for (const [patch, msg] of bad) await expect(addStore(db, lead, { ...UK, ...patch }), JSON.stringify(patch)).rejects.toThrow(msg);
    expect((await db.select().from(s.stores)).map((x) => x.id).sort()).toEqual(["ksa", "me"]);

    // The same .myshopify.com address cannot be used by two stores.
    await addStore(db, lead, UK);
    await expect(addStore(db, lead, { ...UK, id: "uk2" })).rejects.toThrow(/already used by the UK store/);
  });

  it("creates the store, its Shopify source (not connected) and carrier settings, and audits it", async () => {
    const { db } = await withUk();
    const [st] = await db.select().from(s.stores).where(eq(s.stores.id, "uk"));
    expect(st).toMatchObject({ name: "Baby Brezza UK", shopDomain: "baby-brezza-uk.myshopify.com", currency: "GBP", timezone: "Europe/London", country: "GB", countryLabel: "UK", defaultWarehouseId: "dxb", defaultCarrierAccountId: "smsa-uae", defaultCarrier: "smsa", sortOrder: 2, orderPrefix: "#" });
    const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-uk"));
    expect(conn).toMatchObject({ kind: "shopify", storeId: "uk", mode: "disabled", status: "not_connected" });
    const [acct] = await db.select().from(s.carrierAccounts).where(eq(s.carrierAccounts.id, "smsa-uae"));
    expect(acct.storeIds).toEqual(["me", "uk"]);
    expect(acct.referencePrefixes).toEqual({ me: "ME-", uk: "UK-" });
    const lanes = await db.select().from(s.lanes).where(eq(s.lanes.carrierAccountId, "smsa-uae"));
    expect(lanes.some((l) => l.destinationCountry === "GB")).toBe(true);
    const [a] = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "store_added"));
    expect(a).toMatchObject({ entityId: "uk", storeId: "uk" });
  });

  it("appears in store lists, the admin's scope and filters; other people only once granted", async () => {
    const { db, lead } = await withUk();
    const { listStores, storeLabel } = await import("@/services/stores");
    const stores = await listStores(db);
    expect(stores.map((x) => x.id)).toEqual(["me", "ksa", "uk"]);
    expect(stores.map(storeLabel)).toEqual(["ME · UAE", "KSA · Saudi", "UK · UK"]);

    const { setDb } = await import("@/db/client");
    setDb(db);
    const { loadUserScope } = await import("@/auth/session");
    expect((await loadUserScope(lead.id!))!.storeIds).toEqual(["me", "ksa", "uk"]);
    const cs = await actorFor(db, "cs@demo.local");
    expect((await loadUserScope(cs.id!))!.storeIds).toEqual(["me", "ksa"]);
    const A = await import("@/services/actions");
    await A.updateUser(db, lead, { userId: cs.id!, storeIds: ["me", "ksa", "uk"] });
    expect((await loadUserScope(cs.id!))!.storeIds).toEqual(["me", "ksa", "uk"]);

    const { parseStoreFilter, usersList } = await import("@/services/queries");
    expect(parseStoreFilter("uk", ["me", "ksa", "uk"])).toBe("uk");
    expect(parseStoreFilter("uk", ["me", "ksa"])).toBe("all");
    expect(parseStoreFilter("../uk")).toBe("all");
    expect(parseStoreFilter(undefined)).toBe("all");
    const admins = (await usersList(db)).filter((u) => u.role === "admin");
    expect(admins[0].storeIds).toEqual(["me", "ksa", "uk"]);

    // The board works for the new store (no orders yet) and "all" is unchanged by it.
    const { orderBoard } = await import("@/services/board");
    const before = await orderBoard(db, { ...lead, storeIds: ["me", "ksa"] }, { store: "all" }, ANCHOR);
    const all = await orderBoard(db, lead, { store: "all" }, ANCHOR);
    expect(all.total).toBe(before.total);
    const uk = await orderBoard(db, lead, { store: "uk" }, ANCHOR);
    expect(uk.total).toBe(0);
    expect(uk.rows).toEqual([]);
    // Someone without the store asking for it gets their own stores, never the UK's.
    const ops = await actorFor(db, "warehouse.me@demo.local");
    const opsView = await orderBoard(db, ops, { store: parseStoreFilter("uk", ops.storeIds) }, ANCHOR);
    expect(opsView.rows.every((r) => r.storeId === "me")).toBe(true);
  });

  it("never borrows ME/KSA env credentials and is not configured until connected", async () => {
    process.env.SHOPIFY_ME_SHOP_DOMAIN = "env-me.myshopify.com";
    process.env.SHOPIFY_ME_ACCESS_TOKEN = "shpat_ME_STATIC_TOKEN";
    process.env.SHOPIFY_ME_CLIENT_ID = "me-id";
    process.env.SHOPIFY_ME_CLIENT_SECRET = "me-secret";
    const { db } = await withUk();
    const reg = await import("@/adapters/registry");
    const plan = await reg.shopifyAuthFor(db, "uk");
    expect(plan).toMatchObject({ kind: "none", code: "not_connected", shopDomain: "baby-brezza-uk.myshopify.com" });
    expect(JSON.stringify(plan)).not.toContain("shpat_ME_STATIC_TOKEN");
    expect(reg.shopifyClientFor("uk")).toBeNull();
    await expect(reg.resolveTrackingWriter(db, "uk")).rejects.toMatchObject({ code: "not_configured" });
    const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-uk"));
    const src = await reg.resolveShopifySource(db, conn, null);
    expect((await src.checkConnection()).ok).toBe(false);
    // ME is unchanged: its static env token still wins.
    expect(await reg.shopifyAuthFor(db, "me")).toMatchObject({ kind: "static", shopDomain: "env-me.myshopify.com", envKey: "ME" });
    expect(reg.envShopifyAuth("ksa")).toMatchObject({ kind: "none", missing: ["SHOPIFY_KSA_SHOP_DOMAIN", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET"] });

    // With the shared app pair set, the new store can use it with its own address.
    process.env.SHOPIFY_CLIENT_ID = "shared-id";
    process.env.SHOPIFY_CLIENT_SECRET = "shared-secret";
    vi.resetModules();
    const reg2 = await import("@/adapters/registry");
    expect(await reg2.shopifyAuthFor(db, "uk")).toMatchObject({ kind: "client_credentials", shopDomain: "baby-brezza-uk.myshopify.com", clientId: "shared-id", envKey: null });
  });

  it("edits a store's name and address, but not the address of a store connected elsewhere", async () => {
    const { db, lead } = await withUk();
    const { updateStore } = await import("@/services/stores");
    await updateStore(db, lead, { id: "uk", name: "Baby Brezza United Kingdom", shopDomain: "bb-uk-new.myshopify.com", timezone: "Europe/London" });
    const [st] = await db.select().from(s.stores).where(eq(s.stores.id, "uk"));
    expect(st).toMatchObject({ name: "Baby Brezza United Kingdom", shopDomain: "bb-uk-new.myshopify.com" });
    const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-uk"));
    expect(conn.label).toBe("Shopify · Baby Brezza United Kingdom");
    const [a] = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "store_updated"));
    expect(a.oldValue).toMatchObject({ name: "Baby Brezza UK", shopDomain: "baby-brezza-uk.myshopify.com" });

    await expect(updateStore(db, lead, { id: "uk", shopDomain: "evil.myshopify.com.attacker.example" })).rejects.toThrow(/Shopify address/);
    await expect(updateStore(db, lead, { id: "uk", shopDomain: "baby-brezza-me.myshopify.com", timezone: "Nowhere/Land" })).rejects.toThrow(/Time zone/);
    await expect(updateStore(db, lead, { id: "nope", name: "x" })).rejects.toThrow(/Unknown store/);

    await db.insert(s.shopifyCredentials).values({ storeId: "uk", shopDomain: "bb-uk-new.myshopify.com", status: "connected", accessTokenEnc: "v1:x:y:z", refreshTokenEnc: "v1:x:y:z", connectedBy: lead.id });
    await expect(updateStore(db, lead, { id: "uk", shopDomain: "bb-uk-other.myshopify.com" })).rejects.toThrow(/Disconnect it first/);
    await updateStore(db, lead, { id: "uk", name: "Baby Brezza UK" }); // other edits still fine
  });

  it("keeps ME and KSA exactly as before", async () => {
    const db = await demoDb();
    const { listStores } = await import("@/services/stores");
    const [me, ksa] = await listStores(db);
    expect(me).toMatchObject({ id: "me", code: "ME", country: "AE", countryLabel: "UAE", currency: "AED", timezone: "Asia/Dubai", defaultWarehouseId: "dxb", defaultCarrierAccountId: "smsa-uae", defaultCarrier: "smsa" });
    expect(ksa).toMatchObject({ id: "ksa", code: "KSA", country: "SA", countryLabel: "Saudi", currency: "SAR", timezone: "Asia/Riyadh", defaultWarehouseId: "ruh", defaultCarrierAccountId: "geohaul-ksa", defaultCarrier: "geohaul" });
    const { LEGACY_SHOPIFY_ENV_KEY } = await import("@/adapters/shopify/token");
    expect(LEGACY_SHOPIFY_ENV_KEY).toEqual({ me: "ME", ksa: "KSA" });
  });
});

describe("one Shopify store, one store here (ME/KSA addresses from server env count too)", () => {
  it("refuses to add or edit a store onto ME's or KSA's env address, and ME/KSA's env address cannot be edited here", async () => {
    process.env.SHOPIFY_ME_SHOP_DOMAIN = "babybrezzaae.myshopify.com";
    process.env.SHOPIFY_KSA_SHOP_DOMAIN = "babybrezzaksa.myshopify.com";
    vi.resetModules();
    const db = await demoDb();
    const lead = await actorFor(db, "lead@demo.local");
    const { addStore, updateStore, storeUsingShopDomain } = await import("@/services/stores");
    // The seeded ME/KSA rows have no address of their own: only env has it.
    expect((await db.select().from(s.stores)).every((x) => x.shopDomain === null)).toBe(true);
    expect(await storeUsingShopDomain(db, "BabyBrezzaAE.myshopify.com")).toBe("me");
    await expect(addStore(db, lead, { ...UK, id: "uae2", shopDomain: "babybrezzaae.myshopify.com" })).rejects.toThrow(/already used by the ME store/);
    await expect(addStore(db, lead, { ...UK, shopDomain: "BabyBrezzaKSA.myshopify.com" })).rejects.toThrow(/already used by the KSA store/);
    await addStore(db, lead, UK);
    await expect(updateStore(db, lead, { id: "uk", shopDomain: "babybrezzaae.myshopify.com" })).rejects.toThrow(/already used by the ME store/);
    expect((await db.select().from(s.stores).where(eq(s.stores.id, "uk")))[0].shopDomain).toBe("baby-brezza-uk.myshopify.com");
    // ME's address is set on the server: Edit store says so instead of saving a value nothing uses.
    await expect(updateStore(db, lead, { id: "me", shopDomain: "something-else.myshopify.com" })).rejects.toThrow(/SHOPIFY_ME_SHOP_DOMAIN/);
    await expect(updateStore(db, lead, { id: "me", shopDomain: "baby-brezza-uk.myshopify.com" })).rejects.toThrow(/SHOPIFY_ME_SHOP_DOMAIN|already used/);
    await updateStore(db, lead, { id: "me", name: "Baby Brezza UAE" }); // other edits still fine
    expect((await db.select().from(s.stores).where(eq(s.stores.id, "me")))[0]).toMatchObject({ name: "Baby Brezza UAE", shopDomain: null });
    expect((await db.select().from(s.auditLog).where(eq(s.auditLog.action, "store_added"))).length).toBe(1);
  });
});

describe("the scheduled ALEX brief after a store is added", () => {
  it("people who are not given the new store still get their brief (overview, Alex, agent API)", async () => {
    const { db, lead } = await withUk();
    const { runJob } = await import("@/worker/jobs");
    const r = (await runJob(db, { type: "brief", payload: { slot: "09:30" } })) as { briefId: string; briefs: { id: string; stores: string[] }[] };
    // Every store first (Admin / Owner), then ME + KSA for the team that does not have UK yet.
    expect(r.briefs.map((b) => b.stores)).toEqual([["me", "ksa", "uk"], ["me", "ksa"]]);
    const { overview, latestVisibleBrief } = await import("@/services/queries");
    const ops = await actorFor(db, "ops@demo.local");
    expect(ops.storeIds.sort()).toEqual(["ksa", "me"]);
    const seen = await overview(db, ops, "all", ANCHOR);
    expect(seen.brief?.id).toBe(r.briefs[1].id);
    const { recentBriefs } = await import("@/alex/alex");
    const mine = await recentBriefs(db, ops);
    expect(mine[0].id).toBe(r.briefs[1].id);
    expect(mine.some((b) => b.id === r.briefId)).toBe(false); // the every-store brief stays hidden from them
    // The ALEX agent token (ME + KSA) reads it too.
    const { handle } = await import("@/agent/api");
    const agent = await actorFor(db, "alex.openclaw@demo.local");
    const latest = (await handle(db, agent, ["brief", "latest"], new URLSearchParams(), { scopes: ["read"] })) as { stores?: string[] };
    expect(latest.stores).toEqual(["me", "ksa"]);
    // The Admin / Owner sees the brief for every store (the widest of the slot).
    expect((await overview(db, lead, "all", ANCHOR)).brief?.id).toBe(r.briefId);
    const rows = await db.select().from(s.alexBriefs);
    expect(latestVisibleBrief([...rows].reverse(), ["me", "ksa", "uk"])?.scopeStores).toEqual(["me", "ksa", "uk"]);
  });

  it("with only ME and KSA, one brief per slot (as before)", async () => {
    const db = await demoDb();
    const { briefStoreScopes } = await import("@/services/stores");
    expect(await briefStoreScopes(db)).toEqual([["me", "ksa"]]);
  });
});

describe("an explicit store filter is never widened", () => {
  it("a KSA-only caller asking for an ME order number finds nothing (agent API and ALEX get_order)", async () => {
    const db = await demoDb();
    const ksaOnly = await actorFor(db, "cs.ksa@demo.local");
    expect(ksaOnly.storeIds).toEqual(["ksa"]);
    const [o] = await db.select().from(s.orders).where(eq(s.orders.storeId, "ksa")).limit(1);
    const n = o.orderNumber.replace(/^#/, "");
    const { handle } = await import("@/agent/api");
    const asked = (store: string | null) => handle(db, ksaOnly, ["orders", n], new URLSearchParams(store ? { store } : {}), { scopes: ["read"] }) as Promise<{ found: boolean; store?: string }>;
    expect(await asked("ksa")).toMatchObject({ found: true, store: "KSA" });
    expect(await asked(null)).toMatchObject({ found: true, store: "KSA" });
    expect((await asked("me")).found).toBe(false);
    const T = await import("@/alex/tools");
    expect((await T.toolGetOrder(db, ksaOnly, { orderNumber: n, store: "me" }, ANCHOR)).found).toBe(false);
    const { parseStoreFilter, storeScope } = await import("@/services/queries");
    expect(storeScope(ksaOnly, parseStoreFilter("me"))).toEqual(["__none__"]);
  });
});
