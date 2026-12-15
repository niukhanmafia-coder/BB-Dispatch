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
  const runtimeUrl = poolerUrl(url);
  const client = globalForDb.__bbdSql ?? postgres(runtimeUrl, connectionOptions(runtimeUrl));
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
 * Supabase's shared pooler (Supavisor) on port 6543 is in transaction mode. There, queries
 * issued concurrently from a page can leave server connections stuck mid-query (seen live:
 * backends "active / ClientRead" for minutes, and the page never loads). The same pooler
 * host serves session mode on port 5432, where each client connection keeps its own server
 * connection, so use that by default. DB_POOLER_MODE=transaction keeps 6543.
 */
export function poolerUrl(url: string): string {
  if ((process.env.DB_POOLER_MODE ?? "session") !== "session") return url;
  try {
    const u = new URL(url);
    if (u.hostname.endsWith(".pooler.supabase.com") && u.port === "6543") {
      u.port = "5432";
      return u.toString();
    }
  } catch {
    /* not a URL: leave it to postgres() to report */
  }
  return url;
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
    // Supabase session mode allows pool_size (15) client connections in all: every function
    // instance holds at most 2, and gives them back after 5 s idle (seen live: 3 per instance
    // held 20 s ran out — "max clients reached in session mode" — when two syncs ran at once).
    max: Number(process.env.DB_POOL_MAX ?? (serverless ? 2 : 10)),
    prepare: false,
    idle_timeout: serverless ? Number(process.env.DB_IDLE_TIMEOUT_S ?? 5) : undefined,
    connect_timeout: 15,
    ssl: local || /sslmode=disable/.test(url) ? undefined : "require",
    onnotice: () => {},
    // DB_DEBUG=true: log each query's start (SQL text only, never parameter values) to find a slow or stuck query,
    // and a few seconds later what the database itself is waiting on.
    ...(process.env.DB_DEBUG === "true"
      ? {
          debug: (conn: number, query: string) => {
            console.log(JSON.stringify({ msg: "db_query", conn, t: Date.now(), q: query.replace(/\s+/g, " ").slice(0, 140) }));
            scheduleDiag(url);
          },
        }
      : {}),
  };
}

export { schema };

let diagAt = 0;
/** DB_DEBUG only: 6 s after activity, log server-side activity and lock waits (no parameter values, no secrets). */
function scheduleDiag(url: string) {
  const now = Date.now();
  if (now - diagAt < 20_000) return;
  diagAt = now;
  setTimeout(() => {
    const probe = postgres(url, { max: 1, prepare: false, connect_timeout: 10, idle_timeout: 2, ssl: "require", onnotice: () => {} });
    const t0 = Date.now();
    console.log(JSON.stringify({ msg: "db_diag_start" }));
    const run = (async () => {
      const [settings] = await probe`select current_setting('statement_timeout') as statement_timeout, current_setting('idle_in_transaction_session_timeout') as idle_tx_timeout, current_user as usr, (select count(*)::int from pg_stat_activity) as backends`;
      const acts = await probe`
        select pid, usename, application_name as app, state, wait_event_type as wtype, wait_event as wevent,
               extract(epoch from now() - xact_start)::int as xact_s, extract(epoch from now() - query_start)::int as query_s,
               pg_blocking_pids(pid) as blocked_by, left(regexp_replace(query, '\\s+', ' ', 'g'), 110) as q
        from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() order by xact_start nulls last limit 25`;
      const waits = await probe`select l.pid, l.locktype, l.mode, c.relname from pg_locks l left join pg_class c on c.oid = l.relation where not l.granted limit 20`;
      console.log(JSON.stringify({ msg: "db_diag", ms: Date.now() - t0, settings, acts, waits }));
    })();
    Promise.race([run, new Promise((_, rej) => setTimeout(() => rej(new Error("diag timed out after 15 s")), 15_000))])
      .catch((e) => console.log(JSON.stringify({ msg: "db_diag_error", ms: Date.now() - t0, err: String((e as Error)?.message ?? e).slice(0, 200) })))
      .finally(() => probe.end({ timeout: 1 }).catch(() => {}));
  }, 6_000);
}
