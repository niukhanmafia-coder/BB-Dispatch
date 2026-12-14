/**
 * Builds the source adapter for a connection from its mode, the store's saved Shopify
 * connection and server-side environment.
 *   mode "live"     → real adapter if the store has credentials, else Not connected
 *   mode "demo"     → fixture adapter over the synthetic demo dataset
 *   mode "disabled" → Not connected
 *
 * Shopify token precedence for a store (shopifyAuthFor):
 *   1. a static access token in env (SHOPIFY_{ME|KSA}_ACCESS_TOKEN; ME/KSA only)
 *   2. "Connect store" (OAuth, saved encrypted in shopify_credentials); needs_reconnect stops here
 *   3. the client-credentials grant (per-store or shared client ID/secret; stores inside the
 *      app's own organization)
 * ME/KSA read their SHOPIFY_ME_* / SHOPIFY_KSA_* variables through an explicit map; no store
 * ever falls back to another store's credentials or data. Live credentials are only ever read
 * here and in the services that call it, on the server.
 */
import { eq } from "drizzle-orm";
import type { Executor } from "@/db/client";
import * as s from "@/db/schema";
import { env } from "@/lib/env";
import { isDemoMode, isEmbeddedDemoDb } from "@/lib/demo";
import type { CarrierSource, ShopifySource } from "./types";
import type { FetchLike } from "./http";
import { ShopifyGraphqlSource } from "./shopify/adapter";
import { DEFAULT_NORMALIZE } from "./shopify/normalize";
import { FixtureShopifySource } from "./shopify/fixture";
import { LEGACY_SHOPIFY_ENV_KEY } from "./shopify/token";
import { NOT_CONNECTED_MESSAGE, OAuthTokenProvider, RECONNECT_MESSAGE } from "./shopify/token-provider";
import { ShopifyTrackingWriter, TrackingWriteBlocked, type WriterOptions } from "./shopify/tracking-write";
import { normalizeShopDomain } from "./shopify/oauth";
import { SmsaSource } from "./smsa/adapter";
import { FixtureCarrierSource, GeoHaulNotConnectedSource } from "./geohaul/adapter";
import type { DemoData } from "@/fixtures/demo";

type Conn = typeof s.sourceConnections.$inferSelect;

export class UnconfiguredShopifySource implements ShopifySource {
  readonly mode = "live" as const;
  constructor(
    readonly storeId: string,
    private readonly reason: string,
  ) {}
  async checkConnection() {
    return { ok: false, status: "not_connected" as const, coverageNotes: [this.reason], endpointVerified: false, error: "Not connected" };
  }
  async fetchOrdersPage(): Promise<never> {
    throw new Error(this.reason);
  }
}

export class UnconfiguredCarrierSource implements CarrierSource {
  readonly mode = "live" as const;
  readonly capabilities = { trackByAwb: false, listByDate: false, trackByReference: false };
  constructor(
    readonly connectionId: string,
    readonly carrierAccountId: string,
    readonly carrier: "smsa" | "geohaul",
    private readonly reason: string,
  ) {}
  async checkConnection() {
    return { ok: false, status: "not_connected" as const, coverageNotes: [this.reason], endpointVerified: false, error: "Not connected" };
  }
  async trackAwbs(): Promise<never> {
    throw new Error(this.reason);
  }
}

export interface LiveSourceOptions {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

// ---------------------------------------------------------------- Shopify auth plan

export type ShopifyAuthPlan =
  | { kind: "static"; storeId: string; shopDomain: string; accessToken: string; envKey: "ME" | "KSA" }
  | { kind: "client_credentials"; storeId: string; shopDomain: string; clientId: string; clientSecret: string; idVar: string; secretVar: string; envKey: "ME" | "KSA" | null }
  | { kind: "oauth"; storeId: string; shopDomain: string; clientId: string; clientSecret: string; connectedAt: Date | null; connectedByName: string | null; scopes: string[] }
  | { kind: "none"; storeId: string; code: "needs_reconnect" | "not_connected"; reason: string; shopDomain: string | null; missing: string[]; envKey: "ME" | "KSA" | null };

/** The app's client ID / secret used for a store (per-store ME/KSA values override the shared pair). */
export function shopifyClientFor(storeId: string): { clientId: string; clientSecret: string; idVar: string; secretVar: string } | null {
  const e = env();
  const key = LEGACY_SHOPIFY_ENV_KEY[storeId];
  const perId = key ? e[`SHOPIFY_${key}_CLIENT_ID`] : undefined;
  const perSecret = key ? e[`SHOPIFY_${key}_CLIENT_SECRET`] : undefined;
  const idVar = perId ? `SHOPIFY_${key}_CLIENT_ID` : "SHOPIFY_CLIENT_ID";
  const secretVar = perSecret ? `SHOPIFY_${key}_CLIENT_SECRET` : "SHOPIFY_CLIENT_SECRET";
  const clientId = perId ?? e.SHOPIFY_CLIENT_ID;
  const clientSecret = perSecret ?? e.SHOPIFY_CLIENT_SECRET;
  return clientId && clientSecret ? { clientId, clientSecret, idVar, secretVar } : null;
}

/** The shop domain env gives ME/KSA (SHOPIFY_{ME|KSA}_SHOP_DOMAIN), else the store row's. */
export function storeShopDomain(storeId: string, dbDomain?: string | null): string | null {
  const key = LEGACY_SHOPIFY_ENV_KEY[storeId];
  return (key ? env()[`SHOPIFY_${key}_SHOP_DOMAIN`] : undefined) ?? dbDomain ?? null;
}

/**
 * Credentials from server env alone (no "Connect store" row). `dbDomain` is the store row's
 * shop domain, used when env has none (every store other than ME/KSA).
 */
export function envShopifyAuth(storeId: string, dbDomain?: string | null): ShopifyAuthPlan {
  const e = env();
  const key = LEGACY_SHOPIFY_ENV_KEY[storeId] ?? null;
  const domain = storeShopDomain(storeId, dbDomain);
  const token = key ? e[`SHOPIFY_${key}_ACCESS_TOKEN`] : undefined;
  if (domain && token && key) return { kind: "static", storeId, shopDomain: domain, accessToken: token, envKey: key };
  const client = shopifyClientFor(storeId);
  if (domain && client) return { kind: "client_credentials", storeId, shopDomain: domain, ...client, envKey: key };
  const missing: string[] = [];
  if (!domain) missing.push(key ? `SHOPIFY_${key}_SHOP_DOMAIN` : "shop domain");
  if (!client) {
    if (!(key && e[`SHOPIFY_${key}_CLIENT_ID`]) && !e.SHOPIFY_CLIENT_ID) missing.push("SHOPIFY_CLIENT_ID");
    if (!(key && e[`SHOPIFY_${key}_CLIENT_SECRET`]) && !e.SHOPIFY_CLIENT_SECRET) missing.push("SHOPIFY_CLIENT_SECRET");
  }
  return { kind: "none", storeId, code: "not_connected", reason: key ? `Shopify ${key} credentials are not configured on the server` : NOT_CONNECTED_MESSAGE, shopDomain: domain, missing, envKey: key };
}

/** The token source a store uses right now (precedence in the header comment). */
export async function shopifyAuthFor(db: Executor, storeId: string): Promise<ShopifyAuthPlan> {
  const [store] = await db.select({ shopDomain: s.stores.shopDomain }).from(s.stores).where(eq(s.stores.id, storeId));
  const fromEnv = envShopifyAuth(storeId, store?.shopDomain);
  if (fromEnv.kind === "static") return fromEnv;
  const [cred] = await db
    .select({ status: s.shopifyCredentials.status, shopDomain: s.shopifyCredentials.shopDomain, connectedAt: s.shopifyCredentials.connectedAt, connectedByName: s.shopifyCredentials.connectedByName, scopes: s.shopifyCredentials.scopes, lastError: s.shopifyCredentials.lastError })
    .from(s.shopifyCredentials)
    .where(eq(s.shopifyCredentials.storeId, storeId));
  if (cred?.status === "connected") {
    const client = shopifyClientFor(storeId);
    if (!client) return { kind: "none", storeId, code: "not_connected", reason: "The store was connected, but SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET are no longer set on the server.", shopDomain: cred.shopDomain, missing: ["SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET"], envKey: LEGACY_SHOPIFY_ENV_KEY[storeId] ?? null };
    return { kind: "oauth", storeId, shopDomain: cred.shopDomain, clientId: client.clientId, clientSecret: client.clientSecret, connectedAt: cred.connectedAt, connectedByName: cred.connectedByName, scopes: cred.scopes ?? [] };
  }
  if (cred?.status === "needs_reconnect") return { kind: "none", storeId, code: "needs_reconnect", reason: cred.lastError ?? RECONNECT_MESSAGE, shopDomain: cred.shopDomain, missing: [], envKey: LEGACY_SHOPIFY_ENV_KEY[storeId] ?? null };
  return fromEnv;
}

function normalizeFor(storeId: string) {
  return { ...DEFAULT_NORMALIZE, storeId, codApprovedTag: env().SHOPIFY_COD_APPROVED_TAG };
}

/**
 * The read adapter for a plan. Throws if a configured shop domain is not a *.myshopify.com
 * host (as before). `db` is needed only for an OAuth plan (token refresh).
 */
export function shopifySourceFromPlan(plan: ShopifyAuthPlan, db: Executor | null, opts: LiveSourceOptions = {}): ShopifySource {
  const e = env();
  const normalize = normalizeFor(plan.storeId);
  switch (plan.kind) {
    case "none":
      return new UnconfiguredShopifySource(plan.storeId, plan.reason);
    case "static":
      return new ShopifyGraphqlSource({ storeId: plan.storeId, shopDomain: plan.shopDomain, apiVersion: e.SHOPIFY_API_VERSION, accessToken: plan.accessToken, normalize, ...opts });
    case "client_credentials":
      return new ShopifyGraphqlSource({ storeId: plan.storeId, shopDomain: plan.shopDomain, apiVersion: e.SHOPIFY_API_VERSION, clientId: plan.clientId, clientSecret: plan.clientSecret, normalize, ...opts });
    case "oauth": {
      if (!db) return new UnconfiguredShopifySource(plan.storeId, "No database for the saved Shopify connection");
      const tokenProvider = new OAuthTokenProvider(db, plan.storeId, plan.shopDomain, { clientId: plan.clientId, clientSecret: plan.clientSecret, fetchImpl: opts.fetchImpl, sleep: opts.sleep });
      return new ShopifyGraphqlSource({ storeId: plan.storeId, shopDomain: plan.shopDomain, apiVersion: e.SHOPIFY_API_VERSION, normalize, tokenProvider, ...opts });
    }
  }
}

/**
 * The live Shopify adapter for ME or KSA, built from server env alone (no connection row,
 * no saved "Connect store" token, no demo-mode check). Unconfigured when the domain or
 * credentials are missing, and for any other store. Throws if the configured shop domain is
 * not a *.myshopify.com host.
 */
export function liveShopifySource(storeId: string, opts: LiveSourceOptions = {}): ShopifySource {
  return shopifySourceFromPlan(envShopifyAuth(storeId), null, opts);
}

function demoShopifySource(storeId: string, demo: DemoData | null | undefined): ShopifySource {
  if (!demo) return new UnconfiguredShopifySource(storeId, "Demo dataset not loaded");
  const rows = (demo.shopify as Record<string, unknown[] | undefined>)[storeId];
  if (!rows) return new UnconfiguredShopifySource(storeId, "No demo data for this store");
  return new FixtureShopifySource(storeId, rows, normalizeFor(storeId));
}

/** Env-only version of resolveShopifySource (kept for callers without a database). */
export function shopifySourceFor(conn: Conn, demo?: DemoData | null): ShopifySource {
  const storeId = conn.storeId;
  if (!storeId) return new UnconfiguredShopifySource(conn.id, "This connection has no store");
  if (conn.mode === "demo") return demoShopifySource(storeId, demo);
  if (conn.mode !== "live") return new UnconfiguredShopifySource(storeId, "Connection disabled");
  return liveShopifySource(storeId);
}

/** The read adapter for a Shopify connection: demo fixture, disabled, or the store's live credentials. */
export async function resolveShopifySource(db: Executor, conn: Conn, demo?: DemoData | null, opts: LiveSourceOptions = {}): Promise<ShopifySource> {
  const storeId = conn.storeId;
  if (!storeId) return new UnconfiguredShopifySource(conn.id, "This connection has no store");
  if (conn.mode === "demo") return demoShopifySource(storeId, demo);
  if (conn.mode !== "live") return new UnconfiguredShopifySource(storeId, "Connection disabled");
  return shopifySourceFromPlan(await shopifyAuthFor(db, storeId), db, opts);
}

/**
 * The tracking writer for a store, with the same token precedence as the read adapter.
 * Throws TrackingWriteBlocked: "demo" (demo mode / embedded database, before any database
 * read), "needs_reconnect", or "not_configured".
 */
export async function resolveTrackingWriter(db: Executor, storeId: string, opts: WriterOptions = {}): Promise<ShopifyTrackingWriter> {
  if (isDemoMode() || isEmbeddedDemoDb()) throw new TrackingWriteBlocked("demo");
  const plan = await shopifyAuthFor(db, storeId);
  if (plan.kind === "none") throw new TrackingWriteBlocked(plan.code === "needs_reconnect" ? "needs_reconnect" : "not_configured");
  if (!normalizeShopDomain(plan.shopDomain)) throw new TrackingWriteBlocked("not_configured");
  const apiVersion = env().SHOPIFY_API_VERSION;
  if (plan.kind === "static") return new ShopifyTrackingWriter({ storeId, shopDomain: plan.shopDomain, apiVersion, accessToken: plan.accessToken, ...opts });
  if (plan.kind === "client_credentials") return new ShopifyTrackingWriter({ storeId, shopDomain: plan.shopDomain, apiVersion, clientId: plan.clientId, clientSecret: plan.clientSecret, ...opts });
  const tokenProvider = new OAuthTokenProvider(db, storeId, plan.shopDomain, { clientId: plan.clientId, clientSecret: plan.clientSecret, fetchImpl: opts.fetchImpl, sleep: opts.sleep });
  return new ShopifyTrackingWriter({ storeId, shopDomain: plan.shopDomain, apiVersion, tokenProvider, ...opts });
}

// ---------------------------------------------------------------- carriers

/** SMSA accounts and their env keys / timezones. Explicit: an unknown account gets no one else's key. */
const SMSA_ENV: Readonly<Record<string, { key: "UAE" | "KSA"; timezone: string }>> = {
  "smsa-uae": { key: "UAE", timezone: "Asia/Dubai" },
  "smsa-ksa": { key: "KSA", timezone: "Asia/Riyadh" },
};

/**
 * The live SMSA adapter for a carrier account ("smsa-uae" | "smsa-ksa"), built from server
 * env alone (no connection row, no demo-mode check). Unconfigured when settings are missing.
 */
export function liveSmsaSource(connectionId: string, accountId: string, opts: LiveSourceOptions = {}): CarrierSource {
  const e = env();
  const acct = SMSA_ENV[accountId];
  if (!acct) return new UnconfiguredCarrierSource(connectionId, accountId, "smsa", "No SMSA API settings exist for this carrier account");
  const { key } = acct;
  // Tolerate a trailing slash in the configured base URL (paths are appended with "/api/...").
  const baseUrl = e[`SMSA_${key}_BASE_URL`]?.replace(/\/+$/, "");
  const apiKey = e[`SMSA_${key}_API_KEY`];
  if (!baseUrl || !apiKey) return new UnconfiguredCarrierSource(connectionId, accountId, "smsa", `SMSA ${key} credentials are not configured on the server`);
  return new SmsaSource({ connectionId, carrierAccountId: accountId, baseUrl, apiKey, endpointVerified: e.SMSA_ENDPOINT_VERIFIED, defaultTimezone: acct.timezone, ...opts });
}

export function carrierSourceFor(conn: Conn, demo?: DemoData | null): CarrierSource {
  const accountId = conn.carrierAccountId ?? conn.id;
  const carrier = conn.kind === "geohaul" ? "geohaul" : "smsa";
  if (conn.mode === "demo") {
    if (!demo) return new UnconfiguredCarrierSource(conn.id, accountId, carrier, "Demo dataset not loaded");
    return new FixtureCarrierSource(conn.id, accountId, carrier, demo.carriers[accountId as keyof DemoData["carriers"]] ?? []);
  }
  if (conn.mode !== "live") return new UnconfiguredCarrierSource(conn.id, accountId, carrier, "Connection disabled");
  if (carrier === "geohaul") return new GeoHaulNotConnectedSource(conn.id, accountId);
  return liveSmsaSource(conn.id, accountId);
}
