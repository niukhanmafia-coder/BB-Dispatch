/**
 * "Connect store" (Shopify OAuth with expiring offline tokens): callback verification, the
 * single-use state, admin-only access, the code exchange, encrypted storage, refresh-token
 * rotation and the token precedence. No network: every request goes to an injected fetch.
 */
import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { actorFor, demoDb, schema as s } from "./helpers";
import type { DB } from "@/db/client";

const KEYS = [
  "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_API_VERSION",
  "SHOPIFY_ME_SHOP_DOMAIN", "SHOPIFY_ME_ACCESS_TOKEN", "SHOPIFY_ME_CLIENT_ID", "SHOPIFY_ME_CLIENT_SECRET",
  "SHOPIFY_KSA_SHOP_DOMAIN", "SHOPIFY_KSA_ACCESS_TOKEN", "SHOPIFY_KSA_CLIENT_ID", "SHOPIFY_KSA_CLIENT_SECRET",
  "TOKEN_ENCRYPTION_KEY", "TOKEN_ENCRYPTION_KEY_PREVIOUS", "TOKEN_ENCRYPTION_KEY_VERSION",
  "APP_BASE_URL", "SHOPIFY_OAUTH_REDIRECT_URI", "VERCEL_PROJECT_PRODUCTION_URL",
  "DEMO_MODE", "DEMO_EMBEDDED_DB", "NEXT_RUNTIME", "LOG_LEVEL",
  "DATABASE_URL", "POSTGRES_URL", "DIRECT_URL", "POSTGRES_URL_NON_POOLING",
] as const;

const CLIENT_ID = "test-client-id-oauth";
const CLIENT_SECRET = "shpss_OAUTH_TEST_SECRET_9a8b7c6d";
const SHOP = "bb-test-me.myshopify.com";
const CODE = "one-time-code-5f4e3d2c1b";
const ACCESS_1 = "shpua_ACCESS_ONE_0123456789abcdef";
const REFRESH_1 = "shprt_REFRESH_ONE_0123456789abcdef";
const ACCESS_2 = "shpua_ACCESS_TWO_fedcba9876543210";
const REFRESH_2 = "shprt_REFRESH_TWO_fedcba9876543210";
const T0 = Date.parse("2026-12-09T09:21:00Z");
const ALL_SCOPES = "read_orders,read_all_orders,write_merchant_managed_fulfillment_orders,write_third_party_fulfillment_orders";
const SECRETS = [CLIENT_SECRET, CODE, ACCESS_1, REFRESH_1, ACCESS_2, REFRESH_2];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tokenBody = (access: string, refresh: string, scope = ALL_SCOPES) => ({ access_token: access, expires_in: 3600, refresh_token: refresh, refresh_token_expires_in: 7_776_000, scope });

type Call = { url: string; method: string; body?: string; redirect?: RequestRedirect };
function recorder(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined, redirect: init?.redirect });
    return handler(url, init);
  };
  return { calls, fetchImpl };
}

/** Shopify's callback signature: other params sorted, "k=v&k=v", HMAC-SHA256 hex. */
function signed(p: Record<string, string>, secret = CLIENT_SECRET): URLSearchParams {
  const msg = Object.keys(p).sort().map((k) => `${k}=${p[k]}`).join("&");
  return new URLSearchParams({ ...p, hmac: createHmac("sha256", secret).update(msg).digest("hex") });
}

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  process.env.DATABASE_URL = "pglite://memory";
  process.env.SHOPIFY_CLIENT_ID = CLIENT_ID;
  process.env.SHOPIFY_CLIENT_SECRET = CLIENT_SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.APP_BASE_URL = "https://bb-dispatch.vercel.app";
  vi.resetModules();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.resetModules();
});

async function setup(): Promise<{ db: DB; lead: Awaited<ReturnType<typeof actorFor>> }> {
  const db = await demoDb();
  await db.update(s.stores).set({ shopDomain: SHOP }).where(eq(s.stores.id, "me"));
  return { db, lead: await actorFor(db, "lead@demo.local") };
}

/** Starts Connect store for ME and returns the state plus a matching signed callback. */
async function started(db: DB, lead: Awaited<ReturnType<typeof actorFor>>, now = T0) {
  const { startShopifyConnect } = await import("@/services/shopify-connect");
  const r = await startShopifyConnect(db, lead, "me", { now: () => now });
  const params = signed({ code: CODE, shop: SHOP, state: r.state, timestamp: String(Math.floor(now / 1000)), host: "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvdGVzdA" });
  return { ...r, params };
}

function captureLogs() {
  const lines: string[] = [];
  process.env.LOG_LEVEL = "debug";
  const a = vi.spyOn(process.stdout, "write").mockImplementation((c) => (lines.push(String(c)), true));
  const b = vi.spyOn(process.stderr, "write").mockImplementation((c) => (lines.push(String(c)), true));
  const c = vi.spyOn(console, "log").mockImplementation((...x) => void lines.push(x.map(String).join(" ")));
  const d = vi.spyOn(console, "warn").mockImplementation((...x) => void lines.push(x.map(String).join(" ")));
  const e = vi.spyOn(console, "error").mockImplementation((...x) => void lines.push(x.map(String).join(" ")));
  return { lines, restore: () => [a, b, c, d, e].forEach((m) => m.mockRestore()) };
}

// ---------------------------------------------------------------- pure checks

describe("callback HMAC and shop address", () => {
  it("accepts a valid HMAC and rejects tampered, missing, wrong-secret and duplicated parameters", async () => {
    const { verifyCallbackHmac } = await import("@/adapters/shopify/oauth");
    const p = signed({ code: CODE, shop: SHOP, state: "abc", timestamp: "1765272060" });
    expect(verifyCallbackHmac(p, CLIENT_SECRET)).toBe(true);
    // URL-encoded message form (Shopify's libraries) is accepted too.
    const odd = { code: "a b&c", shop: SHOP, state: "x=y" };
    const enc = new URLSearchParams(Object.entries(odd).sort(([a], [b]) => a.localeCompare(b))).toString();
    expect(verifyCallbackHmac(new URLSearchParams({ ...odd, hmac: createHmac("sha256", CLIENT_SECRET).update(enc).digest("hex") }), CLIENT_SECRET)).toBe(true);

    const tampered = new URLSearchParams(p);
    tampered.set("shop", "evil.myshopify.com");
    expect(verifyCallbackHmac(tampered, CLIENT_SECRET)).toBe(false);
    const missing = new URLSearchParams(p);
    missing.delete("hmac");
    expect(verifyCallbackHmac(missing, CLIENT_SECRET)).toBe(false);
    expect(verifyCallbackHmac(p, "another-secret")).toBe(false);
    expect(verifyCallbackHmac(p, "")).toBe(false);
    const dup = new URLSearchParams(p);
    dup.append("shop", SHOP);
    expect(verifyCallbackHmac(dup, CLIENT_SECRET)).toBe(false);
    const twoHmacs = new URLSearchParams(p);
    twoHmacs.append("hmac", p.get("hmac")!);
    expect(verifyCallbackHmac(twoHmacs, CLIENT_SECRET)).toBe(false);
  });

  it("only accepts an exact <name>.myshopify.com address", async () => {
    const { normalizeShopDomain, SHOP_RE } = await import("@/adapters/shopify/oauth");
    expect(normalizeShopDomain("Baby-Brezza-UK.myshopify.com")).toBe("baby-brezza-uk.myshopify.com");
    expect(SHOP_RE.test("bb.myshopify.com\n")).toBe(false);
    for (const bad of [
      "evil.myshopify.com.attacker.example",
      "attacker.example/evil.myshopify.com",
      "https://bb.myshopify.com",
      "bb.myshopify.com/",
      "-bb.myshopify.com",
      "bb.myshopify.com:443",
      "bb.myshopify.co",
      "bb_x.myshopify.com",
      "a.b.myshopify.com",
      "babybrezza.com",
      "",
    ]) {
      expect(normalizeShopDomain(bad), bad).toBeNull();
      expect(SHOP_RE.test(bad), bad).toBe(false);
    }
  });

  it("builds the authorize URL without per-user access and with every scope", async () => {
    const { buildAuthorizeUrl, OAUTH_SCOPES } = await import("@/adapters/shopify/oauth");
    const u = new URL(buildAuthorizeUrl({ shop: SHOP, clientId: CLIENT_ID, scopes: OAUTH_SCOPES, redirectUri: "https://bb-dispatch.vercel.app/api/shopify/callback", state: "st" }));
    expect(`${u.origin}${u.pathname}`).toBe(`https://${SHOP}/admin/oauth/authorize`);
    expect(u.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(u.searchParams.get("redirect_uri")).toBe("https://bb-dispatch.vercel.app/api/shopify/callback");
    expect(u.searchParams.get("state")).toBe("st");
    expect(u.searchParams.get("scope")!.split(",")).toEqual([
      "read_orders", "read_all_orders", "read_merchant_managed_fulfillment_orders", "write_merchant_managed_fulfillment_orders", "read_third_party_fulfillment_orders", "write_third_party_fulfillment_orders",
    ]);
    expect(u.search).not.toContain("grant_options");
  });
});

describe("token encryption", () => {
  it("round-trips with AES-256-GCM, binds the store, rejects a wrong key and supports the previous key", async () => {
    const c = await import("@/lib/crypto");
    const aad = c.tokenAad("me", SHOP, "access");
    const a = c.encryptSecret(ACCESS_1, aad);
    const b = c.encryptSecret(ACCESS_1, aad);
    expect(a.value).not.toBe(b.value); // random IV
    expect(a.value).not.toContain(ACCESS_1);
    expect(a.value.startsWith("v1:")).toBe(true);
    expect(c.decryptSecret(a.value, aad, a.keyVersion)).toBe(ACCESS_1);
    expect(() => c.decryptSecret(a.value, c.tokenAad("ksa", SHOP, "access"), a.keyVersion)).toThrow();
    expect(() => c.decryptSecret(a.value, c.tokenAad("me", SHOP, "refresh"), a.keyVersion)).toThrow();

    // Rotation: the old key becomes PREVIOUS, the version goes up by one.
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = process.env.TOKEN_ENCRYPTION_KEY;
    process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_VERSION = "2";
    expect(c.decryptSecret(a.value, aad, 1)).toBe(ACCESS_1);
    expect(c.encryptSecret(ACCESS_1, aad).keyVersion).toBe(2);
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    expect(() => c.decryptSecret(a.value, aad, 1)).toThrow(c.TokenKeyError);

    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(16, 1).toString("base64");
    const st = c.tokenKeyStatus();
    expect(st.ok).toBe(false);
    if (!st.ok) {
      expect(st.reason).toMatch(/openssl rand -base64 32/);
      expect(st.reason).not.toContain(process.env.TOKEN_ENCRYPTION_KEY);
    }
  });
});

// ---------------------------------------------------------------- connect flow

describe("Connect store", () => {
  it("connects with expiring=1, stores tokens encrypted, audits without secrets and switches the source on", async () => {
    const { db, lead } = await setup();
    const { calls, fetchImpl } = recorder((url) => {
      if (url === `https://${SHOP}/admin/oauth/access_token`) return json(200, tokenBody(ACCESS_1, REFRESH_1));
      throw new Error(`unexpected request ${url}`);
    });
    const { completeShopifyConnect, STATE_TTL_MS } = await import("@/services/shopify-connect");
    const logs = captureLogs();
    let r;
    let st;
    try {
      st = await started(db, lead);
      r = await completeShopifyConnect(db, lead, st.params, st.state, { fetchImpl, now: () => T0 + 30_000 });
    } finally {
      logs.restore();
    }
    // Authorize URL goes to the store's own address with the redirect from APP_BASE_URL.
    const u = new URL(st.url);
    expect(u.host).toBe(SHOP);
    expect(u.searchParams.get("redirect_uri")).toBe("https://bb-dispatch.vercel.app/api/shopify/callback");

    expect(r).toMatchObject({ storeId: "me", shopDomain: SHOP, missingScopes: [] });
    // Exactly one exchange: form-encoded, expiring=1, no redirects followed.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", redirect: "manual" });
    const form = new URLSearchParams(calls[0].body);
    expect(Object.fromEntries(form)).toEqual({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code: CODE, expiring: "1" });

    const [cred] = await db.select().from(s.shopifyCredentials).where(eq(s.shopifyCredentials.storeId, "me"));
    expect(cred).toMatchObject({ status: "connected", shopDomain: SHOP, connectedBy: lead.id, keyVersion: 1 });
    expect(cred.accessTokenEnc).not.toContain(ACCESS_1);
    expect(cred.refreshTokenEnc).not.toContain(REFRESH_1);
    expect(cred.accessTokenExpiresAt!.getTime()).toBe(T0 + 30_000 + 3600_000);
    expect(cred.refreshTokenExpiresAt!.getTime()).toBe(T0 + 30_000 + 7_776_000_000);
    const { decryptSecret, tokenAad } = await import("@/lib/crypto");
    expect(decryptSecret(cred.accessTokenEnc!, tokenAad("me", SHOP, "access"), cred.keyVersion)).toBe(ACCESS_1);

    // The state is stored only as a hash, and is used up.
    const states = await db.select().from(s.shopifyOauthStates);
    expect(states).toHaveLength(1);
    expect(states[0].stateHash).not.toBe(st.state);
    expect(states[0].usedAt).not.toBeNull();
    expect(states[0].expiresAt.getTime()).toBe(T0 + STATE_TTL_MS);

    const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-me"));
    expect(conn.mode).toBe("live");

    const audit = await db.select().from(s.auditLog);
    const actions = audit.map((a) => a.action);
    expect(actions).toContain("shopify_connect_started");
    expect(actions).toContain("shopify_store_connected");
    const everything = JSON.stringify({ audit, states, logs: logs.lines, conn, url: st.url, result: r });
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
    expect(JSON.stringify(audit)).not.toContain(st.state);
    expect(JSON.stringify(audit)).not.toContain(st.params.get("hmac")!);

    // The status shown on the page carries no token columns.
    const { shopifyConnectionStatuses } = await import("@/services/shopify-connect");
    const status = (await shopifyConnectionStatuses(db)).me;
    expect(status).toMatchObject({ status: "connected", shopDomain: SHOP, connectedByName: lead.name, missingScopes: [] });
    expect(Object.keys(status)).not.toContain("accessTokenEnc");
    expect(JSON.stringify(status)).not.toMatch(/v1:/);
  });

  it("uses the state once, refuses it after 10 minutes, from another browser or another admin, and for another shop", async () => {
    const { db, lead } = await setup();
    const fetchImpl = async () => json(200, tokenBody(ACCESS_1, REFRESH_1));
    const { completeShopifyConnect, ConnectError } = await import("@/services/shopify-connect");
    const code = async (p: Promise<unknown>) => {
      try {
        await p;
        return "ok";
      } catch (e) {
        if (e instanceof ConnectError) return e.code;
        throw e;
      }
    };

    // Single use.
    const a = await started(db, lead);
    expect(await code(completeShopifyConnect(db, lead, a.params, a.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("ok");
    expect(await code(completeShopifyConnect(db, lead, a.params, a.state, { fetchImpl, now: () => T0 + 2000 }))).toBe("state_invalid");

    // Expiry (11 minutes later; Shopify's timestamp is fresh so only the state is old).
    const b = await started(db, lead);
    const late = T0 + 11 * 60_000;
    const bp = signed({ code: CODE, shop: SHOP, state: b.state, timestamp: String(Math.floor(late / 1000)) });
    expect(await code(completeShopifyConnect(db, lead, bp, b.state, { fetchImpl, now: () => late }))).toBe("state_expired");

    // Another browser (no / different cookie).
    const c = await started(db, lead);
    expect(await code(completeShopifyConnect(db, lead, c.params, undefined, { fetchImpl, now: () => T0 + 1000 }))).toBe("state_mismatch");
    expect(await code(completeShopifyConnect(db, lead, c.params, "other-state", { fetchImpl, now: () => T0 + 1000 }))).toBe("state_mismatch");

    // An unknown state, even when signed and matching the cookie.
    const forged = signed({ code: CODE, shop: SHOP, state: "never-issued-state" });
    expect(await code(completeShopifyConnect(db, lead, forged, "never-issued-state", { fetchImpl, now: () => T0 + 1000 }))).toBe("state_invalid");

    // Another admin finishing someone else's approval.
    const [{ id: otherId }] = await db.insert(s.users).values({ email: "owner2@example.test", name: "Second Owner", role: "admin", passwordHash: "x" }).returning();
    const other = { ...lead, id: otherId, name: "Second Owner" };
    const d = await started(db, lead);
    expect(await code(completeShopifyConnect(db, other, d.params, d.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("wrong_user");

    // A different shop in the callback (validly signed): refused, even an attacker-looking host.
    for (const shop of ["other-store.myshopify.com", "bb-test-me.myshopify.com.attacker.example"]) {
      const e = await started(db, lead);
      const ep = signed({ code: CODE, shop, state: e.state, timestamp: String(Math.floor(T0 / 1000)) });
      expect(await code(completeShopifyConnect(db, lead, ep, e.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("shop_mismatch");
      // ...and the state is used up by that attempt.
      expect(await code(completeShopifyConnect(db, lead, e.params, e.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("state_invalid");
    }

    // A tampered or missing HMAC never claims the state.
    const f = await started(db, lead);
    const tampered = new URLSearchParams(f.params);
    tampered.set("code", "attacker-code");
    expect(await code(completeShopifyConnect(db, lead, tampered, f.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("hmac_invalid");
    const noHmac = new URLSearchParams(f.params);
    noHmac.delete("hmac");
    expect(await code(completeShopifyConnect(db, lead, noHmac, f.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("hmac_invalid");
    expect(await code(completeShopifyConnect(db, lead, f.params, f.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("ok");

    // An old Shopify timestamp is refused.
    const g = await started(db, lead);
    const gp = signed({ code: CODE, shop: SHOP, state: g.state, timestamp: String(Math.floor(T0 / 1000) - 3600) });
    expect(await code(completeShopifyConnect(db, lead, gp, g.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("stale_request");

    // The owner pressed Cancel on Shopify: the state is used up and nothing changes.
    const h = await started(db, lead);
    const hp = new URLSearchParams({ error: "access_denied", state: h.state });
    expect(await code(completeShopifyConnect(db, lead, hp, h.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("denied");
    expect(await code(completeShopifyConnect(db, lead, h.params, h.state, { fetchImpl, now: () => T0 + 1000 }))).toBe("state_invalid");

    // Every refusal after the state is recognised is audited, with a fixed code and no secret.
    const failures = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "shopify_connect_failed"));
    const codes = failures.map((a) => (a.newValue as { code?: string }).code);
    for (const c of ["denied", "hmac_invalid", "shop_mismatch", "state_invalid", "state_expired", "wrong_user", "stale_request"]) expect(codes).toContain(c);
    expect(failures.every((a) => a.storeId === "me" && (a.newValue as { shopDomain?: string }).shopDomain === SHOP)).toBe(true);
    const text = JSON.stringify(failures);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    for (const st of [a, b, c, d, f, g, h]) expect(text).not.toContain(st.state);
    expect(text).not.toContain(f.params.get("hmac")!);
    expect(text).not.toContain("attacker-code");
  });

  it("is Admin / Owner only, and turned off in the demo", async () => {
    const { db, lead } = await setup();
    const { startShopifyConnect, completeShopifyConnect, disconnectShopifyStore, shopifyConnectAvailability, ConnectError } = await import("@/services/shopify-connect");
    const { addStore, updateStore } = await import("@/services/stores");
    const { ForbiddenError } = await import("@/auth/rbac");
    const a = await started(db, lead);
    for (const email of ["ops@demo.local", "dispatch@demo.local", "cs@demo.local", "warehouse.me@demo.local"]) {
      const who = await actorFor(db, email);
      await expect(startShopifyConnect(db, who, "me", { now: () => T0 })).rejects.toMatchObject({ code: "forbidden" });
      await expect(completeShopifyConnect(db, who, a.params, a.state, { fetchImpl: async () => json(200, tokenBody(ACCESS_1, REFRESH_1)), now: () => T0 })).rejects.toMatchObject({ code: "forbidden" });
      await expect(disconnectShopifyStore(db, who, "me")).rejects.toBeInstanceOf(ForbiddenError);
      await expect(addStore(db, who, { id: "uk", name: "UK", shopDomain: "bb-uk.myshopify.com", currency: "GBP", timezone: "Europe/London", country: "GB", warehouseId: "dxb", carrierAccountId: "smsa-uae" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(updateStore(db, who, { id: "me", name: "Renamed" })).rejects.toBeInstanceOf(ForbiddenError);
    }
    const alex = await actorFor(db, "alex.openclaw@demo.local");
    await expect(startShopifyConnect(db, alex, "me", { now: () => T0 })).rejects.toBeInstanceOf(ConnectError);
    // The admin's pending state is still usable afterwards (nobody else consumed it).
    const rows = await db.select().from(s.shopifyOauthStates);
    expect(rows.every((r) => r.usedAt === null)).toBe(true);

    process.env.DEMO_MODE = "true";
    expect(shopifyConnectAvailability("me")).toEqual({ allowed: false, reason: "Connecting stores is turned off in the demo." });
    await expect(startShopifyConnect(db, lead, "me", { now: () => T0 })).rejects.toMatchObject({ code: "unavailable" });
    await expect(completeShopifyConnect(db, lead, a.params, a.state, { now: () => T0 })).rejects.toMatchObject({ code: "unavailable" });
    await expect(addStore(db, lead, { id: "uk", name: "UK", shopDomain: "bb-uk.myshopify.com", currency: "GBP", timezone: "Europe/London", country: "GB", warehouseId: "dxb", carrierAccountId: "smsa-uae" })).rejects.toThrow(/turned off in the demo/);
  });

  it("works without TOKEN_ENCRYPTION_KEY: the key comes from the client secret (version 0), still encrypted, and keeps opening after a real key is added", async () => {
    const { db, lead } = await setup();
    delete process.env.TOKEN_ENCRYPTION_KEY;
    const { shopifyConnectAvailability, completeShopifyConnect } = await import("@/services/shopify-connect");
    expect(shopifyConnectAvailability("me")).toEqual({ allowed: true });
    const { fetchImpl } = recorder(() => json(200, tokenBody(ACCESS_1, REFRESH_1)));
    const st = await started(db, lead);
    await completeShopifyConnect(db, lead, st.params, st.state, { fetchImpl, now: () => T0 + 30_000 });

    const [cred] = await db.select().from(s.shopifyCredentials).where(eq(s.shopifyCredentials.storeId, "me"));
    expect(cred).toMatchObject({ status: "connected", keyVersion: 0 });
    expect(cred.accessTokenEnc!.startsWith("v1:")).toBe(true);
    for (const secret of SECRETS) expect(JSON.stringify(cred)).not.toContain(secret);
    const c = await import("@/lib/crypto");
    expect(c.decryptSecret(cred.accessTokenEnc!, c.tokenAad("me", SHOP, "access"), 0)).toBe(ACCESS_1);

    const { OAuthTokenProvider } = await import("@/adapters/shopify/token-provider");
    const none = recorder(() => { throw new Error("no call expected"); });
    const mk = () => new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: process.env.SHOPIFY_CLIENT_SECRET!, fetchImpl: none.fetchImpl, now: () => T0 + 60_000 });
    expect((await mk().getToken()).token).toBe(ACCESS_1);

    // Adding TOKEN_ENCRYPTION_KEY later: version-0 rows still open; new values use version 1.
    process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    expect((await mk().getToken()).token).toBe(ACCESS_1);
    expect(c.encryptSecret("x", "aad").keyVersion).toBe(1);

    // The client secret changed in the Dev Dashboard: the row no longer opens; the message asks for Reconnect.
    delete process.env.TOKEN_ENCRYPTION_KEY;
    process.env.SHOPIFY_CLIENT_SECRET = "shpss_ROTATED_SECRET_0000";
    expect(() => c.decryptSecret(cred.accessTokenEnc!, c.tokenAad("me", SHOP, "access"), 0)).toThrow(c.TokenKeyError);
    await expect(mk().getToken()).rejects.toThrow(/Reconnect/);
    expect(none.calls).toHaveLength(0);
  });

  it("explains a missing client secret or a bad key plainly and refuses to start", async () => {
    const { db, lead } = await setup();
    const { shopifyConnectAvailability, startShopifyConnect } = await import("@/services/shopify-connect");
    // A bad TOKEN_ENCRYPTION_KEY never falls back silently to the derived key.
    process.env.TOKEN_ENCRYPTION_KEY = "not-a-valid-key";
    let r = shopifyConnectAvailability("me");
    expect(r.allowed).toBe(false);
    if (!r.allowed) {
      expect(r.reason).toMatch(/TOKEN_ENCRYPTION_KEY is not valid.*openssl rand -base64 32/);
      expect(r.reason).not.toContain("not-a-valid-key");
    }
    await expect(startShopifyConnect(db, lead, "me", { now: () => T0 })).rejects.toMatchObject({ code: "unavailable" });

    // No key and no client secret: refused, naming the setting.
    delete process.env.TOKEN_ENCRYPTION_KEY;
    delete process.env.SHOPIFY_CLIENT_SECRET;
    r = shopifyConnectAvailability("me");
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.reason).toMatch(/SHOPIFY_CLIENT_SECRET/);
    await expect(startShopifyConnect(db, lead, "me", { now: () => T0 })).rejects.toMatchObject({ code: "unavailable" });
  });

  it("never retries the one-time code, reports a non-expiring token and a missing read_orders plainly", async () => {
    const { db, lead } = await setup();
    const { completeShopifyConnect } = await import("@/services/shopify-connect");

    const bad = recorder(() => json(400, { error: "invalid_request", error_description: `code ${CODE} was already used` }));
    const a = await started(db, lead);
    await expect(completeShopifyConnect(db, lead, a.params, a.state, { fetchImpl: bad.fetchImpl, now: () => T0 })).rejects.toMatchObject({ code: "exchange_failed" });
    expect(bad.calls).toHaveLength(1);

    const down = recorder(() => json(503, {}));
    const b = await started(db, lead);
    await expect(completeShopifyConnect(db, lead, b.params, b.state, { fetchImpl: down.fetchImpl, now: () => T0 })).rejects.toMatchObject({ code: "exchange_failed" });
    expect(down.calls).toHaveLength(1);

    const c = await started(db, lead);
    await expect(completeShopifyConnect(db, lead, c.params, c.state, { fetchImpl: async () => json(200, { access_token: ACCESS_1, scope: "read_orders" }), now: () => T0 })).rejects.toMatchObject({ code: "not_expiring" });

    const d = await started(db, lead);
    await expect(completeShopifyConnect(db, lead, d.params, d.state, { fetchImpl: async () => json(200, tokenBody(ACCESS_1, REFRESH_1, "read_products")), now: () => T0 })).rejects.toMatchObject({ code: "missing_scope" });

    // Partial grant: connected, and the missing scopes are listed.
    const e = await started(db, lead);
    const r = await completeShopifyConnect(db, lead, e.params, e.state, { fetchImpl: async () => json(200, tokenBody(ACCESS_1, REFRESH_1, "read_orders")), now: () => T0 });
    expect(r.missingScopes).toEqual(["read_all_orders", "read_merchant_managed_fulfillment_orders", "write_merchant_managed_fulfillment_orders", "read_third_party_fulfillment_orders", "write_third_party_fulfillment_orders"]);

    expect(await db.select().from(s.shopifyCredentials)).toHaveLength(1);
    const audit = JSON.stringify(await db.select().from(s.auditLog));
    expect(audit).toContain("shopify_connect_failed");
    for (const secret of SECRETS) expect(audit).not.toContain(secret);
  });

  it("disconnects: tokens deleted, source off (no env credentials), audited", async () => {
    const { db, lead } = await setup();
    const { completeShopifyConnect } = await import("@/services/shopify-connect");
    const a = await started(db, lead);
    await completeShopifyConnect(db, lead, a.params, a.state, { fetchImpl: async () => json(200, tokenBody(ACCESS_1, REFRESH_1)), now: () => T0 });
    delete process.env.SHOPIFY_CLIENT_ID; // env client credentials would otherwise keep ME's source on
    vi.resetModules();
    const again = await import("@/services/shopify-connect");
    await again.disconnectShopifyStore(db, lead, "me");
    expect(await db.select().from(s.shopifyCredentials)).toHaveLength(0);
    const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-me"));
    expect(conn.mode).toBe("disabled");
    const actions = (await db.select().from(s.auditLog)).map((x) => x.action);
    expect(actions).toContain("shopify_store_disconnected");
  });
});

describe("Connect store: one Shopify store per store, Disconnect stops reading, main address only", () => {
  it("refuses an address another store already uses (ME/KSA env addresses included), before and after Shopify's approval, without using the code", async () => {
    const { db, lead } = await setup();
    // The approval for ME starts; while it is at Shopify, KSA's server address (env only, its
    // row has none) is set to the same Shopify store.
    const a = await started(db, lead);
    process.env.SHOPIFY_KSA_SHOP_DOMAIN = SHOP;
    vi.resetModules();
    const again = await import("@/services/shopify-connect");
    // A new start is refused before anything is sent to Shopify …
    await expect(again.startShopifyConnect(db, lead, "me", { now: () => T0 })).rejects.toMatchObject({ code: "shop_in_use" });
    // … and the pending callback is refused before the one-time code is exchanged.
    const { calls, fetchImpl } = recorder(() => json(200, tokenBody(ACCESS_1, REFRESH_1)));
    await expect(again.completeShopifyConnect(db, lead, a.params, a.state, { fetchImpl, now: () => T0 })).rejects.toMatchObject({ code: "shop_in_use" });
    expect(calls).toHaveLength(0);
    expect(await db.select().from(s.shopifyCredentials)).toHaveLength(0);
    expect(again.CONNECT_MESSAGES.shop_in_use).toMatch(/already used by another store/);
  });

  it("Disconnect switches the source off even when the shared client ID / secret stay set (no client-credentials fallback)", async () => {
    const { db, lead } = await setup();
    const { completeShopifyConnect, disconnectShopifyStore } = await import("@/services/shopify-connect");
    const a = await started(db, lead);
    await completeShopifyConnect(db, lead, a.params, a.state, { fetchImpl: async () => json(200, tokenBody(ACCESS_1, REFRESH_1)), now: () => T0 });
    expect(process.env.SHOPIFY_CLIENT_ID).toBe(CLIENT_ID);
    const r = await disconnectShopifyStore(db, lead, "me");
    expect(r).toEqual({ sourceDisabled: true });
    const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-me"));
    expect(conn.mode).toBe("disabled");
    const [row] = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "shopify_store_disconnected"));
    expect(row.newValue).toEqual({ sourceDisabled: true });

    // A static ME access token in env keeps the source reading (and says so).
    const b = await started(db, lead);
    await completeShopifyConnect(db, lead, b.params, b.state, { fetchImpl: async () => json(200, tokenBody(ACCESS_1, REFRESH_1)), now: () => T0 });
    process.env.SHOPIFY_ME_ACCESS_TOKEN = "shpat_STATIC_ENV_TOKEN_123";
    vi.resetModules();
    const again = await import("@/services/shopify-connect");
    expect(await again.disconnectShopifyStore(db, lead, "me")).toEqual({ sourceDisabled: false });
    const [conn2] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "shopify-me"));
    expect(conn2.mode).toBe("live");
  });

  it("Connect store started on another address (alias, preview) goes to the main address first", async () => {
    const { canonicalOriginIfDifferent, CONNECT_MESSAGES } = await import("@/services/shopify-connect");
    const cb = "https://bb-dispatch.vercel.app/api/shopify/callback";
    expect(canonicalOriginIfDifferent("https://bb-dispatch.vercel.app", cb)).toBeNull();
    expect(canonicalOriginIfDifferent("https://bb-dispatch-git-main-team.vercel.app", cb)).toBe("https://bb-dispatch.vercel.app");
    expect(canonicalOriginIfDifferent("http://localhost:3000", cb)).toBe("https://bb-dispatch.vercel.app");
    expect(canonicalOriginIfDifferent("https://anything.example", null)).toBeNull();
    expect(CONNECT_MESSAGES.wrong_address).toMatch(/main address/);
    const fs = await import("node:fs");
    const route = fs.readFileSync("src/app/api/shopify/connect/route.ts", "utf8");
    // The redirect happens before any state is created.
    expect(route.indexOf("canonicalOriginIfDifferent(req.nextUrl.origin")).toBeGreaterThan(0);
    expect(route.indexOf("canonicalOriginIfDifferent(req.nextUrl.origin")).toBeLessThan(route.indexOf("startShopifyConnect(getDb()"));
  });
});

// ---------------------------------------------------------------- refresh + precedence

/** Saves a connection for ME directly (as Connect store would) with the given expiry. */
async function saveConnection(db: DB, userId: string, accessExpiresAt: number, refreshExpiresAt = T0 + 90 * 86_400_000) {
  const { encryptSecret, tokenAad } = await import("@/lib/crypto");
  const a = encryptSecret(ACCESS_1, tokenAad("me", SHOP, "access"));
  const r = encryptSecret(REFRESH_1, tokenAad("me", SHOP, "refresh"));
  await db.insert(s.shopifyCredentials).values({
    storeId: "me", shopDomain: SHOP, status: "connected", accessTokenEnc: a.value, accessTokenExpiresAt: new Date(accessExpiresAt), refreshTokenEnc: r.value,
    refreshTokenExpiresAt: new Date(refreshExpiresAt), keyVersion: a.keyVersion, scopes: ALL_SCOPES.split(","), connectedBy: userId, connectedByName: "Lena (Admin / Owner)", connectedAt: new Date(T0 - 86_400_000),
  });
}

describe("token refresh", () => {
  it("uses the saved token until 5 minutes before expiry, then rotates both tokens and saves them first", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, T0 + 10 * 60_000);
    const { OAuthTokenProvider } = await import("@/adapters/shopify/token-provider");
    const { calls, fetchImpl } = recorder(() => json(200, tokenBody(ACCESS_2, REFRESH_2)));
    let now = T0;
    const p = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl, now: () => now, sleep: async () => {} });
    expect((await p.getToken()).token).toBe(ACCESS_1);
    expect(calls).toHaveLength(0);

    now = T0 + 6 * 60_000; // 4 minutes left
    expect((await p.getToken()).token).toBe(ACCESS_2);
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "refresh_token", refresh_token: REFRESH_1 });
    expect(calls[0].redirect).toBe("manual");

    const [row] = await db.select().from(s.shopifyCredentials);
    const { decryptSecret, tokenAad } = await import("@/lib/crypto");
    expect(decryptSecret(row.accessTokenEnc!, tokenAad("me", SHOP, "access"), row.keyVersion)).toBe(ACCESS_2);
    expect(decryptSecret(row.refreshTokenEnc!, tokenAad("me", SHOP, "refresh"), row.keyVersion)).toBe(REFRESH_2);
    expect(row.accessTokenExpiresAt!.getTime()).toBe(now + 3600_000);
    expect(row.lastRefreshAt!.getTime()).toBe(now);

    // A second instance (another server) reads the new pair without refreshing again.
    const q = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl, now: () => now });
    expect((await q.getToken()).token).toBe(ACCESS_2);
    expect(calls).toHaveLength(1);
  });

  it("refreshes once when two servers find the token expiring at the same time", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, T0 + 60_000);
    const { OAuthTokenProvider } = await import("@/adapters/shopify/token-provider");
    const { calls, fetchImpl } = recorder(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return json(200, tokenBody(ACCESS_2, REFRESH_2));
    });
    const mk = () => new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl, now: () => T0 });
    const [a, b, c] = await Promise.all([mk().getToken(), mk().getToken(), mk().getToken()]);
    expect([a.token, b.token, c.token]).toEqual([ACCESS_2, ACCESS_2, ACCESS_2]);
    expect(calls).toHaveLength(1);
  });

  it("retries a failed refresh with the same refresh token (timeouts, 5xx)", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, T0 - 1);
    const { OAuthTokenProvider } = await import("@/adapters/shopify/token-provider");
    let n = 0;
    const { calls, fetchImpl } = recorder(() => (++n === 1 ? json(502, {}) : json(200, tokenBody(ACCESS_2, REFRESH_2))));
    const p = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl, now: () => T0, sleep: async () => {} });
    expect((await p.getToken()).token).toBe(ACCESS_2);
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => new URLSearchParams(c.body).get("refresh_token"))).toEqual([REFRESH_1, REFRESH_1]);

    // Shopify down for the whole run: the store stays connected, a plain message is kept.
    await db.delete(s.shopifyCredentials);
    await saveConnection(db, lead.id!, T0 - 1);
    const down = recorder(() => json(503, {}));
    const q = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: down.fetchImpl, now: () => T0, sleep: async () => {} });
    await expect(q.getToken()).rejects.toThrow(/did not answer the token refresh in time/);
    const [row] = await db.select().from(s.shopifyCredentials);
    expect(row).toMatchObject({ status: "connected", refreshFailures: 1 });
  });

  it("marks the store Needs reconnect when Shopify rejects the refresh token (401), and audits it", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, T0 - 1);
    const { OAuthTokenProvider, ShopifyReconnectRequired } = await import("@/adapters/shopify/token-provider");
    const { calls, fetchImpl } = recorder(() => json(401, { error: "invalid_request", error_description: `refresh token ${REFRESH_1} revoked` }));
    const logs = captureLogs();
    const p = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl, now: () => T0, sleep: async () => {} });
    let err: unknown;
    try {
      await p.getToken();
    } catch (e) {
      err = e;
    } finally {
      logs.restore();
    }
    expect(err).toBeInstanceOf(ShopifyReconnectRequired);
    expect((err as Error).message).toMatch(/press Reconnect/);
    expect(calls).toHaveLength(1); // not retried
    const [row] = await db.select().from(s.shopifyCredentials);
    expect(row).toMatchObject({ status: "needs_reconnect", accessTokenEnc: null });
    const audit = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "shopify_store_needs_reconnect"));
    expect(audit).toHaveLength(1);
    const all = JSON.stringify({ audit, logs: logs.lines, row: { ...row, refreshTokenEnc: null }, msg: (err as Error).message });
    for (const secret of SECRETS) expect(all).not.toContain(secret);

    // Further calls stop without contacting Shopify; the plan says needs_reconnect.
    await expect(p.getToken()).rejects.toBeInstanceOf(ShopifyReconnectRequired);
    expect(calls).toHaveLength(1);
    const { shopifyAuthFor, resolveTrackingWriter } = await import("@/adapters/registry");
    expect(await shopifyAuthFor(db, "me")).toMatchObject({ kind: "none", code: "needs_reconnect" });
    await expect(resolveTrackingWriter(db, "me")).rejects.toMatchObject({ code: "needs_reconnect" });
  });

  it("keeps to the caller's deadline: a slow Shopify ends as 'out of time' (progress kept), never a 20 s Retry-After wait", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, T0 - 1);
    const { OAuthTokenProvider } = await import("@/adapters/shopify/token-provider");
    const { SyncBudgetError } = await import("@/adapters/http");
    // Shopify hangs: the attempt is cut at the deadline and the run's budget error comes back as is.
    const hang = recorder((_url, init) => new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))));
    const p = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: hang.fetchImpl, now: () => T0, sleep: async () => {} });
    const t0 = Date.now();
    await expect(p.getToken({ deadline: Date.now() + 300, timeoutMs: 10_000, maxRetries: 2, now: Date.now })).rejects.toBeInstanceOf(SyncBudgetError);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(hang.calls).toHaveLength(1);
    let [row] = await db.select().from(s.shopifyCredentials);
    expect(row).toMatchObject({ status: "connected", refreshFailures: 0, lastError: null });

    // 503 with Retry-After: 20 and 6 s left: no 20 s wait, no retry that cannot finish.
    const busy = recorder(() => new Response("{}", { status: 503, headers: { "retry-after": "20" } }));
    let fake = 1_000_000;
    const waits: number[] = [];
    const q = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: busy.fetchImpl, now: () => T0, sleep: async (ms) => void (waits.push(ms), (fake += ms)) });
    await expect(q.getToken({ deadline: fake + 6_000, maxRetries: 2, now: () => fake })).rejects.toThrow(/did not answer the token refresh in time/);
    expect(waits.every((w) => w <= 5_000)).toBe(true);
    expect(fake).toBeLessThanOrEqual(1_000_000 + 6_000);
    expect(busy.calls).toHaveLength(1);
    [row] = await db.select().from(s.shopifyCredentials);
    expect(row.status).toBe("connected");
    const failuresSoFar = row.refreshFailures;

    // No time left at all: Shopify is not asked and nothing is recorded as a failure.
    const none = recorder(() => json(200, tokenBody(ACCESS_2, REFRESH_2)));
    const z = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: none.fetchImpl, now: () => T0 });
    await expect(z.getToken({ deadline: Date.now() - 1, now: Date.now })).rejects.toBeInstanceOf(SyncBudgetError);
    expect(none.calls).toHaveLength(0);

    // The read adapter passes its run's deadline through: a sync gets SyncBudgetError, not a failure.
    const { shopifyAuthFor, shopifySourceFromPlan } = await import("@/adapters/registry");
    const src = shopifySourceFromPlan(await shopifyAuthFor(db, "me"), db, { fetchImpl: hang.fetchImpl, sleep: async () => {} });
    await expect(src.checkConnection({ deadline: Date.now() + 4_500 })).rejects.toBeInstanceOf(SyncBudgetError);
    expect(hang.calls.length).toBeGreaterThanOrEqual(2);
    [row] = await db.select().from(s.shopifyCredentials);
    expect(row).toMatchObject({ status: "connected", refreshFailures: failuresSoFar });
  });

  it("waits for another server's refresh only briefly (lock timeout), then uses its token or says the store is busy", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, T0 - 1);
    const { OAuthTokenProvider, BUSY_MESSAGE, LOCK_WAIT_MS } = await import("@/adapters/shopify/token-provider");
    const { SourceHttpError } = await import("@/adapters/http");
    expect(LOCK_WAIT_MS).toBeLessThanOrEqual(5_000);
    const lockTimeout = () => Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }) });
    let otherServer: (() => Promise<void>) | null = null;
    // The row is held by another server: the transaction fails with Postgres' lock timeout.
    const locked = new Proxy(db, {
      get(target, prop, recv) {
        if (prop === "transaction") return async () => {
          if (otherServer) await otherServer();
          throw lockTimeout();
        };
        return Reflect.get(target, prop, recv);
      },
    }) as DB;
    const { calls, fetchImpl } = recorder(() => json(200, tokenBody(ACCESS_2, REFRESH_2)));
    const p = new OAuthTokenProvider(locked, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl, now: () => T0 });
    const err = await p.getToken().catch((e) => e);
    expect(err).toBeInstanceOf(SourceHttpError);
    expect(err).toMatchObject({ message: BUSY_MESSAGE, retryable: true });
    expect(calls).toHaveLength(0);

    // The other server finishes its refresh meanwhile: its new token is used, Shopify is not asked.
    const { encryptSecret, tokenAad } = await import("@/lib/crypto");
    otherServer = async () => {
      const a = encryptSecret(ACCESS_2, tokenAad("me", SHOP, "access"));
      await db.update(s.shopifyCredentials).set({ accessTokenEnc: a.value, accessTokenExpiresAt: new Date(T0 + 3600_000) });
    };
    expect((await p.getToken()).token).toBe(ACCESS_2);
    expect(calls).toHaveLength(0);
  });

  it("does not ask Shopify to rotate the pair when the new pair could not be saved (bad current key), and says so plainly", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, T0 - 1); // sealed with key version 1
    const old = process.env.TOKEN_ENCRYPTION_KEY!;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = old;
    process.env.TOKEN_ENCRYPTION_KEY_VERSION = "2";
    process.env.TOKEN_ENCRYPTION_KEY = "not-a-valid-key";
    const { OAuthTokenProvider } = await import("@/adapters/shopify/token-provider");
    const { calls, fetchImpl } = recorder(() => json(200, tokenBody(ACCESS_2, REFRESH_2)));
    const p = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl, now: () => T0, sleep: async () => {} });
    await expect(p.getToken()).rejects.toThrow(/TOKEN_ENCRYPTION_KEY is missing or was changed/);
    expect(calls).toHaveLength(0);
    const [row] = await db.select().from(s.shopifyCredentials);
    expect(row).toMatchObject({ status: "connected", refreshFailures: 0 });
  });

  it("asks for a reconnect when the refresh token itself has expired (no call to Shopify)", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, T0 - 1, T0 - 1);
    const { OAuthTokenProvider, ShopifyReconnectRequired } = await import("@/adapters/shopify/token-provider");
    const { calls, fetchImpl } = recorder(() => json(200, tokenBody(ACCESS_2, REFRESH_2)));
    const p = new OAuthTokenProvider(db, "me", SHOP, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl, now: () => T0 });
    await expect(p.getToken()).rejects.toBeInstanceOf(ShopifyReconnectRequired);
    expect(calls).toHaveLength(0);
    const [row] = await db.select().from(s.shopifyCredentials);
    expect(row).toMatchObject({ status: "needs_reconnect", lastErrorCode: "refresh_token_expired" });
  });
});

describe("token precedence", () => {
  it("static env token > saved Connect store token > client credentials", async () => {
    const { db, lead } = await setup();
    const reg = () => import("@/adapters/registry");

    // Client credentials only (shared pair + DB domain).
    expect(await (await reg()).shopifyAuthFor(db, "me")).toMatchObject({ kind: "client_credentials", shopDomain: SHOP });

    // A saved connection wins over client credentials.
    await saveConnection(db, lead.id!, T0 + 3600_000);
    expect(await (await reg()).shopifyAuthFor(db, "me")).toMatchObject({ kind: "oauth", shopDomain: SHOP, connectedByName: "Lena (Admin / Owner)" });

    // A static env token wins over everything (ME env vars keep working exactly).
    process.env.SHOPIFY_ME_SHOP_DOMAIN = "env-me.myshopify.com";
    process.env.SHOPIFY_ME_ACCESS_TOKEN = "shpat_STATIC_ENV_TOKEN_123";
    vi.resetModules();
    expect(await (await reg()).shopifyAuthFor(db, "me")).toMatchObject({ kind: "static", shopDomain: "env-me.myshopify.com" });

    // KSA still uses its env settings, untouched by ME's connection.
    process.env.SHOPIFY_KSA_SHOP_DOMAIN = "env-ksa.myshopify.com";
    process.env.SHOPIFY_KSA_CLIENT_ID = "ksa-id";
    process.env.SHOPIFY_KSA_CLIENT_SECRET = "ksa-secret";
    vi.resetModules();
    expect(await (await reg()).shopifyAuthFor(db, "ksa")).toMatchObject({ kind: "client_credentials", shopDomain: "env-ksa.myshopify.com", clientId: "ksa-id", idVar: "SHOPIFY_KSA_CLIENT_ID" });
  });

  it("the read adapter and the tracking writer send the saved token as X-Shopify-Access-Token", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, T0 + 3600_000);
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    try {
      const seen: string[] = [];
      const fetchImpl = async (url: string, init?: RequestInit) => {
        const h = (init?.headers ?? {}) as Record<string, string>;
        seen.push(`${url} ${h["X-Shopify-Access-Token"] ?? h["x-shopify-access-token"] ?? ""}`);
        if (url.endsWith("/graphql.json")) return json(200, { data: { shop: { name: "BB Test", myshopifyDomain: SHOP, currencyCode: "AED", ianaTimezone: "Asia/Dubai" }, currentAppInstallation: { accessScopes: ALL_SCOPES.split(",").map((handle) => ({ handle })) } } });
        throw new Error(`unexpected ${url}`);
      };
      const { shopifyAuthFor, shopifySourceFromPlan, resolveTrackingWriter } = await import("@/adapters/registry");
      const src = shopifySourceFromPlan(await shopifyAuthFor(db, "me"), db, { fetchImpl });
      await src.checkConnection();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((x) => x.startsWith(`https://${SHOP}/admin/api/`) && x.endsWith(` ${ACCESS_1}`))).toBe(true);
      const w = await resolveTrackingWriter(db, "me", { fetchImpl });
      expect(w).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("check live credentials with a saved connection", () => {
  it("reports OAuth (connected <date>), checks every store and never prints the token", async () => {
    const { db, lead } = await setup();
    await saveConnection(db, lead.id!, Date.now() + 3600_000, Date.now() + 86_400_000);
    await db.update(s.stores).set({ shopDomain: "bb-test-ksa.myshopify.com" }).where(eq(s.stores.id, "ksa"));
    const { calls, fetchImpl } = recorder((url) => {
      if (url.startsWith(`https://${SHOP}/admin/api/`)) return json(200, { data: { shop: { name: "BB Test", myshopifyDomain: SHOP, currencyCode: "AED", ianaTimezone: "Asia/Dubai" }, currentAppInstallation: { accessScopes: ALL_SCOPES.split(",").map((handle) => ({ handle })) } } });
      if (url === "https://bb-test-ksa.myshopify.com/admin/oauth/access_token") return json(400, { error: "shop_not_permitted" });
      throw new Error(`unexpected request ${url}`);
    });
    const { runLiveCredentialCheck } = await import("@/services/credential-check");
    const logs = captureLogs();
    let report;
    try {
      report = await runLiveCredentialCheck({ fetchImpl, db });
    } finally {
      logs.restore();
    }
    const by = Object.fromEntries(report.results.map((r) => [r.source, r]));
    expect(by["shopify-me"]).toMatchObject({ ok: true });
    expect(by["shopify-me"].shopify?.auth).toMatch(/^OAuth \(connected .+ by Lena \(Admin \/ Owner\)\)$/);
    // No client-credentials call for ME: the saved token was used.
    expect(calls.some((c) => c.url === `https://${SHOP}/admin/oauth/access_token`)).toBe(false);
    expect(by["shopify-ksa"]).toMatchObject({ ok: false });
    expect(by["shopify-ksa"].message).toMatch(/Press Connect store on this page to approve the app on this store\.$/);
    const out = JSON.stringify({ report, logs: logs.lines });
    for (const secret of SECRETS) expect(out).not.toContain(secret);
  });
});
