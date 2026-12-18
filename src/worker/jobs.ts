/**
 * Postgres-backed job queue (no extra infrastructure). Jobs are claimed with
 * FOR UPDATE SKIP LOCKED so several workers can run safely; a partial unique index on
 * dedupe_key stops the scheduler from enqueuing the same slot twice.
 */
import { errorText } from "@/lib/errors";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { OPS_TZ, localDate, zonedParts } from "@/domain/time";
import { syncAll, syncPassInProgress } from "@/services/sync";
import { reconcile } from "@/reconcile/engine";
import { log } from "@/lib/log";
import { refreshOpenClawItems, retryFailedOpenClawNotifies } from "@/services/openclaw";
import { purgeExpiredDocuments, purgeTaskRecipients, retryFailedTaskNotifies } from "@/services/ops-tasks";
import { retryFailedChatNotifies } from "@/services/openclaw-chat";
import { sweepExpiredTrackingLocks } from "@/services/tracking";
import { pruneTicks } from "@/services/scheduler";

export type JobType = "sync_all" | "reconcile" | "prune";

/**
 * Job types of the removed in-app assistant. Rows already queued in a database are claimed
 * and closed as "done" without doing anything; nothing enqueues them any more.
 */
export const RETIRED_JOB_TYPES = ["brief", "sop_insights"] as const;
type RetiredJobType = (typeof RETIRED_JOB_TYPES)[number];
const isRetired = (t: string): t is RetiredJobType => (RETIRED_JOB_TYPES as readonly string[]).includes(t);

export async function enqueue(db: DB, type: JobType, payload: Record<string, unknown> = {}, opts: { dedupeKey?: string; runAt?: Date; maxAttempts?: number } = {}) {
  const rows = await db
    .insert(s.jobs)
    .values({ type, payload, dedupeKey: opts.dedupeKey ?? null, runAt: opts.runAt ?? new Date(), maxAttempts: opts.maxAttempts ?? 3 })
    .onConflictDoNothing()
    .returning({ id: s.jobs.id });
  return rows[0]?.id ?? null;
}

/** Decide which periodic jobs are due at `now` (GST wall clock) and enqueue them once. */
export async function schedule(db: DB, now: Date, intervalMinutes: number) {
  const created: string[] = [];
  // Shopify tracking pushes whose 120 s lock expired (the process died mid-push) become
  // "needs check". Never calls Shopify; never fails the tick.
  try {
    const n = await sweepExpiredTrackingLocks(db, now);
    if (n) created.push(`tracking_locks_expired:${n}`);
  } catch (e) {
    log.error("tracking lock sweep failed", { error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
  }
  const bucket = Math.floor(now.getTime() / (intervalMinutes * 60000));
  if (await enqueue(db, "sync_all", {}, { dedupeKey: `sync_all:${bucket}` })) created.push("sync_all");
  // A Shopify import or a carrier tracking round is part-way through: keep it moving on every
  // tick, not only once per interval (at most one sync job queued or running at a time).
  else if ((await syncPassInProgress(db)) && !(await pendingJob(db, "sync_all"))) {
    if (await enqueue(db, "sync_all", { continuation: true }, { dedupeKey: `sync_all:continue:${Math.floor(now.getTime() / 60000)}` })) created.push("sync_all (continue)");
  }
  const date = localDate(now, OPS_TZ);
  const p = zonedParts(now, OPS_TZ);
  const hhmm = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  if (hhmm >= "03:00" && hhmm < "04:00" && (await enqueue(db, "prune", {}, { dedupeKey: `prune:${date}` }))) created.push("prune");
  return created;
}

async function pendingJob(db: DB, type: JobType) {
  const rows = await db
    .select({ id: s.jobs.id })
    .from(s.jobs)
    .where(and(eq(s.jobs.type, type), inArray(s.jobs.status, ["queued", "running"])))
    .limit(1);
  return rows.length > 0;
}

/**
 * A job left "running" by a serverless tick (locked_by 'cron:…') is taken back after this:
 * a tick function is killed by the platform after 300 s (maxDuration in the tick route), so
 * after 6 minutes its job can no longer be running. Without this, a killed tick's sync job blocked the schedule (dedupe index,
 * pendingJob) for 30 minutes.
 */
export const CRON_LOCK_STALE_MINUTES = 6; // keep in step with the SQL in claim()

/**
 * Claim one due job (optionally only of the given types). Stale locks are reclaimed: after
 * CRON_LOCK_STALE_MINUTES for a serverless tick, after 30 minutes for the long-running worker
 * (worker crashed mid-job).
 */
export async function claim(db: DB, workerId: string, opts: { types?: readonly (JobType | RetiredJobType)[] } = {}) {
  if (opts.types && !opts.types.length) return null;
  // A stale job that already used all its attempts was killed every time (a job that fails
  // normally is marked failed by workOnce): it fails now instead of taking the head of every
  // tick for ever and holding the queue behind it.
  await db.execute(sql`
    update jobs set status = 'failed', finished_at = now(), locked_at = null, locked_by = null,
      last_error = 'Stopped before it finished on every attempt (time limit of the scheduled run, or the worker stopped)'
    where status = 'running' and attempts >= max_attempts
      and (locked_at < now() - interval '30 minutes'
        or (locked_by like 'cron:%' and locked_at < now() - interval '6 minutes'))`);
  const typeFilter = opts.types ? sql`and type in (${sql.join(opts.types.map((t) => sql`${t}`), sql`, `)})` : sql``;
  const res = await db.execute(sql`
    update jobs set status = 'running', locked_at = now(), locked_by = ${workerId}, attempts = attempts + 1
    where id = (
      select id from jobs
      where ((status = 'queued' and run_at <= now())
         or (status = 'running' and attempts < max_attempts and locked_at < now() - interval '30 minutes')
         or (status = 'running' and attempts < max_attempts and locked_by like 'cron:%' and locked_at < now() - interval '6 minutes'))
        ${typeFilter}
      order by run_at asc
      for update skip locked
      limit 1
    )
    returning id, type, payload, attempts, max_attempts`);
  const rows = (Array.isArray(res) ? res : (res as { rows: unknown[] }).rows) as { id: number; type: JobType | RetiredJobType; payload: Record<string, unknown>; attempts: number; max_attempts: number }[];
  return rows[0] ?? null;
}

/** Time kept back from a tick's sync for the reconcile and Send-to-ALEX upkeep that follow it. */
export const RECONCILE_RESERVE_MS = 10_000;

export interface JobRunOptions {
  /** Epoch ms by which the job must finish (serverless tick). None: the worker's defaults. */
  deadline?: number;
}

/**
 * Least time left in a serverless tick to start a job of each type. Every type honours the
 * deadline or is short, but none should start when it cannot finish: with less time left
 * than this, the job stays queued for the next tick (which claims it first — oldest run_at).
 *  - sync_all: deadline-aware, plus RECONCILE_RESERVE_MS for the reconcile and upkeep.
 */
export const JOB_MIN_START_MS: Record<JobType, number> = {
  sync_all: RECONCILE_RESERVE_MS + 5_000,
  reconcile: 15_000,
  prune: 10_000,
};

/** Job types that can still start with `leftMs` of the tick's budget left. */
export function jobTypesFor(leftMs: number): JobType[] {
  return (Object.keys(JOB_MIN_START_MS) as JobType[]).filter((t) => JOB_MIN_START_MS[t] <= leftMs);
}

export async function runJob(db: DB, job: { type: JobType | RetiredJobType; payload: Record<string, unknown> }, opts: JobRunOptions = {}) {
  if (isRetired(job.type)) return { skipped: "retired job type" };
  switch (job.type) {
    case "sync_all": {
      // A new carrier round at most once per sync interval (at least 15 min); unfinished rounds continue every tick.
      const minRoundGapMinutes = Math.max(15, Number(process.env.SYNC_INTERVAL_MINUTES ?? 15) || 15);
      const r = await syncAll(db, { ...(opts.deadline != null ? { deadline: opts.deadline - RECONCILE_RESERVE_MS } : {}), minRoundGapMinutes });
      // "Send to ALEX": close items whose AWB now shows in tracking, expire unanswered ones,
      // and retry notifications that failed for a temporary reason. Never fails the sync.
      let openclaw: { refreshed: number; retried: number } | { error: string };
      try {
        openclaw = { refreshed: await refreshOpenClawItems(db), retried: await retryFailedOpenClawNotifies(db) };
      } catch (e) {
        openclaw = { error: e instanceof Error ? e.message.slice(0, 200) : String(e) };
        log.error("openclaw upkeep failed", openclaw);
      }
      // Task cards and chat messages to ALEX: retry deliveries that failed for a temporary reason.
      let openclawTasks: { tasks: number; chat: number } | { error: string };
      try {
        openclawTasks = { tasks: await retryFailedTaskNotifies(db), chat: await retryFailedChatNotifies(db) };
      } catch (e) {
        openclawTasks = { error: errorText(e, 200) };
        log.error("openclaw task/chat retry failed", openclawTasks);
      }
      return {
        openclawTasks,
        connections: Object.fromEntries(Object.entries(r.results).map(([k, v]) => [k, r.skipped.includes(k) ? "skipped" : v?.inProgress && v.status !== "failed" ? "continuing" : (v?.status ?? "error")])),
        notes: r.notes,
        cases: r.summary?.casesDetected ?? 0,
        openclaw,
      };
    }
    case "reconcile":
      return reconcile(db, { force: true });
    case "prune": {
      // Keep the queue table small; audit, evidence and runs are never pruned.
      await db.delete(s.jobs).where(and(eq(s.jobs.status, "done"), lt(s.jobs.finishedAt, new Date(Date.now() - 14 * 86400000))));
      await db.delete(s.sessions).where(lt(s.sessions.expiresAt, new Date()));
      await db.delete(s.apiRateLimits).where(lt(s.apiRateLimits.windowStart, new Date(Date.now() - 86400000)));
      await pruneTicks(db);
      // Privacy: task recipients, and the files ALEX uploaded (labels carry them), are wiped
      // 30 days after the task or hand-off item closes.
      const taskRecipientsPurged = await purgeTaskRecipients(db);
      const documentsPurged = await purgeExpiredDocuments(db);
      return { pruned: true, taskRecipientsPurged, documentsPurged };
    }
    default:
      throw new Error(`Unknown job type ${String(job.type)}`);
  }
}

/** Claim and run one job. Returns false when the queue is empty. */
export async function workOnce(db: DB, workerId: string, opts: JobRunOptions = {}): Promise<boolean> {
  // In a serverless tick, only start jobs that can finish in the time left.
  // Retired job types finish at once, so they can always be claimed (and closed).
  const job = await claim(db, workerId, opts.deadline != null ? { types: [...jobTypesFor(opts.deadline - Date.now()), ...RETIRED_JOB_TYPES] } : {});
  if (!job) return false;
  const started = Date.now();
  try {
    const result = await runJob(db, job, opts);
    await db.update(s.jobs).set({ status: "done", finishedAt: new Date(), lastError: null }).where(eq(s.jobs.id, job.id));
    log.info("job done", { id: job.id, type: job.type, ms: Date.now() - started, result });
  } catch (e) {
    const msg = errorText(e, 500);
    const retry = job.attempts < job.max_attempts;
    // Bounded exponential backoff: 1, 4, 9 … minutes.
    await db
      .update(s.jobs)
      .set(retry ? { status: "queued", lastError: msg, lockedAt: null, lockedBy: null, runAt: new Date(Date.now() + job.attempts * job.attempts * 60000) } : { status: "failed", lastError: msg, finishedAt: new Date() })
      .where(eq(s.jobs.id, job.id));
    log.error("job failed", { id: job.id, type: job.type, attempt: job.attempts, willRetry: retry, error: msg });
  }
  return true;
}
