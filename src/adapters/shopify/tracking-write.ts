/**
 * The ONLY module allowed to send a Shopify mutation (docs/ROLES_AND_TRACKING.md §0, §C, §I).
 *
 * A closed allowlist of fixed GraphQL documents. There is no generic passthrough: `send` takes
 * an operation NAME from `OPS` and posts that exact document.
 *   reads      OrderFulfillmentState, OrderFulfillmentOrdersPage, FulfillmentOrderLinesPage
 *   mutations  PushAwbCreate (fulfillmentCreate), PushAwbUpdate (fulfillmentTrackingInfoUpdate),
 *              ReleaseHold (fulfillmentOrderReleaseHold), OpenFulfillmentOrder (fulfillmentOrderOpen)
 * Scope: write_merchant_managed_fulfillment_orders (and the third-party variant for 3PL
 * locations). `notifyCustomer` is hard-coded true. The read never asks for destination,
 * customer, email, phone, address or price fields.
 *
 * HTTP rules (§C.3): one deadline per push; reads retry once, mutations are never retried by
 * the HTTP layer (one resend only after GraphQL THROTTLED or HTTP 401, both of which mean
 * Shopify did not run it); a mutation is not started with less than 17 s left; redirects are
 * not followed. A timeout, network error or 5xx on a mutation is reported as "unknown"
 * (Shopify may have run it), never as a failure.
 *
 * Logs carry the operation name, HTTP status, result GIDs and cost — never the token, the
 * client secret, variables or a response body.
 */
import { env } from "@/lib/env";
import { isDemoMode, isEmbeddedDemoDb } from "@/lib/demo";
import { log } from "@/lib/log";
import type { FulfillmentState, FoState, FulfillmentRef } from "@/domain/tracking-plan";
import { SourceHttpError, httpJson, type FetchLike } from "../http";
import { FulfillmentOrderLinesPageSchema, FulfillmentOrdersPageSchema, FulfillmentStateSchema, MutationOutcomeSchema, foNode, fulfillmentNode } from "./schema";
import { getShopifyToken, invalidateShopifyToken, LEGACY_SHOPIFY_ENV_KEY, type ShopifyCreds, type ShopifyTokenInfo, type TokenCallOptions } from "./token";
import type { ShopifyTokenProvider } from "./token-provider";
import type { z } from "zod";

export const TRACKING_WRITE_SCOPES = ["write_merchant_managed_fulfillment_orders"] as const;
export const TRACKING_READ_SCOPES = ["read_merchant_managed_fulfillment_orders"] as const; // implied by write_
export const THIRD_PARTY_SCOPES = ["read_third_party_fulfillment_orders", "write_third_party_fulfillment_orders"] as const;

/** Shopify mutation fields this module may call — and no other file in src/ may name. */
export const ALLOWED_MUTATIONS = ["fulfillmentCreate", "fulfillmentTrackingInfoUpdate", "fulfillmentOrderReleaseHold", "fulfillmentOrderOpen"] as const;

/*
 * Page sizes keep every document's REQUESTED cost well under Shopify's 1,000-point single-query
 * limit (checked before execution; connections cost about 2 + first × node cost). Pagination
 * reads the rest, so small pages never refuse an order. tests/tracking-write.test.ts bounds them.
 */
const FO_FIELDS = /* GraphQL */ `
  id status requestStatus fulfillAt
  assignedLocation { name location { id } }
  deliveryMethod { methodType }
  fulfillmentHolds { id reason displayReason }
  supportedActions { action }
  lineItems(first: 50) {
    pageInfo { hasNextPage endCursor }
    nodes { id remainingQuantity totalQuantity requiresShipping sku lineItem { id } }
  }
`;

const READ_DOC = /* GraphQL */ `
  query OrderFulfillmentState($id: ID!) {
    order(id: $id) {
      id name test cancelledAt closed
      fulfillmentOrders(first: 5, displayable: true) {
        pageInfo { hasNextPage endCursor }
        nodes { ${FO_FIELDS} }
      }
      fulfillments(first: 20) {
        id status createdAt location { id }
        trackingInfo(first: 5) { company number url }
      }
    }
  }
`;

const FO_PAGE_DOC = /* GraphQL */ `
  query OrderFulfillmentOrdersPage($id: ID!, $after: String) {
    order(id: $id) {
      fulfillmentOrders(first: 5, after: $after, displayable: true) {
        pageInfo { hasNextPage endCursor }
        nodes { ${FO_FIELDS} }
      }
    }
  }
`;

const FO_LINES_DOC = /* GraphQL */ `
  query FulfillmentOrderLinesPage($id: ID!, $after: String) {
    fulfillmentOrder(id: $id) {
      lineItems(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id remainingQuantity totalQuantity requiresShipping sku lineItem { id } }
      }
    }
  }
`;

const FULFILLMENT_FIELDS = /* GraphQL */ `
  id status createdAt
  trackingInfo(first: 5) { company number url }
  fulfillmentLineItems(first: 50) { nodes { quantity lineItem { id } } }
`;

const CREATE_DOC = /* GraphQL */ `
  mutation PushAwbCreate($fulfillment: FulfillmentInput!) {
    fulfillmentCreate(fulfillment: $fulfillment) {
      fulfillment { ${FULFILLMENT_FIELDS} }
      userErrors { field message }
    }
  }
`;

const UPDATE_DOC = /* GraphQL */ `
  mutation PushAwbUpdate($fulfillmentId: ID!, $trackingInfoInput: FulfillmentTrackingInput!, $notifyCustomer: Boolean) {
    fulfillmentTrackingInfoUpdate(fulfillmentId: $fulfillmentId, trackingInfoInput: $trackingInfoInput, notifyCustomer: $notifyCustomer) {
      fulfillment { ${FULFILLMENT_FIELDS} }
      userErrors { field message }
    }
  }
`;

const RELEASE_HOLD_DOC = /* GraphQL */ `
  mutation ReleaseHold($id: ID!, $holdIds: [ID!]) {
    fulfillmentOrderReleaseHold(id: $id, holdIds: $holdIds) {
      fulfillmentOrder { id status }
      userErrors { field message }
    }
  }
`;

const OPEN_DOC = /* GraphQL */ `
  mutation OpenFulfillmentOrder($id: ID!) {
    fulfillmentOrderOpen(id: $id) {
      fulfillmentOrder { id status }
      userErrors { field message }
    }
  }
`;

/** The allowlist. Nothing else can be posted. Exported read-only for the cost-bound test. */
export const OPS = {
  OrderFulfillmentState: READ_DOC,
  OrderFulfillmentOrdersPage: FO_PAGE_DOC,
  FulfillmentOrderLinesPage: FO_LINES_DOC,
  PushAwbCreate: CREATE_DOC,
  PushAwbUpdate: UPDATE_DOC,
  ReleaseHold: RELEASE_HOLD_DOC,
  OpenFulfillmentOrder: OPEN_DOC,
} as const;
export type TrackingOp = keyof typeof OPS;
const MUTATION_OPS = new Set<TrackingOp>(["PushAwbCreate", "PushAwbUpdate", "ReleaseHold", "OpenFulfillmentOrder"]);
/** Payload field of each mutation in the response's `data`. */
const PAYLOAD_KEY: Partial<Record<TrackingOp, string>> = {
  PushAwbCreate: "fulfillmentCreate",
  PushAwbUpdate: "fulfillmentTrackingInfoUpdate",
  ReleaseHold: "fulfillmentOrderReleaseHold",
  OpenFulfillmentOrder: "fulfillmentOrderOpen",
};

export const GID_RE = {
  Order: /^gid:\/\/shopify\/Order\/[0-9]{1,20}$/,
  FulfillmentOrder: /^gid:\/\/shopify\/FulfillmentOrder\/[0-9]{1,20}$/,
  Fulfillment: /^gid:\/\/shopify\/Fulfillment\/[0-9]{1,20}$/,
  FulfillmentHold: /^gid:\/\/shopify\/FulfillmentHold\/[0-9]{1,20}$/,
} as const;

export const MUTATION_MIN_MS = 17_000;
export const RECONCILE_MIN_MS = 10_000;
const READ_TIMEOUT_MS = 8_000;
const MUTATION_TIMEOUT_MS = 15_000;

export class TrackingWriteBlocked extends Error {
  constructor(public readonly code: "demo" | "not_configured" | "needs_reconnect") {
    super(
      code === "demo"
        ? "Shopify tracking writes are never made in demo mode"
        : code === "needs_reconnect"
          ? "Shopify needs to be reconnected by the Admin / Owner before tracking can be sent"
          : "Shopify credentials are not configured for this store",
    );
    this.name = "TrackingWriteBlocked";
  }
}

/** A read that could not complete (the caller decides what that means). */
export class TrackingReadError extends Error {
  constructor(
    public readonly code: "shopify_slow" | "throttled" | "missing_scope" | "refused" | "shopify_error" | "network",
    message: string,
  ) {
    super(message);
    this.name = "TrackingReadError";
  }
}

export interface TrackingInput {
  company: string;
  number: string;
  url?: string;
}
export interface MutationFulfillment {
  id: string;
  status: string | null;
  tracking: { company: string | null; number: string | null; url: string | null }[];
  lineItems: { lineItemId: string; quantity: number }[];
}
export type MutationOutcome =
  | { kind: "ok"; fulfillment: MutationFulfillment | null; fulfillmentOrder: { id: string; status: string | null } | null }
  | { kind: "user_errors"; messages: string[] }
  | { kind: "failed"; code: "throttled" | "missing_scope" | "shopify_error" | "refused" | "shopify_slow" | "http_error"; message: string }
  | { kind: "unknown"; reason: string };

/** One push's time budget (§C.3: 50 s from the claim). */
export interface Deadline {
  at: number;
  now: () => number;
}
export const makeDeadline = (ms: number, now: () => number = Date.now): Deadline => ({ at: now() + ms, now });
export const timeLeft = (d: Deadline) => d.at - d.now();

/** Shopify text is data: trimmed, control characters stripped, ≤200 chars. */
export function cleanShopifyText(v: unknown, max = 200): string {
  return String(v ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export interface TrackingWriterConfig extends ShopifyCreds {
  storeId: string;
  /** When set, tokens come from here ("Connect store" OAuth, or the env cache) — see ./token-provider.ts. */
  tokenProvider?: ShopifyTokenProvider;
}

type Sent = { ok: true; json: unknown } | { ok: false; httpStatus: number | null; error: "timeout" | "network" | "http" | "parse" | "token" | "reconnect" };

const RECONNECT_TEXT = "Shopify needs to be reconnected by the Admin / Owner (Carriers & sources → Reconnect) before tracking can be sent.";

export class ShopifyTrackingWriter {
  /** Calls actually posted (tests and logs). */
  readonly calls: TrackingOp[] = [];
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly cfg: TrackingWriterConfig) {
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(cfg.shopDomain)) throw new Error(`Invalid shop domain for ${cfg.storeId}`);
    this.sleep = cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get storeId() {
    return this.cfg.storeId;
  }

  /** The current token from the provider ("Connect store") or the env cache. */
  private token(o: TokenCallOptions, refresh = false): Promise<ShopifyTokenInfo> {
    if (this.cfg.tokenProvider) return this.cfg.tokenProvider.getToken({ ...o, forceRefresh: refresh });
    if (refresh) invalidateShopifyToken(this.cfg.shopDomain);
    return getShopifyToken(this.cfg, o);
  }

  private dropToken() {
    if (this.cfg.tokenProvider) this.cfg.tokenProvider.invalidate();
    else invalidateShopifyToken(this.cfg.shopDomain);
  }

  /** Granted scopes of the current token, and how old the token is. */
  async tokenScopes(d: Deadline, opts: { refresh?: boolean } = {}): Promise<{ scopes: string[]; ageMs: number }> {
    const t = await this.token(this.tokenCall(d), opts.refresh);
    return { scopes: t.scopes, ageMs: d.now() - t.fetchedAt };
  }

  async grantedScopes(d: Deadline = makeDeadline(20_000)): Promise<string[]> {
    return (await this.tokenScopes(d)).scopes;
  }

  /** Token request limits inside the push's deadline (a refresh never outlasts the push). */
  private tokenCall(d: Deadline): TokenCallOptions {
    return { timeoutMs: this.callTimeout(d, READ_TIMEOUT_MS), maxRetries: 1, redirect: "manual", now: d.now, deadline: d.at - 1_000 };
  }

  private callTimeout(d: Deadline, own: number) {
    return Math.max(1, Math.min(own, timeLeft(d) - 1_000));
  }

  /** Posts one allowlisted operation. Never logs variables or bodies. */
  private async send(op: TrackingOp, variables: Record<string, unknown>, d: Deadline, isMutation: boolean): Promise<Sent> {
    const query = OPS[op];
    if (query === undefined) throw new Error("Operation not allowed");
    let token: { token: string };
    try {
      token = await this.token(this.tokenCall(d));
    } catch (e) {
      // Nothing was posted to the Admin API.
      const reconnect = e instanceof SourceHttpError && e.name === "ShopifyReconnectRequired";
      log.warn("shopify tracking token failed", { store: this.cfg.storeId, op, httpStatus: e instanceof SourceHttpError ? e.status : null, reconnect });
      return { ok: false, httpStatus: reconnect ? null : e instanceof SourceHttpError ? e.status : null, error: reconnect ? "reconnect" : "token" };
    }
    this.calls.push(op);
    try {
      const res = await httpJson<unknown>({
        url: `https://${this.cfg.shopDomain}/admin/api/${this.cfg.apiVersion}/graphql.json`,
        method: "POST",
        headers: { "X-Shopify-Access-Token": token.token },
        body: { query, variables },
        fetchImpl: this.cfg.fetchImpl,
        sleep: this.cfg.sleep,
        maxRetries: isMutation ? 0 : 1,
        timeoutMs: this.callTimeout(d, isMutation ? MUTATION_TIMEOUT_MS : READ_TIMEOUT_MS),
        redirect: "manual",
      });
      const cost = (res.data as { extensions?: { cost?: { actualQueryCost?: number; requestedQueryCost?: number } } } | null)?.extensions?.cost;
      log.info("shopify tracking op", { store: this.cfg.storeId, op, httpStatus: res.status, cost: cost?.actualQueryCost ?? cost?.requestedQueryCost ?? null });
      return { ok: true, json: res.data };
    } catch (e) {
      if (!(e instanceof SourceHttpError)) throw e;
      // Only the status and a mapped kind survive; never e.bodySnippet.
      const kind = e.status === null ? (/timeout/i.test(e.message) ? "timeout" : "network") : e.status === 200 || (e.status >= 200 && e.status < 300) ? "parse" : "http";
      log.warn("shopify tracking op failed", { store: this.cfg.storeId, op, httpStatus: e.status, kind });
      return { ok: false, httpStatus: e.status, error: kind };
    }
  }

  // ---------------------------------------------------------------- reads

  private async read<T>(op: TrackingOp, variables: Record<string, unknown>, schema: z.ZodType<T>, d: Deadline): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (timeLeft(d) < 2_000) throw new TrackingReadError("shopify_slow", "Shopify is slow – try again.");
      const r = await this.send(op, variables, d, false);
      if (!r.ok) {
        if (r.httpStatus === 401 && attempt === 0) {
          this.dropToken();
          continue;
        }
        if (r.error === "reconnect") throw new TrackingReadError("refused", RECONNECT_TEXT);
        if (r.error === "token") throw new TrackingReadError("refused", "Shopify did not give the app an access token for this store.");
        if (r.httpStatus === 402 || r.httpStatus === 403 || r.httpStatus === 423) throw new TrackingReadError("refused", "Shopify refused access for this store.");
        if (r.httpStatus === 429) throw new TrackingReadError("throttled", "Shopify is busy – try again in a minute.");
        throw new TrackingReadError(r.httpStatus === null ? "network" : "shopify_error", r.httpStatus === null ? "Shopify didn't answer in time – try again." : `Shopify returned HTTP ${r.httpStatus}.`);
      }
      const parsed = schema.safeParse(r.json);
      if (!parsed.success) throw new TrackingReadError("shopify_error", "Shopify's answer did not match the expected format.");
      const errs = (parsed.data as { errors?: { message: string; extensions?: Record<string, unknown> }[] }).errors ?? [];
      if (errs.length) {
        const code = String(errs[0]?.extensions?.code ?? "");
        if (code === "THROTTLED" && attempt < 2 && timeLeft(d) > 5_000) {
          await this.sleep(1_000);
          continue;
        }
        if (code === "THROTTLED") throw new TrackingReadError("throttled", "Shopify is busy – try again in a minute.");
        if (code === "MAX_COST_EXCEEDED") {
          log.error("shopify tracking read over the query cost limit", { store: this.cfg.storeId, op });
          throw new TrackingReadError("shopify_error", "Shopify refused the app's order check as too large. Nothing was sent – tell the Admin / Owner.");
        }
        if (code === "ACCESS_DENIED" || errs.some((x) => /access scope/i.test(x.message))) throw new TrackingReadError("missing_scope", "The app is missing Shopify fulfillment access for this store.");
        throw new TrackingReadError("shopify_error", `Shopify returned an error: “${cleanShopifyText(errs[0]?.message)}”.`);
      }
      return parsed.data;
    }
    throw new TrackingReadError("shopify_error", "Shopify could not be read.");
  }

  /** The order's fulfillment state, every page (§I: paginate instead of refusing). */
  async readState(orderGid: string, d: Deadline): Promise<FulfillmentState> {
    if (!GID_RE.Order.test(orderGid)) throw new TrackingReadError("shopify_error", "Invalid Shopify order ID.");
    const first = await this.read("OrderFulfillmentState", { id: orderGid }, FulfillmentStateSchema, d);
    const o = first.data?.order;
    if (!o) return { order: null };
    const fos = [...o.fulfillmentOrders.nodes];
    let page = o.fulfillmentOrders.pageInfo;
    for (let i = 0; page.hasNextPage && page.endCursor && i < 50; i++) {
      const next = await this.read("OrderFulfillmentOrdersPage", { id: orderGid, after: page.endCursor }, FulfillmentOrdersPageSchema, d);
      const conn = next.data?.order?.fulfillmentOrders;
      if (!conn) break;
      fos.push(...conn.nodes);
      page = conn.pageInfo;
    }
    const out: FoState[] = [];
    for (const fo of fos) {
      const lines = [...fo.lineItems.nodes];
      let lp = fo.lineItems.pageInfo;
      for (let i = 0; lp.hasNextPage && lp.endCursor && i < 50; i++) {
        if (!GID_RE.FulfillmentOrder.test(fo.id)) break;
        const next = await this.read("FulfillmentOrderLinesPage", { id: fo.id, after: lp.endCursor }, FulfillmentOrderLinesPageSchema, d);
        const conn = next.data?.fulfillmentOrder?.lineItems;
        if (!conn) break;
        lines.push(...conn.nodes);
        lp = conn.pageInfo;
      }
      out.push(toFoState({ ...fo, lineItems: { ...fo.lineItems, nodes: lines } }));
    }
    return {
      order: {
        id: o.id,
        name: cleanShopifyText(o.name, 40),
        test: o.test,
        cancelledAt: o.cancelledAt,
        closed: o.closed,
        fulfillmentOrders: out,
        fulfillments: o.fulfillments.map(toFulfillmentRef),
      },
    };
  }

  // ---------------------------------------------------------------- mutations

  private async mutate(op: TrackingOp, variables: Record<string, unknown>, d: Deadline): Promise<MutationOutcome> {
    if (!MUTATION_OPS.has(op)) throw new Error("Not a mutation");
    let resent = false;
    for (;;) {
      if (timeLeft(d) < MUTATION_MIN_MS) return { kind: "failed", code: "shopify_slow", message: "Shopify is slow – nothing was sent, try again." };
      const r = await this.send(op, variables, d, true);
      if (!r.ok) {
        if (r.httpStatus === 401 && !resent) {
          // 401: Shopify did not run it. New token, resend once.
          this.dropToken();
          resent = true;
          continue;
        }
        if (r.error === "reconnect") return { kind: "failed", code: "refused", message: `${RECONNECT_TEXT} Nothing was sent.` };
        if (r.error === "token") return { kind: "failed", code: "refused", message: "Shopify did not give the app an access token for this store – nothing was sent." };
        if (r.httpStatus === null || r.httpStatus >= 500 || r.error === "parse") return { kind: "unknown", reason: r.httpStatus === null ? r.error : r.error === "parse" ? "unreadable answer" : `HTTP ${r.httpStatus}` };
        if (r.httpStatus === 402 || r.httpStatus === 403 || r.httpStatus === 423) return { kind: "failed", code: "refused", message: "Shopify refused access for this store." };
        if (r.httpStatus === 429) return { kind: "failed", code: "throttled", message: "Shopify is busy – try again in a minute." };
        return { kind: "failed", code: "http_error", message: `Shopify returned HTTP ${r.httpStatus}.` };
      }
      const parsed = MutationOutcomeSchema.safeParse(r.json);
      if (!parsed.success) return { kind: "unknown", reason: "unexpected answer" };
      const errs = parsed.data.errors ?? [];
      if (errs.length) {
        const code = String(errs[0]?.extensions?.code ?? "");
        if (code === "THROTTLED") {
          // Shopify did not run it. Wait briefly and retry once, only with time to spare.
          if (resent) return { kind: "failed", code: "throttled", message: "Shopify is busy – try again in a minute." };
          const ts = parsed.data.extensions?.cost?.throttleStatus;
          const need = (parsed.data.extensions?.cost?.requestedQueryCost ?? 10) - (ts?.currentlyAvailable ?? 0);
          const waitMs = Math.max(0, Math.min(2_000, ts?.restoreRate ? Math.ceil((need / ts.restoreRate) * 1000) : 1_000));
          if (timeLeft(d) - waitMs < MUTATION_MIN_MS) return { kind: "failed", code: "throttled", message: "Shopify is busy – try again in a minute." };
          await this.sleep(waitMs);
          resent = true;
          continue;
        }
        if (code === "MAX_COST_EXCEEDED") return { kind: "failed", code: "shopify_error", message: "Shopify refused the request as too large – nothing was sent. Tell the Admin / Owner." };
        if (code === "ACCESS_DENIED" || errs.some((x) => /access scope/i.test(x.message))) return { kind: "failed", code: "missing_scope", message: "The app is missing Shopify fulfillment access for this store." };
        return { kind: "failed", code: "shopify_error", message: `Shopify returned an error: “${cleanShopifyText(errs[0]?.message)}”.` };
      }
      const p = parsed.data.data?.[PAYLOAD_KEY[op]!];
      if (!p) return { kind: "failed", code: "shopify_error", message: "Shopify returned no result." };
      if (p.userErrors.length) return { kind: "user_errors", messages: p.userErrors.map((u) => cleanShopifyText(u.message)).filter(Boolean).slice(0, 5) };
      const f = p.fulfillment ?? null;
      const out: MutationOutcome = {
        kind: "ok",
        fulfillment: f
          ? {
              id: f.id,
              status: f.status ?? null,
              tracking: f.trackingInfo.map((t) => ({ company: t.company ?? null, number: t.number ?? null, url: t.url ?? null })),
              lineItems: (f.fulfillmentLineItems?.nodes ?? []).map((n) => ({ lineItemId: n.lineItem.id, quantity: n.quantity })),
            }
          : null,
        fulfillmentOrder: p.fulfillmentOrder ? { id: p.fulfillmentOrder.id, status: p.fulfillmentOrder.status ?? null } : null,
      };
      log.info("shopify tracking result", { store: this.cfg.storeId, op, fulfillmentId: out.fulfillment?.id ?? null, fulfillmentOrderId: out.fulfillmentOrder?.id ?? null });
      return out;
    }
  }

  /** fulfillmentCreate for whole fulfillment orders at one location (no per-line quantities). */
  async createFulfillment(p: { fulfillmentOrderIds: string[]; tracking: TrackingInput }, d: Deadline): Promise<MutationOutcome> {
    if (!p.fulfillmentOrderIds.length || !p.fulfillmentOrderIds.every((id) => GID_RE.FulfillmentOrder.test(id))) throw new Error("Invalid fulfillment order ID");
    return this.mutate("PushAwbCreate", { fulfillment: { lineItemsByFulfillmentOrder: p.fulfillmentOrderIds.map((fulfillmentOrderId) => ({ fulfillmentOrderId })), trackingInfo: trackingVars(p.tracking), notifyCustomer: true } }, d);
  }

  /** fulfillmentTrackingInfoUpdate: the single number (and url) replaces the tracking. */
  async updateTracking(p: { fulfillmentId: string; tracking: TrackingInput }, d: Deadline): Promise<MutationOutcome> {
    if (!GID_RE.Fulfillment.test(p.fulfillmentId)) throw new Error("Invalid fulfillment ID");
    return this.mutate("PushAwbUpdate", { fulfillmentId: p.fulfillmentId, trackingInfoInput: trackingVars(p.tracking), notifyCustomer: true }, d);
  }

  /** fulfillmentOrderReleaseHold for the holds the read showed (owner decision §I.3). */
  async releaseHold(p: { fulfillmentOrderId: string; holdIds: string[] }, d: Deadline): Promise<MutationOutcome> {
    if (!GID_RE.FulfillmentOrder.test(p.fulfillmentOrderId)) throw new Error("Invalid fulfillment order ID");
    const holdIds = p.holdIds.filter((h) => GID_RE.FulfillmentHold.test(h));
    return this.mutate("ReleaseHold", { id: p.fulfillmentOrderId, ...(holdIds.length ? { holdIds } : {}) }, d);
  }

  /** fulfillmentOrderOpen for a scheduled fulfillment order (owner decision §I.3). */
  async openFulfillmentOrder(p: { fulfillmentOrderId: string }, d: Deadline): Promise<MutationOutcome> {
    if (!GID_RE.FulfillmentOrder.test(p.fulfillmentOrderId)) throw new Error("Invalid fulfillment order ID");
    return this.mutate("OpenFulfillmentOrder", { id: p.fulfillmentOrderId }, d);
  }
}

function trackingVars(t: TrackingInput) {
  // Always the single number (and url), never numbers/urls, so the AWB replaces the tracking.
  return { company: t.company, number: t.number, ...(t.url ? { url: t.url } : {}) };
}

function toFoState(fo: z.infer<typeof foNode>): FoState {
  return {
    id: fo.id,
    status: fo.status,
    requestStatus: fo.requestStatus ?? null,
    fulfillAt: fo.fulfillAt ?? null,
    locationId: fo.assignedLocation?.location?.id ?? null,
    locationName: fo.assignedLocation?.name ? cleanShopifyText(fo.assignedLocation.name, 80) : null,
    deliveryMethodType: fo.deliveryMethod?.methodType ?? null,
    holds: fo.fulfillmentHolds.map((h) => ({ id: h.id ?? null, reason: h.reason ?? null, displayReason: h.displayReason ? cleanShopifyText(h.displayReason, 120) : null })),
    supportedActions: fo.supportedActions.map((a) => a.action),
    lines: fo.lineItems.nodes.map((l) => ({ id: l.id, remainingQuantity: l.remainingQuantity, totalQuantity: l.totalQuantity, requiresShipping: l.requiresShipping, sku: l.sku ? cleanShopifyText(l.sku, 60) : null, lineItemId: l.lineItem?.id ?? null })),
  };
}

function toFulfillmentRef(f: z.infer<typeof fulfillmentNode>): FulfillmentRef {
  return {
    id: f.id,
    status: f.status,
    createdAt: f.createdAt ?? null,
    locationId: f.location?.id ?? null,
    tracking: f.trackingInfo.map((t) => ({ company: t.company ? cleanShopifyText(t.company, 80) : null, number: t.number ? cleanShopifyText(t.number, 60) : null, url: t.url ?? null })),
  };
}

export interface WriterOptions {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The writer for ME or KSA from server env alone (static token or client credentials).
 * Refuses in demo mode and with the embedded demo database; the fixture source never gets one.
 * Stores connected with "Connect store" use resolveTrackingWriter (src/adapters/registry.ts).
 */
export function trackingWriterFor(storeId: string, opts: WriterOptions = {}): ShopifyTrackingWriter {
  if (isDemoMode() || isEmbeddedDemoDb()) throw new TrackingWriteBlocked("demo");
  const e = env();
  const key = LEGACY_SHOPIFY_ENV_KEY[storeId];
  if (!key) throw new TrackingWriteBlocked("not_configured");
  const domain = e[`SHOPIFY_${key}_SHOP_DOMAIN`];
  const token = e[`SHOPIFY_${key}_ACCESS_TOKEN`];
  const clientId = e[`SHOPIFY_${key}_CLIENT_ID`] ?? e.SHOPIFY_CLIENT_ID;
  const clientSecret = e[`SHOPIFY_${key}_CLIENT_SECRET`] ?? e.SHOPIFY_CLIENT_SECRET;
  if (!domain || !(token || (clientId && clientSecret)) || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(domain)) throw new TrackingWriteBlocked("not_configured");
  return new ShopifyTrackingWriter({ storeId, shopDomain: domain, apiVersion: e.SHOPIFY_API_VERSION, accessToken: token, clientId, clientSecret, ...opts });
}
