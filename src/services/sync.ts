/**
 * Runs a sync for one connection (or all), then reconciles. Used by the worker schedule,
 * the cron tick, "Sync now" in Sources, and the seed. Every run is time-budgeted and
 * resumable (src/sync/engine.ts), so it fits a 60 s serverless function.
 */
import { errorText } from "@/lib/errors";
import { and, eq, inArray, isNotNull, notInArray, or } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { carrierSourceFor, resolveShopifySource } from "@/adapters/registry";
import { CARRIER_ROUND, passStepLabel, runCarrierSync, runShopifySync, type BudgetOptions, type SyncOutcome } from "@/sync/engine";
import { syncTimeBudgetMs } from "@/lib/env";
import { log } from "@/lib/log";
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

export interface SyncCallOptions extends BudgetOptions {
  kind?: "incremental" | "backfill" | "retry";
  actor?: Actor | null;
  demo?: DemoData | null;
  skipReconcile?: boolean;
  /** Scheduled runs: least minutes between the starts of two carrier rounds (see runCarrierSync). */
  minRoundGapMinutes?: number;
}

export async function syncConnection(db: DB, connectionId: string, opts: SyncCallOptions = {}): Promise<SyncOutcome | null> {
  const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, connectionId));
  if (!conn) throw new ValidationError(`Unknown source ${connectionId}`);
  if (conn.kind === "warehouse") return null;
  const demo = opts.demo ?? (conn.mode === "demo" ? await demoData(db) : null);
  const kind = opts.kind ?? "incremental";
  const budget = { deadline: opts.deadline, budgetMs: opts.budgetMs, clock: opts.clock };
  const outcome =
    conn.kind === "shopify"
      ? await runShopifySync(db, await resolveShopifySource(db, conn, demo), { connectionId: conn.id, kind, triggeredBy: opts.actor?.id ?? null, ...budget })
      : await runCarrierSync(db, carrierSourceFor(conn, demo), { kind, triggeredBy: opts.actor?.id ?? null, minRoundGapMinutes: opts.minRoundGapMinutes, ...budget });
  if (!opts.skipReconcile) await reconcile(db);
  return outcome;
}

/**
 * Time a "Sync now" click may spend syncing. The Settings page function may run 300 s
 * (maxDuration); the rest is left for the reconcile (20–30 s on live data) and the audit row.
 */
export const INTERACTIVE_SYNC_MAX_MS = 35_000;

/** Label of a source's button while its sync is unfinished (Shopify imports continue; carriers sync again). */
export async function continueLabel(db: DB, connectionId: string): Promise<"Sync now" | "Continue sync"> {
  const [c] = await db.select({ kind: s.sourceConnections.kind }).from(s.sourceConnections).where(eq(s.sourceConnections.id, connectionId));
  return c?.kind === "shopify" ? "Continue sync" : "Sync now";
}

/** Settings "Sync now" / "Continue sync". Returns within the page's time limit. */
export async function retrySource(db: DB, actor: Actor, connectionId: string) {
  requireCan(actor, "sync.retry");
  const outcome = await syncConnection(db, connectionId, { kind: "retry", actor, budgetMs: Math.min(syncTimeBudgetMs(), INTERACTIVE_SYNC_MAX_MS) });
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "retry_source", entityType: "source_connection", entityId: connectionId, newValue: { status: outcome?.status, error: outcome?.error, inProgress: outcome?.inProgress ?? false } });
  return outcome;
}

/**
 * Plain-language result of a sync for the person who pressed the button. `button` is the
 * label the source's button shows ("Continue sync" for a Shopify import part-way through,
 * otherwise "Sync now"); without it the wording names no button.
 */
export function describeOutcome(o: SyncOutcome | null, button?: "Sync now" | "Continue sync"): string {
  if (!o) return "Nothing to sync for this source";
  if (o.skipped) return o.notes[0] ?? "Another sync of this source is still running";
  if (o.status === "failed") return `Sync failed: ${o.error ?? "unknown error"}.${o.passRecords ? ` ${o.passRecords} orders imported so far are kept; the next sync continues.` : ""}`;
  if (o.inProgress) {
    const progress = o.notes.find((n) => / — continuing on the next sync$/.test(n));
    const press = button ? `Press “${button}” to carry on now, or leave it to the automatic sync.` : "It carries on with the automatic sync.";
    return `${progress ?? "Part done — continuing on the next sync"}. ${press}`;
  }
  if (o.needsReread) return `Up to date: ${o.passRecords ?? o.recordsSeen} read, ${o.recordsUpserted} updated. ${o.needsReread} order(s) could not be read completely — they are re-read on their own and listed on Carriers & sources.`;
  if (o.status === "partial") return `Finished with problems: ${o.recordsRejected} record(s) could not be read. ${o.notes.filter((n) => !n.startsWith("Rejected") && !n.startsWith("AWB ")).slice(-1)[0] ?? ""}`.trim();
  return `Up to date: ${o.passRecords ?? o.recordsSeen} read, ${o.recordsUpserted} updated`;
}

type ConnLike = Pick<typeof s.sourceConnections.$inferSelect, "id" | "kind" | "mode" | "storeId" | "carrierAccountId" | "syncPassStep">;

const SMSA_SECRET: Readonly<Record<string, string>> = { "smsa-uae": "SMSA UAE", "smsa-ksa": "SMSA KSA" };

/** Secret-status name of a store's Shopify connection: "Shopify ME" / "Shopify KSA" (env), else "Shopify <CODE>". */
export function shopifySecretName(storeId: string): string {
  return `Shopify ${storeId.toUpperCase()}`;
}

/**
 * configuredSecrets() name (names only, never values) holding a connection's credentials. A
 * store connected with "Connect store" is added to the map by the page under the same name.
 */
export function secretNameFor(c: Pick<ConnLike, "kind" | "storeId" | "carrierAccountId">): string | null {
  if (c.kind === "shopify") return c.storeId ? shopifySecretName(c.storeId) : null;
  if (c.kind === "smsa") return c.carrierAccountId ? (SMSA_SECRET[c.carrierAccountId] ?? null) : null;
  if (c.kind === "geohaul") return "GeoHaul";
  return null;
}

/**
 * The Sources page "Sync now" button: shown for every non-warehouse connection that can
 * actually sync — demo fixtures, or live with credentials configured on the server —
 * including ones still "Not connected" (that is how the very first sync starts).
 * Permission (sync.retry) is checked separately, on the page and again on the server.
 */
export function syncNowButton(c: ConnLike, secrets: Record<string, boolean>): { label: "Sync now" | "Continue sync" } | null {
  if (c.kind === "warehouse" || c.mode === "disabled") return null;
  if (c.mode === "live") {
    const name = secretNameFor(c);
    if (!name || !secrets[name]) return null;
  }
  return { label: c.kind === "shopify" && c.syncPassStep ? "Continue sync" : "Sync now" };
}

/** Plain-language progress line for a connection with an unfinished sync, else null. */
export function syncProgressText(c: Pick<typeof s.sourceConnections.$inferSelect, "syncPassStep" | "syncPassSince" | "syncPassRecords">): string | null {
  if (!c.syncPassStep) return null;
  if (c.syncPassStep === CARRIER_ROUND) return `Checking parcels with the carrier: ${c.syncPassRecords ?? 0} checked so far in this round — continuing on the next sync.`;
  return `Importing ${passStepLabel(c.syncPassStep, c.syncPassSince)}: ${c.syncPassRecords ?? 0} orders so far — continuing on the next sync.`;
}

/** Least time worth starting one source with. */
export const MIN_SOURCE_MS = 5_000;

/**
 * Scheduled run: Shopify stores (in store order: ME, KSA, then stores added later), then carriers, then one reconcile — within one
 * total time budget (`deadline`). Each source gets a fair share of what is left, so one slow
 * first import cannot starve the others; time a source does not use rolls over, and any
 * left at the end goes to Shopify imports still in progress. Sources reached after the
 * budget is used are skipped with a note; their saved progress means the next tick continues.
 */
export async function syncAll(db: DB, opts: BudgetOptions & { skipReconcile?: boolean; minRoundGapMinutes?: number } = {}) {
  const clock = opts.clock ?? Date.now;
  const deadline = opts.deadline ?? clock() + (opts.budgetMs ?? syncTimeBudgetMs());
  const conns = await db.select().from(s.sourceConnections).where(inArray(s.sourceConnections.mode, ["live", "demo"]));
  const storeOrder = new Map((await db.select({ id: s.stores.id, sortOrder: s.stores.sortOrder }).from(s.stores)).map((x) => [x.id, x.sortOrder]));
  const kindRank = (c: (typeof conns)[number]) => (c.kind === "shopify" ? 0 : c.kind === "smsa" ? 1 : 2);
  const storeRank = (c: (typeof conns)[number]) => (c.kind === "shopify" ? (storeOrder.get(c.storeId ?? "") ?? 1_000) : 0);
  // A live carrier with no tracking API here (GeoHaul: its progress comes from Shopify's
  // fulfilment status) gets no share of the tick and records no failed run every time.
  const trackable = (c: (typeof conns)[number]) => {
    if (c.mode !== "live" || c.kind !== "geohaul") return true;
    try {
      const caps = carrierSourceFor(c, null).capabilities;
      return caps.trackByAwb || caps.listByDate || caps.trackByReference;
    } catch {
      return true;
    }
  };
  const order = conns.filter((c) => c.kind !== "warehouse" && trackable(c)).sort((a, b) => kindRank(a) - kindRank(b) || storeRank(a) - storeRank(b) || a.id.localeCompare(b.id));
  const results: Record<string, SyncOutcome | null> = {};
  const skipped: string[] = [];
  const run = async (id: string, share: number) => {
    try {
      results[id] = await syncConnection(db, id, { skipReconcile: true, deadline: Math.min(deadline, clock() + share), clock, minRoundGapMinutes: opts.minRoundGapMinutes });
    } catch (e) {
      results[id] = null;
      log.error("sync failed", { connection: id, error: errorText(e, 300) });
    }
  };
  for (let i = 0; i < order.length; i++) {
    const left = deadline - clock();
    if (left < MIN_SOURCE_MS) {
      skipped.push(order[i].id);
      results[order[i].id] = null;
      continue;
    }
    await run(order[i].id, Math.max(MIN_SOURCE_MS, Math.floor(left / (order.length - i))));
  }
  // Leftover time: carry on with Shopify imports that are still in progress.
  const unfinished = order.filter((c) => c.kind === "shopify" && results[c.id]?.inProgress && results[c.id]?.status !== "failed");
  for (let i = 0; i < unfinished.length; i++) {
    const left = deadline - clock();
    if (left < MIN_SOURCE_MS) break;
    await run(unfinished[i].id, Math.max(MIN_SOURCE_MS, Math.floor(left / (unfinished.length - i))));
  }
  const notes = skipped.length ? [`No time left in this run for ${skipped.join(", ")} — they continue on the next sync`] : [];
  if (notes.length) log.info("sync budget used", { skipped });
  const summary = opts.skipReconcile ? null : await reconcile(db);
  return { results, summary, skipped, notes };
}

/**
 * True when a Shopify import, or a carrier tracking round, is part-way through: the scheduler
 * then keeps ticking it along instead of waiting for the next interval. A carrier round counts
 * only while its connection works (status not error / not connected), so a carrier whose key is
 * refused, or that has no API here, does not make every tick run a sync.
 */
export async function syncPassInProgress(db: DB): Promise<boolean> {
  const rows = await db
    .select({ id: s.sourceConnections.id })
    .from(s.sourceConnections)
    .where(
      and(
        inArray(s.sourceConnections.mode, ["live", "demo"]),
        isNotNull(s.sourceConnections.syncPassStep),
        or(
          eq(s.sourceConnections.kind, "shopify"),
          and(eq(s.sourceConnections.syncPassStep, CARRIER_ROUND), inArray(s.sourceConnections.kind, ["smsa", "geohaul"]), notInArray(s.sourceConnections.status, ["error", "not_connected"])),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
