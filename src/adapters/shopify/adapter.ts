/**
 * Shopify Admin GraphQL adapter (read-only). One instance per store (ME, KSA). `gql` refuses
 * any document containing a mutation. The app's one Shopify write (tracking on fulfilment,
 * docs/ROLES_AND_TRACKING.md) lives only in ./tracking-write.ts.
 *
 * Auth: either a static Admin API access token (legacy admin-created custom app) or the
 * client-credentials grant (Dev Dashboard app installed on a store in your organization:
 * POST https://{shop}/admin/oauth/access_token, 24h token, refreshed automatically).
 *
 * Required scope: read_orders. Without read_all_orders, Shopify only returns roughly the
 * last 60 days of orders — reported as Coverage incomplete; older washer orders then need
 * a validated CSV import.
 */
import { httpJson, SourceHttpError, type FetchLike } from "../http";
import type { ConnectionCheck, OrdersPage, ShopifySource } from "../types";
import { normalizeShopifyOrder, type ShopifyNormalizeConfig } from "./normalize";
import { IDENTITY_QUERY, ORDERS_QUERY } from "./query";
import { identityResponse, ordersResponse, rawOrder } from "./schema";
import { requestShopifyToken } from "./token";

/** Scopes the tracking writer needs (owner-approved, docs/ROLES_AND_TRACKING.md §I.5). */
export const TRACKING_SCOPE = "write_merchant_managed_fulfillment_orders";

/** True when a GraphQL document contains a mutation anywhere (also after a leading # comment). */
export function isMutationDocument(doc: string): boolean {
  return /\bmutation\b/i.test(doc);
}

export interface ShopifyLiveConfig {
  storeId: string;
  shopDomain: string; // xxx.myshopify.com
  apiVersion: string;
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  normalize: ShopifyNormalizeConfig;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export const REQUIRED_SCOPES = ["read_orders"];
export const RECOMMENDED_SCOPES = ["read_all_orders"];

export class ShopifyGraphqlSource implements ShopifySource {
  readonly mode = "live" as const;
  private token: { value: string; expiresAt: number } | null = null;
  retries = 0;

  constructor(private readonly cfg: ShopifyLiveConfig) {
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(cfg.shopDomain)) throw new Error(`Invalid shop domain for ${cfg.storeId}`);
  }

  get storeId() {
    return this.cfg.storeId;
  }

  private async getToken(): Promise<string> {
    if (this.cfg.accessToken) return this.cfg.accessToken;
    if (this.token && this.token.expiresAt - 300_000 > Date.now()) return this.token.value;
    const r = await requestShopifyToken(this.cfg, { maxRetries: 2 });
    this.token = { value: r.token, expiresAt: Date.now() + r.expiresInS * 1000 };
    return this.token.value;
  }

  private async gql(query: string, variables: Record<string, unknown>) {
    // The read adapter can never send a write, whatever a caller passes.
    if (isMutationDocument(query)) throw new Error("The Shopify read adapter refuses mutations");
    const token = await this.getToken();
    const res = await httpJson<unknown>({
      url: `https://${this.cfg.shopDomain}/admin/api/${this.cfg.apiVersion}/graphql.json`,
      method: "POST",
      headers: { "X-Shopify-Access-Token": token },
      body: { query, variables },
      fetchImpl: this.cfg.fetchImpl,
      sleep: this.cfg.sleep,
      onRetry: () => {
        this.retries++;
      },
    });
    return res.data;
  }

  async checkConnection(): Promise<ConnectionCheck> {
    try {
      const raw = await this.gql(IDENTITY_QUERY, {});
      const parsed = identityResponse.safeParse(raw);
      if (!parsed.success || !parsed.data.data) {
        return { ok: false, status: "error", coverageNotes: ["Identity response did not match the expected schema"], endpointVerified: true, error: parsed.success ? parsed.data.errors?.[0]?.message : "schema mismatch" };
      }
      const scopes = parsed.data.data.currentAppInstallation.accessScopes.map((s) => s.handle);
      const missing = REQUIRED_SCOPES.filter((s) => !scopes.includes(s) && !scopes.includes(s.replace("read_", "write_")));
      const notes: string[] = [];
      if (!scopes.includes("read_all_orders")) notes.push("read_all_orders not granted: only ~60 days of order history is readable; import older washer orders via CSV.");
      return {
        ok: missing.length === 0,
        status: missing.length ? "error" : notes.length ? "coverage_incomplete" : "connected",
        identity: { shop: parsed.data.data.shop.name, domain: parsed.data.data.shop.myshopifyDomain, currency: parsed.data.data.shop.currencyCode, timezone: parsed.data.data.shop.ianaTimezone },
        scopes,
        missingScopes: missing,
        trackingUpdates: scopes.includes(TRACKING_SCOPE) ? "allowed" : "missing",
        coverageNotes: notes,
        endpointVerified: true,
        error: missing.length ? `Missing scopes: ${missing.join(", ")}` : undefined,
      };
    } catch (e) {
      return { ok: false, status: "error", coverageNotes: [], endpointVerified: true, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async fetchOrdersPage(args: { updatedSince: Date | null; cursor: string | null; pageSize: number }): Promise<OrdersPage> {
    let pageSize = Math.max(1, Math.min(50, args.pageSize));
    const query = args.updatedSince ? `updated_at:>='${args.updatedSince.toISOString()}'` : null;
    for (let attempt = 0; attempt < 6; attempt++) {
      const raw = await this.gql(ORDERS_QUERY, { first: pageSize, after: args.cursor, query });
      const parsed = ordersResponse.safeParse(raw);
      if (!parsed.success) throw new SourceHttpError("Orders response did not match the expected schema", 200, false);
      const errs = parsed.data.errors ?? [];
      const code = (errs[0]?.extensions?.code as string | undefined) ?? "";
      if (code === "MAX_COST_EXCEEDED" && pageSize > 1) {
        pageSize = Math.max(1, Math.floor(pageSize / 2));
        continue;
      }
      if (code === "THROTTLED") {
        const ts = parsed.data.extensions?.cost?.throttleStatus;
        const waitMs = ts?.restoreRate ? Math.min(20000, Math.ceil(((ts.maximumAvailable ?? 1000) / 2 / ts.restoreRate) * 1000)) : 2000;
        this.retries++;
        await (this.cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(waitMs);
        continue;
      }
      if (errs.length || !parsed.data.data) throw new SourceHttpError(`Shopify GraphQL error: ${errs.map((e) => e.message).join("; ")}`, 200, false);
      const orders: OrdersPage["orders"] = [];
      const rejected: OrdersPage["rejected"] = [];
      for (const node of parsed.data.data.orders.nodes) {
        const r = rawOrder.safeParse(node);
        if (!r.success) {
          rejected.push({ id: String((node as { id?: string })?.id ?? "unknown"), reason: r.error.issues[0]?.message ?? "schema" });
          continue;
        }
        orders.push(normalizeShopifyOrder(r.data, this.cfg.normalize));
      }
      const ts = parsed.data.extensions?.cost?.throttleStatus;
      return {
        orders,
        rejected,
        nextCursor: parsed.data.data.orders.pageInfo.endCursor,
        hasNextPage: parsed.data.data.orders.pageInfo.hasNextPage,
        throttle: ts?.currentlyAvailable != null ? { available: ts.currentlyAvailable, restoreRate: ts.restoreRate ?? 0 } : undefined,
      };
    }
    throw new SourceHttpError("Shopify throttled or cost-limited after repeated attempts", 429, true);
  }
}
