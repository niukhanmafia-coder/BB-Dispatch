/**
 * Runs before `next build` on Vercel (npm run vercel-build).
 *  - Applies migrations when a database URL is set (skip with MIGRATE_ON_BUILD=false).
 *    Uses DIRECT_URL / POSTGRES_URL_NON_POOLING when present; the migrator also works
 *    through the transaction pooler (advisory lock is transaction-scoped).
 *  - Loads the synthetic demo once, into an EMPTY database, only when DEMO_MODE=true and
 *    ALLOW_DEMO_IN_PRODUCTION=true. It never wipes or reloads existing data.
 *  - Live (DEMO_MODE not true): adds the base configuration (stores, lanes, carrier
 *    accounts, live status mappings, source connections; insert-if-missing only) and, when
 *    the database has no Admin / Owner yet, creates the first one from
 *    BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD (12+ characters). Refuses a database
 *    that still holds demo accounts. Never wipes anything.
 */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import * as schema from "../src/db/schema";
import { connectionOptions, databaseUrl, poolerUrl, setDb, type DB } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { loadDemo } from "../src/services/demo";
import { bootstrapConfig } from "../src/services/bootstrap";
import bcrypt from "bcryptjs";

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
  const client = postgres(poolerUrl(url), { ...connectionOptions(poolerUrl(url)), max: 1 });
  const db = drizzle(client, { schema }) as unknown as DB;
  setDb(db);
  try {
    // Server connections left stuck mid-query by the transaction pooler (a query "active" but
    // waiting on its client for 5+ minutes) hold table locks that would block a migration.
    const stuck = (await db
      .execute(sql`
      select count(pg_terminate_backend(pid))::int as n from pg_stat_activity
      where datname = current_database() and usename = current_user and pid <> pg_backend_pid()
        and application_name = 'Supavisor' and state = 'active' and wait_event = 'ClientRead'
        and query_start < now() - interval '5 minutes'`)
      .catch((e) => {
        console.log(`vercel-build: could not check for stuck connections (${reason(e)}).`);
        return [];
      })) as unknown as { n: number }[];
    if (stuck[0]?.n) console.log(`vercel-build: closed ${stuck[0].n} stuck database connection(s).`);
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
    } else if (process.env.DEMO_MODE !== "true") {
      await bootstrapLive(db);
    }
  } finally {
    await client.end();
  }
}

async function bootstrapLive(db: DB) {
  const [{ n: demoUsers }] = (await db.execute(sql`select count(*)::int as n from users where email like '%@demo.local'`)) as unknown as { n: number }[];
  if (demoUsers > 0) {
    throw new Error("DEMO_MODE is off but this database still holds the demo accounts and data. Use a fresh database for live use (or set DEMO_MODE=true again).");
  }
  await bootstrapConfig(db, { mode: "live" });
  const [{ n: admins }] = (await db.execute(sql`select count(*)::int as n from users where role = 'admin'`)) as unknown as { n: number }[];
  if (admins > 0) {
    console.log("vercel-build: live configuration checked; an Admin / Owner exists.");
    return;
  }
  const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const pw = process.env.BOOTSTRAP_ADMIN_PASSWORD?.trim();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !pw || pw.length < 12) {
    throw new Error("Live database has no Admin / Owner yet. Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD (12+ characters) in Vercel, then redeploy.");
  }
  await db.insert(schema.users).values({ email, name: "Admin / Owner", role: "admin", passwordHash: await bcrypt.hash(pw, 11) }).onConflictDoNothing();
  console.log("vercel-build: created the first Admin / Owner. Remove BOOTSTRAP_ADMIN_PASSWORD from Vercel after signing in.");
}

/** The database's own reason (e.g. wrong password, unknown tenant), never the URL or password. */
function reason(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 4 && cur; i++) {
    const x = cur as { message?: string; code?: string; cause?: unknown };
    const msg = (x.message ?? String(cur)).replace(/postgres(ql)?:\/\/[^\s]+/gi, "<database-url>");
    parts.push(x.code ? `${msg} [${x.code}]` : msg);
    cur = x.cause;
  }
  return parts.join(" <- caused by: ");
}

main().catch((e) => {
  console.error(`vercel-build failed: ${reason(e)}`);
  process.exit(1);
});
