/**
 * Postgres-backed job queue (no extra infrastructure). Jobs are claimed with
 * FOR UPDATE SKIP LOCKED so several workers can run safely; a partial unique index on
 * dedupe_key stops the scheduler from enqueuing the same slot twice.
 */
import { and, eq, lt, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { OPS_TZ, localDate, weekdayOf, zonedParts } from "@/domain/time";
import { syncAll } from "@/services/sync";
import { generateBrief, sopInsights } from "@/alex/alex";
import { SYSTEM_ACTOR } from "@/services/actor";
import { reconcile } from "@/reconcile/engine";
import { log } from "@/lib/log";
import { refreshOpenClawItems, retryFailedOpenClawNotifies } from "@/services/openclaw";
import { sweepExpiredTrackingLocks } from "@/services/tracking";

export type JobType = "sync_all" | "brief" | "sop_insights" | "reconcile" | "prune";

export const BRIEF_SLOTS = [
  { slot: "09:30", days: ["mon", "tue", "wed", "thu", "fri", "sat"] },
  { slot: "14:30", days: ["mon", "tue", "wed", "thu", "fri"] },
] as const;
export const SOP_SLOT = "18:00";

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
  const date = localDate(now, OPS_TZ);
  const p = zonedParts(now, OPS_TZ);
  const hhmm = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  const day = weekdayOf(date);
  for (const b of BRIEF_SLOTS) {
    if ((b.days as readonly string[]).includes(day) && hhmm >= b.slot && hhmm < addMinutes(b.slot, 60)) {
      if (await enqueue(db, "brief", { slot: b.slot }, { dedupeKey: `brief:${date}:${b.slot}`, maxAttempts: 2 })) created.push(`brief ${b.slot}`);
    }
  }
  if (hhmm >= SOP_SLOT && hhmm < addMinutes(SOP_SLOT, 60) && (await enqueue(db, "sop_insights", {}, { dedupeKey: `sop:${date}` }))) created.push("sop_insights");
  if (hhmm >= "03:00" && hhmm < "04:00" && (await enqueue(db, "prune", {}, { dedupeKey: `prune:${date}` }))) created.push("prune");
  return created;
}

function addMinutes(hhmm: string, n: number) {
  const [h, m] = hhmm.split(":").map(Number);
  const t = h * 60 + m + n;
  return `${String(Math.min(23, Math.floor(t / 60))).padStart(2, "0")}:${String(t >= 24 * 60 ? 59 : t % 60).padStart(2, "0")}`;
}

/** Claim one due job. Stale locks (worker crashed mid-job) are reclaimed after 30 minutes. */
export async function claim(db: DB, workerId: string) {
  const res = await db.execute(sql`
    update jobs set status = 'running', locked_at = now(), locked_by = ${workerId}, attempts = attempts + 1
    where id = (
      select id from jobs
      where (status = 'queued' and run_at <= now())
         or (status = 'running' and locked_at < now() - interval '30 minutes')
      order by run_at asc
      for update skip locked
      limit 1
    )
    returning id, type, payload, attempts, max_attempts`);
  const rows = (Array.isArray(res) ? res : (res as { rows: unknown[] }).rows) as { id: number; type: JobType; payload: Record<string, unknown>; attempts: number; max_attempts: number }[];
  return rows[0] ?? null;
}

export async function runJob(db: DB, job: { type: JobType; payload: Record<string, unknown> }) {
  switch (job.type) {
    case "sync_all": {
      const r = await syncAll(db);
      // "Send to ALEX": close items whose AWB now shows in tracking, expire unanswered ones,
      // and retry notifications that failed for a temporary reason. Never fails the sync.
      let openclaw: { refreshed: number; retried: number } | { error: string };
      try {
        openclaw = { refreshed: await refreshOpenClawItems(db), retried: await retryFailedOpenClawNotifies(db) };
      } catch (e) {
        openclaw = { error: e instanceof Error ? e.message.slice(0, 200) : String(e) };
        log.error("openclaw upkeep failed", openclaw);
      }
      return { connections: Object.fromEntries(Object.entries(r.results).map(([k, v]) => [k, v?.status ?? "error"])), cases: r.summary.casesDetected, openclaw };
    }
    case "reconcile":
      return reconcile(db, { force: true });
    case "brief": {
      const b = await generateBrief(db, SYSTEM_ACTOR, { slot: String(job.payload.slot ?? "adhoc"), store: "all" });
      return { briefId: b.id, mode: b.mode };
    }
    case "sop_insights":
      return { created: (await sopInsights(db)).length };
    case "prune": {
      // Keep the queue table small; audit, evidence and runs are never pruned.
      await db.delete(s.jobs).where(and(eq(s.jobs.status, "done"), lt(s.jobs.finishedAt, new Date(Date.now() - 14 * 86400000))));
      await db.delete(s.sessions).where(lt(s.sessions.expiresAt, new Date()));
      await db.delete(s.apiRateLimits).where(lt(s.apiRateLimits.windowStart, new Date(Date.now() - 86400000)));
      await db.update(s.alexActions).set({ status: "expired" }).where(and(eq(s.alexActions.status, "pending"), lt(s.alexActions.createdAt, new Date(Date.now() - 86400000))));
      return { pruned: true };
    }
    default:
      throw new Error(`Unknown job type ${String(job.type)}`);
  }
}

/** Claim and run one job. Returns false when the queue is empty. */
export async function workOnce(db: DB, workerId: string): Promise<boolean> {
  const job = await claim(db, workerId);
  if (!job) return false;
  const started = Date.now();
  try {
    const result = await runJob(db, job);
    await db.update(s.jobs).set({ status: "done", finishedAt: new Date(), lastError: null }).where(eq(s.jobs.id, job.id));
    log.info("job done", { id: job.id, type: job.type, ms: Date.now() - started, result });
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 500) : String(e);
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
