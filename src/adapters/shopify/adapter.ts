/**
 * Shopify Admin GraphQL adapter (read-only). One instance per store. `gql` refuses any
 * document containing a mutation. The app's one Shopify write (tracking on fulfilment,
 * docs/ROLES_AND_TRACKING.md) lives only in ./tracking-write.ts.
 *
 * Auth (see ./token-provider.ts): a static Admin API access token (legacy admin-created custom
 * app), "Connect store" (OAuth authorization code grant with expiring offline tokens, saved
 * encrypted and refreshed automatically), or the client-credentials grant (Dev Dashboard app
 * on a store inside the app's own organization: 24 h token, refreshed automatically).
 *
 * Required scope: read_orders. Without read_all_orders, Shopify only returns roughly the
 * last 60 days of orders — reported as Coverage incomplete; older washer orders then need
 * a validated CSV import.
 */
import { budgetedHttpOptions, httpJson, MIN_CALL_MS, SourceHttpError, SyncBudgetError, type FetchLike } from "../http";
import { InvalidCursorError, type CallOptions, type ConnectionCheck, type FetchOrdersArgs, type NormalizedOrder, type OrdersByIdResult, type OrdersPage, type ShopifySource } from "../types";
import { normalizeShopifyOrder, type ShopifyNormalizeConfig } from "./normalize";
import { buildOrdersSearch, COST_TARGET, IDENTITY_QUERY, ORDER_QUERY, ORDERS_BY_ID_QUERY, ORDERS_PAGE_SIZE, ORDERS_PAGE_SIZE_MAX, ORDERS_QUERY } from "./query";
import { identityResponse, nodesResponse, orderResponse, ordersResponse, rawOrder, rawOrderTruncated } from "./schema";
import { requestShopifyToken } from "./token";
import type { ShopifyTokenProvider } from "./token-provider";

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
  /** When set, tokens come from here (OAuth "Connect store", or the env cache) instead of the fields above. */
  tokenProvider?: ShopifyTokenProvider;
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

  private async getToken(deadline?: number, forceRefresh = false): Promise<string> {
    if (this.cfg.tokenProvider) {
      const limits = budgetedHttpOptions(deadline);
      return (await this.cfg.tokenProvider.getToken({ maxRetries: Math.min(2, limits.maxRetries ?? 2), timeoutMs: limits.timeoutMs, deadline: limits.deadline, forceRefresh })).token;
    }
    if (this.cfg.accessToken) return this.cfg.accessToken;
    if (forceRefresh) this.token = null;
    if (this.token && this.token.expiresAt - 300_000 > Date.now()) return this.token.value;
    const limits = budgetedHttpOptions(deadline);
    const r = await requestShopifyToken(this.cfg, { maxRetries: Math.min(2, limits.maxRetries ?? 2), timeoutMs: limits.timeoutMs, deadline: limits.deadline });
    this.token = { value: r.token, expiresAt: Date.now() + r.expiresInS * 1000 };
    return this.token.value;
  }

  private async gql(query: string, variables: Record<string, unknown>, deadline?: number) {
    // The read adapter can never send a write, whatever a caller passes.
    if (isMutationDocument(query)) throw new Error("The Shopify read adapter refuses mutations");
    // An expiring token can be rejected (401) just before it was due to refresh, or after the
    // owner reinstalled the app: get a new one and send the read once more.
    const canRenew = !!this.cfg.tokenProvider || !this.cfg.accessToken;
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken(deadline, attempt > 0);
      const limits = budgetedHttpOptions(deadline);
      try {
        const res = await httpJson<unknown>({
          url: `https://${this.cfg.shopDomain}/admin/api/${this.cfg.apiVersion}/graphql.json`,
          method: "POST",
          headers: { "X-Shopify-Access-Token": token },
          body: { query, variables },
          fetchImpl: this.cfg.fetchImpl,
          sleep: this.cfg.sleep,
          ...limits,
          onRetry: () => {
            this.retries++;
          },
        });
        return res.data;
      } catch (e) {
        if (attempt === 0 && canRenew && e instanceof SourceHttpError && e.status === 401) {
          this.cfg.tokenProvider?.invalidate();
          this.retries++;
          continue;
        }
        throw e;
      }
    }
  }

  /** Wait for Shopify's cost bucket to refill, unless that would overrun the run's deadline. */
  private async throttleWait(ts: { maximumAvailable?: number; restoreRate?: number } | undefined, deadline?: number) {
    const waitMs = ts?.restoreRate ? Math.min(20000, Math.ceil(((ts.maximumAvailable ?? 1000) / 2 / ts.restoreRate) * 1000)) : 2000;
    if (deadline != null && Date.now() + waitMs + MIN_CALL_MS > deadline) throw new SyncBudgetError("Shopify asked to slow down and this run's time is used up");
    this.retries++;
    await (this.cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(waitMs);
  }

  async checkConnection(opts: CallOptions = {}): Promise<ConnectionCheck> {
    try {
      const raw = await this.gql(IDENTITY_QUERY, {}, opts.deadline);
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
      // Out of time is not a failed check: the run stops and the next one continues.
      if (e instanceof SyncBudgetError) throw e;
      return { ok: false, status: "error", coverageNotes: [], endpointVerified: true, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Re-read one order (rejected or incomplete in a list page) with the larger nested page sizes. */
  async fetchOrder(id: string, opts: CallOptions = {}): Promise<{ order: NormalizedOrder | null; rejected?: string }> {
    const raw = await this.fetchFullOrder(id, opts.deadline);
    if (!raw) return { order: null };
    const r = rawOrder.safeParse(raw);
    if (!r.success) return { order: null, rejected: r.error.issues[0]?.message ?? "schema" };
    return { order: normalizeShopifyOrder(r.data, this.cfg.normalize) };
  }

  /** Re-reads one order with the larger nested page sizes (orders with many lines/fulfillments). */
  private async fetchFullOrder(id: string, deadline?: number): Promise<unknown | null> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const parsed = orderResponse.safeParse(await this.gql(ORDER_QUERY, { id }, deadline));
      if (!parsed.success) throw new SourceHttpError("Order response did not match the expected schema", 200, false);
      const code = (parsed.data.errors?.[0]?.extensions?.code as string | undefined) ?? "";
      if (code === "THROTTLED") {
        await this.throttleWait(parsed.data.extensions?.cost?.throttleStatus, deadline);
        continue;
      }
      if (parsed.data.errors?.length) throw new SourceHttpError(`Shopify GraphQL error: ${parsed.data.errors.map((e) => e.message).join("; ")}`, 200, false);
      return parsed.data.data?.order ?? null;
    }
    throw new SourceHttpError("Shopify throttled after repeated attempts", 429, true);
  }

  /**
   * Re-reads several orders by GID (`nodes`), at most ORDERS_PAGE_SIZE per call. Orders with
   * more nested rows than the list sizes are re-read alone (like a list page). Out of time
   * part-way: returns what was read, flagged budgetExhausted.
   */
  async fetchOrdersByIds(ids: string[], opts: CallOptions = {}): Promise<OrdersByIdResult> {
    const out: OrdersByIdResult = { orders: [], missing: [] };
    let size = Math.max(1, ORDERS_PAGE_SIZE);
    for (let i = 0; i < ids.length; ) {
      const chunk = ids.slice(i, i + size);
      let nodes: unknown[] | null = null;
      for (let attempt = 0; attempt < 6 && !nodes; attempt++) {
        let raw: unknown;
        try {
          raw = await this.gql(ORDERS_BY_ID_QUERY, { ids: chunk }, opts.deadline);
        } catch (e) {
          if (e instanceof SyncBudgetError) return { ...out, budgetExhausted: true };
          throw e;
        }
        const parsed = nodesResponse.safeParse(raw);
        if (!parsed.success) throw new SourceHttpError("Orders-by-ID response did not match the expected schema", 200, false);
        const errs = parsed.data.errors ?? [];
        const code = (errs[0]?.extensions?.code as string | undefined) ?? "";
        if (code === "MAX_COST_EXCEEDED" && chunk.length > 1) break;
        if (code === "THROTTLED") {
          try {
            await this.throttleWait(parsed.data.extensions?.cost?.throttleStatus, opts.deadline);
          } catch (e) {
            if (e instanceof SyncBudgetError) return { ...out, budgetExhausted: true };
            throw e;
          }
          continue;
        }
        if (errs.length || !parsed.data.data) throw new SourceHttpError(`Shopify GraphQL error: ${errs.map((e) => e.message).join("; ")}`, 200, false);
        nodes = parsed.data.data.nodes;
      }
      if (!nodes) {
        if (size > 1) {
          size = Math.max(1, Math.floor(size / 2));
          continue;
        }
        throw new SourceHttpError("Shopify throttled or cost-limited after repeated attempts", 429, true);
      }
      const byId = new Map(nodes.filter((n): n is { id: string } => !!n && typeof (n as { id?: unknown }).id === "string").map((n) => [n.id, n]));
      for (let k = 0; k < chunk.length; k++) {
        const node = byId.get(chunk[k]);
        // No node: deleted, or not an order any more.
        if (!node) {
          out.missing.push(chunk[k]);
          continue;
        }
        let r = rawOrder.safeParse(node);
        if (r.success && rawOrderTruncated(r.data)) {
          try {
            const full = await this.fetchFullOrder(r.data.id, opts.deadline);
            const rf = full ? rawOrder.safeParse(full) : null;
            if (rf?.success) r = rf;
          } catch (e) {
            // Out of time: keep the list version (marked incomplete) and stop after it.
            if (e instanceof SyncBudgetError) {
              out.orders.push(normalizeShopifyOrder(r.data, this.cfg.normalize));
              return { ...out, budgetExhausted: true };
            }
          }
        }
        // A node that does not read as an order is skipped (counted as answered, not imported).
        if (!r.success) out.missing.push(chunk[k]);
        else out.orders.push(normalizeShopifyOrder(r.data, this.cfg.normalize));
      }
      i += chunk.length;
    }
    return out;
  }

  async fetchOrdersPage(args: FetchOrdersArgs): Promise<OrdersPage> {
    let pageSize = Math.max(1, Math.min(ORDERS_PAGE_SIZE_MAX, args.pageSize));
    const query = buildOrdersSearch(args);
    for (let attempt = 0; attempt < 6; attempt++) {
      const raw = await this.gql(ORDERS_QUERY, { first: pageSize, after: args.cursor, query, reverse: !!args.newestFirst }, args.deadline);
      const parsed = ordersResponse.safeParse(raw);
      if (!parsed.success) throw new SourceHttpError("Orders response did not match the expected schema", 200, false);
      const errs = parsed.data.errors ?? [];
      const code = (errs[0]?.extensions?.code as string | undefined) ?? "";
      if (code === "MAX_COST_EXCEEDED" && pageSize > 1) {
        pageSize = Math.max(1, Math.floor(pageSize / 2));
        continue;
      }
      if (code === "THROTTLED") {
        await this.throttleWait(parsed.data.extensions?.cost?.throttleStatus, args.deadline);
        continue;
      }
      // A saved cursor Shopify no longer accepts (e.g. after a long pause): the caller restarts that step.
      if (errs.length && args.cursor && errs.some((e) => /cursor/i.test(e.message))) throw new InvalidCursorError(`Shopify did not accept the saved page cursor: ${errs[0].message.slice(0, 120)}`);
      if (errs.length || !parsed.data.data) throw new SourceHttpError(`Shopify GraphQL error: ${errs.map((e) => e.message).join("; ")}`, 200, false);
      const orders: OrdersPage["orders"] = [];
      const rejected: OrdersPage["rejected"] = [];
      const edges = parsed.data.data.orders.edges;
      const cost = parsed.data.extensions?.cost;
      const suggestedPageSize = nextPageSize(pageSize, cost?.requestedQueryCost ?? null);
      for (let i = 0; i < edges.length; i++) {
        const node = edges[i].node;
        let r = rawOrder.safeParse(node);
        // More lines, refund lines or fulfillment lines than the list query reads: re-read the order alone.
        if (r.success && rawOrderTruncated(r.data)) {
          let full: unknown | null = null;
          try {
            full = await this.fetchFullOrder(r.data.id, args.deadline);
          } catch (e) {
            if (e instanceof SyncBudgetError) {
              // Out of time part-way through the page: keep the orders read so far; the next
              // run continues from just after the last of them (re-reading this one then).
              if (i > 0) return { orders, rejected, nextCursor: edges[i - 1].cursor, hasNextPage: true, budgetExhausted: true, suggestedPageSize };
              // Not even the first order could be re-read in time: keep its list version
              // (marked incomplete — the engine re-reads it on its own later), so the pass
              // always moves forward.
              orders.push(normalizeShopifyOrder(r.data, this.cfg.normalize));
              return { orders, rejected, nextCursor: edges[0].cursor, hasNextPage: true, budgetExhausted: true, suggestedPageSize };
            }
            // The re-read failed: keep the list version (marked incomplete; re-read on a later run).
          }
          if (full) {
            const rf = rawOrder.safeParse(full);
            if (rf.success) r = rf;
          }
        }
        if (!r.success) {
          rejected.push({ id: String((node as { id?: string })?.id ?? "unknown"), reason: r.error.issues[0]?.message ?? "schema" });
          continue;
        }
        orders.push(normalizeShopifyOrder(r.data, this.cfg.normalize));
      }
      const ts = cost?.throttleStatus;
      return {
        orders,
        rejected,
        nextCursor: parsed.data.data.orders.pageInfo.endCursor,
        hasNextPage: parsed.data.data.orders.pageInfo.hasNextPage,
        throttle: ts?.currentlyAvailable != null ? { available: ts.currentlyAvailable, restoreRate: ts.restoreRate ?? 0 } : undefined,
        suggestedPageSize,
      };
    }
    throw new SourceHttpError("Shopify throttled or cost-limited after repeated attempts", 429, true);
  }
}

/**
 * Next page size from the REQUESTED cost Shopify reported for this page: as many orders as
 * fit under COST_TARGET at the measured per-order cost (never above the hard cap; grows at
 * most 2× per page). Unknown cost: keep the size.
 */
export function nextPageSize(pageSize: number, requestedCost: number | null): number {
  if (!requestedCost || requestedCost <= 0) return pageSize;
  const perOrder = Math.max(1, (requestedCost - 2) / pageSize);
  const fit = Math.floor((COST_TARGET - 2) / perOrder);
  return Math.max(1, Math.min(ORDERS_PAGE_SIZE_MAX, pageSize * 2, fit));
}
