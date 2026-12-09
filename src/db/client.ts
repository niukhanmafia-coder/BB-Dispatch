import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import postgres from "postgres";
import * as schema from "./schema";

export type Schema = typeof schema;
export type DB = PgDatabase<PgQueryResultHKT, Schema>;
/** A transaction handle has the same query surface as the DB. */
export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
export type Executor = DB | Tx;

let _db: DB | null = null;
let _override: DB | null = null;

/** Tests inject a PGlite-backed database here. */
export function setDb(db: DB | null) {
  _override = db;
}

export function getDb(): DB {
  if (_override) return _override;
  if (_db) return _db;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Copy .env.example to .env and configure PostgreSQL.");
  const globalForDb = globalThis as unknown as { __bbdSql?: ReturnType<typeof postgres> };
  const client = globalForDb.__bbdSql ?? postgres(url, { max: Number(process.env.DB_POOL_MAX ?? 10), prepare: false });
  if (process.env.NODE_ENV !== "production") globalForDb.__bbdSql = client;
  _db = drizzlePg(client, { schema }) as unknown as DB;
  return _db;
}

export { schema };
