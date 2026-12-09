/**
 * Runs a sync for one connection (or all), then reconciles. Used by the worker schedule,
 * by "Retry this source" in Sources, and by the seed.
 */
import { eq, inArray } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { carrierSourceFor, shopifySourceFor } from "@/adapters/registry";
import { runCarrierSync, runShopifySync, type SyncOutcome } from "@/sync/engine";
import { reconcile } from "@/reconcile/engine";
import { buildDemo, type DemoData } from "@/fixtures/demo";
import { audit } from "./audit";
import { requireCan, ValidationError, type Actor } from "./actor";

let demoCache: { at: number; data: DemoData } | null = null;
/** The demo dataset is anchored to the seed time stored on the warehouse connection. */
async function demoData(db: DB): Promise<DemoData | null> {
  const [w] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, "warehouse"));
  const anchor = (w?.identity as { demoAnchor?: string } | null)?.demoAnchor;
  if (!anchor) return null;
  const at = new Date(anchor).getTime();
  if (!demoCache || demoCache.at !== at) demoCache = { at, data: buildDemo(new Date(at)) };
  return demoCache.data;
}

export async function syncConnection(db: DB, connectionId: string, opts: { kind?: "incremental" | "backfill" | "retry"; actor?: Actor | null; demo?: DemoData | null; skipReconcile?: boolean } = {}): Promise<SyncOutcome | null> {
  const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, connectionId));
  if (!conn) throw new ValidationError(`Unknown source ${connectionId}`);
  if (conn.kind === "warehouse") return null;
  const demo = opts.demo ?? (conn.mode === "demo" ? await demoData(db) : null);
  const kind = opts.kind ?? "incremental";
  const outcome =
    conn.kind === "shopify"
      ? await runShopifySync(db, shopifySourceFor(conn, demo), { connectionId: conn.id, kind, triggeredBy: opts.actor?.id ?? null })
      : await runCarrierSync(db, carrierSourceFor(conn, demo), { kind, triggeredBy: opts.actor?.id ?? null });
  if (!opts.skipReconcile) await reconcile(db);
  return outcome;
}

/** Admin "Retry this source". */
export async function retrySource(db: DB, actor: Actor, connectionId: string) {
  requireCan(actor, "sync.retry");
  const outcome = await syncConnection(db, connectionId, { kind: "retry", actor });
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "retry_source", entityType: "source_connection", entityId: connectionId, newValue: { status: outcome?.status, error: outcome?.error } });
  return outcome;
}

/** Scheduled run: Shopify first (demand + tracking numbers), then carriers, then one reconcile. */
export async function syncAll(db: DB) {
  const conns = await db.select().from(s.sourceConnections).where(inArray(s.sourceConnections.mode, ["live", "demo"]));
  const order = [...conns.filter((c) => c.kind === "shopify"), ...conns.filter((c) => c.kind === "smsa" || c.kind === "geohaul")];
  const results: Record<string, SyncOutcome | null> = {};
  for (const c of order) {
    try {
      results[c.id] = await syncConnection(db, c.id, { skipReconcile: true });
    } catch (e) {
      results[c.id] = null;
      console.error(JSON.stringify({ level: "error", msg: "sync failed", connection: c.id, error: e instanceof Error ? e.message : String(e) }));
    }
  }
  const summary = await reconcile(db);
  return { results, summary };
}
