/**
 * Runs before `next build` on Vercel (npm run vercel-build).
 *  - Applies migrations when a database URL is set (skip with MIGRATE_ON_BUILD=false).
 *    Uses DIRECT_URL / POSTGRES_URL_NON_POOLING when present; the migrator also works
 *    through the transaction pooler (advisory lock is transaction-scoped).
 *  - Loads the synthetic demo once, into an EMPTY database, only when DEMO_MODE=true and
 *    ALLOW_DEMO_IN_PRODUCTION=true. It never wipes or reloads existing data.
 */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import * as schema from "../src/db/schema";
import { connectionOptions, databaseUrl, setDb, type DB } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { loadDemo } from "../src/services/demo";

async function main() {
  const url = databaseUrl("direct");
  if (!url) {
    console.log("vercel-build: no database URL; skipping migrations.");
    return;
  }
  if (process.env.MIGRATE_ON_BUILD === "false") {
    console.log("vercel-build: MIGRATE_ON_BUILD=false; skipping migrations.");
    return;
  }
  const client = postgres(url, { ...connectionOptions(url), max: 1 });
  const db = drizzle(client, { schema }) as unknown as DB;
  setDb(db);
  try {
    const applied = await runMigrations(db);
    console.log(`vercel-build: migrations applied: ${applied}`);
    const demo = process.env.DEMO_MODE === "true" && process.env.ALLOW_DEMO_IN_PRODUCTION === "true";
    if (demo) {
      const [{ n }] = (await db.execute(sql`select count(*)::int as n from orders`)) as unknown as { n: number }[];
      if (n === 0) {
        const password = process.env.DEMO_PASSWORD;
        if (!password || password.length < 12) throw new Error("Set DEMO_PASSWORD (12+ characters) before loading the demo on a public deployment.");
        const r = await loadDemo(db, { password, log: (m) => console.log(`  ${m}`) });
        console.log(`vercel-build: demo loaded (anchor ${r.anchor.toISOString()}).`);
      } else console.log(`vercel-build: database has ${n} orders; demo not reloaded.`);
    }
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(`vercel-build failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
