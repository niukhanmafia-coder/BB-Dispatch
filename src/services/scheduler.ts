/**
 * Who may call the automatic sync tick (GET /api/cron/tick), and the record of the ticks.
 *
 * Two kinds of caller are accepted:
 *  - `Authorization: Bearer $CRON_SECRET` — Vercel Cron (sends it by itself), GitHub Actions or
 *    any scheduler given the secret. Leading/trailing whitespace of the env value is ignored (a
 *    value pasted with a trailing newline or space used to refuse every tick with 401).
 *  - `Authorization: Bearer bbdsk_<64 hex>` — a scheduler key (Supabase pg_cron + pg_net). Only
 *    the key's SHA-256 is stored (scheduler_keys); the key is generated inside Postgres and kept
 *    in Supabase Vault (docs/DEPLOY.md §3), so nobody ever copies it. A malformed header never
 *    reaches the database; a well-formed one costs one indexed lookup by hash (no comparison of
 *    secret bytes in application code, so no timing signal beyond "a row exists"), and lookups
 *    that find nothing are capped per instance (see FAILED_LOOKUPS_PER_MIN).
 *
 * Every authorised tick gets a scheduler_ticks row (caller kind, jobs run, time, error) — the
 * Settings page shows the latest one and warns when none ran recently. Never stores secrets.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";

/** Scheduler keys: "bbdsk_" + 64 lowercase hex characters (32 random bytes). */
export const SCHEDULER_KEY = /^bbdsk_[0-9a-f]{64}$/;
const BEARER_KEY = /^Bearer (bbdsk_[0-9a-f]{64})$/;
/** last_used_at is written at most this often per key (a tick every few minutes). */
const LAST_USED_EVERY_MS = 60_000;
/** A tick older than this without any automatic tick since is "overdue" (Settings warning). */
export const AUTOMATIC_TICK_OVERDUE_MIN = 30;
/** Tick rows kept (the prune job deletes older ones). */
export const TICK_HISTORY_DAYS = 14;

export const sha256Hex = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

/** CRON_SECRET as configured, without surrounding whitespace; null when unset or too short (< 16). */
export function cronSecret(): string | null {
  const v = process.env.CRON_SECRET?.trim();
  return v && v.length >= 16 ? v : null;
}

function cronSecretMatches(header: string): boolean {
  const secret = cronSecret();
  if (!secret) return false;
  const got = Buffer.from(header);
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Caller name for a CRON_SECRET tick (from the User-Agent; display only, never trusted). */
function callerOf(userAgent: string | null): string {
  const ua = (userAgent ?? "").toLowerCase();
  if (ua.includes("vercel-cron")) return "vercel-cron";
  if (ua.startsWith("curl/")) return "github-actions";
  if (ua.includes("pg_net")) return "pg_net";
  return "other";
}

export type TickAuth = { ok: true; via: string } | { ok: false; reason: "no_header" | "malformed" | "unknown_key" | "secret_mismatch" | "no_secret_configured" | "rate_limited" };

/**
 * The key format is public (this repository), so a flood of well-formed random keys would make
 * every request a database lookup on an otherwise database-free path (pooler connections are
 * scarce). Per instance, at most FAILED_LOOKUPS_PER_MIN lookups that found no key are allowed
 * per minute; past that, keys are refused without a lookup — except the hash this instance last
 * accepted, which is always looked up (revocation still takes effect at once), so the real
 * scheduler keeps working during a flood. The limit only saves load; it never grants access.
 */
const FAILED_LOOKUPS_PER_MIN = 20;
const lookupLimiter = { windowStart: 0, failed: 0, lastGoodHash: null as string | null };

/** Tests only: forget the limiter's state. */
export function resetTickAuthLimiter() {
  lookupLimiter.windowStart = 0;
  lookupLimiter.failed = 0;
  lookupLimiter.lastGoodHash = null;
}

/**
 * Checks the Authorization header of a tick. Throws only when the database cannot be reached
 * for a well-formed scheduler key (the route answers 503 then, not 401).
 */
export async function authorizeTick(db: DB, header: string | null, userAgent: string | null = null, now = new Date()): Promise<TickAuth> {
  const h = (header ?? "").trim();
  if (!h) return { ok: false, reason: "no_header" };
  if (cronSecretMatches(h)) return { ok: true, via: `cron_secret:${callerOf(userAgent)}` };
  const m = BEARER_KEY.exec(h);
  if (!m) return { ok: false, reason: !h.startsWith("Bearer ") ? "malformed" : cronSecret() ? "secret_mismatch" : "no_secret_configured" };
  const hash = sha256Hex(m[1]);
  const nowMs = now.getTime();
  if (nowMs - lookupLimiter.windowStart >= 60_000 || nowMs < lookupLimiter.windowStart) {
    lookupLimiter.windowStart = nowMs;
    lookupLimiter.failed = 0;
  }
  if (hash !== lookupLimiter.lastGoodHash && lookupLimiter.failed >= FAILED_LOOKUPS_PER_MIN) return { ok: false, reason: "rate_limited" };
  const [row] = await db
    .select({ id: s.schedulerKeys.id, label: s.schedulerKeys.label, lastUsedAt: s.schedulerKeys.lastUsedAt })
    .from(s.schedulerKeys)
    .where(and(eq(s.schedulerKeys.keySha256, hash), isNull(s.schedulerKeys.revokedAt)))
    .limit(1);
  if (!row) {
    lookupLimiter.failed++;
    if (hash === lookupLimiter.lastGoodHash) lookupLimiter.lastGoodHash = null;
    return { ok: false, reason: "unknown_key" };
  }
  lookupLimiter.lastGoodHash = hash;
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_EVERY_MS) {
    await db.update(s.schedulerKeys).set({ lastUsedAt: now }).where(eq(s.schedulerKeys.id, row.id));
  }
  return { ok: true, via: `key:${row.label}`.slice(0, 80) };
}

/** Opens the tick's history row. Never fails the tick. */
export async function startTick(db: DB, via: string, daily: boolean): Promise<number | null> {
  try {
    const [r] = await db.insert(s.schedulerTicks).values({ via, daily }).returning({ id: s.schedulerTicks.id });
    return r.id;
  } catch {
    return null;
  }
}

/** Closes the tick's history row. Never fails the tick. */
export async function finishTick(db: DB, id: number | null, r: { jobsRun: number; created: string[]; ms: number; error?: string | null }) {
  if (id == null) return;
  try {
    await db
      .update(s.schedulerTicks)
      .set({ finishedAt: new Date(), jobsRun: r.jobsRun, created: r.created.slice(0, 20), ms: r.ms, error: r.error ? r.error.slice(0, 300) : null })
      .where(eq(s.schedulerTicks.id, id));
  } catch {
    // The history row is diagnostics only.
  }
}

/** Deletes tick rows older than TICK_HISTORY_DAYS (prune job). */
export async function pruneTicks(db: DB, now = new Date()) {
  await db.delete(s.schedulerTicks).where(lt(s.schedulerTicks.startedAt, new Date(now.getTime() - TICK_HISTORY_DAYS * 86400000)));
}

export interface AutomaticSyncStatus {
  /** Latest automatic tick (any caller), or null when none was ever recorded. */
  last: { at: Date; via: string; jobsRun: number; ms: number | null; error: string | null; finished: boolean } | null;
  /** Latest tick with no error. */
  lastOkAt: Date | null;
  /** Ticks in the last hour / day. */
  lastHour: number;
  lastDay: number;
  /** No tick finished without error in the last AUTOMATIC_TICK_OVERDUE_MIN minutes. */
  overdue: boolean;
  /** Active scheduler keys and when each was last used (labels only). */
  keys: { label: string; lastUsedAt: Date | null; createdAt: Date }[];
}

/** For Settings: when the automatic sync last ran, by whom, and whether it is overdue. */
export async function automaticSyncStatus(db: DB, now = new Date()): Promise<AutomaticSyncStatus> {
  const [last] = await db.select().from(s.schedulerTicks).orderBy(desc(s.schedulerTicks.startedAt)).limit(1);
  const [ok] = await db
    .select({ at: s.schedulerTicks.startedAt })
    .from(s.schedulerTicks)
    .where(and(isNull(s.schedulerTicks.error), sql`${s.schedulerTicks.finishedAt} is not null`))
    .orderBy(desc(s.schedulerTicks.startedAt))
    .limit(1);
  const [counts] = await db
    .select({
      hour: sql<number>`count(*) filter (where ${s.schedulerTicks.startedAt} >= ${new Date(now.getTime() - 3600000).toISOString()}::timestamptz)`.mapWith(Number),
      day: sql<number>`count(*) filter (where ${s.schedulerTicks.startedAt} >= ${new Date(now.getTime() - 86400000).toISOString()}::timestamptz)`.mapWith(Number),
    })
    .from(s.schedulerTicks);
  const keys = await db
    .select({ label: s.schedulerKeys.label, lastUsedAt: s.schedulerKeys.lastUsedAt, createdAt: s.schedulerKeys.createdAt })
    .from(s.schedulerKeys)
    .where(isNull(s.schedulerKeys.revokedAt))
    .orderBy(s.schedulerKeys.createdAt);
  const lastOkAt = ok?.at ?? null;
  return {
    last: last ? { at: last.startedAt, via: last.via, jobsRun: last.jobsRun, ms: last.ms, error: last.error, finished: !!last.finishedAt } : null,
    lastOkAt,
    lastHour: counts?.hour ?? 0,
    lastDay: counts?.day ?? 0,
    overdue: !lastOkAt || now.getTime() - lastOkAt.getTime() > AUTOMATIC_TICK_OVERDUE_MIN * 60000,
    keys,
  };
}

/** Plain-language caller of a tick, for Settings. */
export function tickCallerLabel(via: string): string {
  if (via.startsWith("key:")) return `scheduler key “${via.slice(4)}” (Supabase pg_cron)`;
  if (via === "worker") return "background worker";
  const caller = via.replace(/^cron_secret:/, "");
  if (caller === "vercel-cron") return "Vercel daily cron";
  if (caller === "github-actions") return "GitHub Actions";
  return "CRON_SECRET caller";
}
