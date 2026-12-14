/**
 * Where a store's Shopify Admin API access token comes from. One interface, three sources:
 *
 *   static             SHOPIFY_{ME|KSA}_ACCESS_TOKEN (legacy admin-created custom app)
 *   oauth              "Connect store": the expiring offline token saved (encrypted) in
 *                      shopify_credentials, refreshed 5 minutes before it expires
 *   client_credentials the Dev Dashboard app's client-credentials grant (stores inside the
 *                      app's own organization only)
 *
 * The read adapter, the tracking writer and the credential check all take a provider, so they
 * resolve tokens the same way (precedence: src/adapters/registry.ts shopifyAuthFor).
 *
 * Refresh-token rotation (OAuthTokenProvider): Shopify returns a new access token AND a new
 * refresh token on every refresh. The row is locked (SELECT … FOR UPDATE) for the refresh, so
 * two functions never rotate at once; the new pair is saved (committed) before the new access
 * token is used. On a timeout, network error or 5xx the same refresh token is retried (it stays
 * valid until the app uses the new one). A 401 means Shopify no longer accepts the connection:
 * the row is marked needs_reconnect, audited, and a plain-English error is thrown.
 *
 * Time: the refresh keeps to the caller's deadline (a sync run's budget, a tracking push's
 * 20 s): no attempt or retry wait starts that cannot finish before it, and SyncBudgetError
 * comes back unchanged so a sync saves its progress. The row lock is waited for at most
 * LOCK_WAIT_MS (and never past the deadline); a caller that cannot get it re-reads the row.
 */
import { eq, sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import * as s from "@/db/schema";
import { decryptSecret, encryptSecret, tokenAad, TokenKeyError, tokenKeyStatus } from "@/lib/crypto";
import { log } from "@/lib/log";
import { SourceHttpError, SyncBudgetError, type FetchLike } from "../http";
import { getShopifyToken, invalidateShopifyToken, type ShopifyCreds, type ShopifyTokenInfo, type TokenCallOptions } from "./token";
import { refreshAccessToken, ShopifyOAuthError } from "./oauth";

export interface ProviderTokenOptions extends TokenCallOptions {
  /** Get a new token even if the current one is still valid (after HTTP 401, or to re-read scopes). */
  forceRefresh?: boolean;
}

export interface ShopifyTokenProvider {
  readonly kind: "static" | "client_credentials" | "oauth";
  readonly shopDomain: string;
  getToken(o?: ProviderTokenOptions): Promise<ShopifyTokenInfo>;
  /** Forget the current token (the next getToken gets a fresh one). */
  invalidate(): void;
}

export const RECONNECT_MESSAGE = "Shopify no longer accepts this store's connection. The Admin / Owner needs to press Reconnect on Carriers & sources.";
export const NOT_CONNECTED_MESSAGE = "This store is not connected to Shopify yet. The Admin / Owner can press Connect store on Carriers & sources.";

/** The store must be connected again by the Admin / Owner. Message is plain English, never secret. */
export class ShopifyReconnectRequired extends SourceHttpError {
  constructor(message = RECONNECT_MESSAGE) {
    super(message, 401, false);
    this.name = "ShopifyReconnectRequired";
  }
}

/** Static token or client-credentials grant from server env (the existing cache in ./token). */
export class EnvTokenProvider implements ShopifyTokenProvider {
  readonly kind: "static" | "client_credentials";
  constructor(private readonly creds: ShopifyCreds) {
    this.kind = creds.accessToken ? "static" : "client_credentials";
  }
  get shopDomain() {
    return this.creds.shopDomain;
  }
  async getToken(o: ProviderTokenOptions = {}): Promise<ShopifyTokenInfo> {
    if (o.forceRefresh) invalidateShopifyToken(this.creds.shopDomain);
    return getShopifyToken(this.creds, o);
  }
  invalidate() {
    invalidateShopifyToken(this.creds.shopDomain);
  }
}

const REFRESH_BEFORE_MS = 5 * 60_000;
/** Longest wait for another function's refresh (the row lock). */
export const LOCK_WAIT_MS = 5_000;
/** Longest wait between refresh retries (Retry-After is capped to it). */
const REFRESH_MAX_DELAY_MS = 5_000;
export const BUSY_MESSAGE = "Another task is renewing this store's Shopify connection right now. The app tries again on the next sync.";

/** Postgres "lock_not_available" (lock_timeout reached). */
function isLockTimeout(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x && i < 4; x = (x as { cause?: unknown }).cause, i++) {
    if ((x as { code?: unknown }).code === "55P03") return true;
  }
  return false;
}

type CredRow = typeof s.shopifyCredentials.$inferSelect;

export interface OAuthProviderOptions {
  clientId: string;
  clientSecret: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

type RefreshResult = { kind: "ok"; info: ShopifyTokenInfo; enc: string } | { kind: "reconnect"; message: string } | { kind: "missing" } | { kind: "failed"; message: string; status: number | null; retryable: boolean };

/** Tokens from "Connect store" (shopify_credentials), decrypted on the server only when needed. */
export class OAuthTokenProvider implements ShopifyTokenProvider {
  readonly kind = "oauth" as const;
  private cached: { info: ShopifyTokenInfo; enc: string } | null = null;
  private stale = false;
  private readonly now: () => number;

  constructor(
    private readonly db: Executor,
    readonly storeId: string,
    readonly shopDomain: string,
    private readonly opts: OAuthProviderOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  invalidate() {
    this.stale = true;
  }

  /** Tokens this instance holds in memory, so a caller can scrub them from any output (never logged). */
  redactionValues(): string[] {
    return this.cached ? [this.cached.info.token] : [];
  }

  private open(row: CredRow, kind: "access" | "refresh"): string {
    const v = kind === "access" ? row.accessTokenEnc : row.refreshTokenEnc;
    if (!v) throw new TokenKeyError("No saved token.");
    return decryptSecret(v, tokenAad(row.storeId, row.shopDomain, kind), row.keyVersion);
  }

  private infoFrom(row: CredRow): ShopifyTokenInfo {
    return {
      token: this.open(row, "access"),
      scopes: row.scopes ?? [],
      fetchedAt: (row.lastRefreshAt ?? row.connectedAt ?? row.updatedAt).getTime(),
      expiresAt: row.accessTokenExpiresAt?.getTime() ?? 0,
    };
  }

  async getToken(o: ProviderTokenOptions = {}): Promise<ShopifyTokenInfo> {
    const force = o.forceRefresh || this.stale;
    const now = this.now();
    if (!force && this.cached && this.cached.info.expiresAt - REFRESH_BEFORE_MS > now) return this.cached.info;
    const [row] = await this.db.select().from(s.shopifyCredentials).where(eq(s.shopifyCredentials.storeId, this.storeId));
    if (!row) throw new SourceHttpError(NOT_CONNECTED_MESSAGE, null, false);
    if (row.status !== "connected") throw new ShopifyReconnectRequired(row.lastError ?? RECONNECT_MESSAGE);
    try {
      // A token newer than the one that just failed counts as fresh (another function refreshed it).
      const newer = force && this.cached && row.accessTokenEnc !== this.cached.enc;
      if ((!force || newer) && row.accessTokenEnc && row.accessTokenExpiresAt && row.accessTokenExpiresAt.getTime() - REFRESH_BEFORE_MS > now) {
        this.cached = { info: this.infoFrom(row), enc: row.accessTokenEnc };
        this.stale = false;
        return this.cached.info;
      }
    } catch (e) {
      if (e instanceof TokenKeyError) throw keyError();
      throw e;
    }
    let r: RefreshResult;
    try {
      r = await this.refresh(o, row.accessTokenEnc);
    } catch (e) {
      if (!isLockTimeout(e)) throw e;
      // Another function holds the row (it is refreshing): use its token if it is ready now.
      const [again] = await this.db.select().from(s.shopifyCredentials).where(eq(s.shopifyCredentials.storeId, this.storeId));
      if (again?.status === "connected" && again.accessTokenEnc && again.accessTokenEnc !== row.accessTokenEnc && again.accessTokenExpiresAt && again.accessTokenExpiresAt.getTime() - REFRESH_BEFORE_MS > this.now()) {
        try {
          this.cached = { info: this.infoFrom(again), enc: again.accessTokenEnc };
        } catch (k) {
          if (k instanceof TokenKeyError) throw keyError();
          throw k;
        }
        this.stale = false;
        return this.cached.info;
      }
      throw new SourceHttpError(BUSY_MESSAGE, null, true);
    }
    if (r.kind === "ok") {
      this.cached = { info: r.info, enc: r.enc };
      this.stale = false;
      return r.info;
    }
    this.cached = null;
    if (r.kind === "missing") throw new SourceHttpError(NOT_CONNECTED_MESSAGE, null, false);
    if (r.kind === "reconnect") throw new ShopifyReconnectRequired(r.message);
    throw new SourceHttpError(r.message, r.status, r.retryable);
  }

  /** Locks the row, re-checks it, refreshes once, and commits the new pair before returning it. */
  private refresh(o: ProviderTokenOptions, seenEnc: string | null): Promise<RefreshResult> {
    const clock = o.now ?? this.now;
    const left = o.deadline != null ? o.deadline - clock() : Infinity;
    if (left <= 0) throw new SyncBudgetError();
    return this.db.transaction(async (tx): Promise<RefreshResult> => {
      // Wait for another function's refresh only briefly (never past the deadline); the
      // caller then re-reads the row instead of queueing behind a slow Shopify call.
      const lockMs = Math.max(100, Math.min(LOCK_WAIT_MS, Math.floor(left)));
      await tx.execute(sql.raw(`set local lock_timeout = '${lockMs}ms'`));
      const [row] = await tx.select().from(s.shopifyCredentials).where(eq(s.shopifyCredentials.storeId, this.storeId)).for("update");
      if (!row) return { kind: "missing" };
      if (row.status !== "connected") return { kind: "reconnect", message: row.lastError ?? RECONNECT_MESSAGE };
      const now = this.now();
      try {
        // Another function refreshed while this one waited for the lock: use its token.
        if (row.accessTokenEnc && row.accessTokenEnc !== seenEnc && row.accessTokenExpiresAt && row.accessTokenExpiresAt.getTime() - REFRESH_BEFORE_MS > now) {
          return { kind: "ok", info: this.infoFrom(row), enc: row.accessTokenEnc };
        }
      } catch (e) {
        if (e instanceof TokenKeyError) return keyFailure();
        throw e;
      }
      const markReconnect = async (code: string, message: string): Promise<RefreshResult> => {
        await tx
          .update(s.shopifyCredentials)
          .set({ status: "needs_reconnect", accessTokenEnc: null, accessTokenExpiresAt: null, lastErrorCode: code, lastError: message, updatedAt: new Date(now) })
          .where(eq(s.shopifyCredentials.storeId, this.storeId));
        await tx.insert(s.auditLog).values({ actorLabel: "system", action: "shopify_store_needs_reconnect", entityType: "store", entityId: this.storeId, storeId: this.storeId, newValue: { shopDomain: row.shopDomain, code } as never });
        log.warn("shopify connection needs reconnect", { store: this.storeId, code });
        return { kind: "reconnect", message };
      };
      if (!row.refreshTokenEnc) return markReconnect("no_refresh_token", RECONNECT_MESSAGE);
      if (row.refreshTokenExpiresAt && row.refreshTokenExpiresAt.getTime() <= now) {
        return markReconnect("refresh_token_expired", "The Shopify connection for this store expired (it was not used for 90 days). The Admin / Owner needs to press Reconnect on Carriers & sources.");
      }
      // The new pair must be sealable before Shopify is asked: Shopify rotates the pair on every
      // refresh, and a pair that cannot be saved would be thrown away.
      if (!tokenKeyStatus().ok) return keyFailure();
      let refreshToken: string;
      try {
        refreshToken = this.open(row, "refresh");
      } catch (e) {
        if (e instanceof TokenKeyError) return keyFailure();
        throw e;
      }
      try {
        const t = await refreshAccessToken({
          shop: row.shopDomain,
          clientId: this.opts.clientId,
          clientSecret: this.opts.clientSecret,
          refreshToken,
          fetchImpl: this.opts.fetchImpl,
          sleep: this.opts.sleep,
          timeoutMs: Math.max(1, Math.min(10_000, o.timeoutMs ?? 10_000)),
          maxRetries: Math.max(0, Math.min(2, o.maxRetries ?? 2)),
          maxDelayMs: REFRESH_MAX_DELAY_MS,
          ...(o.deadline != null ? { deadline: o.deadline, now: clock } : {}),
        });
        const access = encryptSecret(t.accessToken, tokenAad(row.storeId, row.shopDomain, "access"));
        const refresh = encryptSecret(t.refreshToken, tokenAad(row.storeId, row.shopDomain, "refresh"));
        const at = new Date(this.now());
        const scopes = t.scopes.length ? t.scopes : row.scopes;
        await tx
          .update(s.shopifyCredentials)
          .set({
            accessTokenEnc: access.value,
            accessTokenExpiresAt: new Date(at.getTime() + t.expiresIn * 1000),
            refreshTokenEnc: refresh.value,
            refreshTokenExpiresAt: new Date(at.getTime() + t.refreshTokenExpiresIn * 1000),
            keyVersion: access.keyVersion,
            scopes,
            lastRefreshAt: at,
            refreshFailures: 0,
            lastErrorCode: null,
            lastError: null,
            updatedAt: at,
          })
          .where(eq(s.shopifyCredentials.storeId, this.storeId));
        log.info("shopify token refreshed", { store: this.storeId });
        return { kind: "ok", info: { token: t.accessToken, scopes, fetchedAt: at.getTime(), expiresAt: at.getTime() + t.expiresIn * 1000 }, enc: access.value };
      } catch (e) {
        // Out of time: nothing was saved and the refresh token in hand stays valid. The
        // transaction rolls back and the caller (a sync) keeps its progress.
        if (e instanceof SyncBudgetError) throw e;
        if (e instanceof TokenKeyError) {
          log.warn("shopify token refresh could not be saved", { store: this.storeId, code: "token_key" });
          return keyFailure();
        }
        if (e instanceof ShopifyOAuthError && e.reconnect) return markReconnect(e.code || `http_${e.status}`, RECONNECT_MESSAGE);
        const status = e instanceof SourceHttpError ? e.status : null;
        const code = e instanceof ShopifyOAuthError ? e.code : "refresh_failed";
        const message = status === null || status === 429 || (status ?? 0) >= 500 ? "Shopify did not answer the token refresh in time. The app tries again on the next sync." : `Shopify refused the token refresh (HTTP ${status}). The app tries again on the next sync.`;
        await tx
          .update(s.shopifyCredentials)
          .set({ refreshFailures: row.refreshFailures + 1, lastErrorCode: code, lastError: message, updatedAt: new Date(now) })
          .where(eq(s.shopifyCredentials.storeId, this.storeId));
        log.warn("shopify token refresh failed", { store: this.storeId, httpStatus: status, code });
        return { kind: "failed", message, status, retryable: e instanceof SourceHttpError ? e.retryable : true };
      }
    });
  }
}

function keyFailure(): RefreshResult {
  return { kind: "failed", message: keyError().message, status: null, retryable: false };
}

function keyError() {
  return new SourceHttpError("The server cannot open the saved Shopify connection (TOKEN_ENCRYPTION_KEY is missing or was changed, or the Shopify client secret was changed). Restore the key, or press Reconnect on Carriers & sources.", null, false);
}
