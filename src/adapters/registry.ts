/**
 * Builds the source adapter for a connection from its mode and server-side environment.
 *   mode "live"     → real adapter if credentials are configured, else Not connected
 *   mode "demo"     → fixture adapter over the synthetic demo dataset
 *   mode "disabled" → Not connected
 * Live credentials are only ever read here, on the server.
 */
import type * as s from "@/db/schema";
import { env } from "@/lib/env";
import type { CarrierSource, ShopifySource } from "./types";
import type { FetchLike } from "./http";
import { ShopifyGraphqlSource } from "./shopify/adapter";
import { DEFAULT_NORMALIZE } from "./shopify/normalize";
import { FixtureShopifySource } from "./shopify/fixture";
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

/**
 * The live Shopify adapter for a store, built from server env alone (no connection row,
 * no demo-mode check). Unconfigured when the domain or credentials are missing.
 * Throws if the configured shop domain is not a *.myshopify.com host.
 */
export function liveShopifySource(storeId: string, opts: LiveSourceOptions = {}): ShopifySource {
  const e = env();
  const normalize = { ...DEFAULT_NORMALIZE, storeId, codApprovedTag: e.SHOPIFY_COD_APPROVED_TAG };
  const key = storeId === "ksa" ? "KSA" : "ME";
  const domain = e[`SHOPIFY_${key}_SHOP_DOMAIN`];
  const token = e[`SHOPIFY_${key}_ACCESS_TOKEN`];
  // Per-store credentials win; otherwise use the shared app installed on both stores.
  const clientId = e[`SHOPIFY_${key}_CLIENT_ID`] ?? e.SHOPIFY_CLIENT_ID;
  const clientSecret = e[`SHOPIFY_${key}_CLIENT_SECRET`] ?? e.SHOPIFY_CLIENT_SECRET;
  if (!domain || !(token || (clientId && clientSecret))) return new UnconfiguredShopifySource(storeId, `Shopify ${key} credentials are not configured on the server`);
  return new ShopifyGraphqlSource({ storeId, shopDomain: domain, apiVersion: e.SHOPIFY_API_VERSION, accessToken: token, clientId, clientSecret, normalize, ...opts });
}

export function shopifySourceFor(conn: Conn, demo?: DemoData | null): ShopifySource {
  const storeId = conn.storeId ?? "me";
  const e = env();
  if (conn.mode === "demo") {
    if (!demo) return new UnconfiguredShopifySource(storeId, "Demo dataset not loaded");
    const normalize = { ...DEFAULT_NORMALIZE, storeId, codApprovedTag: e.SHOPIFY_COD_APPROVED_TAG };
    return new FixtureShopifySource(storeId, storeId === "ksa" ? demo.shopify.ksa : demo.shopify.me, normalize);
  }
  if (conn.mode !== "live") return new UnconfiguredShopifySource(storeId, "Connection disabled");
  return liveShopifySource(storeId);
}

/**
 * The live SMSA adapter for a carrier account ("smsa-uae" | "smsa-ksa"), built from server
 * env alone (no connection row, no demo-mode check). Unconfigured when settings are missing.
 */
export function liveSmsaSource(connectionId: string, accountId: string, opts: LiveSourceOptions = {}): CarrierSource {
  const e = env();
  const key = accountId === "smsa-ksa" ? "KSA" : "UAE";
  // Tolerate a trailing slash in the configured base URL (paths are appended with "/api/...").
  const baseUrl = e[`SMSA_${key}_BASE_URL`]?.replace(/\/+$/, "");
  const apiKey = e[`SMSA_${key}_API_KEY`];
  if (!baseUrl || !apiKey) return new UnconfiguredCarrierSource(connectionId, accountId, "smsa", `SMSA ${key} credentials are not configured on the server`);
  return new SmsaSource({ connectionId, carrierAccountId: accountId, baseUrl, apiKey, endpointVerified: e.SMSA_ENDPOINT_VERIFIED, defaultTimezone: key === "KSA" ? "Asia/Riyadh" : "Asia/Dubai", ...opts });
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
