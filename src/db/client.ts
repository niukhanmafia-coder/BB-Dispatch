import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import postgres from "postgres";
import * as schema from "./schema";
import { isEmbeddedDemoDb } from "../lib/demo";

export type Schema = typeof schema;
export type DB = PgDatabase<PgQueryResultHKT, Schema>;
/** A transaction handle has the same query surface as the DB. */
export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
export type Executor = DB | Tx;

/**
 * Embedded demo database (see ./embedded): loaded only when DEMO_EMBEDDED_DB=true,
 * DEMO_MODE=true and no database URL is set, so normal deployments never load PGlite.
 */
const embedded = isEmbeddedDemoDb() ? await import("./embedded") : null;

let _db: DB | null = null;
let _override: DB | null = null;

/** Tests inject a PGlite-backed database here. */
export function setDb(db: DB | null) {
  _override = db;
}

export function getDb(): DB {
  if (_override) return _override;
  if (_db) return _db;
  // Queries on the embedded database wait until it is migrated and seeded.
  if (embedded) return (_db = embedded.embeddedDb());
  const url = databaseUrl();
  if (!url) throw new Error("DATABASE_URL is not set. Copy .env.example to .env and configure PostgreSQL.");
  const globalForDb = globalThis as unknown as { __bbdSql?: ReturnType<typeof postgres> };
  const client = globalForDb.__bbdSql ?? postgres(url, connectionOptions(url));
  if (process.env.NODE_ENV !== "production") globalForDb.__bbdSql = client;
  _db = drizzlePg(client, { schema }) as unknown as DB;
  return _db;
}

/**
 * Resolves once the database is usable. A no-op for PostgreSQL; with the embedded demo
 * database it starts it (once per process) and waits for migrations and the demo load.
 */
export async function ensureDb(): Promise<void> {
  if (!_override && embedded) await embedded.embeddedReady();
}

/** DATABASE_URL, or the pooled POSTGRES_URL that Vercel's Supabase integration sets. */
export function databaseUrl(kind: "pooled" | "direct" = "pooled") {
  if (kind === "direct") return process.env.DIRECT_URL || process.env.POSTGRES_URL_NON_POOLING || process.env.DATABASE_URL || process.env.POSTGRES_URL;
  return process.env.DATABASE_URL || process.env.POSTGRES_URL;
}

/**
 * Serverless-friendly settings: a small pool per function instance (the Supabase pooler
 * multiplexes), no prepared statements (transaction pooling), TLS for non-local hosts.
 */
export function connectionOptions(url: string): postgres.Options<Record<string, never>> {
  let local = false;
  try {
    local = ["localhost", "127.0.0.1", "::1", "postgres", "db"].includes(new URL(url).hostname);
  } catch {
    local = false;
  }
  const serverless = !!process.env.VERCEL;
  return {
    max: Number(process.env.DB_POOL_MAX ?? (serverless ? 3 : 10)),
    prepare: false,
    idle_timeout: serverless ? 20 : undefined,
    connect_timeout: 15,
    ssl: local || /sslmode=disable/.test(url) ? undefined : "require",
    onnotice: () => {},
    // DB_DEBUG=true: log each query's start (SQL text only, never parameter values) to find a slow or stuck query.
    ...(process.env.DB_DEBUG === "true"
      ? { debug: (conn: number, query: string) => console.log(JSON.stringify({ msg: "db_query", conn, t: Date.now(), q: query.replace(/\s+/g, " ").slice(0, 140) })) }
      : {}),
  };
}

export { schema };
