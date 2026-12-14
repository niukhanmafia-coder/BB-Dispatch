/**
 * "Check live credentials": live adapters built from env only, read-only endpoints only,
 * plain-English failures, nothing secret in results, admin only, throttled and audited.
 * No network: every request goes to an injected fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { freshDb, schema as s } from "./helpers";
import type { Actor } from "@/services/actor";

const KEYS = [
  "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_API_VERSION",
  "SHOPIFY_ME_SHOP_DOMAIN", "SHOPIFY_ME_ACCESS_TOKEN", "SHOPIFY_ME_CLIENT_ID", "SHOPIFY_ME_CLIENT_SECRET",
  "SHOPIFY_KSA_SHOP_DOMAIN", "SHOPIFY_KSA_ACCESS_TOKEN", "SHOPIFY_KSA_CLIENT_ID", "SHOPIFY_KSA_CLIENT_SECRET",
  "SMSA_UAE_BASE_URL", "SMSA_UAE_API_KEY", "SMSA_KSA_BASE_URL", "SMSA_KSA_API_KEY", "SMSA_ENDPOINT_VERIFIED",
  "DEMO_MODE", "DEMO_EMBEDDED_DB", "DEMO_PASSWORD", "LIVE_CREDENTIAL_CHECK", "NEXT_RUNTIME",
  "DATABASE_URL", "POSTGRES_URL", "DIRECT_URL", "POSTGRES_URL_NON_POOLING",
] as const;

const CLIENT_ID = "test-client-id-7f3a9c";
const CLIENT_SECRET = "shpss_TEST_SECRET_d41d8cd98f00b204";
const SMSA_UAE_KEY = "smsa-uae-KEY-0a1b2c3d4e";
const ACCESS_TOKEN = "shpat_issuedTOKEN0123456789";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Call = { url: string; method: string; headers: Record<string, string>; body?: string; redirect?: RequestRedirect };

function recorder(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string>, body: typeof init?.body === "string" ? init.body : undefined, redirect: init?.redirect });
    return handler(url, init);
  };
  return { calls, fetchImpl };
}

const identity = (domain: string, scopes: string[]) => ({
  data: { shop: { name: "Baby Brezza Test", myshopifyDomain: domain, currencyCode: "AED", ianaTimezone: "Asia/Dubai" }, currentAppInstallation: { accessScopes: scopes.map((handle) => ({ handle })) } },
});

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  process.env.DATABASE_URL = "pglite://memory";
  vi.resetModules();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.resetModules();
});

const load = () => import("@/services/credential-check");

describe("check live credentials", () => {
  it("reports scopes, maps failures to plain English and never leaks secrets", async () => {
    process.env.SHOPIFY_CLIENT_ID = CLIENT_ID;
    process.env.SHOPIFY_CLIENT_SECRET = CLIENT_SECRET;
    process.env.SHOPIFY_ME_SHOP_DOMAIN = "test-me.myshopify.com";
    process.env.SHOPIFY_KSA_SHOP_DOMAIN = "test-ksa.myshopify.com";
    process.env.SMSA_UAE_BASE_URL = "https://smsa-uae.test/";
    process.env.SMSA_UAE_API_KEY = SMSA_UAE_KEY;
    // SMSA KSA deliberately left unconfigured.

    const { calls, fetchImpl } = recorder((url) => {
      if (url === "https://test-me.myshopify.com/admin/oauth/access_token") return json(200, { access_token: ACCESS_TOKEN, expires_in: 86399, scope: "read_orders" });
      if (url.startsWith("https://test-me.myshopify.com/admin/api/") && url.endsWith("/graphql.json")) return json(200, identity("test-me.myshopify.com", ["read_orders"]));
      if (url === "https://test-ksa.myshopify.com/admin/oauth/access_token") return json(400, { error: "shop_not_permitted", error_description: `Client ${CLIENT_ID} is not permitted on this shop` });
      if (url === "https://smsa-uae.test/api/track/statuslookup") return json(401, { message: `Invalid key ${SMSA_UAE_KEY}` });
      throw new Error(`unexpected request ${url}`);
    });

    const { runLiveCredentialCheck } = await load();
    const lines: string[] = [];
    const level = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "info";
    const out1 = vi.spyOn(process.stdout, "write").mockImplementation((c) => (lines.push(String(c)), true));
    const out2 = vi.spyOn(process.stderr, "write").mockImplementation((c) => (lines.push(String(c)), true));
    let report: Awaited<ReturnType<typeof runLiveCredentialCheck>>;
    try {
      report = await runLiveCredentialCheck({ fetchImpl });
    } finally {
      out1.mockRestore();
      out2.mockRestore();
      process.env.LOG_LEVEL = level;
    }
    const by = Object.fromEntries(report.results.map((r) => [r.source, r]));

    // Exactly one structured log line per source, without secrets.
    const logged = lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "live_credential_check");
    expect(logged.map((l) => l.source)).toEqual(["shopify-me", "shopify-ksa", "smsa-uae", "smsa-ksa", "geohaul-ksa"]);
    expect(logged[0]).toMatchObject({ ok: true, status: "coverage_incomplete", scopesGranted: ["read_orders"], missingRequired: [], missingRecommended: ["read_all_orders"] });
    for (const secret of [CLIENT_SECRET, SMSA_UAE_KEY, ACCESS_TOKEN]) expect(lines.join("")).not.toContain(secret);

    // Shopify ME: connected, read_orders only → recommended read_all_orders reported missing.
    expect(by["shopify-me"]).toMatchObject({ configured: true, ok: true, status: "coverage_incomplete", target: "test-me.myshopify.com" });
    expect(by["shopify-me"].shopify).toMatchObject({ auth: "shared client credentials", shopName: "Baby Brezza Test", domain: "test-me.myshopify.com", scopesGranted: ["read_orders"], missingRequired: [], missingRecommended: ["read_all_orders"] });
    expect(by["shopify-me"].message).toMatch(/read_all_orders is not granted/);

    // Shopify KSA: token endpoint refused → plain-English install guidance.
    expect(by["shopify-ksa"]).toMatchObject({ configured: true, ok: false, status: "error", error: "token_http_400:shop_not_permitted" });
    expect(by["shopify-ksa"].message).toMatch(/not installed on test-ksa\.myshopify\.com, or the store is outside the app's organization/);

    // SMSA UAE 401 → key wrong / wrong environment.
    expect(by["smsa-uae"]).toMatchObject({ configured: true, ok: false, error: "http_401", target: "smsa-uae.test" });
    expect(by["smsa-uae"].message).toMatch(/rejected the API key \(401\).*different environment/);
    expect(by["smsa-uae"].smsa).toEqual({ statusCodes: 0, endpointVerified: false });

    // Unconfigured sources: reported, with setting names, and no call made.
    expect(by["smsa-ksa"]).toMatchObject({ configured: false, ok: false, status: "not_configured", missingSettings: ["SMSA_KSA_BASE_URL", "SMSA_KSA_API_KEY"] });
    expect(by["geohaul-ksa"]).toMatchObject({ configured: false, status: "not_configured" });
    expect(calls.some((c) => c.url.includes("smsa") && c.url.includes("ksa"))).toBe(false);
    expect(report.allOk).toBe(false);

    // Only the read-only check endpoints were called.
    expect(calls.map((c) => `${c.method} ${c.url.replace(/\/admin\/api\/[^/]+\//, "/admin/api/V/")}`).sort()).toEqual([
      "GET https://smsa-uae.test/api/track/statuslookup",
      "POST https://test-ksa.myshopify.com/admin/oauth/access_token",
      "POST https://test-me.myshopify.com/admin/api/V/graphql.json",
      "POST https://test-me.myshopify.com/admin/oauth/access_token",
    ]);

    // No secret, token or response body survives into the result.
    const out = JSON.stringify(report);
    for (const secret of [CLIENT_SECRET, CLIENT_ID, SMSA_UAE_KEY, ACCESS_TOKEN, "error_description", "Invalid key"]) expect(out).not.toContain(secret);
  });

  it("flags a missing required scope and a 403 from the Admin API", async () => {
    process.env.SHOPIFY_ME_SHOP_DOMAIN = "test-me.myshopify.com";
    process.env.SHOPIFY_ME_ACCESS_TOKEN = ACCESS_TOKEN; // static token: no token request
    process.env.SHOPIFY_KSA_SHOP_DOMAIN = "test-ksa.myshopify.com";
    process.env.SHOPIFY_KSA_ACCESS_TOKEN = "shpat_otherTOKEN987654321";
    const { calls, fetchImpl } = recorder((url) => (url.includes("test-me") ? json(200, identity("test-me.myshopify.com", ["read_products"])) : json(403, { errors: "forbidden" })));
    const { runLiveCredentialCheck } = await load();
    const report = await runLiveCredentialCheck({ fetchImpl });
    const by = Object.fromEntries(report.results.map((r) => [r.source, r]));
    expect(by["shopify-me"]).toMatchObject({ ok: false, error: "missing_required_scope" });
    expect(by["shopify-me"].shopify).toMatchObject({ auth: "static access token", missingRequired: ["read_orders"], missingRecommended: ["read_all_orders"] });
    expect(by["shopify-ksa"]).toMatchObject({ ok: false, error: "graphql_http_403" });
    expect(by["shopify-ksa"].message).toMatch(/IP allowlist/);
    expect(calls.every((c) => c.url.endsWith("/graphql.json"))).toBe(true);
    expect(JSON.stringify(report)).not.toContain("shpat_");
  });

  it("makes no request at all when nothing is configured", async () => {
    const fetchImpl = vi.fn(async () => json(200, {}));
    const { runLiveCredentialCheck } = await load();
    const report = await runLiveCredentialCheck({ fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(report.results.map((r) => [r.source, r.status])).toEqual([
      ["shopify-me", "not_configured"],
      ["shopify-ksa", "not_configured"],
      ["smsa-uae", "not_configured"],
      ["smsa-ksa", "not_configured"],
      ["geohaul-ksa", "not_configured"],
    ]);
    expect(report.results[0].missingSettings).toEqual(["SHOPIFY_ME_SHOP_DOMAIN", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET"]);
    expect(report.allOk).toBe(false);
  });

  it("gives up on a hanging source at the time limit", async () => {
    process.env.SMSA_KSA_BASE_URL = "https://smsa-ksa.test";
    process.env.SMSA_KSA_API_KEY = "smsa-ksa-KEY-99";
    const fetchImpl = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const { runLiveCredentialCheck } = await load();
    const t0 = Date.now();
    const report = await runLiveCredentialCheck({ fetchImpl, timeoutMs: 100 });
    expect(Date.now() - t0).toBeLessThan(3000);
    const ksa = report.results.find((r) => r.source === "smsa-ksa")!;
    expect(ksa).toMatchObject({ configured: true, ok: false, error: "timeout" });
  });

  it("per-store client credentials override the shared pair, and the failure names the variables in use", async () => {
    process.env.SHOPIFY_CLIENT_ID = CLIENT_ID;
    process.env.SHOPIFY_CLIENT_SECRET = CLIENT_SECRET;
    process.env.SHOPIFY_ME_SHOP_DOMAIN = "test-me.myshopify.com";
    process.env.SHOPIFY_ME_CLIENT_ID = "me-only-client-id-123";
    process.env.SHOPIFY_ME_CLIENT_SECRET = "me-only-secret-456789";
    process.env.SHOPIFY_KSA_SHOP_DOMAIN = "test-ksa.myshopify.com";
    process.env.SHOPIFY_KSA_CLIENT_ID = "ksa-only-client-id-789"; // secret falls back to the shared one
    const { calls, fetchImpl } = recorder((url) => {
      if (url.includes("test-me") && url.endsWith("/access_token")) return json(200, { access_token: ACCESS_TOKEN, expires_in: 86399 });
      if (url.includes("test-me")) return json(200, identity("test-me.myshopify.com", ["read_orders", "read_all_orders", "read_products"]));
      return json(401, { error: "invalid_client" });
    });
    const { runLiveCredentialCheck } = await load();
    const report = await runLiveCredentialCheck({ fetchImpl });
    const by = Object.fromEntries(report.results.map((r) => [r.source, r]));

    const meToken = calls.find((c) => c.url === "https://test-me.myshopify.com/admin/oauth/access_token")!;
    expect(JSON.parse(meToken.body!)).toMatchObject({ client_id: "me-only-client-id-123", grant_type: "client_credentials" });
    expect(by["shopify-me"]).toMatchObject({ ok: true, status: "connected" });
    expect(by["shopify-me"].shopify?.auth).toBe("per-store client credentials");

    const ksaToken = calls.find((c) => c.url === "https://test-ksa.myshopify.com/admin/oauth/access_token")!;
    expect(JSON.parse(ksaToken.body!).client_id).toBe("ksa-only-client-id-789");
    expect(by["shopify-ksa"]).toMatchObject({ ok: false, error: "token_http_401:invalid_client" });
    expect(by["shopify-ksa"].shopify?.auth).toBe("mixed per-store/shared client credentials");
    expect(by["shopify-ksa"].message).toContain("Check SHOPIFY_KSA_CLIENT_ID / SHOPIFY_CLIENT_SECRET");
    expect(by["shopify-ksa"].message).not.toContain("SHOPIFY_KSA_CLIENT_SECRET");
    // Every request asks fetch not to follow redirects.
    expect(calls.every((c) => c.redirect === "manual")).toBe(true);
    expect(JSON.stringify(report)).not.toContain("me-only-secret");
  });

  it("a static access token wins over client credentials: no token request", async () => {
    process.env.SHOPIFY_CLIENT_ID = CLIENT_ID;
    process.env.SHOPIFY_CLIENT_SECRET = CLIENT_SECRET;
    process.env.SHOPIFY_ME_SHOP_DOMAIN = "test-me.myshopify.com";
    process.env.SHOPIFY_ME_ACCESS_TOKEN = ACCESS_TOKEN;
    const { calls, fetchImpl } = recorder((url) => (url.includes("test-me") ? json(200, identity("test-me.myshopify.com", ["read_orders", "read_all_orders"])) : json(500, {})));
    const { runLiveCredentialCheck } = await load();
    const report = await runLiveCredentialCheck({ fetchImpl });
    const me = report.results.find((r) => r.source === "shopify-me")!;
    expect(me).toMatchObject({ ok: true, status: "connected" });
    expect(me.shopify?.auth).toBe("static access token");
    const meCalls = calls.filter((c) => c.url.includes("test-me"));
    expect(meCalls.some((c) => c.url.includes("/oauth/"))).toBe(false);
    expect(meCalls[0].headers["X-Shopify-Access-Token"]).toBe(ACCESS_TOKEN);
  });

  it("maps invalid domains, network errors, redirects and rate limits to the right guidance", async () => {
    process.env.SHOPIFY_CLIENT_ID = CLIENT_ID;
    process.env.SHOPIFY_CLIENT_SECRET = CLIENT_SECRET;
    process.env.SHOPIFY_ME_SHOP_DOMAIN = "https://test-me.myshopify.com/"; // not a bare host
    process.env.SHOPIFY_KSA_SHOP_DOMAIN = "test-ksa.myshopify.com";
    process.env.SMSA_UAE_BASE_URL = "https://smsa-uae.test";
    process.env.SMSA_UAE_API_KEY = SMSA_UAE_KEY;
    process.env.SMSA_KSA_BASE_URL = "https://smsa-ksa.test";
    process.env.SMSA_KSA_API_KEY = "smsa-ksa-KEY-99";
    const { calls, fetchImpl } = recorder((url) => {
      if (url === "https://test-ksa.myshopify.com/admin/oauth/access_token") return json(200, { access_token: ACCESS_TOKEN, expires_in: 86399 });
      if (url.includes("test-ksa")) throw new TypeError("fetch failed"); // Admin API: connection reset
      if (url.includes("smsa-uae")) return new Response(null, { status: 308, headers: { location: "https://elsewhere.test/api/track/statuslookup" } });
      return new Response("busy", { status: 429, headers: { "retry-after": "60" } });
    });
    const { runLiveCredentialCheck } = await load();
    const report = await runLiveCredentialCheck({ fetchImpl, timeoutMs: 800 });
    const by = Object.fromEntries(report.results.map((r) => [r.source, r]));

    expect(by["shopify-me"]).toMatchObject({ configured: true, ok: false, error: "invalid_shop_domain" });
    expect(calls.some((c) => c.url.includes("test-me"))).toBe(false);

    // Token issued on the same host, so the domain is right: no "check the domain" advice.
    expect(by["shopify-ksa"]).toMatchObject({ ok: false, error: "graphql_network" });
    expect(by["shopify-ksa"].message).toMatch(/answered the token request, but the Admin API call then failed at the network level/);
    expect(by["shopify-ksa"].message).not.toMatch(/Check SHOPIFY_KSA_SHOP_DOMAIN/);

    // Redirect reported, not followed (only one request, never to the redirect target).
    expect(by["smsa-uae"]).toMatchObject({ ok: false, error: "redirect_308" });
    expect(by["smsa-uae"].message).toMatch(/redirect.*not followed.*SMSA_UAE_BASE_URL/);
    expect(calls.some((c) => c.url.includes("elsewhere.test"))).toBe(false);
    expect(calls.filter((c) => c.url.includes("smsa-uae"))).toHaveLength(1);

    // 429 with a long Retry-After: the time limit ends the retries, but the 429 is reported.
    expect(by["smsa-ksa"]).toMatchObject({ ok: false, error: "http_429" });
    expect(by["smsa-ksa"].message).toMatch(/busy or unavailable \(HTTP 429\) and did not recover within 1 s/);
  });

  it("is refused on a demo deployment unless opted in, and on an embedded demo without a private DEMO_PASSWORD", async () => {
    process.env.SMSA_UAE_BASE_URL = "https://smsa-uae.test";
    process.env.SMSA_UAE_API_KEY = SMSA_UAE_KEY;
    // Embedded demo: Next server, demo mode, no database URL.
    delete process.env.DATABASE_URL;
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.DEMO_MODE = "true";
    process.env.DEMO_EMBEDDED_DB = "true";
    const db = await freshDb();
    const { fetchImpl, calls } = recorder(() => json(200, [{ Code: "PU" }]));
    const { checkLiveCredentials, liveCheckAvailability, resetLiveCredentialCheckThrottle } = await load();
    resetLiveCredentialCheckThrottle();
    const admin: Actor = { id: null, name: "Lena (Logistics Lead)", role: "admin", storeIds: ["me", "ksa"] };

    // No opt-in, no DEMO_PASSWORD (README password in use).
    expect(liveCheckAvailability()).toMatchObject({ allowed: false, reason: expect.stringMatching(/DEMO_PASSWORD.*LIVE_CREDENTIAL_CHECK=true/) });
    await expect(checkLiveCredentials(db, admin, { fetchImpl })).rejects.toMatchObject({ name: "ValidationError" });

    // Opted in, but DEMO_PASSWORD still unset / too short.
    process.env.LIVE_CREDENTIAL_CHECK = "true";
    await expect(checkLiveCredentials(db, admin, { fetchImpl })).rejects.toMatchObject({ name: "ValidationError", message: expect.stringMatching(/private DEMO_PASSWORD/) });
    process.env.DEMO_PASSWORD = "short";
    await expect(checkLiveCredentials(db, admin, { fetchImpl })).rejects.toMatchObject({ name: "ValidationError" });

    // Private password but no opt-in.
    process.env.DEMO_PASSWORD = "a-private-demo-password";
    delete process.env.LIVE_CREDENTIAL_CHECK;
    await expect(checkLiveCredentials(db, admin, { fetchImpl })).rejects.toMatchObject({ name: "ValidationError", message: expect.stringMatching(/LIVE_CREDENTIAL_CHECK=true/) });
    expect(calls).toHaveLength(0);

    // Both: allowed (and the refusals above did not use up the throttle).
    process.env.LIVE_CREDENTIAL_CHECK = "true";
    expect(liveCheckAvailability()).toEqual({ allowed: true });
    await expect(checkLiveCredentials(db, admin, { fetchImpl })).resolves.toMatchObject({ allOk: true });
    expect(calls).toHaveLength(1);
  });

  it("is admin only, audited without secrets, and throttled", async () => {
    process.env.SMSA_UAE_BASE_URL = "https://smsa-uae.test";
    process.env.SMSA_UAE_API_KEY = SMSA_UAE_KEY;
    const db = await freshDb();
    const { fetchImpl, calls } = recorder(() => json(200, [{ Code: "PU", ScanDescEN: "Picked up" }, { Code: "DL", ScanDescEN: "Delivered" }]));
    const { checkLiveCredentials, resetLiveCredentialCheckThrottle } = await load();
    resetLiveCredentialCheckThrottle();

    const dispatch: Actor = { id: null, name: "Dispatch user", role: "dispatch", storeIds: ["me", "ksa"] };
    await expect(checkLiveCredentials(db, dispatch, { fetchImpl })).rejects.toMatchObject({ name: "ForbiddenError" });
    expect(calls).toHaveLength(0);

    const admin: Actor = { id: null, name: "Lead", role: "admin", storeIds: ["me", "ksa"] };
    const now = Date.now();
    const report = await checkLiveCredentials(db, admin, { fetchImpl, now });
    const uae = report.results.find((r) => r.source === "smsa-uae")!;
    expect(uae).toMatchObject({ ok: true, status: "connected", smsa: { statusCodes: 2, endpointVerified: false } });
    expect(uae.message).toMatch(/accepted the API key.*2 status code/);

    const rows = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "live_credential_check"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorLabel: "Lead", entityType: "source_credentials" });
    expect((rows[0].newValue as { results: unknown[] }).results).toContainEqual({ source: "smsa-uae", configured: true, ok: true, status: "connected", error: null });
    expect(JSON.stringify(rows)).not.toContain(SMSA_UAE_KEY);

    await expect(checkLiveCredentials(db, admin, { fetchImpl, now: now + 5_000 })).rejects.toMatchObject({ name: "ValidationError", message: expect.stringMatching(/Try again in 25 s/) });
    await expect(checkLiveCredentials(db, admin, { fetchImpl, now: now + 31_000 })).resolves.toMatchObject({ allOk: true });
  });
});
