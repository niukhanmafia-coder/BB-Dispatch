/** Apply database migrations. Safe to run on every deploy (idempotent). */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../src/db/schema";
import { runMigrations } from "../src/db/migrate";
import type { DB } from "../src/db/client";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const client = postgres(url, { max: 1, onnotice: () => {} });
const db = drizzle(client, { schema }) as unknown as DB;
runMigrations(db)
  .then((n) => {
    console.log(JSON.stringify({ level: "info", msg: "migrations applied", count: n }));
    return client.end();
  })
  .catch(async (e) => {
    console.error(JSON.stringify({ level: "error", msg: "migration failed", error: e instanceof Error ? e.message : String(e) }));
    await client.end();
    process.exit(1);
  });
