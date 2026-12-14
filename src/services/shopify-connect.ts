/**
 * "Connect store" (docs/SHOPIFY_CONNECT.md): the Admin / Owner approves the Dispatch Control
 * app on a Shopify store with the OAuth authorization code grant, and the app keeps an
 * expiring offline token (encrypted) for that store.
 *
 *   start     stores.manage, not in demo, key + client + redirect URL configured, store has a
 *             valid .myshopify.com address → single-use state (32 random bytes; only its
 *             SHA-256 is stored, bound to store + shop + user, 10 minutes) → authorize URL
 *   callback  signed-in Admin / Owner → state equals the browser's cookie → state row exists →
 *             HMAC (constant time) → state claimed once (used_at, not expired, same user) →
 *             shop matches the anchored pattern AND the store's address → timestamp fresh →
 *             code exchanged once (expiring=1, no retry, redirects not followed) → read_orders
 *             granted → tokens encrypted and saved → Shopify connection switched live → audit
 *
 * Every failure is a ConnectError with a fixed code; the page maps codes to fixed text, so
 * nothing from the request or from Shopify is echoed. Audit rows hold the store, the shop
 * domain, scopes and expiry times — never a token, code, state or HMAC.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull, lt } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { can } from "@/auth/rbac";
import { tokenAad, encryptSecret, tokenKeyStatus } from "@/lib/crypto";
import { shopifyRedirectUri } from "@/lib/env";
import { isDemoMode, isEmbeddedDemoDb } from "@/lib/demo";
import { log } from "@/lib/log";
import type { FetchLike } from "@/adapters/http";
import { buildAuthorizeUrl, exchangeCode, missingScopes, normalizeShopDomain, OAUTH_SCOPES, ShopifyOAuthError, verifyCallbackHmac, hasScope } from "@/adapters/shopify/oauth";
import { envShopifyAuth, shopifyClientFor, storeShopDomain } from "@/adapters/registry";
import { audit } from "./audit";
import { storeUsingShopDomain } from "./stores";
import { requireCan, ValidationError, type Actor } from "./actor";

export const STATE_COOKIE = "bbd_shopify_state";
export const STATE_COOKIE_PATH = "/api/shopify";
export const STATE_TTL_MS = 10 * 60_000;
/** Shopify's callback `timestamp` may be this far from the server clock. */
const TIMESTAMP_SKEW_S = 10 * 60;

export const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

/** Whether "Connect store" can run on this deployment (and why not, in plain English). */
export function shopifyConnectAvailability(storeId?: string): { allowed: true } | { allowed: false; reason: string } {
  if (isDemoMode() || isEmbeddedDemoDb()) return { allowed: false, reason: "Connecting stores is turned off in the demo." };
  if (!shopifyClientFor(storeId ?? "")) return { allowed: false, reason: "SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET (the Dispatch Control app's Client ID and secret from the Shopify Dev Dashboard) are not set on the server." };
  const key = tokenKeyStatus();
  if (!key.ok) return { allowed: false, reason: key.reason };
  if (!shopifyRedirectUri()) return { allowed: false, reason: "APP_BASE_URL is not set on the server (it should be https://bb-dispatch.vercel.app), so Shopify would not know where to send you back." };
  return { allowed: true };
}

export type ConnectErrorCode =
  | "forbidden"
  | "unavailable"
  | "unknown_store"
  | "no_domain"
  | "use_button"
  | "denied"
  | "bad_request"
  | "state_mismatch"
  | "state_invalid"
  | "state_expired"
  | "wrong_user"
  | "hmac_invalid"
  | "shop_mismatch"
  | "stale_request"
  | "exchange_failed"
  | "not_expiring"
  | "missing_scope"
  | "shop_in_use"
  | "wrong_address";

/** Fixed, plain-English text for every outcome (the page shows only these). */
export const CONNECT_MESSAGES: Record<ConnectErrorCode | "connected" | "connected_partial", string> = {
  connected: "The store is connected. Its orders are read on the next sync (or press Sync now).",
  connected_partial: "The store is connected, but Shopify did not grant everything the app asked for. Orders can be read; see the store's row for what is missing.",
  forbidden: "Only the Admin / Owner can connect stores.",
  unavailable: "Connecting stores is not available on this deployment. See the setup note on this page.",
  unknown_store: "That store does not exist.",
  no_domain: "Add the store's .myshopify.com address first (Edit store), then press Connect store.",
  use_button: "Use the Connect store button on this page to connect a store.",
  denied: "Shopify did not approve the app (the request was cancelled or refused). Nothing changed.",
  bad_request: "Shopify sent back an incomplete answer. Press Connect store again.",
  state_mismatch: "This approval did not start in this browser. Press Connect store again here.",
  state_invalid: "This approval link was already used or is not recognised. Press Connect store again.",
  state_expired: "The approval took longer than 10 minutes. Press Connect store again.",
  wrong_user: "This approval was started by someone else. Press Connect store again while signed in as yourself.",
  hmac_invalid: "Shopify's answer could not be verified, so it was ignored. Press Connect store again.",
  shop_mismatch: "Shopify answered for a different store than the one being connected. Check the store's .myshopify.com address, then press Connect store again.",
  stale_request: "Shopify's answer is too old. Press Connect store again.",
  exchange_failed: "Shopify did not complete the connection. Press Connect store again in a minute.",
  not_expiring: "Shopify returned a token type the app does not accept (not an expiring offline token). Check the app version in the Dev Dashboard, then press Connect store again.",
  missing_scope: "Shopify connected the store but did not grant read_orders, so orders cannot be read. Add the scope to the app version, release it, then press Connect store again.",
  shop_in_use: "That Shopify store is already used by another store in this app. Check the store's .myshopify.com address (Edit store); each Shopify store can be added only once.",
  wrong_address: "Connect store only works from the app's main address. You were moved there: press Connect store again.",
};

export class ConnectError extends Error {
  constructor(public readonly code: ConnectErrorCode) {
    super(CONNECT_MESSAGES[code]);
    this.name = "ConnectError";
  }
}

// ---------------------------------------------------------------- start

/**
 * The origin Shopify sends the Admin / Owner back to (the redirect URL's), when it differs from
 * the one this request came in on. The state cookie and the session cookie belong to one host,
 * so an approval started on a preview or alias address could never be completed.
 */
export function canonicalOriginIfDifferent(requestOrigin: string, redirectUri: string | null): string | null {
  if (!redirectUri) return null;
  try {
    const canonical = new URL(redirectUri).origin;
    return canonical !== requestOrigin ? canonical : null;
  } catch {
    return null;
  }
}

export async function startShopifyConnect(db: DB, actor: Actor, storeIdRaw: string, opts: { now?: () => number } = {}): Promise<{ url: string; state: string; storeId: string }> {
  if (!can(actor.role, "stores.manage") || !actor.id) throw new ConnectError("forbidden");
  const now = (opts.now ?? Date.now)();
  const storeId = String(storeIdRaw ?? "").trim().slice(0, 20);
  if (!shopifyConnectAvailability(storeId).allowed) throw new ConnectError("unavailable");
  const [store] = await db.select().from(s.stores).where(eq(s.stores.id, storeId));
  if (!store) throw new ConnectError("unknown_store");
  const shop = normalizeShopDomain(storeShopDomain(storeId, store.shopDomain));
  if (!shop) throw new ConnectError("no_domain");
  // One Shopify store, one store here (ME/KSA addresses from env included).
  if (await storeUsingShopDomain(db, shop, storeId)) throw new ConnectError("shop_in_use");
  const client = shopifyClientFor(storeId)!;
  const redirectUri = shopifyRedirectUri()!;
  const state = randomBytes(32).toString("base64url");
  // Housekeeping: drop nonces older than a day.
  await db.delete(s.shopifyOauthStates).where(lt(s.shopifyOauthStates.expiresAt, new Date(now - 86_400_000)));
  await db.insert(s.shopifyOauthStates).values({ stateHash: sha256(state), storeId, shopDomain: shop, userId: actor.id, expiresAt: new Date(now + STATE_TTL_MS) });
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "shopify_connect_started", entityType: "store", entityId: storeId, storeId, newValue: { shopDomain: shop, scopes: OAUTH_SCOPES } });
  return { url: buildAuthorizeUrl({ shop, clientId: client.clientId, scopes: OAUTH_SCOPES, redirectUri, state }), state, storeId };
}

// ---------------------------------------------------------------- callback

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface CompleteResult {
  storeId: string;
  shopDomain: string;
  scopes: string[];
  missingScopes: string[];
}

/**
 * Finishes "Connect store" from Shopify's callback parameters. `cookieState` is the state the
 * start step left in this browser. Throws ConnectError (fixed code) on any failure.
 */
export async function completeShopifyConnect(
  db: DB,
  actor: Actor,
  params: URLSearchParams,
  cookieState: string | undefined,
  opts: { fetchImpl?: FetchLike; now?: () => number } = {},
): Promise<CompleteResult> {
  const now = (opts.now ?? Date.now)();
  if (!can(actor.role, "stores.manage") || !actor.id) throw new ConnectError("forbidden");
  if (isDemoMode() || isEmbeddedDemoDb()) throw new ConnectError("unavailable");
  const one = (k: string) => {
    const v = params.getAll(k);
    return v.length === 1 && v[0].length > 0 && v[0].length <= 512 ? v[0] : null;
  };
  const state = one("state");
  if (!state) throw new ConnectError("bad_request");
  // (1) The approval must come back to the browser that started it.
  if (!cookieState || !sameString(state, cookieState)) throw new ConnectError("state_mismatch");
  // (2) The state must be one this server issued (looked up by its hash; not yet claimed).
  const stateHash = sha256(state);
  const [pending] = await db.select().from(s.shopifyOauthStates).where(eq(s.shopifyOauthStates.stateHash, stateHash));
  if (!pending) throw new ConnectError("state_invalid");
  // From here the attempt is tied to a store and to this browser: every refusal is audited
  // (store, address and a fixed code only — never the code, state, HMAC or a parameter).
  const failed = async (code: ConnectErrorCode): Promise<never> => {
    await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "shopify_connect_failed", entityType: "store", entityId: pending.storeId, storeId: pending.storeId, newValue: { shopDomain: pending.shopDomain, code } });
    throw new ConnectError(code);
  };
  if (params.has("error")) {
    // The owner cancelled or Shopify refused: use up the state, change nothing else.
    await db.update(s.shopifyOauthStates).set({ usedAt: new Date(now) }).where(and(eq(s.shopifyOauthStates.id, pending.id), isNull(s.shopifyOauthStates.usedAt)));
    return failed("denied");
  }
  const code = one("code");
  const shopParam = one("shop");
  if (!code || !shopParam) return failed("bad_request");
  // (3) HMAC with the app's client secret, before anything is trusted or claimed.
  const client = shopifyClientFor(pending.storeId);
  if (!client || !tokenKeyStatus().ok) throw new ConnectError("unavailable");
  if (!verifyCallbackHmac(params, client.clientSecret)) return failed("hmac_invalid");
  // (4) Claim the state exactly once (not used, not expired, issued to this user).
  const [claimed] = await db
    .update(s.shopifyOauthStates)
    .set({ usedAt: new Date(now) })
    .where(and(eq(s.shopifyOauthStates.id, pending.id), isNull(s.shopifyOauthStates.usedAt), gt(s.shopifyOauthStates.expiresAt, new Date(now)), eq(s.shopifyOauthStates.userId, actor.id)))
    .returning();
  if (!claimed) {
    if (pending.usedAt) return failed("state_invalid");
    if (pending.expiresAt.getTime() <= now) return failed("state_expired");
    if (pending.userId !== actor.id) return failed("wrong_user");
    return failed("state_invalid");
  }
  // (5) The shop: anchored pattern, and the very store being connected (state row AND store now).
  const shop = normalizeShopDomain(shopParam);
  const [store] = await db.select().from(s.stores).where(eq(s.stores.id, claimed.storeId));
  const storeDomain = store ? normalizeShopDomain(storeShopDomain(store.id, store.shopDomain)) : null;
  if (!shop || shop !== claimed.shopDomain || shop !== storeDomain) return failed("shop_mismatch");
  // Checked again before the one-time code is used: another store may have taken the address since.
  if (await storeUsingShopDomain(db, shop, claimed.storeId)) return failed("shop_in_use");
  // (6) Freshness of Shopify's own timestamp (the state already limits this to 10 minutes).
  const ts = one("timestamp");
  if (ts !== null) {
    const t = Number(ts);
    if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > TIMESTAMP_SKEW_S) return failed("stale_request");
  }
  // (7) Exchange the one-time code (never retried).
  let tokens;
  try {
    tokens = await exchangeCode({ shop, clientId: client.clientId, clientSecret: client.clientSecret, code, fetchImpl: opts.fetchImpl, timeoutMs: 15_000 });
  } catch (e) {
    const oauthCode = e instanceof ShopifyOAuthError ? e.code : "error";
    log.warn("shopify connect exchange failed", { store: claimed.storeId, httpStatus: e instanceof ShopifyOAuthError ? e.status : null, code: oauthCode });
    await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "shopify_connect_failed", entityType: "store", entityId: claimed.storeId, storeId: claimed.storeId, newValue: { shopDomain: shop, code: oauthCode } });
    throw new ConnectError(oauthCode === "not_expiring" ? "not_expiring" : "exchange_failed");
  }
  // (8) Scopes: read_orders is required; anything else missing is reported, not fatal.
  if (!hasScope(tokens.scopes, "read_orders")) {
    await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "shopify_connect_failed", entityType: "store", entityId: claimed.storeId, storeId: claimed.storeId, newValue: { shopDomain: shop, code: "missing_scope", scopes: tokens.scopes } });
    throw new ConnectError("missing_scope");
  }
  const missing = missingScopes(tokens.scopes);
  // (9) Save (encrypted) and switch the store's Shopify source on.
  const at = new Date(now);
  const access = encryptSecret(tokens.accessToken, tokenAad(claimed.storeId, shop, "access"));
  const refresh = encryptSecret(tokens.refreshToken, tokenAad(claimed.storeId, shop, "refresh"));
  const accessTokenExpiresAt = new Date(now + tokens.expiresIn * 1000);
  const refreshTokenExpiresAt = new Date(now + tokens.refreshTokenExpiresIn * 1000);
  const values = {
    shopDomain: shop,
    status: "connected" as const,
    accessTokenEnc: access.value,
    accessTokenExpiresAt,
    refreshTokenEnc: refresh.value,
    refreshTokenExpiresAt,
    keyVersion: access.keyVersion,
    scopes: tokens.scopes,
    connectedBy: actor.id,
    connectedByName: actor.name,
    connectedAt: at,
    lastRefreshAt: at,
    refreshFailures: 0,
    lastErrorCode: null,
    lastError: null,
    updatedAt: at,
  };
  await db.transaction(async (tx) => {
    await tx.insert(s.shopifyCredentials).values({ storeId: claimed.storeId, ...values }).onConflictDoUpdate({ target: s.shopifyCredentials.storeId, set: values });
    if (store && !store.shopDomain) await tx.update(s.stores).set({ shopDomain: shop }).where(eq(s.stores.id, claimed.storeId));
    const connId = `shopify-${claimed.storeId}`;
    await tx
      .insert(s.sourceConnections)
      .values({ id: connId, kind: "shopify", label: `Shopify · ${store?.name ?? claimed.storeId}`, storeId: claimed.storeId, mode: "live", status: "not_connected", staleAfterMinutes: 90 })
      .onConflictDoUpdate({ target: s.sourceConnections.id, set: { mode: "live", lastError: null } });
    // Any other unused approval for this store is void now.
    await tx.update(s.shopifyOauthStates).set({ usedAt: at }).where(and(eq(s.shopifyOauthStates.storeId, claimed.storeId), isNull(s.shopifyOauthStates.usedAt)));
    await audit(tx, {
      actorUserId: actor.id,
      actorLabel: actor.name,
      action: "shopify_store_connected",
      entityType: "store",
      entityId: claimed.storeId,
      storeId: claimed.storeId,
      newValue: { shopDomain: shop, scopes: tokens.scopes, missingScopes: missing, accessTokenExpiresAt: accessTokenExpiresAt.toISOString(), refreshTokenExpiresAt: refreshTokenExpiresAt.toISOString() },
    });
  });
  log.info("shopify store connected", { store: claimed.storeId, scopes: tokens.scopes.length, missing: missing.length });
  return { storeId: claimed.storeId, shopDomain: shop, scopes: tokens.scopes, missingScopes: missing };
}

// ---------------------------------------------------------------- disconnect, status

/**
 * Removes the saved connection (tokens deleted) and switches the store's Shopify source off.
 * Only a static ME/KSA access token in server env (SHOPIFY_{ME|KSA}_ACCESS_TOKEN) keeps the
 * source on: the client-credentials grant is not a fallback here, because stores outside the
 * app's organization cannot use it (that is why Connect store exists), and for a store inside
 * it, Disconnect must still stop the app reading orders. Returns whether the source stayed on.
 */
export async function disconnectShopifyStore(db: DB, actor: Actor, storeId: string): Promise<{ sourceDisabled: boolean }> {
  requireCan(actor, "stores.manage");
  if (isDemoMode() || isEmbeddedDemoDb()) throw new ValidationError("Connecting stores is turned off in the demo.");
  return db.transaction(async (tx) => {
    const [cred] = await tx.select({ shopDomain: s.shopifyCredentials.shopDomain, status: s.shopifyCredentials.status }).from(s.shopifyCredentials).where(eq(s.shopifyCredentials.storeId, storeId));
    if (!cred) throw new ValidationError("This store is not connected with Connect store.");
    await tx.delete(s.shopifyCredentials).where(eq(s.shopifyCredentials.storeId, storeId));
    await tx.update(s.shopifyOauthStates).set({ usedAt: new Date() }).where(and(eq(s.shopifyOauthStates.storeId, storeId), isNull(s.shopifyOauthStates.usedAt)));
    const [store] = await tx.select({ shopDomain: s.stores.shopDomain }).from(s.stores).where(eq(s.stores.id, storeId));
    const envStill = envShopifyAuth(storeId, store?.shopDomain).kind === "static";
    if (!envStill) await tx.update(s.sourceConnections).set({ mode: "disabled" }).where(eq(s.sourceConnections.id, `shopify-${storeId}`));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "shopify_store_disconnected", entityType: "store", entityId: storeId, storeId, oldValue: { shopDomain: cred.shopDomain, status: cred.status }, newValue: { sourceDisabled: !envStill } });
    return { sourceDisabled: !envStill };
  });
}

export interface ShopifyConnectionStatus {
  storeId: string;
  status: s.ShopifyCredentialStatus;
  shopDomain: string;
  connectedAt: Date | null;
  connectedByName: string | null;
  scopes: string[];
  missingScopes: string[];
  refreshTokenExpiresAt: Date | null;
  lastError: string | null;
}

/** Saved connections per store — never a token column. */
export async function shopifyConnectionStatuses(db: DB): Promise<Record<string, ShopifyConnectionStatus>> {
  const rows = await db
    .select({
      storeId: s.shopifyCredentials.storeId,
      status: s.shopifyCredentials.status,
      shopDomain: s.shopifyCredentials.shopDomain,
      connectedAt: s.shopifyCredentials.connectedAt,
      connectedByName: s.shopifyCredentials.connectedByName,
      scopes: s.shopifyCredentials.scopes,
      refreshTokenExpiresAt: s.shopifyCredentials.refreshTokenExpiresAt,
      lastError: s.shopifyCredentials.lastError,
    })
    .from(s.shopifyCredentials);
  return Object.fromEntries(rows.map((r) => [r.storeId, { ...r, scopes: r.scopes ?? [], missingScopes: missingScopes(r.scopes ?? []) }]));
}
