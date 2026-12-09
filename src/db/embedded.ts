/**
 * Embedded demo database (DEMO_EMBEDDED_DB=true, DEMO_MODE=true, no database URL, inside the
 * Next server only): an in-memory PGlite per server instance, migrated and loaded with the
 * SYNTHETIC demo data on first use. Loaded only through a dynamic import from ./client when
 * that rule holds, so normal deployments never load PGlite.
 *
 * getDb() stays synchronous: it returns a drizzle instance whose client waits for the
 * migrations and demo load to finish before running any query. There is therefore no window
 * in which a request can see an empty database or fail with "DATABASE_URL is not set".
 *
 * If initialisation fails (e.g. a file missing from the deployment, a transient cold-start
 * error), the full error is logged once and queries fail with it for RETRY_AFTER_MS; the
 * first query after that starts a fresh attempt, so one failure does not break the instance
 * for its whole lifetime.
 *
 * State lives on globalThis because Next compiles this module into several bundles (server
 * components, actions, route handlers, instrumentation); every copy shares one database.
 *
 * Static imports here must not lead back to ./client (it awaits this module while it is
 * still evaluating); the demo loader is imported lazily inside init().
 */
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "./schema";
import type { DB } from "./client";
import { runMigrations } from "./migrate";

export interface EmbeddedInfo {
  migrations: number;
  ms: number;
}

interface Attempt {
  pg: Promise<PGlite>;
  ready: Promise<EmbeddedInfo>;
  failedAt?: number;
}

/** After a failed start, wait this long before the next query triggers another attempt. */
const RETRY_AFTER_MS = 5_000;

const g = globalThis as unknown as { __bbdEmbeddedDb?: { attempt?: Attempt; db?: DB } };
const shared = (g.__bbdEmbeddedDb ??= {});

async function init(): Promise<{ pg: PGlite; info: EmbeddedInfo }> {
  const t0 = Date.now();
  const pg = await PGlite.create();
  try {
    const raw = drizzle(pg, { schema }) as unknown as DB;
    const migrations = await runMigrations(raw, path.join(process.cwd(), "drizzle"));
    const { loadDemo } = await import("../services/demo");
    // Alex's AI is off in embedded mode (src/alex/config.ts), so this brief is deterministic:
    // a cold start never calls the Anthropic API.
    await loadDemo(raw, { password: process.env.DEMO_PASSWORD || "brezza-demo-2026" });
    const info = { migrations, ms: Date.now() - t0 };
    console.log(`[bbd] embedded demo database ready (in-memory PGlite, ${migrations} migrations, demo loaded in ${info.ms} ms)`);
    return { pg, info };
  } catch (e) {
    await pg.close().catch(() => {});
    throw e;
  }
}

/** The current initialisation attempt; starts one if none exists or the last one failed long enough ago. */
function attempt(): Attempt {
  const cur = shared.attempt;
  if (cur && (cur.failedAt === undefined || Date.now() - cur.failedAt < RETRY_AFTER_MS)) return cur;
  const started = init();
  const next: Attempt = { pg: started.then((r) => r.pg), ready: started.then((r) => r.info) };
  next.pg.catch(() => {}); // surfaced to the queries that await it
  next.ready.catch((e: unknown) => {
    next.failedAt = Date.now();
    // Full error (stack and cause) once per attempt; never contains secrets (no URL in this mode).
    console.error(`[bbd] embedded demo database failed to start; the next query after ${RETRY_AFTER_MS / 1000} s retries.`, e);
  });
  shared.attempt = next;
  return next;
}

/** Forwards drizzle's calls to PGlite once the database is migrated and seeded. */
class GatedClient {
  private async pg() {
    try {
      return await attempt().pg;
    } catch (e) {
      throw new Error(`Embedded demo database is not available: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }
  async query(...args: Parameters<PGlite["query"]>) {
    return (await this.pg()).query(...args);
  }
  async exec(...args: Parameters<PGlite["exec"]>) {
    return (await this.pg()).exec(...args);
  }
  async transaction(...args: Parameters<PGlite["transaction"]>) {
    return (await this.pg()).transaction(...args);
  }
}

/** The embedded database (created, migrated and seeded once per process; queries wait for it). */
export function embeddedDb(): DB {
  if (!shared.db) {
    attempt(); // start loading now
    shared.db = drizzle(new GatedClient() as unknown as PGlite, { schema }) as unknown as DB;
  }
  return shared.db;
}

/** Starts the embedded database if needed and resolves once it is migrated and seeded. */
export function embeddedReady(): Promise<EmbeddedInfo> {
  return attempt().ready;
}
