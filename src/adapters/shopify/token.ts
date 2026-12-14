/**
 * Shopify Admin API access tokens, shared by the read adapter and the tracking writer.
 *
 *  - Static Admin API access token (legacy custom app): used as is; its granted scopes are
 *    read once from currentAppInstallation.accessScopes (a read query).
 *  - Client-credentials grant (Dev Dashboard app): POST https://{shop}/admin/oauth/access_token,
 *    24 h token. The response's `scope` field lists the granted scopes.
 *
 * `getShopifyToken` keeps a module-level cache per shop and refreshes 5 minutes before expiry.
 * The token and the client secret never leave this module and the adapters; they are never
 * logged.
 */
import { httpJson, SourceHttpError, type FetchLike } from "../http";

export interface ShopifyCreds {
  shopDomain: string;
  apiVersion: string;
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export interface ShopifyTokenInfo {
  token: string;
  scopes: string[];
  /** When this token was obtained (ms since epoch). */
  fetchedAt: number;
  expiresAt: number;
}

export interface TokenCallOptions {
  timeoutMs?: number;
  maxRetries?: number;
  redirect?: RequestRedirect;
  now?: () => number;
  /** Epoch ms by which the call must be over (a sync run's time budget); see httpJson. */
  deadline?: number;
}

/** ME/KSA keep their SHOPIFY_ME_* / SHOPIFY_KSA_* variables; any other store has none (explicit map, no default). */
export const LEGACY_SHOPIFY_ENV_KEY: Readonly<Record<string, "ME" | "KSA">> = { me: "ME", ksa: "KSA" };

const REFRESH_BEFORE_MS = 300_000;
const STATIC_TOKEN_TTL_MS = 3_600_000; // re-read a static token's scopes hourly

const ACCESS_SCOPES_QUERY = /* GraphQL */ `
  query AccessScopes {
    currentAppInstallation { accessScopes { handle } }
  }
`;

export const parseScopes = (v: unknown): string[] =>
  typeof v === "string"
    ? v
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)
    : [];

/** One client-credentials token request (no caching). */
export async function requestShopifyToken(creds: ShopifyCreds, opts: TokenCallOptions = {}): Promise<{ token: string; expiresInS: number; scopes: string[] | null }> {
  if (!creds.clientId || !creds.clientSecret) throw new SourceHttpError("No Shopify credentials configured", null, false);
  const { data } = await httpJson<{ access_token?: string; expires_in?: number; scope?: string }>({
    url: `https://${creds.shopDomain}/admin/oauth/access_token`,
    method: "POST",
    body: { client_id: creds.clientId, client_secret: creds.clientSecret, grant_type: "client_credentials" },
    fetchImpl: creds.fetchImpl,
    sleep: creds.sleep,
    maxRetries: opts.maxRetries ?? 2,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.redirect ? { redirect: opts.redirect } : {}),
    ...(opts.deadline != null ? { deadline: opts.deadline, ...(opts.now ? { now: opts.now } : {}) } : {}),
  });
  if (!data?.access_token) throw new SourceHttpError("Token endpoint returned no access_token", null, false);
  return { token: data.access_token, expiresInS: data.expires_in ?? 3600, scopes: data.scope !== undefined ? parseScopes(data.scope) : null };
}

async function readAccessScopes(creds: ShopifyCreds, token: string, opts: TokenCallOptions): Promise<string[]> {
  const { data } = await httpJson<{ data?: { currentAppInstallation?: { accessScopes?: { handle: string }[] } } }>({
    url: `https://${creds.shopDomain}/admin/api/${creds.apiVersion}/graphql.json`,
    method: "POST",
    headers: { "X-Shopify-Access-Token": token },
    body: { query: ACCESS_SCOPES_QUERY, variables: {} },
    fetchImpl: creds.fetchImpl,
    sleep: creds.sleep,
    maxRetries: opts.maxRetries ?? 1,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.redirect ? { redirect: opts.redirect } : {}),
    ...(opts.deadline != null ? { deadline: opts.deadline, ...(opts.now ? { now: opts.now } : {}) } : {}),
  });
  return (data?.data?.currentAppInstallation?.accessScopes ?? []).map((s) => s.handle).filter((h) => typeof h === "string");
}

const cache = new Map<string, ShopifyTokenInfo>();
const keyOf = (c: ShopifyCreds) => c.shopDomain.toLowerCase();

/** Cached token + granted scopes for a shop (refreshed 5 minutes before it expires). */
export async function getShopifyToken(creds: ShopifyCreds, opts: TokenCallOptions = {}): Promise<ShopifyTokenInfo> {
  const now = opts.now ?? Date.now;
  const hit = cache.get(keyOf(creds));
  if (hit && hit.expiresAt - REFRESH_BEFORE_MS > now()) return hit;
  let info: ShopifyTokenInfo;
  if (creds.accessToken) {
    const scopes = await readAccessScopes(creds, creds.accessToken, opts);
    info = { token: creds.accessToken, scopes, fetchedAt: now(), expiresAt: now() + STATIC_TOKEN_TTL_MS };
  } else {
    const r = await requestShopifyToken(creds, opts);
    const scopes = r.scopes ?? (await readAccessScopes(creds, r.token, opts));
    info = { token: r.token, scopes, fetchedAt: now(), expiresAt: now() + r.expiresInS * 1000 };
  }
  cache.set(keyOf(creds), info);
  return info;
}

/** Drop a shop's cached token (after HTTP 401, or a scope change the owner just approved). */
export function invalidateShopifyToken(shopDomain: string) {
  cache.delete(shopDomain.toLowerCase());
}

/** Tests only. */
export function clearShopifyTokenCache() {
  cache.clear();
}
