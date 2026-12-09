import { readMigrationFiles } from "drizzle-orm/migrator";
import { sql } from "drizzle-orm";
import type { DB } from "./client";

/**
 * Applies the SQL migrations in /drizzle in order, tracking them in __bbd_migrations.
 * Works for both postgres-js and PGlite connections (used by tests).
 */
export async function runMigrations(db: DB, migrationsFolder = "drizzle") {
  const migrations = readMigrationFiles({ migrationsFolder });
  await db.execute(sql`create table if not exists __bbd_migrations (hash text primary key, created_at bigint not null, applied_at timestamptz not null default now())`);
  const applied = await db.execute<{ hash: string }>(sql`select hash from __bbd_migrations`);
  const rows = (Array.isArray(applied) ? applied : (applied as unknown as { rows: { hash: string }[] }).rows) as { hash: string }[];
  const done = new Set(rows.map((r) => r.hash));
  let count = 0;
  for (const m of migrations) {
    if (done.has(m.hash)) continue;
    await db.transaction(async (tx) => {
      for (const stmt of m.sql) {
        if (stmt.trim()) await tx.execute(sql.raw(stmt));
      }
      await tx.execute(sql`insert into __bbd_migrations (hash, created_at) values (${m.hash}, ${m.folderMillis})`);
    });
    count++;
  }
  return count;
}
