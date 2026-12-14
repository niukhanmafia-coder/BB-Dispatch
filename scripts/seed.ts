/**
 * Seed.
 *   npm run db:seed -- --demo [--reset]   synthetic demo dataset (refused in production)
 *   npm run db:seed -- --live             base configuration + first admin for a live install
 *                                          (needs BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD)
 * Default: --demo when DEMO_MODE=true, otherwise --live.
 */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import bcrypt from "bcryptjs";
import { sql } from "drizzle-orm";
import * as schema from "../src/db/schema";
import { setDb, type DB } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { bootstrapConfig, wipeAll } from "../src/services/bootstrap";
import { loadDemo } from "../src/services/demo";

const args = new Set(process.argv.slice(2));
const demoMode = args.has("--demo") || (!args.has("--live") && process.env.DEMO_MODE === "true");
const prod = process.env.NODE_ENV === "production";

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = postgres(url, { max: 4, onnotice: () => {} });
  const db = drizzle(client, { schema }) as unknown as DB;
  setDb(db);
  try {
    await runMigrations(db);
    if (demoMode) {
      if (prod && process.env.ALLOW_DEMO_IN_PRODUCTION !== "true") throw new Error("Refusing to load demo data with NODE_ENV=production");
      const [{ n }] = (await db.execute(sql`select count(*)::int as n from orders`)) as unknown as { n: number }[];
      if (n > 0 && !args.has("--reset")) throw new Error("Database already has data. Use --reset to wipe and reload the demo (demo databases only).");
      if (args.has("--reset")) {
        const live = (await db.execute(sql`select count(*)::int as n from source_connections where mode = 'live' and kind <> 'warehouse'`)) as unknown as { n: number }[];
        if (live[0]?.n > 0) throw new Error("Refusing to wipe: this database has live source connections.");
        await wipeAll(db);
      }
      const password = process.env.DEMO_PASSWORD || "brezza-demo-2026";
      const t0 = Date.now();
      const r = await loadDemo(db, { password, log: (m) => console.log(m) });
      console.log(`\nDemo loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s (anchor ${r.anchor.toISOString()}).`);
      console.log(`Sign in as ops@demo.local (Operations Specialist) · dispatch@demo.local (Logistics) · lead@demo.local (Admin / Owner), or warehouse.me@demo.local, warehouse.ksa@demo.local, cs@demo.local, cs.ksa@demo.local — password from DEMO_PASSWORD (default shown in README).`);
    } else {
      await bootstrapConfig(db, { mode: "live" });
      const email = process.env.BOOTSTRAP_ADMIN_EMAIL;
      const pw = process.env.BOOTSTRAP_ADMIN_PASSWORD;
      const existing = (await db.execute(sql`select count(*)::int as n from users where role = 'admin'`)) as unknown as { n: number }[];
      if (existing[0].n === 0) {
        if (!email || !pw || pw.length < 12) throw new Error("Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD (≥12 chars) to create the first Admin / Owner");
        await db.insert(schema.users).values({ email: email.toLowerCase(), name: "Admin / Owner", role: "admin", passwordHash: await bcrypt.hash(pw, 11) });
        console.log("Created first admin user. Remove BOOTSTRAP_ADMIN_PASSWORD from the environment now.");
      }
      console.log("Live configuration bootstrapped. Configure credentials in the server environment, then run the worker.");
    }
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
