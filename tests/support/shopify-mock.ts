/**
 * A fake Shopify Admin API for the tracking writer tests (no network). It serves ONE order's
 * fulfillment state, pages connections with cursors, and applies the four allowlisted
 * mutations to its model. Every request is recorded by operation name; tests can hook any
 * operation to time out, fail or answer differently.
 */
import type { FetchLike } from "@/adapters/http";

export const FULL_SCOPES = [
  "read_orders",
  "read_all_orders",
  "read_merchant_managed_fulfillment_orders",
  "write_merchant_managed_fulfillment_orders",
  "read_third_party_fulfillment_orders",
  "write_third_party_fulfillment_orders",
].join(",");

export const MUTATION_OPS = ["PushAwbCreate", "PushAwbUpdate", "ReleaseHold", "OpenFulfillmentOrder"] as const;

export interface MLine {
  id: number;
  remaining: number;
  total?: number;
  sku: string;
  requiresShipping?: boolean;
}
export interface MFo {
  id: number;
  status?: string;
  loc?: number | null;
  locName?: string | null;
  method?: string | null;
  holds?: { id: number; reason: string; displayReason: string }[];
  supported?: string[];
  fulfillAt?: string | null;
  lines: MLine[];
}
export interface MF {
  id: number;
  status?: string;
  loc?: number | null;
  tracking: { company: string | null; number: string | null; url: string | null }[];
}

export interface Call {
  url: string;
  op: string;
  query: string;
  variables: Record<string, any>;
  token: string | null;
}
/** What a hook may answer: a Response, a transport failure, or undefined for the default. */
export type Reply = Response | "timeout" | "network" | undefined;
type Hook = (call: Call, n: number, shop: MockShop) => Reply | Promise<Reply>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cost = { requestedQueryCost: 10, actualQueryCost: 10, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1990, restoreRate: 100 } };
export const throttled = () =>
  json({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }], extensions: { cost: { requestedQueryCost: 10, actualQueryCost: null, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 0, restoreRate: 100 } } } });
export const userErrors = (field: string, ...messages: string[]) => json({ data: { [field]: { fulfillment: null, userErrors: messages.map((message) => ({ field: ["fulfillment"], message })) } } });

const gid = (type: string, n: number) => `gid://shopify/${type}/${n}`;

export class MockShop {
  exists = true;
  cancelledAt: string | null = null;
  closed = false;
  test = false;
  fos: MFo[] = [];
  fuls: MF[] = [];
  /** `scope` of the client-credentials token response. */
  scope = FULL_SCOPES;
  foPage = 25;
  linePage = 50;
  tokenPosts = 0;
  readonly calls: Call[] = [];
  readonly hooks: Partial<Record<string, Hook>> = {};
  /** Runs before every Admin API read (e.g. to advance a fake clock). */
  onRead?: () => void;
  private nextFid = 900;
  private counts: Record<string, number> = {};

  constructor(public readonly orderGid: string) {}

  /** Every call that reached the Admin GraphQL endpoint, by operation name. */
  ops() {
    return this.calls.map((c) => c.op);
  }
  mutations() {
    return this.calls.filter((c) => (MUTATION_OPS as readonly string[]).includes(c.op));
  }
  /** All requests, token POSTs included. */
  get requestCount() {
    return this.tokenPosts + this.calls.length;
  }

  readonly fetch: FetchLike = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.endsWith("/admin/oauth/access_token")) {
      this.tokenPosts++;
      return json({ access_token: `shpat_mocktoken${this.tokenPosts}`, expires_in: 86399, scope: this.scope });
    }
    const query = String(body.query ?? "");
    const op = /\b(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "?";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: Call = { url, op, query, variables: body.variables ?? {}, token: headers["X-Shopify-Access-Token"] ?? null };
    this.calls.push(call);
    const n = (this.counts[op] = (this.counts[op] ?? 0) + 1);
    if (!(MUTATION_OPS as readonly string[]).includes(op)) this.onRead?.();
    const hook = this.hooks[op];
    const r = hook ? await hook(call, n, this) : undefined;
    if (r === "timeout") throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    if (r === "network") throw new TypeError("fetch failed");
    if (r) return r;
    return json(this.answer(call));
  };

  /** The default answer (and model change) for a call. Hooks may call it to "apply, then fail". */
  answer(call: Call): unknown {
    const v = call.variables;
    switch (call.op) {
      case "AccessScopes":
        return { data: { currentAppInstallation: { accessScopes: this.scope.split(",").map((handle) => ({ handle })) } } };
      case "OrderFulfillmentState": {
        if (!this.exists || v.id !== this.orderGid) return { data: { order: null }, extensions: { cost } };
        return {
          data: {
            order: {
              id: this.orderGid,
              name: "#MOCK",
              test: this.test,
              cancelledAt: this.cancelledAt,
              closed: this.closed,
              fulfillmentOrders: this.foConnection(null),
              fulfillments: this.fuls.map((f) => this.fulfillmentNode(f)),
            },
          },
          extensions: { cost },
        };
      }
      case "OrderFulfillmentOrdersPage":
        return { data: { order: v.id === this.orderGid ? { fulfillmentOrders: this.foConnection(v.after ?? null) } : null } };
      case "FulfillmentOrderLinesPage": {
        const fo = this.fos.find((f) => gid("FulfillmentOrder", f.id) === v.id);
        return { data: { fulfillmentOrder: fo ? { lineItems: this.lineConnection(fo, v.after ?? null) } : null } };
      }
      case "PushAwbCreate": {
        const input = v.fulfillment as { lineItemsByFulfillmentOrder: { fulfillmentOrderId: string }[]; trackingInfo: { company: string; number: string; url?: string } };
        const lines: { id: number; qty: number }[] = [];
        let loc: number | null = null;
        for (const x of input.lineItemsByFulfillmentOrder) {
          const fo = this.fos.find((f) => gid("FulfillmentOrder", f.id) === x.fulfillmentOrderId);
          if (!fo) return { data: { fulfillmentCreate: { fulfillment: null, userErrors: [{ field: ["fulfillment"], message: "Fulfillment order does not exist." }] } } };
          loc = fo.loc ?? null;
          for (const l of fo.lines) {
            if (l.remaining > 0) lines.push({ id: l.id, qty: l.remaining });
            l.remaining = 0;
          }
          fo.status = "CLOSED";
        }
        const f: MF & { lines?: { id: number; qty: number }[] } = { id: this.nextFid++, status: "SUCCESS", loc, tracking: [{ company: input.trackingInfo.company, number: input.trackingInfo.number, url: input.trackingInfo.url ?? null }] };
        f.lines = lines;
        this.fuls.push(f);
        return { data: { fulfillmentCreate: { fulfillment: this.mutationFulfillment(f, lines), userErrors: [] } } };
      }
      case "PushAwbUpdate": {
        const f = this.fuls.find((x) => gid("Fulfillment", x.id) === v.fulfillmentId);
        if (!f) return { data: { fulfillmentTrackingInfoUpdate: { fulfillment: null, userErrors: [{ field: ["fulfillmentId"], message: "Fulfillment does not exist." }] } } };
        const t = v.trackingInfoInput as { company: string; number: string; url?: string };
        f.tracking = [{ company: t.company, number: t.number, url: t.url ?? null }];
        return { data: { fulfillmentTrackingInfoUpdate: { fulfillment: this.mutationFulfillment(f, []), userErrors: [] } } };
      }
      case "ReleaseHold":
      case "OpenFulfillmentOrder": {
        const fo = this.fos.find((f) => gid("FulfillmentOrder", f.id) === v.id);
        const field = call.op === "ReleaseHold" ? "fulfillmentOrderReleaseHold" : "fulfillmentOrderOpen";
        if (!fo) return { data: { [field]: { fulfillmentOrder: null, userErrors: [{ field: ["id"], message: "Fulfillment order does not exist." }] } } };
        fo.status = "OPEN";
        fo.holds = [];
        fo.fulfillAt = null;
        return { data: { [field]: { fulfillmentOrder: { id: v.id, status: "OPEN" }, userErrors: [] } } };
      }
      default:
        return { errors: [{ message: `unexpected operation ${call.op}` }] };
    }
  }

  private foConnection(after: string | null) {
    const start = after ? Number(after) : 0;
    const slice = this.fos.slice(start, start + this.foPage);
    const end = start + slice.length;
    return { pageInfo: { hasNextPage: end < this.fos.length, endCursor: String(end) }, nodes: slice.map((fo) => this.foNode(fo)) };
  }
  private lineConnection(fo: MFo, after: string | null) {
    const start = after ? Number(after) : 0;
    const slice = fo.lines.slice(start, start + this.linePage);
    const end = start + slice.length;
    return {
      pageInfo: { hasNextPage: end < fo.lines.length, endCursor: String(end) },
      nodes: slice.map((l) => ({ id: gid("FulfillmentOrderLineItem", l.id), remainingQuantity: l.remaining, totalQuantity: l.total ?? Math.max(1, l.remaining), requiresShipping: l.requiresShipping ?? true, sku: l.sku, lineItem: { id: gid("LineItem", l.id) } })),
    };
  }
  private foNode(fo: MFo) {
    const loc = fo.loc === undefined ? 1 : fo.loc;
    return {
      id: gid("FulfillmentOrder", fo.id),
      status: fo.status ?? "OPEN",
      requestStatus: "UNSUBMITTED",
      fulfillAt: fo.fulfillAt ?? null,
      assignedLocation: { name: fo.locName ?? `Location ${loc ?? "?"}`, location: loc === null ? null : { id: gid("Location", loc) } },
      deliveryMethod: { methodType: fo.method === undefined ? "SHIPPING" : fo.method },
      fulfillmentHolds: (fo.holds ?? []).map((h) => ({ id: gid("FulfillmentHold", h.id), reason: h.reason, displayReason: h.displayReason })),
      supportedActions: (fo.supported ?? (fo.status === "ON_HOLD" ? ["RELEASE_HOLD"] : ["CREATE_FULFILLMENT"])).map((action) => ({ action })),
      lineItems: this.lineConnection(fo, null),
    };
  }
  private fulfillmentNode(f: MF) {
    return { id: gid("Fulfillment", f.id), status: f.status ?? "SUCCESS", createdAt: "2026-12-01T10:00:00Z", location: f.loc ? { id: gid("Location", f.loc) } : null, trackingInfo: f.tracking };
  }
  private mutationFulfillment(f: MF, lines: { id: number; qty: number }[]) {
    return {
      id: gid("Fulfillment", f.id),
      status: f.status ?? "SUCCESS",
      createdAt: "2026-12-14T10:00:00Z",
      trackingInfo: f.tracking,
      fulfillmentLineItems: { nodes: lines.map((l) => ({ quantity: l.qty, lineItem: { id: gid("LineItem", l.id) } })) },
    };
  }
}

export const fGid = (n: number) => gid("Fulfillment", n);
export const foGid = (n: number) => gid("FulfillmentOrder", n);
