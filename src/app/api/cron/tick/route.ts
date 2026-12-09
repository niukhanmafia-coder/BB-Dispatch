/**
 * Serverless worker tick (Vercel Cron, Supabase pg_cron or any scheduler).
 *   GET /api/cron/tick            schedule due jobs, then run queued jobs for up to ~45s
 *   GET /api/cron/tick?daily=1    also enqueue today's sync, morning brief, SOP insights and
 *                                 housekeeping (for schedulers that only run once a day)
 * Requires `Authorization: Bearer $CRON_SECRET` (Vercel Cron sends it automatically).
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
  const created = await schedule(db, now, Number(process.env.SYNC_INTERVAL_MINUTES ?? 30));
  if (req.nextUrl.searchParams.get("daily") === "1") {
    const date = localDate(now, OPS_TZ);
    if (await enqueue(db, "sync_all", {}, { dedupeKey: `sync_all:daily:${date}` })) created.push("sync_all");
    if (await enqueue(db, "brief", { slot: "09:30" }, { dedupeKey: `brief:${date}:09:30`, maxAttempts: 2 })) created.push("brief 09:30");
    if (await enqueue(db, "sop_insights", {}, { dedupeKey: `sop:${date}` })) created.push("sop_insights");
    if (await enqueue(db, "prune", {}, { dedupeKey: `prune:${date}` })) created.push("prune");
  }
  let ran = 0;
  const workerId = `cron:${process.env.VERCEL_REGION ?? "local"}:${started}`;
  while (Date.now() - started < 45_000 && ran < 25) {
    if (!(await workOnce(db, workerId))) break;
    ran++;
  }
  log.info("cron tick", { created, ran, ms: Date.now() - started });
  return NextResponse.json({ ok: true, created, ran, ms: Date.now() - started });
}
