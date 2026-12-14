/**
 * Demo/test Shopify source. Serves GraphQL-shaped order nodes through the SAME schema
 * validation and normalizer as the live adapter, so demo data exercises the real path.
 */
import { SourceHttpError } from "../http";
import type { ConnectionCheck, FetchOrdersArgs, NormalizedOrder, OrdersPage, ShopifySource } from "../types";
import { normalizeShopifyOrder, type ShopifyNormalizeConfig } from "./normalize";
import { rawOrder } from "./schema";

export type FixtureFailMode = "throttle" | "unavailable" | "schema" | null;

export class FixtureShopifySource implements ShopifySource {
  readonly mode = "demo" as const;
  calls = 0;
  constructor(
    readonly storeId: string,
    private readonly nodes: unknown[],
    private readonly normalize: ShopifyNormalizeConfig,
    public failMode: FixtureFailMode = null,
    /** Fail only after N successful page calls (simulates a run that dies midway). */
    public failAfterPages = 0,
    private readonly coverage: { oldestReadable?: Date } = {},
  ) {}

  async checkConnection(): Promise<ConnectionCheck> {
    if (this.failMode === "unavailable") return { ok: false, status: "error", coverageNotes: [], endpointVerified: true, error: "Demo: source unavailable" };
    const notes = ["Demo fixture data — no live Shopify connection"];
    if (this.coverage.oldestReadable) notes.push(`Demo: API history readable from ${this.coverage.oldestReadable.toISOString().slice(0, 10)}; older orders require CSV import`);
    return {
      ok: true,
      status: "coverage_incomplete",
      identity: { shop: `Baby Brezza ${this.storeId.toUpperCase()} (demo)`, domain: `demo-${this.storeId}.myshopify.com` },
      scopes: ["read_orders"],
      coverageNotes: notes,
      endpointVerified: false,
    };
  }

  async fetchOrder(id: string): Promise<{ order: NormalizedOrder | null; rejected?: string }> {
    const n = this.nodes.find((x) => (x as { id?: string }).id === id);
    if (!n) return { order: null };
    const r = rawOrder.safeParse(this.failMode === "schema" ? { ...(n as object), lineItems: undefined } : n);
    if (!r.success) return { order: null, rejected: r.error.issues[0]?.message ?? "schema" };
    return { order: normalizeShopifyOrder(r.data, this.normalize) };
  }

  async fetchOrdersPage(args: FetchOrdersArgs): Promise<OrdersPage> {
    this.calls++;
    if (this.failMode && this.calls > this.failAfterPages) {
      if (this.failMode === "throttle") throw new SourceHttpError("HTTP 429 after 5 attempt(s) (demo throttle)", 429, true);
      if (this.failMode === "unavailable") throw new SourceHttpError("HTTP 503 after 5 attempt(s) (demo outage)", 503, true);
    }
    const sorted = this.nodes
      .filter((n) => {
        const u = new Date((n as { updatedAt: string }).updatedAt);
        if (args.updatedSince && u < args.updatedSince) return false;
        // Same meaning as the live search "status:open -fulfillment_status:fulfilled".
        if (args.openUnfulfilled) {
          const o = n as { cancelledAt?: string | null; closed?: boolean; displayFulfillmentStatus?: string | null };
          if (o.cancelledAt || o.closed || (o.displayFulfillmentStatus ?? "").toUpperCase() === "FULFILLED") return false;
        }
        if (this.coverage.oldestReadable && new Date((n as { createdAt: string }).createdAt) < this.coverage.oldestReadable) return false;
        return true;
      })
      .sort((a, b) => (a as { updatedAt: string }).updatedAt.localeCompare((b as { updatedAt: string }).updatedAt));
    const start = args.cursor ? Number(args.cursor) : 0;
    const slice = sorted.slice(start, start + args.pageSize);
    const orders: OrdersPage["orders"] = [];
    const rejected: OrdersPage["rejected"] = [];
    for (const n of slice) {
      const node = this.failMode === "schema" ? { ...(n as object), lineItems: undefined } : n;
      const r = rawOrder.safeParse(node);
      if (!r.success) rejected.push({ id: String((n as { id: string }).id), reason: r.error.issues[0]?.message ?? "schema" });
      else orders.push(normalizeShopifyOrder(r.data, this.normalize));
    }
    const next = start + slice.length;
    return { orders, rejected, nextCursor: next < sorted.length ? String(next) : null, hasNextPage: next < sorted.length };
  }
}
