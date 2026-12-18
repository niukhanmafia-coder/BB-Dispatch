/**
 * Serverless worker tick. Callers (any mix is safe, see "Overlap" below):
 *   - Supabase pg_cron + pg_net every 5 minutes, with a scheduler key kept in Supabase Vault
 *     (primary; docs/DEPLOY.md §3),
 *   - Vercel Cron once a day (vercel.json, Hobby plan) — a backstop,
 *   - GitHub Actions (.github/workflows/sync.yml) — optional, unreliable timing.
 *   GET /api/cron/tick            schedule due jobs, then run queued jobs within ~50 s
 *   GET /api/cron/tick?daily=1    also enqueue today's sync and housekeeping (for schedulers that only run once a day)
 * One tick never runs past TICK_BUDGET_MS: the sync job gets that deadline (minus time for
 * the reconcile), stops between pages when it is used, and saves its progress — the next
 * tick continues where it stopped.
 * A job only starts when the time left fits its type (src/worker/jobs.ts JOB_MIN_START_MS):
 * e.g. the sync waits for the next tick rather than start in the last seconds.
 * Requires `Authorization: Bearer $CRON_SECRET` (Vercel Cron sends it automatically) or
 * `Authorization: Bearer <scheduler key>` (src/services/scheduler.ts).
 *
 * Overlap: two ticks at once (pg_cron and the Vercel daily cron at 06:00, a manual run) are
 * safe without a tick-wide lock: jobs are claimed with FOR UPDATE SKIP LOCKED, a dedupe index
 * stops the same job being queued twice, and each source has at most one sync run at a time
 * (sync_runs_one_running_uq) — the second caller simply skips a busy source. A tick that the
 * platform kills mid-job is taken back by a later tick after 6 minutes (claim() in jobs.ts).
 *
 * Every authorised tick is recorded in scheduler_ticks (Settings → "Last automatic sync").
 * The JSON reply is printed in the GitHub Actions log of .github/workflows/sync.yml, which
 * is public for a public repository: it must never contain secrets, customer data (PII) or
 * order details — only job names and counts.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getDb, type DB } from "@/db/client";
import { localDate, OPS_TZ } from "@/domain/time";
import { errorText } from "@/lib/errors";
import { log } from "@/lib/log";
import { authorizeTick, finishTick, startTick } from "@/services/scheduler";
import { enqueue, schedule, workOnce } from "@/worker/jobs";

export const dynamic = "force-dynamic";
/**
 * The function may run for 300 s (the most this project's plan allows), but the tick only plans
 * TICK_BUDGET_MS of work. The headroom is for the reconcile after the sync, which rebuilds the
 * state of every parcel and can take 20–30 s on live data: at a 60 s limit the platform killed
 * the tick mid-reconcile, its transaction rolled back, and new scans never reached the board.
 */
export const maxDuration = 300;
/** Work planned for one tick; the rest of maxDuration is headroom (see above). */
const TICK_BUDGET_MS = 50_000;
/** Do not start another job with less than this left. */
const MIN_JOB_START_MS = 5_000;

export async function GET(req: NextRequest) {
  const started = Date.now();
  let db: DB;
  let auth: Awaited<ReturnType<typeof authorizeTick>>;
  try {
    db = getDb();
    auth = await authorizeTick(db, req.headers.get("authorization"), req.headers.get("user-agent"));
  } catch (e) {
    log.error("cron tick: authorisation lookup failed", { error: errorText(e, 200) });
    return NextResponse.json({ error: "unavailable" }, { status: 503 });
  }
  if (!auth.ok) {
    // The reason is a fixed word (never the header): it tells "CRON_SECRET not set" from "wrong value".
    log.warn("cron tick refused", { reason: auth.reason });
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const daily = req.nextUrl.searchParams.get("daily") === "1";
  const tickId = await startTick(db, auth.via, daily);
  const deadline = started + TICK_BUDGET_MS;
  const created: string[] = [];
  let ran = 0;
  try {
    const now = new Date();
    created.push(...(await schedule(db, now, Number(process.env.SYNC_INTERVAL_MINUTES ?? 15) || 15)));
    if (daily) {
      const date = localDate(now, OPS_TZ);
      if (await enqueue(db, "sync_all", {}, { dedupeKey: `sync_all:daily:${date}` })) created.push("sync_all");
      if (await enqueue(db, "prune", {}, { dedupeKey: `prune:${date}` })) created.push("prune");
    }
    const workerId = `cron:${process.env.VERCEL_REGION ?? "local"}:${started}`;
    while (deadline - Date.now() > MIN_JOB_START_MS && ran < 25) {
      if (!(await workOnce(db, workerId, { deadline }))) break;
      ran++;
    }
  } catch (e) {
    const error = errorText(e, 300);
    await finishTick(db, tickId, { jobsRun: ran, created, ms: Date.now() - started, error });
    log.error("cron tick failed", { created, ran, error });
    return NextResponse.json({ ok: false, created, ran, ms: Date.now() - started }, { status: 500 });
  }
  const ms = Date.now() - started;
  await finishTick(db, tickId, { jobsRun: ran, created, ms });
  log.info("cron tick", { via: auth.via.startsWith("key:") ? "scheduler_key" : auth.via, created, ran, ms });
  return NextResponse.json({ ok: true, created, ran, ms });
}
