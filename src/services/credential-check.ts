/**
 * "Check live credentials" (admin only): proves the Shopify and SMSA credentials saved in
 * the server environment work, even while the app runs on demo data.
 *
 * Live adapters are built straight from env (never from connection rows, never gated by
 * demo mode) and only their own checkConnection() runs. An instrumented fetch allows ONLY
 * the endpoints those checks use and refuses anything else:
 *   Shopify  POST https://{shop}/admin/oauth/access_token   (client-credentials grant)
 *            POST https://{shop}/admin/api/{v}/graphql.json  (the read-only identity query)
 *   SMSA     GET  {base}/api/track/statuslookup
 * Redirects are not followed (a redirect is reported as a failure), so credentials are never
 * re-sent to another address. Nothing is written to Shopify or SMSA. Results and logs carry
 * no secrets, tokens, response bodies or stack traces: failures are mapped to plain-English
 * guidance from the HTTP stage + status (and, for the token endpoint, a short OAuth error code).
 *
 * Demo deployments: the demo accounts are shared (and, on an embedded demo without
 * DEMO_PASSWORD, use the password published in the README), so the check is refused there
 * unless the owner opts in with LIVE_CREDENTIAL_CHECK=true and, on an embedded demo, sets a
 * private DEMO_PASSWORD of 12+ characters. See liveCheckAvailability().
 */
import { classifyMessage } from "@/adapters/describe";
import type { Executor } from "@/db/client";
import type { FetchLike } from "@/adapters/http";
import type { CarrierSource, ConnectionCheck, ShopifySource } from "@/adapters/types";
import { envShopifyAuth, liveSmsaSource, shopifyAuthFor, shopifySourceFromPlan, UnconfiguredCarrierSource, type ShopifyAuthPlan } from "@/adapters/registry";
import { RECOMMENDED_SCOPES, REQUIRED_SCOPES, ShopifyGraphqlSource } from "@/adapters/shopify/adapter";
import { DEFAULT_NORMALIZE } from "@/adapters/shopify/normalize";
import { LEGACY_SHOPIFY_ENV_KEY } from "@/adapters/shopify/token";
import { OAuthTokenProvider, RECONNECT_MESSAGE } from "@/adapters/shopify/token-provider";
import { formatInZone, OPS_TZ } from "@/domain/time";
import { listStores } from "./stores";
import { IDENTITY_QUERY } from "@/adapters/shopify/query";
import { env } from "@/lib/env";
import { isDemoMode, isEmbeddedDemoDb } from "@/lib/demo";
import { log } from "@/lib/log";
import { audit } from "./audit";
import { requireCan, ValidationError, type Actor } from "./actor";

/** "shopify-<storeId>" per store (shopify-me, shopify-ksa, …), then the carrier accounts. */
export type LiveSourceKey = `shopify-${string}` | "smsa-uae" | "smsa-ksa" | "geohaul-ksa";

export interface LiveCheckResult {
  source: LiveSourceKey;
  label: string;
  /** Host the check talks to (no path, no credentials). */
  target: string | null;
  configured: boolean;
  ok: boolean;
  status: "connected" | "coverage_incomplete" | "not_configured" | "error";
  message: string;
  /** Short machine-readable failure code, e.g. "token_http_400:shop_not_permitted". */
  error?: string;
  /** Names (never values) of settings that are missing. */
  missingSettings?: string[];
  durationMs: number;
  shopify?: {
    /** "static access token", "OAuth (connected <date> by <name>)", or "… client credentials". */
    auth: string;
    shopName: string | null;
    domain: string | null;
    currency: string | null;
    timezone: string | null;
    scopesGranted: string[];
    missingRequired: string[];
    missingRecommended: string[];
  };
  smsa?: { statusCodes: number; endpointVerified: boolean; /** Kind of reply when it was not a status list (no values). */ reply?: string };
}

export interface LiveCheckReport {
  checkedAt: string;
  allOk: boolean;
  results: LiveCheckResult[];
}

export interface LiveCheckOptions {
  fetchImpl?: FetchLike;
  /** Per-source time limit; the checks run in parallel. */
  timeoutMs?: number;
  /** With a database: every store is checked, and saved "Connect store" connections are used. */
  db?: Executor;
  /** Stores to check (default: the stores table with a database, else ME and KSA). */
  stores?: { id: string; code: string }[];
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_STORES = [
  { id: "me", code: "ME" },
  { id: "ksa", code: "KSA" },
];

// ---------------------------------------------------------------- instrumented fetch

type Stage = "token" | "graphql" | "statuslookup";
interface Observation {
  stage: Stage;
  /** HTTP status; 0 for an opaque redirect. */
  status: number | null;
  /**
   * timeout: no answer before the deadline; deadline: a retry refused because the time limit
   * had already passed (the host never saw it); network: DNS/TLS/connection error.
   */
  failure?: "timeout" | "deadline" | "network";
  /** OAuth error code from the token endpoint (e.g. shop_not_permitted); never the body. */
  code?: string;
  /**
   * SMSA status lookup only: what kind of reply came back (content type, JSON kind, top-level
   * key names, and a short message/error field if present). Never other values.
   */
  reply?: string;
}

// Field names only: a name holding a long number (an AWB, a phone number) is left out.
const SAFE_KEY = /^(?![^]*\d{5})[A-Za-z0-9_]{1,40}$/;

/** A secret-free description of a reply body, to tell a wrong address from a wrong key. */
export async function describeReply(res: Response): Promise<string> {
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() || "no content type";
  let text = "";
  try {
    text = (await res.text()).slice(0, 200_000);
  } catch {
    return `${type}, unreadable body`;
  }
  const t = text.trim();
  if (!t) return `${type}, empty body`;
  if (/^<(!doctype|html|\?xml|head|body)/i.test(t)) {
    const title = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(t)?.[1]?.replace(/\s+/g, " ").trim();
    return `${type}, an HTML page${title ? ` titled "${title}"` : ""} (not an API response)`;
  }
  let data: unknown;
  try {
    data = JSON.parse(t);
  } catch {
    return `${type}, plain text of ${t.length} characters (not JSON)`;
  }
  if (Array.isArray(data)) {
    const first = data[0];
    const keys = first && typeof first === "object" && !Array.isArray(first) ? Object.keys(first).filter((k) => SAFE_KEY.test(k)).slice(0, 8) : [];
    return `JSON list of ${data.length} item(s)${keys.length ? ` with fields ${keys.join(", ")}` : ""}`;
  }
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => SAFE_KEY.test(k)).slice(0, 10);
    const parts = [`JSON object with keys ${keys.join(", ") || "(none)"}`];
    const lists = keys.filter((k) => Array.isArray(obj[k])).map((k) => `${k} (${(obj[k] as unknown[]).length} items)`);
    if (lists.length) parts.push(`lists under ${lists.join(", ")}`);
    const msgKey = keys.find((k) => /^(message|msg|error|errors|title|detail|description|errormessage|status)$/i.test(k) && typeof obj[k] === "string");
    // Never the text itself: it can quote the key or customer details. A fixed phrase instead.
    if (msgKey) {
      const phrase = classifyMessage(String(obj[msgKey]));
      parts.push(phrase ? `${msgKey} says ${phrase}` : `${msgKey} of ${String(obj[msgKey]).length} characters`);
    }
    return parts.join("; ");
  }
  return `JSON ${typeof data}`;
}

class BlockedRequestError extends Error {
  constructor() {
    super("Request blocked: not part of the read-only credential check");
    this.name = "BlockedRequestError";
  }
}

function stageOf(url: string, init?: RequestInit): Stage | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "POST" && u.protocol === "https:" && u.pathname === "/admin/oauth/access_token") return "token";
  if (method === "POST" && u.protocol === "https:" && /^\/admin\/api\/[^/]+\/graphql\.json$/.test(u.pathname)) {
    // Only the identity query (shop name + granted scopes) may be sent.
    try {
      const body = JSON.parse(String(init?.body ?? "")) as { query?: unknown };
      return body.query === IDENTITY_QUERY ? "graphql" : null;
    } catch {
      return null;
    }
  }
  if (method === "GET" && u.pathname.endsWith("/api/track/statuslookup")) return "statuslookup";
  return null;
}

async function oauthErrorCode(res: Response): Promise<string | undefined> {
  try {
    const text = (await res.text()).slice(0, 2000);
    if (/shop_not_permitted/.test(text)) return "shop_not_permitted";
    const parsed = JSON.parse(text) as { error?: unknown };
    return typeof parsed.error === "string" && /^[a-z_]{1,40}$/.test(parsed.error) ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

function instrumentedFetch(base: FetchLike, deadline: AbortSignal, seen: Observation[]): FetchLike {
  return async (url, init) => {
    const stage = stageOf(url, init);
    if (!stage) throw new BlockedRequestError();
    if (deadline.aborted) {
      seen.push({ stage, status: null, failure: "deadline" });
      throw new DOMException("Credential check timed out", "AbortError");
    }
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    try {
      // Never follow redirects: the allowlist above applies to the first URL only, and a
      // followed redirect would re-send the client secret / apikey header to the new address.
      const res = await base(url, { ...init, signal, redirect: "manual" });
      const o: Observation = { stage, status: res.status };
      if (stage === "token" && !res.ok) o.code = await oauthErrorCode(res.clone());
      // Only a 2xx reply is described (a 4xx/5xx is explained by its status alone).
      if (stage === "statuslookup" && res.ok) o.reply = await describeReply(res.clone()).catch(() => undefined);
      seen.push(o);
      return res;
    } catch (e) {
      const timedOut = deadline.aborted || (e instanceof Error && e.name === "AbortError");
      seen.push({ stage, status: null, failure: timedOut ? "timeout" : "network" });
      throw e;
    }
  };
}

/** Backoff sleep that ends early once the deadline passes (so retries stop promptly). */
function deadlineSleep(deadline: AbortSignal) {
  return (ms: number) =>
    new Promise<void>((resolve) => {
      if (deadline.aborted) return resolve();
      const t = setTimeout(resolve, ms);
      deadline.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
    });
}

async function withDeadline<T>(timeoutMs: number, fn: (deadline: AbortSignal, sleep: (ms: number) => Promise<void>) => Promise<T>, onTimeout: () => T): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([fn(ctrl.signal, deadlineSleep(ctrl.signal)), new Promise<T>((resolve) => (guard = setTimeout(() => resolve(onTimeout()), timeoutMs + 2000)))]);
  } finally {
    clearTimeout(timer);
    if (guard) clearTimeout(guard);
  }
}

const isRedirect = (status: number | null) => status === 0 || (status != null && status >= 300 && status < 400);
const isHttpFailure = (o: Observation) => o.status != null && (o.status >= 300 || o.status === 0);

interface Failure extends Observation {
  /** An HTTP failure (e.g. 429/503) was followed by retries that ran out of time. */
  gaveUp?: boolean;
  /** An earlier request on the same check got an HTTP answer (the host is reachable). */
  reachedBefore?: boolean;
}

/**
 * The failure to report. Retries refused after the time limit ("deadline": they never left)
 * are skipped, and an in-flight timeout that follows an HTTP error on the same stage (a
 * 429/5xx retried until the time limit) does not hide that error: the HTTP error is
 * reported, marked gaveUp.
 */
function lastFailure(seen: Observation[]): Failure | null {
  let i = seen.length - 1;
  let cutShort = false;
  while (i >= 0 && seen[i].failure === "deadline") (i--, (cutShort = true));
  if (i < 0 || (!seen[i].failure && !isHttpFailure(seen[i]))) {
    // Nothing failed, or the next request was refused because the time limit had passed.
    return cutShort ? { stage: seen[seen.length - 1].stage, status: null, failure: "timeout", reachedBefore: i >= 0 } : null;
  }
  let pick = i;
  let gaveUp = cutShort && isHttpFailure(seen[i]);
  if (seen[i].failure === "timeout") {
    for (let j = i - 1; j >= 0 && seen[j].stage === seen[i].stage; j--) {
      if (isHttpFailure(seen[j])) {
        pick = j;
        gaveUp = true;
        break;
      }
    }
  }
  return { ...seen[pick], gaveUp, reachedBefore: seen.slice(0, pick).some((x) => x.status != null) };
}

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- Shopify

type ShopifyAuth = string;

function shopifyFailure(o: Failure, ctx: { key: string; domain: string; domainVar: string; credVars: string; auth: ShopifyAuth; oauth: boolean; apiVersion: string; timeoutS: number }): { message: string; error: string } {
  const { credVars, domainVar } = ctx;
  if (o.failure === "timeout") return { message: `No answer from ${ctx.domain} in time. Shopify may be slow; try again in a minute.`, error: `${o.stage}_timeout` };
  if (o.failure === "network") {
    if (o.reachedBefore) {
      const what = o.stage === "graphql" ? `${ctx.domain} answered the ${ctx.auth === "static access token" ? "first request" : "token request"}, but the Admin API call` : `${ctx.domain} answered, but a retried token request`;
      return { message: `${what} then failed at the network level (connection reset, TLS or DNS error). The domain is right; try again in a minute.`, error: `${o.stage}_network` };
    }
    return { message: `Could not reach ${ctx.domain} (DNS, TLS or connection error). Check ${domainVar} (the store's .myshopify.com address), then try again.`, error: `${o.stage}_network` };
  }
  const st = o.status ?? 0;
  if (isRedirect(st)) return { message: `${ctx.domain} answered with a redirect (HTTP ${st || "3xx"}) instead of the ${o.stage === "token" ? "token endpoint" : "Admin API"}; it was not followed. Check ${domainVar} (use the store's .myshopify.com address, not a custom domain).`, error: `${o.stage}_redirect_${st || "3xx"}` };
  const busy = st === 429 || st >= 500;
  const busyMessage = o.gaveUp ? `Shopify is busy or unavailable (HTTP ${st}) and did not recover within ${ctx.timeoutS} s. Try again in a minute.` : `Shopify is busy or unavailable (HTTP ${st}). Try again in a minute.`;
  if (o.stage === "token") {
    const error = `token_http_${st}${o.code ? `:${o.code}` : ""}`;
    if (ctx.oauth) {
      // The saved "Connect store" token could not be refreshed.
      if (st === 400 || st === 401) return { message: "Shopify no longer accepts this store's saved connection. Press Reconnect on this page (Admin / Owner).", error };
      if (busy) return { message: busyMessage, error };
      return { message: `Shopify did not refresh the saved connection (HTTP ${st}). Try again in a minute; if it keeps failing, press Reconnect on this page.`, error };
    }
    if (o.code === "shop_not_permitted") return { message: `Shopify refused the app for this store: the app is not installed on ${ctx.domain}, or the store is outside the app's organization. Press Connect store on this page to approve the app on this store.`, error };
    if (o.code === "invalid_client") return { message: `Shopify did not accept the client ID / secret. Check ${credVars} (copy them again from the app's Settings in the Dev Dashboard).`, error };
    if (st === 400 || st === 401) return { message: `Shopify refused the app's credentials for this store: the app is not installed on ${ctx.domain}, or the store is outside the app's organization (or ${credVars} is wrong).`, error };
    if (st === 403) return { message: "Shopify refused the token request (403): the store may enforce an IP allowlist, or the app is not allowed on this store.", error };
    if (st === 404) return { message: `No Shopify store answered at ${ctx.domain} (404). Check ${domainVar}.`, error };
    if (busy) return { message: busyMessage, error };
    return { message: `Shopify's token endpoint returned HTTP ${st}.`, error };
  }
  const error = `graphql_http_${st}`;
  if (st === 401) return { message: ctx.auth === "static access token" ? `Shopify rejected the access token (401). Check SHOPIFY_${ctx.key}_ACCESS_TOKEN, or whether the app was uninstalled.` : ctx.oauth ? "Shopify rejected the saved connection's token (401), even after a refresh: the app may have been uninstalled. Press Reconnect on this page." : "Shopify issued a token but then rejected it (401): the app may have just been uninstalled from this store.", error };
  if (st === 402) return { message: "Shopify says this store is frozen or unpaid (402), so the Admin API is unavailable.", error };
  if (st === 403) return { message: "Shopify refused the Admin API call (403): the store may enforce an IP allowlist, or the app is missing a required scope.", error };
  if (st === 404) return { message: `Admin API not found (404). Check SHOPIFY_API_VERSION (now ${ctx.apiVersion}) and ${domainVar}.`, error };
  if (st === 423) return { message: "Shopify says this store is locked (423).", error };
  if (busy) return { message: busyMessage, error };
  return { message: `Shopify's Admin API returned HTTP ${st}.`, error };
}

async function checkShopify(store: { id: string; code: string }, opts: Required<Pick<LiveCheckOptions, "timeoutMs">> & LiveCheckOptions, redact: string[]): Promise<Omit<LiveCheckResult, "durationMs">> {
  const e = env();
  const plan: ShopifyAuthPlan = opts.db ? await shopifyAuthFor(opts.db, store.id) : envShopifyAuth(store.id);
  const legacyKey = LEGACY_SHOPIFY_ENV_KEY[store.id] ?? null;
  // ME/KSA keep their env variable names in messages; other stores are set up with Connect store.
  const key = legacyKey ?? store.code;
  const source: LiveSourceKey = `shopify-${store.id}`;
  const label = `Shopify ${store.code}`;
  const domain = plan.shopDomain;
  const domainVar = legacyKey ? `SHOPIFY_${legacyKey}_SHOP_DOMAIN` : "the store's Shopify address (Edit store)";
  const auth: ShopifyAuth =
    plan.kind === "static"
      ? "static access token"
      : plan.kind === "oauth"
        ? `OAuth (connected ${plan.connectedAt ? formatInZone(plan.connectedAt, OPS_TZ, { withDate: true }) : "earlier"}${plan.connectedByName ? ` by ${plan.connectedByName}` : ""})`
        : plan.kind === "client_credentials"
          ? plan.idVar !== "SHOPIFY_CLIENT_ID" && plan.secretVar !== "SHOPIFY_CLIENT_SECRET"
            ? "per-store client credentials"
            : plan.idVar !== "SHOPIFY_CLIENT_ID" || plan.secretVar !== "SHOPIFY_CLIENT_SECRET"
              ? "mixed per-store/shared client credentials"
              : "shared client credentials"
          : "not connected";
  const credVars = plan.kind === "client_credentials" ? `${plan.idVar} / ${plan.secretVar}` : "SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET";
  const base = { source, label, target: domain ?? null };

  if (plan.kind === "none") {
    if (plan.code === "needs_reconnect") return { ...base, configured: true, ok: false, status: "error" as const, message: `${plan.reason} No call was made.`, error: "needs_reconnect" };
    if (!legacyKey) return { ...base, configured: false, ok: false, status: "not_configured" as const, message: `Not connected yet: press Connect store on this page to approve the app on this store${domain ? "" : " (add its .myshopify.com address first)"}. No call was made.`, missingSettings: plan.missing };
    return { ...base, configured: false, ok: false, status: "not_configured" as const, message: `Not configured: set ${plan.missing.join(", ")}, or press Connect store on this page. No call was made.`, missingSettings: plan.missing };
  }

  const seen: Observation[] = [];
  return withDeadline<Omit<LiveCheckResult, "durationMs">>(
    opts.timeoutMs,
    async (deadline, sleep) => {
      let src: ShopifySource;
      const fetchImpl = instrumentedFetch(opts.fetchImpl ?? (fetch as FetchLike), deadline, seen);
      let provider: OAuthTokenProvider | null = null;
      try {
        if (plan.kind === "oauth") {
          provider = new OAuthTokenProvider(opts.db!, store.id, plan.shopDomain, { clientId: plan.clientId, clientSecret: plan.clientSecret, fetchImpl, sleep });
          src = new ShopifyGraphqlSource({ storeId: store.id, shopDomain: plan.shopDomain, apiVersion: e.SHOPIFY_API_VERSION, normalize: { ...DEFAULT_NORMALIZE, storeId: store.id }, tokenProvider: provider, fetchImpl, sleep });
        } else src = shopifySourceFromPlan(plan, opts.db ?? null, { fetchImpl, sleep });
      } catch {
        return { ...base, target: null, configured: true, ok: false, status: "error" as const, message: `${legacyKey && domainVar.startsWith("SHOPIFY_") && plan.kind !== "oauth" ? domainVar : "The store's Shopify address"} is not a valid .myshopify.com address.`, error: "invalid_shop_domain" };
      }
      const check: ConnectionCheck = await src.checkConnection();
      if (provider) redact.push(...provider.redactionValues());
      const scopes = check.scopes ?? [];
      const id = (check.identity ?? {}) as { shop?: string; domain?: string; currency?: string; timezone?: string };
      const identified = !!check.identity;
      const missingRequired = identified ? (check.missingScopes ?? REQUIRED_SCOPES.filter((s) => !scopes.includes(s))) : [];
      const missingRecommended = identified ? RECOMMENDED_SCOPES.filter((s) => !scopes.includes(s)) : [];
      const shopify = { auth, shopName: id.shop ?? null, domain: id.domain ?? null, currency: id.currency ?? null, timezone: id.timezone ?? null, scopesGranted: scopes, missingRequired, missingRecommended };
      if (identified) {
        const who = `${id.shop ?? "the store"} (${id.domain ?? domain})`;
        const how = plan.kind === "oauth" ? "approve the new version (press Reconnect on this page)" : "approve the new version on this store";
        if (missingRequired.length) return { ...base, configured: true, ok: false, status: "error" as const, message: `Connected to ${who}, but ${missingRequired.join(", ")} is not granted. Add it to the app's scopes and ${how}.`, error: "missing_required_scope", shopify };
        if (missingRecommended.length) return { ...base, configured: true, ok: true, status: "coverage_incomplete" as const, message: `Connected to ${who}. ${missingRecommended.join(", ")} is not granted, so only about the last 60 days of orders can be read; older orders need the scope or a CSV import.`, shopify };
        return { ...base, configured: true, ok: true, status: "connected" as const, message: `Connected to ${who} with every needed scope.`, shopify };
      }
      const fail = lastFailure(seen);
      if (plan.kind === "oauth" && check.error === RECONNECT_MESSAGE) return { ...base, configured: true, ok: false, status: "error" as const, message: RECONNECT_MESSAGE, error: "needs_reconnect", shopify };
      if (fail) return { ...base, configured: true, ok: false, status: "error" as const, ...shopifyFailure(fail, { key, domain: domain!, domainVar, credVars, auth, oauth: plan.kind === "oauth", apiVersion: e.SHOPIFY_API_VERSION, timeoutS: Math.round(opts.timeoutMs / 1000) }), shopify };
      return { ...base, configured: true, ok: false, status: "error" as const, message: "Shopify answered, but the identity query did not return the shop and its scopes (often an unsupported SHOPIFY_API_VERSION).", error: "identity_unexpected", shopify };
    },
    () => ({ ...base, configured: true, ok: false, status: "error" as const, message: `No answer from ${domain ?? "Shopify"} in time. Try again in a minute.`, error: "timeout" }),
  );
}

// ---------------------------------------------------------------- SMSA

async function checkSmsa(accountId: "smsa-uae" | "smsa-ksa", opts: Required<Pick<LiveCheckOptions, "timeoutMs">> & LiveCheckOptions): Promise<Omit<LiveCheckResult, "durationMs">> {
  const key = accountId === "smsa-ksa" ? "KSA" : "UAE";
  const e = env();
  const baseVar = `SMSA_${key}_BASE_URL`;
  const base = { source: accountId as LiveSourceKey, label: `SMSA ${key}`, target: hostOf(e[`SMSA_${key}_BASE_URL`]) };
  const endpointVerified = e.SMSA_ENDPOINT_VERIFIED;
  const seen: Observation[] = [];
  return withDeadline<Omit<LiveCheckResult, "durationMs">>(
    opts.timeoutMs,
    async (deadline, sleep) => {
      const src: CarrierSource = liveSmsaSource(accountId, accountId, { fetchImpl: instrumentedFetch(opts.fetchImpl ?? (fetch as FetchLike), deadline, seen), sleep });
      if (src instanceof UnconfiguredCarrierSource) {
        const missing = [e[`SMSA_${key}_BASE_URL`] ? null : baseVar, e[`SMSA_${key}_API_KEY`] ? null : `SMSA_${key}_API_KEY`].filter((x): x is string => !!x);
        return { ...base, configured: false, ok: false, status: "not_configured" as const, message: `Not configured: set ${missing.join(", ")}. No call was made.`, missingSettings: missing };
      }
      const check = await src.checkConnection();
      const statusCodes = Number((check.identity as { statusCodes?: unknown } | undefined)?.statusCodes ?? 0) || 0;
      const smsa = { statusCodes, endpointVerified };
      if (check.ok) {
        const verified = endpointVerified ? "" : " The endpoint is not yet marked verified (SMSA_ENDPOINT_VERIFIED), so handover still needs verified status mappings.";
        const unrecognised = check.coverageNotes?.find((n) => n.startsWith("Status code list not recognised"));
        const reply = [...seen].reverse().find((x) => x.stage === "statuslookup" && x.reply)?.reply;
        const listed = unrecognised
          ? ` The status code list was not in the expected format${reply ? `; SMSA sent: ${reply}` : ""}. Tracking still runs; check the next SMSA sync.`
          : ` The status lookup returned ${statusCodes} status code(s).`;
        return { ...base, configured: true, ok: true, status: "connected" as const, message: `SMSA accepted the API key (HTTP 200).${listed}${verified}`, smsa: reply ? { ...smsa, reply } : smsa };
      }
      const o = lastFailure(seen);
      const reply = [...seen].reverse().find((x) => x.stage === "statuslookup" && x.reply)?.reply;
      const smsaWithReply = reply ? { ...smsa, reply } : smsa;
      let message = reply
        ? `SMSA answered, but not with the expected list of status codes. It sent: ${reply}. ${baseVar} may point at a different service, or the key may be for another SMSA API.`
        : `SMSA answered, but not with a status list: ${baseVar} may point at a different service.`;
      let error = "unexpected_response";
      if (o?.failure === "timeout") (message = `No answer from ${base.target ?? "SMSA"} in time. Try again in a minute.`), (error = "timeout");
      else if (o?.failure === "network") (message = `Could not reach ${base.target ?? "SMSA"} (DNS, TLS or connection error). Check ${baseVar}, then try again.`), (error = "network");
      else if (o && isRedirect(o.status)) (message = `${base.target ?? "SMSA"} answered with a redirect (HTTP ${o.status || "3xx"}); it was not followed. Check ${baseVar} (for example https://ecomapis.smsaexpress.com).`), (error = `redirect_${o.status || "3xx"}`);
      else if (o?.status) {
        const st = o.status;
        error = `http_${st}`;
        if (st === 401) message = `SMSA rejected the API key (401): the key is wrong, or it belongs to a different environment (sandbox vs production) than ${baseVar}.`;
        else if (st === 403) message = "SMSA refused the request (403): the key may lack tracking access, or SMSA restricts the calling IP address.";
        else if (st === 404) message = `No status lookup at this address (404). Check ${baseVar} (for example https://ecomapis.smsaexpress.com).`;
        else if (st === 429 || st >= 500) message = o.gaveUp ? `SMSA is busy or unavailable (HTTP ${st}) and did not recover within ${Math.round(opts.timeoutMs / 1000)} s. Try again in a minute.` : `SMSA is busy or unavailable (HTTP ${st}). Try again in a minute.`;
        else message = `SMSA returned HTTP ${st}.`;
      }
      return { ...base, configured: true, ok: false, status: "error" as const, message, error, smsa: smsaWithReply };
    },
    () => ({ ...base, configured: true, ok: false, status: "error" as const, message: `No answer from ${base.target ?? "SMSA"} in time. Try again in a minute.`, error: "timeout" }),
  );
}

// ---------------------------------------------------------------- run

function secretValues(): string[] {
  const e = env();
  return [
    e.SHOPIFY_CLIENT_ID, e.SHOPIFY_CLIENT_SECRET,
    e.SHOPIFY_ME_CLIENT_ID, e.SHOPIFY_ME_CLIENT_SECRET, e.SHOPIFY_ME_ACCESS_TOKEN,
    e.SHOPIFY_KSA_CLIENT_ID, e.SHOPIFY_KSA_CLIENT_SECRET, e.SHOPIFY_KSA_ACCESS_TOKEN,
    e.SMSA_UAE_API_KEY, e.SMSA_KSA_API_KEY,
  ].filter((v): v is string => !!v && v.length >= 4);
}

/** Defence in depth: no configured credential value can survive into a result. */
function scrub<T>(value: T, secrets: string[]): T {
  if (!secrets.length) return value;
  let json = JSON.stringify(value);
  for (const s of secrets) json = json.split(JSON.stringify(s).slice(1, -1)).join("[redacted]");
  return JSON.parse(json) as T;
}

/**
 * Runs the live checks (one per store, then the carriers) in parallel (each with its own time limit) and logs exactly one
 * structured line per source. No permission check here: use checkLiveCredentials.
 */
export async function runLiveCredentialCheck(opts: LiveCheckOptions = {}): Promise<LiveCheckReport> {
  const o = { ...opts, timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS };
  const fromDb = opts.db && !opts.stores ? (await listStores(opts.db)).map((x) => ({ id: x.id, code: x.code })) : [];
  const stores = opts.stores ?? (fromDb.length ? fromDb : DEFAULT_STORES);
  // Tokens the checks decrypted ("Connect store"), scrubbed from results like the env secrets.
  const redact: string[] = [];
  const timed = async (fn: () => Promise<Omit<LiveCheckResult, "durationMs">>): Promise<LiveCheckResult> => {
    const t0 = Date.now();
    const r = await fn();
    return { ...r, durationMs: Date.now() - t0 };
  };
  const results = await Promise.all([
    ...stores.map((st) => timed(() => checkShopify(st, o, redact))),
    timed(() => checkSmsa("smsa-uae", o)),
    timed(() => checkSmsa("smsa-ksa", o)),
    timed(async () => ({ source: "geohaul-ksa" as const, label: "GeoHaul KSA", target: null, configured: false, ok: false, status: "not_configured" as const, message: "Not configured: no GeoHaul API is connected yet. No call was made." })),
  ]);
  const clean = scrub(results, [...secretValues(), ...redact.filter((v) => v.length >= 8)]);
  for (const r of clean) {
    const line = { source: r.source, ok: r.ok, status: r.status, scopesGranted: r.shopify?.scopesGranted, missingRequired: r.shopify?.missingRequired, missingRecommended: r.shopify?.missingRecommended, reply: r.smsa?.reply, error: r.error ?? null, durationMs: r.durationMs };
    (r.ok || !r.configured ? log.info : log.warn)("live_credential_check", line);
  }
  const configured = clean.filter((r) => r.configured);
  return { checkedAt: new Date().toISOString(), allOk: configured.length > 0 && configured.every((r) => r.ok), results: clean };
}

// ---------------------------------------------------------------- permission, throttle, audit

/** Minimum DEMO_PASSWORD length before an embedded demo may run the live check. */
const MIN_DEMO_PASSWORD = 12;

/**
 * Whether this deployment may run the live check. Demo deployments are refused unless the
 * owner opts in: their accounts are shared (and an embedded demo without DEMO_PASSWORD uses
 * the password published in the README), so a demo login must not reach production Shopify
 * and SMSA by default. Names of settings only; never values.
 */
export function liveCheckAvailability(): { allowed: true } | { allowed: false; reason: string } {
  if (!isDemoMode()) return { allowed: true };
  const embedded = isEmbeddedDemoDb();
  const weakPassword = embedded && (process.env.DEMO_PASSWORD?.trim().length ?? 0) < MIN_DEMO_PASSWORD;
  const optedIn = process.env.LIVE_CREDENTIAL_CHECK?.trim() === "true";
  if (optedIn && !weakPassword) return { allowed: true };
  const steps = [
    weakPassword ? `set a private DEMO_PASSWORD (${MIN_DEMO_PASSWORD}+ characters; without it the demo accounts use the password published in the README)` : null,
    optedIn ? null : "set LIVE_CREDENTIAL_CHECK=true",
  ].filter(Boolean);
  return {
    allowed: false,
    reason: `This is a demo deployment with shared demo accounts, so checking the real credentials is off. To run it, ${steps.join(" and ")} in the hosting settings, redeploy, run the check, then remove LIVE_CREDENTIAL_CHECK.`,
  };
}

const THROTTLE_MS = 30_000;
let lastRunAt = 0;

/** Tests only. */
export function resetLiveCredentialCheckThrottle() {
  lastRunAt = 0;
}

/**
 * Admin-only entry point: permission check, in-process throttle (one run per 30 s per
 * server instance, so the Shopify token endpoint is not hammered), the checks, and an
 * audit entry with the pass/fail summary (no secrets).
 */
export async function checkLiveCredentials(db: Executor, actor: Actor, opts: LiveCheckOptions & { now?: number } = {}): Promise<LiveCheckReport> {
  requireCan(actor, "admin.credentials");
  const gate = liveCheckAvailability();
  if (!gate.allowed) throw new ValidationError(gate.reason);
  const now = opts.now ?? Date.now();
  const wait = lastRunAt + THROTTLE_MS - now;
  if (wait > 0) throw new ValidationError(`A check just ran. Try again in ${Math.ceil(wait / 1000)} s.`);
  lastRunAt = now;
  const report = await runLiveCredentialCheck({ db, ...opts });
  await audit(db, {
    actorUserId: actor.id,
    actorLabel: actor.name,
    action: "live_credential_check",
    entityType: "source_credentials",
    entityId: "live",
    newValue: { allOk: report.allOk, results: report.results.map((r) => ({ source: r.source, configured: r.configured, ok: r.ok, status: r.status, error: r.error ?? null })) },
  });
  return report;
}
