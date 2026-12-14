/**
 * Serverless worker tick (GitHub Actions every 15 min, Vercel Cron, Supabase pg_cron or any
 * scheduler).
 *   GET /api/cron/tick            schedule due jobs, then run queued jobs within ~50 s
 *   GET /api/cron/tick?daily=1    also enqueue today's sync, morning brief, SOP insights and
 *                                 housekeeping (for schedulers that only run once a day)
 * One tick never runs past TICK_BUDGET_MS: the sync job gets that deadline (minus time for
 * the reconcile), stops between pages when it is used, and saves its progress — the next
 * tick continues where it stopped.
 * A job only starts when the time left fits its type (src/worker/jobs.ts JOB_MIN_START_MS):
 * e.g. the AI brief waits for the next tick rather than start in the last seconds.
 * Requires `Authorization: Bearer $CRON_SECRET` (Vercel Cron sends it automatically).
 *
 * The JSON reply is printed in the GitHub Actions log of .github/workflows/sync.yml, which
 * is public for a public repository: it must never contain secrets, customer data (PII) or
 * order details — only job names and counts.
 * Jobs are the same as the long-running worker's; claims are row-locked, so a tick and a
 * worker can safely overlap.
 */
import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/db/client";
import { localDate, OPS_TZ } from "@/domain/time";
import { log } from "@/lib/log";
import { enqueue, schedule, workOnce } from "@/worker/jobs";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
/** Total work time of one tick, under the 60 s function limit. */
const TICK_BUDGET_MS = 50_000;
/** Do not start another job with less than this left. */
const MIN_JOB_START_MS = 5_000;

function authorized(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 16) return false;
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const db = getDb();
  const now = new Date();
  const started = Date.now();
  const deadline = started + TICK_BUDGET_MS;
  const created = await schedule(db, now, Number(process.env.SYNC_INTERVAL_MINUTES ?? 15));
  if (req.nextUrl.searchParams.get("daily") === "1") {
    const date = localDate(now, OPS_TZ);
    if (await enqueue(db, "sync_all", {}, { dedupeKey: `sync_all:daily:${date}` })) created.push("sync_all");
    if (await enqueue(db, "brief", { slot: "09:30" }, { dedupeKey: `brief:${date}:09:30`, maxAttempts: 2 })) created.push("brief 09:30");
    if (await enqueue(db, "sop_insights", {}, { dedupeKey: `sop:${date}` })) created.push("sop_insights");
    if (await enqueue(db, "prune", {}, { dedupeKey: `prune:${date}` })) created.push("prune");
  }
  let ran = 0;
  const workerId = `cron:${process.env.VERCEL_REGION ?? "local"}:${started}`;
  while (deadline - Date.now() > MIN_JOB_START_MS && ran < 25) {
    if (!(await workOnce(db, workerId, { deadline }))) break;
    ran++;
  }
  log.info("cron tick", { created, ran, ms: Date.now() - started });
  return NextResponse.json({ ok: true, created, ran, ms: Date.now() - started });
}
