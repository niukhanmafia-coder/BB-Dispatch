/**
 * Background worker: scheduled source sync, morning/afternoon briefs, SOP insights and
 * housekeeping. Run as a separate process (`npm run worker`). Safe to run more than one.
 */
import { hostname } from "node:os";
import { env } from "@/lib/env";
import { getDb } from "@/db/client";
import { log } from "@/lib/log";
import { schedule, workOnce } from "./jobs";
import { finishTick, startTick } from "@/services/scheduler";

const workerId = `${hostname()}:${process.pid}`;
let stopping = false;

async function main() {
  const e = env();
  const db = getDb();
  log.info("worker started", { workerId, syncIntervalMinutes: e.SYNC_INTERVAL_MINUTES, demo: e.DEMO_MODE });
  let lastTick = 0;
  while (!stopping) {
    try {
      if (Date.now() - lastTick >= 60_000) {
        lastTick = Date.now();
        const created = await schedule(db, new Date(), e.SYNC_INTERVAL_MINUTES);
        if (created.length) log.info("scheduled", { created });
        // Settings → "Last automatic sync" counts the worker's scheduling rounds too.
        await finishTick(db, await startTick(db, "worker", false), { jobsRun: 0, created, ms: 0 });
      }
      let worked = 0;
      while (!stopping && worked < 10 && (await workOnce(db, workerId))) worked++;
    } catch (err) {
      log.error("worker loop error", { error: err instanceof Error ? err.message : String(err) });
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  log.info("worker stopped", { workerId });
  process.exit(0);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    log.info("shutdown requested; finishing current job", { sig });
    stopping = true;
    setTimeout(() => process.exit(1), 120_000).unref();
  });
}

main().catch((err) => {
  log.error("worker crashed", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
