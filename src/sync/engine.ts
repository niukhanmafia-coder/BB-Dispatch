/**
 * Sync runs: historical backfill + incremental sync with pagination, an overlap on the
 * update cursor, idempotent upserts and bounded retries (in the adapters).
 *
 * Watermark rules:
 *  - Only a fully successful run advances `completedWatermark` (to the newest source
 *    updatedAt seen — not wall-clock now).
 *  - Failed or partial runs keep all prior data, never erase evidence and never mark a
 *    parcel unshipped. They record the error and leave the watermark alone.
 *  - Job state (lastAttemptAt / run status) is tracked separately from the published
 *    dataset's age (lastSuccessAt / sourceDataAt).
 */
import { and, eq, gte, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import type { CarrierSource, ShopifySource } from "@/adapters/types";
import { NotConnectedError } from "@/adapters/types";
import { loadRoutingContext, upsertOrder, upsertShipment } from "./writer";

export interface SyncOutcome {
  runId: string;
  status: s.SyncRunStatus;
  recordsSeen: number;
  recordsUpserted: number;
  recordsRejected: number;
  watermarkAdvanced: boolean;
  error?: string;
  notes: string[];
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function startRun(db: DB, connectionId: string, kind: (typeof s.syncRuns.$inferInsert)["kind"], triggeredBy: string | null, cursorFrom: Date | null) {
  const now = new Date();
  await db.update(s.sourceConnections).set({ lastAttemptAt: now }).where(eq(s.sourceConnections.id, connectionId));
  const [run] = await db.insert(s.syncRuns).values({ connectionId, kind, status: "running", cursorFrom, triggeredBy }).returning({ id: s.syncRuns.id });
  return run.id;
}

export async function runShopifySync(
  db: DB,
  source: ShopifySource,
  opts: { connectionId: string; kind: "backfill" | "incremental" | "retry"; triggeredBy?: string | null; pageSize?: number; overlapMinutes?: number; maxPages?: number },
): Promise<SyncOutcome> {
  const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, opts.connectionId));
  if (!conn) throw new Error(`Unknown connection ${opts.connectionId}`);
  const overlap = (opts.overlapMinutes ?? 15) * 60000;
  const since = opts.kind === "backfill" || !conn.completedWatermark ? null : new Date(conn.completedWatermark.getTime() - overlap);
  const runId = await startRun(db, conn.id, opts.kind, opts.triggeredBy ?? null, since);
  const ctx = await loadRoutingContext(db);
  const notes: string[] = [];
  let pages = 0,
    seen = 0,
    upserted = 0,
    rejected = 0;
  let maxUpdated: Date | null = null;
  let minCreated: Date | null = null;
  let truncated = 0;
  let cursor: string | null = null;
  const maxPages = opts.maxPages ?? 500;

  try {
    const check = await source.checkConnection();
    if (!check.ok) throw new NotConnectedError(check.error ?? "Connection check failed");
    for (;;) {
      const page = await source.fetchOrdersPage({ updatedSince: since, cursor, pageSize: opts.pageSize ?? 10 });
      pages++;
      seen += page.orders.length + page.rejected.length;
      rejected += page.rejected.length;
      for (const r of page.rejected) notes.push(`Rejected order ${r.id}: ${r.reason}`);
      await db.transaction(async (tx) => {
        for (const o of page.orders) {
          if (o.truncated) {
            truncated++;
            notes.push(`Order ${o.orderNumber} has more line items than one page; record incomplete`);
          }
          const r = await upsertOrder(tx, o, ctx, { syncRunId: runId, importedVia: source.mode === "demo" ? "fixture" : "api" });
          if (!r.skipped) upserted++;
          if (!maxUpdated || o.updatedAt > maxUpdated) maxUpdated = o.updatedAt;
          if (!minCreated || o.createdAt < minCreated) minCreated = o.createdAt;
        }
      });
      await db.update(s.syncRuns).set({ pages, recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected }).where(eq(s.syncRuns.id, runId));
      if (!page.hasNextPage || !page.nextCursor) break;
      if (pages >= maxPages) {
        notes.push(`Stopped after ${maxPages} pages; remaining pages will be fetched next run`);
        break;
      }
      cursor = page.nextCursor;
    }
    const complete = rejected === 0 && truncated === 0 && !notes.some((n) => n.startsWith("Stopped after"));
    const status: s.SyncRunStatus = complete ? "succeeded" : "partial";
    const now = new Date();
    const newWatermark: Date | null = complete ? maxOf(conn.completedWatermark, maxUpdated) : conn.completedWatermark;
    await db
      .update(s.syncRuns)
      .set({ status, finishedAt: now, cursorTo: maxUpdated, watermarkAdvanced: complete && !!maxUpdated, notes, retries: (source as { retries?: number }).retries ?? 0 })
      .where(eq(s.syncRuns.id, runId));
    await db
      .update(s.sourceConnections)
      .set({
        ...(complete ? { lastSuccessAt: now, lastError: null } : { lastError: `Partial run: ${notes.slice(0, 3).join("; ")}` }),
        completedWatermark: newWatermark,
        sourceDataAt: maxOf(conn.sourceDataAt, maxUpdated),
        oldestCoveredAt: opts.kind === "backfill" && complete ? minOf(conn.oldestCoveredAt, minCreated) : conn.oldestCoveredAt,
        status: complete ? (conn.status === "error" || conn.status === "stale" ? "connected" : conn.status === "not_connected" ? "connected" : conn.status) : "coverage_incomplete",
      })
      .where(eq(s.sourceConnections.id, conn.id));
    return { runId, status, recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, watermarkAdvanced: complete && !!maxUpdated, notes };
  } catch (e) {
    const msg = errMsg(e);
    const notConnected = e instanceof NotConnectedError;
    await db.update(s.syncRuns).set({ status: "failed", finishedAt: new Date(), error: msg, notes, pages, recordsSeen: seen, recordsUpserted: upserted }).where(eq(s.syncRuns.id, runId));
    await db.update(s.sourceConnections).set({ lastError: msg, status: notConnected && !conn.lastSuccessAt ? "not_connected" : "error" }).where(eq(s.sourceConnections.id, conn.id));
    return { runId, status: "failed", recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, watermarkAdvanced: false, error: msg, notes };
  }
}

const TERMINAL: s.CanonicalStatus[] = ["delivered"];

/**
 * Carrier sync. SMSA has no known account-level list endpoint, so AWBs are discovered from
 * parcels we already know about (Shopify tracking numbers, manifests, ledger) that are not
 * yet delivered, plus any delivered within the recheck window. A failed track call keeps
 * every existing event and state.
 */
export async function runCarrierSync(
  db: DB,
  source: CarrierSource,
  opts: { kind: "incremental" | "retry" | "backfill" | "track"; triggeredBy?: string | null; recheckDays?: number },
): Promise<SyncOutcome> {
  const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, source.connectionId));
  if (!conn) throw new Error(`Unknown connection ${source.connectionId}`);
  const runId = await startRun(db, conn.id, opts.kind, opts.triggeredBy ?? null, conn.completedWatermark);
  const notes: string[] = [];
  let seen = 0,
    upserted = 0,
    rejected = 0;
  try {
    const check = await source.checkConnection();
    if (!check.ok) throw new NotConnectedError(check.error ?? "Connection check failed");
    const mappings = await db.select().from(s.statusMappings).where(eq(s.statusMappings.carrier, source.carrier));
    const recheckSince = new Date(Date.now() - (opts.recheckDays ?? 14) * 86400000);
    const known = await db
      .select({ awb: s.parcels.awb })
      .from(s.parcels)
      .where(
        and(
          eq(s.parcels.carrierAccountId, source.carrierAccountId),
          eq(s.parcels.pieceId, ""),
          or(notInArray(s.parcels.physicalState, TERMINAL), isNull(s.parcels.deliveredAt), gte(s.parcels.deliveredAt, recheckSince)),
        ),
      );
    let shipments = [] as Awaited<ReturnType<CarrierSource["trackAwbs"]>>["shipments"];
    if (source.capabilities.listByDate && source.listShipments) {
      const since = conn.completedWatermark ? new Date(conn.completedWatermark.getTime() - 3600000) : new Date(Date.now() - 180 * 86400000);
      let cursor: string | null = null;
      do {
        const page = await source.listShipments({ since, cursor });
        shipments.push(...page.shipments);
        cursor = page.nextCursor;
      } while (cursor);
    }
    const awbs = [...new Set(known.map((k) => k.awb))].filter((a) => !shipments.some((x) => x.awb === a));
    if (awbs.length && source.capabilities.trackByAwb) {
      const tr = await source.trackAwbs(awbs);
      shipments = shipments.concat(tr.shipments);
      for (const nf of tr.notFound) notes.push(`AWB ${nf} not returned by carrier (no change made)`);
      for (const er of tr.errors) {
        rejected++;
        notes.push(`AWB ${er.awb}: ${er.error}`);
      }
    }
    seen = shipments.length;
    let latestEvent: Date | null = null;
    await db.transaction(async (tx) => {
      for (const sh of shipments) {
        const r = await upsertShipment(tx, sh, { carrierAccountId: source.carrierAccountId, carrier: source.carrier, syncRunId: runId, source: source.mode === "demo" ? "fixture" : "api" }, mappings);
        if (r.newEvents) upserted++;
        for (const e of sh.events) if (!latestEvent || e.occurredAt > latestEvent) latestEvent = e.occurredAt;
      }
    });
    const complete = rejected === 0;
    const now = new Date();
    await db.update(s.syncRuns).set({ status: complete ? "succeeded" : "partial", finishedAt: now, recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, notes, watermarkAdvanced: complete }).where(eq(s.syncRuns.id, runId));
    await db
      .update(s.sourceConnections)
      .set({
        ...(complete ? { lastSuccessAt: now, lastError: null, completedWatermark: now } : { lastError: `Partial: ${rejected} AWB(s) failed` }),
        sourceDataAt: maxOf(conn.sourceDataAt, latestEvent),
        status: check.status === "connected" ? "connected" : "coverage_incomplete",
      })
      .where(eq(s.sourceConnections.id, conn.id));
    return { runId, status: complete ? "succeeded" : "partial", recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, watermarkAdvanced: complete, notes };
  } catch (e) {
    const msg = errMsg(e);
    await db.update(s.syncRuns).set({ status: "failed", finishedAt: new Date(), error: msg, notes }).where(eq(s.syncRuns.id, runId));
    await db
      .update(s.sourceConnections)
      .set({ lastError: msg, status: e instanceof NotConnectedError && !conn.lastSuccessAt ? "not_connected" : "error" })
      .where(eq(s.sourceConnections.id, conn.id));
    return { runId, status: "failed", recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, watermarkAdvanced: false, error: msg, notes };
  }
}

function maxOf(a: Date | null, b: Date | null) {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}
function minOf(a: Date | null, b: Date | null) {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}

/** Freshness view for a connection: separates job state from dataset age. */
export function freshness(conn: typeof s.sourceConnections.$inferSelect, now = new Date()) {
  const ageMin = conn.lastSuccessAt ? (now.getTime() - conn.lastSuccessAt.getTime()) / 60000 : null;
  const stale = ageMin == null || ageMin > conn.staleAfterMinutes;
  const latestAttemptFailed = !!conn.lastAttemptAt && (!conn.lastSuccessAt || conn.lastAttemptAt > conn.lastSuccessAt) && !!conn.lastError;
  let label: "Live" | "Stale" | "Not connected" | "Coverage incomplete" | "Error" | "Demo";
  if (conn.status === "not_connected") label = "Not connected";
  else if (stale) label = "Stale";
  else if (latestAttemptFailed) label = "Error";
  else if (conn.mode === "demo") label = "Demo";
  else if (conn.status === "coverage_incomplete") label = "Coverage incomplete";
  else label = "Live";
  return { ageMinutes: ageMin, stale, latestAttemptFailed, label };
}

export { inArray, sql };
