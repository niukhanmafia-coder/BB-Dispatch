/**
 * Shopify OAuth authorization code grant with expiring offline tokens ("Connect store").
 *
 * Stores outside the app's organization (installed through a custom install link) cannot use
 * the client-credentials grant (Shopify answers token_http_400:shop_not_permitted); the
 * Admin / Owner approves the app on the store instead, and Shopify sends back a one-time code:
 *
 *   1. https://{shop}/admin/oauth/authorize?client_id&scope&redirect_uri&state   (no per-user grant: offline token)
 *   2. callback: state, HMAC and shop checked (verifyCallbackHmac, normalizeShopDomain)
 *   3. POST https://{shop}/admin/oauth/access_token  client_id, client_secret, code, expiring=1
 *        → access_token (~1 h), refresh_token (90 days), scope
 *   4. POST the same URL  client_id, client_secret, grant_type=refresh_token, refresh_token
 *        → a NEW access token AND a NEW refresh token (rotation)
 *
 * Bodies are form-encoded. Nothing here logs; errors carry an HTTP status and a short OAuth
 * error code only — never a token, the code, the client secret or a response body.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { httpJson, SourceHttpError, SyncBudgetError, type FetchLike } from "../http";
import { REQUIRED_SCOPES, RECOMMENDED_SCOPES } from "./adapter";
import { THIRD_PARTY_SCOPES, TRACKING_READ_SCOPES, TRACKING_WRITE_SCOPES } from "./tracking-write";
import { parseScopes } from "./token";

/** A store's admin address: anchored at both ends, so `evil.myshopify.com.attacker.example` fails. */
export const SHOP_RE = /^[a-zA-Z0-9][a-zA-Z0-9\-]*\.myshopify\.com$/;

/** The lower-cased shop domain, or null when it is not exactly `<name>.myshopify.com`. */
export function normalizeShopDomain(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const d = v.trim();
  if (d.length > 255 || !SHOP_RE.test(d)) return null;
  return d.toLowerCase();
}

/** Scopes "Connect store" asks for: reading orders, and the tracking write (docs/ROLES_AND_TRACKING.md). */
export const OAUTH_SCOPES: readonly string[] = [...REQUIRED_SCOPES, ...RECOMMENDED_SCOPES, ...TRACKING_READ_SCOPES, ...TRACKING_WRITE_SCOPES, ...THIRD_PARTY_SCOPES];

/** True when `scope` is granted, counting write_x as granting read_x (Shopify lists only the write scope). */
export function hasScope(granted: string[], scope: string): boolean {
  return granted.includes(scope) || (scope.startsWith("read_") && granted.includes(`write_${scope.slice(5)}`));
}

/** Requested scopes Shopify did not grant (plain list, for the Admin / Owner). */
export function missingScopes(granted: string[], wanted: readonly string[] = OAUTH_SCOPES): string[] {
  return wanted.filter((s) => !hasScope(granted, s));
}

export function buildAuthorizeUrl(p: { shop: string; clientId: string; scopes: readonly string[]; redirectUri: string; state: string }): string {
  const shop = normalizeShopDomain(p.shop);
  if (!shop) throw new Error("Invalid shop domain");
  const q = new URLSearchParams({ client_id: p.clientId, scope: p.scopes.join(","), redirect_uri: p.redirectUri, state: p.state });
  return `https://${shop}/admin/oauth/authorize?${q.toString()}`;
}

/**
 * Verifies the `hmac` Shopify adds to the callback: every other parameter, sorted by name,
 * joined as name=value with "&", HMAC-SHA256 with the client secret (hex), compared in
 * constant time. A parameter given twice, or a missing/odd hmac, fails.
 */
export function verifyCallbackHmac(params: URLSearchParams, secret: string): boolean {
  if (!secret) return false;
  const hmac = params.getAll("hmac");
  if (hmac.length !== 1 || !/^[0-9a-f]{64}$/i.test(hmac[0])) return false;
  const entries: [string, string][] = [];
  const seen = new Set<string>();
  for (const [k, v] of params) {
    if (k === "hmac" || k === "signature") continue;
    if (seen.has(k)) return false;
    seen.add(k);
    entries.push([k, v]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // Shopify's message is the plain "k=v&k=v" form; its libraries URL-encode the same pairs.
  // Either form is accepted (both are computed here with the secret, so neither can be forged).
  const plain = entries.map(([k, v]) => `${k}=${v}`).join("&");
  const encoded = new URLSearchParams(entries).toString();
  const given = Buffer.from(hmac[0].toLowerCase(), "utf8");
  const ok = (msg: string) => {
    const want = Buffer.from(createHmac("sha256", secret).update(msg, "utf8").digest("hex"), "utf8");
    return want.length === given.length && timingSafeEqual(want, given);
  };
  return ok(plain) || (encoded !== plain && ok(encoded));
}

export interface OAuthTokenSet {
  accessToken: string;
  /** Seconds until the access token expires (Shopify: about 3600). */
  expiresIn: number;
  refreshToken: string;
  /** Seconds until the refresh token expires (Shopify: 7776000 = 90 days). */
  refreshTokenExpiresIn: number;
  scopes: string[];
}

/** A failed token call. `code` is an OAuth error code or a fixed internal code; never a body. */
export class ShopifyOAuthError extends SourceHttpError {
  constructor(
    message: string,
    status: number | null,
    retryable: boolean,
    public readonly code: string,
  ) {
    super(message, status, retryable);
    this.name = "ShopifyOAuthError";
  }
  /** Shopify no longer accepts the refresh token: the store must be connected again. */
  get reconnect(): boolean {
    return this.status === 401 || (this.status === 400 && (this.code === "invalid_grant" || this.code === "invalid_request"));
  }
}

function errorCode(body: string | undefined): string {
  if (!body) return "";
  if (/shop_not_permitted/.test(body)) return "shop_not_permitted";
  try {
    const e = (JSON.parse(body) as { error?: unknown }).error;
    return typeof e === "string" && /^[a-z_]{1,40}$/.test(e) ? e : "";
  } catch {
    return "";
  }
}

interface TokenCall {
  shop: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /**
   * Epoch ms by which the whole call (every attempt and retry wait) must be over — the
   * caller's time budget (a sync run, a tracking push). Passed to httpJson, which starts no
   * attempt or retry it cannot finish in time and throws SyncBudgetError when time is up.
   */
  deadline?: number;
  /** Longest wait between retries (Retry-After is capped to it). */
  maxDelayMs?: number;
  /** Clock for the deadline (tests). */
  now?: () => number;
}

async function tokenRequest(c: TokenCall, form: Record<string, string>, maxRetries: number, what: "exchange" | "refresh"): Promise<OAuthTokenSet> {
  const shop = normalizeShopDomain(c.shop);
  if (!shop) throw new ShopifyOAuthError("Invalid shop domain", null, false, "invalid_shop");
  let data: Record<string, unknown> | null;
  try {
    ({ data } = await httpJson<Record<string, unknown> | null>({
      url: `https://${shop}/admin/oauth/access_token`,
      method: "POST",
      form: { client_id: c.clientId, client_secret: c.clientSecret, ...form },
      fetchImpl: c.fetchImpl,
      sleep: c.sleep,
      maxRetries,
      timeoutMs: c.timeoutMs ?? 10_000,
      ...(c.deadline != null ? { deadline: c.deadline } : {}),
      ...(c.maxDelayMs != null ? { maxDelayMs: c.maxDelayMs } : {}),
      ...(c.now ? { now: c.now } : {}),
      // Never follow a redirect: it would re-send the client secret and the code elsewhere.
      redirect: "manual",
    }));
  } catch (e) {
    // Out of time is not a Shopify failure: the caller saves its progress and stops.
    if (e instanceof SyncBudgetError) throw e;
    if (e instanceof SourceHttpError) {
      // Only the status and the OAuth error code survive — the body is dropped here.
      const code = errorCode(e.bodySnippet) || (e.status === null ? (/timeout/i.test(e.message) ? "timeout" : "network") : `http_${e.status}`);
      throw new ShopifyOAuthError(`Shopify token ${what} failed (${e.status === null ? code : `HTTP ${e.status}${errorCode(e.bodySnippet) ? ` ${code}` : ""}`})`, e.status, e.retryable, code);
    }
    throw new ShopifyOAuthError(`Shopify token ${what} failed`, null, true, "network");
  }
  const str = (k: string) => (typeof data?.[k] === "string" && (data[k] as string).length > 0 ? (data[k] as string) : null);
  const num = (k: string) => (typeof data?.[k] === "number" && Number.isFinite(data[k]) && (data[k] as number) > 0 ? (data[k] as number) : typeof data?.[k] === "string" && /^\d{1,10}$/.test(data[k] as string) ? Number(data[k]) : null);
  const accessToken = str("access_token");
  const refreshToken = str("refresh_token");
  const expiresIn = num("expires_in");
  const refreshTokenExpiresIn = num("refresh_token_expires_in");
  if (!accessToken) throw new ShopifyOAuthError(`Shopify token ${what} returned no access token`, 200, false, "no_access_token");
  if (!refreshToken || !expiresIn || !refreshTokenExpiresIn) throw new ShopifyOAuthError(`Shopify token ${what} did not return an expiring token`, 200, false, "not_expiring");
  return { accessToken, expiresIn, refreshToken, refreshTokenExpiresIn, scopes: parseScopes(data?.scope) };
}

/** Exchanges the one-time code (expiring=1). Never retried: the code works only once. */
export function exchangeCode(c: TokenCall & { code: string }): Promise<OAuthTokenSet> {
  return tokenRequest(c, { code: c.code, expiring: "1" }, 0, "exchange");
}

/**
 * Refreshes with the refresh token the app holds. Timeouts, network errors, 429 and 5xx are
 * retried with the SAME refresh token: Shopify keeps it valid until the app uses the new one.
 */
export function refreshAccessToken(c: TokenCall & { refreshToken: string; maxRetries?: number }): Promise<OAuthTokenSet> {
  return tokenRequest(c, { grant_type: "refresh_token", refresh_token: c.refreshToken }, c.maxRetries ?? 2, "refresh");
}
