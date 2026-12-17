/**
 * Sync runs: resumable, time-budgeted passes with pagination, an overlap on the update
 * cursor, idempotent upserts and bounded retries (in the adapters).
 *
 * Resumable passes (Shopify):
 *  - A pass reads one or more steps page by page. Progress (step, page cursor, window,
 *    running max updatedAt, min createdAt, counts) is saved on the source connection in the
 *    same transaction as each page's orders, so a run that hits its time budget — or is
 *    killed by the platform — is continued by the next run instead of starting again.
 *  - Every step is floored at the operations window (src/domain/window.ts, owner's rule):
 *    only orders PLACED in the last OPS_WINDOW_DAYS days (default 60) are read and written;
 *    older orders are never fetched, never upserted and never re-read.
 *  - First pass (no watermark): step "initial_recent" = orders placed since the window start.
 *  - Later passes: step "incremental" = orders updated since the watermark minus an overlap
 *    and placed inside the window.
 *  - Explicit backfill (demo seed): step "full" = every order inside the window.
 *
 * Watermark rules:
 *  - A pass that reads to its end advances `completedWatermark` to the newest source
 *    updatedAt seen by its time-window step (not wall-clock now, and not the open-orders
 *    step, which is not time-ordered). The window's `since` is fixed when the pass starts
 *    and the window has no upper bound, so orders that change during a long pass are read
 *    at its end.
 *  - Orders the pass could not read completely (schema-rejected, or more lines than one
 *    read) do not hold the watermark back: they go on the connection's re-read list, are
 *    re-read one by one on later runs, and keep the source marked "Coverage incomplete"
 *    until they read cleanly.
 *  - Failed, partial or unfinished runs keep all prior data, never erase evidence and never
 *    mark a parcel unshipped. They record the error and leave the watermark alone.
 *  - Job state (lastAttemptAt / run status) is tracked separately from the published
 *    dataset's age (lastSuccessAt / sourceDataAt).
 *
 * One run per source at a time: the run row is inserted under a partial unique index
 * (sync_runs_one_running_uq), so a second sync of the same source (a click during a tick,
 * two schedulers at 06:00) is skipped atomically — this works through a transaction pooler.
 */
import { and, asc, eq, gte, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import type { CarrierSource, ConnectionCheck, NormalizedOrder, NormalizedShipment, OrdersPage, ShopifySource } from "@/adapters/types";
import { InvalidCursorError, NotConnectedError } from "@/adapters/types";
import { MIN_CALL_MS, SyncBudgetError } from "@/adapters/http";
import { buildOrdersSearch, ORDERS_PAGE_SIZE, ORDERS_PAGE_SIZE_MAX } from "@/adapters/shopify/query";
import { syncTimeBudgetMs } from "@/lib/env";
import { errorText } from "@/lib/errors";
import { opsWindowDays, opsWindowStart, opsWindowText } from "@/domain/window";
import { applyStatusMappings, loadRoutingContext, upsertOrder, upsertShipment } from "./writer";

export interface SyncOutcome {
  runId: string;
  status: s.SyncRunStatus;
  recordsSeen: number;
  recordsUpserted: number;
  recordsRejected: number;
  watermarkAdvanced: boolean;
  error?: string;
  notes: string[];
  /** A pass is unfinished: the next run (button, tick or schedule) continues it. */
  inProgress?: boolean;
  /** Orders read so far in the current (or just finished) pass. */
  passRecords?: number;
  /** Orders on the re-read list after this run (could not be read completely). */
  needsReread?: number;
  /** Nothing was run because another sync of the same source is still running. */
  skipped?: boolean;
}

export interface BudgetOptions {
  /** Epoch ms by which the run must stop (takes precedence over budgetMs). */
  deadline?: number;
  /** Time budget from the start of the run; default SYNC_TIME_BUDGET_MS (40 s). */
  budgetMs?: number;
  /** Clock for budget decisions (tests). Stored timestamps always use real time. */
  clock?: () => number;
}

const errMsg = (e: unknown) => errorText(e);

/** A run row still "running" this recently is a live run (functions are killed after 60 s). */
const LIVE_RUN_MS = 90_000;

/**
 * Closes run rows left "running" by functions that were cut off by the platform's time
 * limit (their saved progress is kept), so the source can be claimed again.
 */
async function closeStaleRuns(db: DB, connectionId: string) {
  await db
    .update(s.syncRuns)
    .set({ status: "failed", finishedAt: new Date(), error: "Stopped before finishing (time limit reached). Progress up to the last saved page is kept." })
    .where(and(eq(s.syncRuns.connectionId, connectionId), eq(s.syncRuns.status, "running"), lt(s.syncRuns.startedAt, new Date(Date.now() - LIVE_RUN_MS))));
}

/** Postgres unique violation (23505), also when wrapped by drizzle (error.cause). */
function isUniqueViolation(e: unknown): boolean {
  let x: unknown = e;
  for (let i = 0; x && i < 4; i++) {
    if ((x as { code?: unknown }).code === "23505") return true;
    x = (x as { cause?: unknown }).cause;
  }
  return false;
}

const busyOutcome = (): SyncOutcome => ({
  runId: "",
  status: "partial",
  recordsSeen: 0,
  recordsUpserted: 0,
  recordsRejected: 0,
  watermarkAdvanced: false,
  notes: ["Another sync of this source is still running — it saves its progress, and the next sync continues from there."],
  skipped: true,
});

/**
 * Claims the source and opens its run row — atomically: the partial unique index allows one
 * "running" row per source, so of two syncs starting together exactly one gets a run id.
 * Returns null when another run of this source is live.
 */
async function startRun(db: DB, connectionId: string, kind: (typeof s.syncRuns.$inferInsert)["kind"], triggeredBy: string | null, cursorFrom: Date | null): Promise<string | null> {
  await closeStaleRuns(db, connectionId);
  let runId: string;
  try {
    const [run] = await db.insert(s.syncRuns).values({ connectionId, kind, status: "running", cursorFrom, triggeredBy }).returning({ id: s.syncRuns.id });
    runId = run.id;
  } catch (e) {
    if (isUniqueViolation(e)) return null;
    throw e;
  }
  await db.update(s.sourceConnections).set({ lastAttemptAt: new Date() }).where(eq(s.sourceConnections.id, connectionId));
  return runId;
}

/** Another run replaced or finished this pass while this run was working (should not happen under the run lock). */
class PassSupersededError extends Error {
  constructor() {
    super("This import was finished or restarted by another sync; this run stopped without saving its last page");
    this.name = "PassSupersededError";
  }
}

// ---------------------------------------------------------------- Shopify passes

export type ShopifyPassStep = "initial_recent" | "incremental" | "full";
const SHOPIFY_STEPS: ShopifyPassStep[] = ["initial_recent", "incremental", "full"];

interface PassState {
  step: ShopifyPassStep;
  cursor: string | null;
  since: Date | null;
  /** created_at floor sent to Shopify, frozen for the pass (null: not set yet → today's window). */
  createdSince: Date | null;
  startedAt: Date;
  maxUpdated: Date | null;
  minCreated: Date | null;
  records: number;
  issues: number;
}

type Conn = typeof s.sourceConnections.$inferSelect;

function passFrom(conn: Conn): PassState | null {
  let step = conn.syncPassStep as ShopifyPassStep | null;
  let cursor = conn.syncCursor;
  // A first import saved mid-way by an older version (its removed any-age step) continues as
  // the windowed first import, from its beginning; orders already imported are kept.
  if ((step as string | null) === "initial_open") (step = "initial_recent"), (cursor = null);
  if (!step || !SHOPIFY_STEPS.includes(step)) return null;
  return {
    step,
    cursor,
    since: conn.syncPassSince,
    // Passes saved before the floor was stored: a first import's `since` was its floor.
    createdSince: conn.syncPassCreatedSince ?? (step === "initial_recent" ? conn.syncPassSince : null),
    startedAt: conn.syncPassStartedAt ?? new Date(),
    maxUpdated: conn.syncPassMaxUpdatedAt,
    minCreated: conn.syncPassMinCreatedAt,
    records: conn.syncPassRecords ?? 0,
    issues: conn.syncPassIssues ?? 0,
  };
}

/**
 * Operations window start for a pass in this run: the window of the RUN's clock (`floor`,
 * computed once per run from `now` or the real time), never an older date saved with the pass.
 * A first import that began on an earlier day can only move its start forward (its saved
 * `since` is used when it is later). A pass that continues across days, or after failed runs,
 * therefore never reads or writes an order placed before today's window.
 */
function passWindowStart(p: PassState, floor: Date): Date {
  return p.step === "initial_recent" && p.since && p.since > floor ? p.since : floor;
}

/**
 * A pass keeps the created_at floor it started with (so its saved page position stays valid
 * when it continues on a later day: the window moves at 00:00 UAE). The writer still applies
 * TODAY's window (passWindowStart), so the few extra days read are never written. Only when the
 * frozen floor is more than this many days behind does the pass restart with today's window.
 */
export const MAX_PASS_DRIFT_DAYS = 7;

/**
 * First imports and full re-reads read the MOST RECENTLY CHANGED orders first: new orders and
 * orders that just got a fulfilment or a tracking number arrive in the first pages, not at the
 * end of a multi-day import. (Ascending order left every order changed after the import's
 * position unread until the import finished.) Incremental passes stay oldest-first.
 */
const newestFirst = (p: Pick<PassState, "step">) => p.step === "initial_recent" || p.step === "full";

/** Filters of a step: placed inside the pass's (frozen) window; incremental also changed since `since`. */
function stepArgs(p: PassState, floor: Date) {
  return { updatedSince: p.step === "incremental" ? p.since : null, createdSince: p.createdSince ?? passWindowStart(p, floor), newestFirst: newestFirst(p) };
}

/** Marker saved with a newest-first step's search (a saved oldest-first position is then not reused). */
const NEWEST_FIRST_MARK = " | newest first";

/** The search a step sends to Shopify, plus its sort (saved, so a changed search or sort restarts the step's pages). */
function passQuery(p: PassState, floor: Date): string {
  const q = buildOrdersSearch(stepArgs(p, floor)) ?? "(all orders)";
  return newestFirst(p) ? `${q}${NEWEST_FIRST_MARK}` : q;
}

function passColumns(p: PassState | null, floor: Date) {
  return {
    syncPassStep: p?.step ?? null,
    syncCursor: p?.cursor ?? null,
    syncPassQuery: p ? passQuery(p, floor) : null,
    syncPassSince: p?.since ?? null,
    syncPassCreatedSince: p?.createdSince ?? null,
    syncPassStartedAt: p?.startedAt ?? null,
    syncPassMaxUpdatedAt: p?.maxUpdated ?? null,
    syncPassMinCreatedAt: p?.minCreated ?? null,
    syncPassRecords: p ? p.records : null,
    syncPassIssues: p ? p.issues : null,
  };
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Plain-language name of a pass step, for notes and the Sources page. */
export function passStepLabel(step: string | null, since: Date | null): string {
  switch (step) {
    case "initial_recent":
      return since ? `orders placed since ${day(since)}` : `orders placed in the ${opsWindowText()}`;
    case "incremental":
      return since ? `changes since ${day(since)}` : "recent changes";
    case "full":
      return "full order history";
    default:
      return "";
  }
}

// ---------------------------------------------------------------- re-read list

/** Automatic re-reads per order before it is only shown (it is still re-read if Shopify changes it). */
export const MAX_REREAD_ATTEMPTS = 3;
/** Orders re-read one by one per run, after the pass's pages. */
const REREADS_PER_RUN = 2;
/** The list is for exceptions; keep it bounded. */
const MAX_REREAD_LIST = 200;

class RereadList {
  items: s.SyncRetryOrder[];
  changed = false;
  constructor(items: s.SyncRetryOrder[] | null) {
    this.items = [...(items ?? [])];
  }
  add(id: string, label: string, reason: string) {
    const hit = this.items.find((x) => x.id === id);
    if (hit) {
      if (hit.reason !== reason || hit.label !== label) Object.assign(hit, { reason, label }), (this.changed = true);
      return;
    }
    if (this.items.length >= MAX_REREAD_LIST) return;
    this.items.push({ id, label, reason, attempts: 0, firstSeenAt: new Date().toISOString() });
    this.changed = true;
  }
  remove(id: string) {
    const n = this.items.length;
    this.items = this.items.filter((x) => x.id !== id);
    if (this.items.length !== n) this.changed = true;
  }
  /** Records a page's results: problem orders are listed, cleanly read ones leave the list. */
  record(page: Pick<OrdersPage, "orders" | "rejected">) {
    for (const r of page.rejected) this.add(r.id, r.id, `rejected: ${r.reason}`.slice(0, 200));
    for (const o of page.orders) {
      if (o.truncated) this.add(o.shopifyOrderId, o.orderNumber, "more line items or fulfillments than Shopify returns in one read; record incomplete");
      else this.remove(o.shopifyOrderId);
    }
  }
  get value() {
    return this.items.length ? this.items : null;
  }
}

/** Plain-language summary of the re-read list (Sources page, lastError). */
export function rereadSummary(items: s.SyncRetryOrder[] | null | undefined): string | null {
  if (!items?.length) return null;
  const shown = items.slice(0, 3).map((x) => `${x.label} (${x.reason})`).join("; ");
  return `${items.length} order(s) could not be read completely and are re-read on their own: ${shown}${items.length > 3 ? "; …" : ""}`;
}

export interface ShopifySyncOptions extends BudgetOptions {
  connectionId: string;
  kind: "backfill" | "incremental" | "retry";
  triggeredBy?: string | null;
  pageSize?: number;
  overlapMinutes?: number;
  maxPages?: number;
  /**
   * Clock for the operations window (default: the real time of this run, never the date a saved pass began). Demo seeding passes its
   * anchor so demo orders are judged against the demo's own "today".
   */
  now?: Date;
}

const clampPageSize = (n: number) => Math.max(1, Math.min(ORDERS_PAGE_SIZE_MAX, Math.floor(n)));
/** Most time per order used to size a run's first page, and saved (see runShopifySync). */
export const PER_ORDER_MS_CAP = 1_500;

export async function runShopifySync(db: DB, source: ShopifySource, opts: ShopifySyncOptions): Promise<SyncOutcome> {
  const clock = opts.clock ?? Date.now;
  const deadline = opts.deadline ?? clock() + (opts.budgetMs ?? syncTimeBudgetMs());
  const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, opts.connectionId));
  if (!conn) throw new Error(`Unknown connection ${opts.connectionId}`);

  const notes: string[] = [];
  const overlap = (opts.overlapMinutes ?? 15) * 60000;
  // The operations window of THIS run (never the date a saved pass started on).
  const floor = opsWindowStart(opts.now ?? new Date());
  let pass = passFrom(conn);
  // An explicit backfill reads the whole window: it does not continue an initial/incremental pass.
  if (pass && opts.kind === "backfill" && pass.step !== "full") pass = null;
  if (pass) {
    notes.push(`Continuing from where the last sync stopped (${passStepLabel(pass.step, pass.since)}; ${pass.records} orders so far)`);
    // The pass keeps its own created_at floor while it is less than MAX_PASS_DRIFT_DAYS behind
    // today's window, so a pass continued on a later day keeps its page position. Further
    // behind (failed runs for days, an older version's pass), it restarts with today's window.
    const drifted = !!pass.createdSince && floor.getTime() - pass.createdSince.getTime() > MAX_PASS_DRIFT_DAYS * 86400000;
    if (!pass.createdSince || drifted) pass = { ...pass, createdSince: floor, ...(pass.step === "initial_recent" ? { since: floor } : {}) };
    if (pass.cursor && conn.syncPassQuery && conn.syncPassQuery !== passQuery(pass, floor)) {
      // The saved page position belongs to another search or sort: the step restarts from its
      // beginning. Orders already imported are kept.
      const sortChanged = !drifted && newestFirst(pass) && !conn.syncPassQuery.endsWith(NEWEST_FIRST_MARK);
      notes.push(
        sortChanged
          ? `The import now reads the most recently changed orders first, so ${passStepLabel(pass.step, pass.since)} restarted from its beginning. Orders already imported are kept.`
          : `The ${opsWindowText()} window moved on, so ${passStepLabel(pass.step, pass.since)} restarted from its beginning. Orders already imported are kept.`,
      );
      // It reads everything again from now: its start (the watermark when it completes) is now.
      pass = { ...pass, cursor: null, records: 0, issues: 0, startedAt: new Date() };
    }
  } else {
    const now = new Date();
    if (opts.kind === "backfill") pass = { step: "full", since: null, createdSince: floor, cursor: null, startedAt: now, maxUpdated: null, minCreated: null, records: 0, issues: 0 };
    else if (!conn.completedWatermark) {
      const since = floor;
      pass = { step: "initial_recent", since, createdSince: floor, cursor: null, startedAt: now, maxUpdated: null, minCreated: null, records: 0, issues: 0 };
      notes.push(`First import: orders placed in the ${opsWindowText()} (since ${day(since)}), most recently changed first; older orders are not imported`);
    } else pass = { step: "incremental", since: new Date(conn.completedWatermark.getTime() - overlap), createdSince: floor, cursor: null, startedAt: now, maxUpdated: null, minCreated: null, records: 0, issues: 0 };
  }
  const initialPass = pass.step === "initial_recent";
  // Orders placed before this are never written, whatever a page or a re-read returns.
  const windowStart = passWindowStart(pass, floor);
  const runId = await startRun(db, conn.id, opts.kind, opts.triggeredBy ?? null, pass.since);
  if (!runId) return busyOutcome();
  await db.update(s.sourceConnections).set(passColumns(pass, floor)).where(eq(s.sourceConnections.id, conn.id));
  const reread = new RereadList(conn.syncRetryOrders);
  const ctx = await loadRoutingContext(db);
  let pages = 0,
    seen = 0,
    upserted = 0,
    rejected = 0,
    truncated = 0;
  // Start from the last page size that worked; size the first page by the measured time per order.
  // Never below the estimated safe size (a size saved before the list query got cheaper would
  // otherwise keep pages small until Shopify's cost reports grew it again).
  let pageSize = clampPageSize(opts.pageSize ?? Math.max(conn.syncPageSize ?? 0, ORDERS_PAGE_SIZE));
  let savedPageSize = pageSize;
  // Capped: one slow page (throttle waits, re-reads of large orders) must not make later runs,
  // with their short share of a tick, think no page fits and never start one.
  let perOrderMs = Math.min(conn.syncOrderMs ?? 0, PER_ORDER_MS_CAP);
  const maxPages = opts.maxPages ?? 500;
  let stopped = false;
  let complete = false;
  let cursorRestarts = 0;
  let lastPageMs = 0;
  let lastRequested = pageSize;
  let maxSeenUpdated: Date | null = null;
  let check: ConnectionCheck | null = null;

  const passWhere = (p: PassState) => and(eq(s.sourceConnections.id, conn.id), eq(s.sourceConnections.syncPassStartedAt, p.startedAt));

  try {
    if (deadline - clock() < MIN_CALL_MS) {
      stopped = true;
    } else {
      try {
        check = await source.checkConnection({ deadline });
      } catch (e) {
        if (!(e instanceof SyncBudgetError)) throw e;
        stopped = true;
      }
      if (check && !check.ok) throw new NotConnectedError(check.error ?? "Connection check failed");
      // An order saved incomplete by an earlier run of this pass (e.g. cut short while being
      // re-read) is re-read first, so it does not wait for the end of a long import.
      if (check && reread.items.some((x) => x.attempts === 0)) await rereadOrders(db, source, reread, { deadline, clock, runId, ctx, notes, windowStart, onUpsert: () => upserted++, onlyNew: true });
      while (check) {
        const t0 = clock();
        if (!lastPageMs && perOrderMs > 0) pageSize = Math.max(1, Math.min(pageSize, Math.floor((deadline - t0 - 1000) / perOrderMs)));
        // Expected time of the next page, scaled to its size (pages can grow between pages).
        const estimate = lastPageMs ? Math.ceil((lastPageMs * pageSize) / lastRequested) : perOrderMs * pageSize;
        if (t0 + Math.max(MIN_CALL_MS, estimate) > deadline || pages >= maxPages) {
          stopped = true;
          break;
        }
        let page: OrdersPage;
        try {
          lastRequested = pageSize;
          page = await source.fetchOrdersPage({ ...stepArgs(pass, floor), cursor: pass.cursor, pageSize, deadline });
        } catch (e) {
          if (e instanceof SyncBudgetError) {
            stopped = true;
            break;
          }
          if (e instanceof InvalidCursorError && pass.cursor && cursorRestarts === 0) {
            cursorRestarts++;
            notes.push(`Shopify no longer accepted the saved position for ${passStepLabel(pass.step, pass.since)}, so that step restarted from its beginning. Orders already imported are kept.`);
            pass = { ...pass, cursor: null };
            await db.update(s.sourceConnections).set(passColumns(pass, floor)).where(eq(s.sourceConnections.id, conn.id));
            continue;
          }
          throw e;
        }
        pages++;
        seen += page.orders.length + page.rejected.length;
        rejected += page.rejected.length;
        for (const r of page.rejected) notes.push(`Rejected order ${r.id}: ${r.reason}`);
        let pageTruncated = 0;
        const next: PassState = { ...pass };
        for (const o of page.orders) {
          if (o.truncated) pageTruncated++;
          if (!next.maxUpdated || o.updatedAt > next.maxUpdated) next.maxUpdated = o.updatedAt;
          if (!next.minCreated || o.createdAt < next.minCreated) next.minCreated = o.createdAt;
          if (!maxSeenUpdated || o.updatedAt > maxSeenUpdated) maxSeenUpdated = o.updatedAt;
        }
        truncated += pageTruncated;
        next.records += page.orders.length;
        next.issues += page.rejected.length + pageTruncated;
        reread.record(page);
        if (!page.hasNextPage || !page.nextCursor) {
          next.cursor = null;
          complete = true;
        } else next.cursor = page.nextCursor;
        const current = pass;
        const suggested = clampPageSize(page.suggestedPageSize ?? pageSize);
        savedPageSize = suggested;
        await db.transaction(async (tx) => {
          for (const o of page.orders) {
            if (o.truncated) notes.push(`Order ${o.orderNumber} has more line items than one read returns; saved as incomplete and re-read on its own later`);
            const r = await upsertOrder(tx, o, ctx, { syncRunId: runId, importedVia: source.mode === "demo" ? "fixture" : "api", windowStart });
            if (!r.skipped) upserted++;
          }
          // Progress is saved with the page's orders: a run cut off here resumes after this page.
          if (!complete) {
            const ok = await tx
              .update(s.sourceConnections)
              .set({ ...passColumns(next, floor), syncRetryOrders: reread.value, syncPageSize: suggested })
              .where(passWhere(current))
              .returning({ id: s.sourceConnections.id });
            if (!ok.length) throw new PassSupersededError();
          }
        });
        pass = next;
        await db.update(s.syncRuns).set({ pages, recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected }).where(eq(s.syncRuns.id, runId));
        lastPageMs = Math.max(1, clock() - t0);
        perOrderMs = Math.ceil(lastPageMs / Math.max(1, page.orders.length + page.rejected.length));
        // Grow only as far as the time left allows (cost-wise the adapter already capped it).
        let nextSize = suggested;
        if (nextSize > pageSize) nextSize = Math.max(pageSize, Math.min(nextSize, Math.floor((deadline - clock() - 1000) / perOrderMs)));
        pageSize = nextSize;
        if (complete) break;
        if (page.budgetExhausted) {
          stopped = true;
          break;
        }
      }
      // Remember what worked, so the next run does not start small and grow again.
      if (pages > 0) await db.update(s.sourceConnections).set({ syncOrderMs: Math.min(perOrderMs, PER_ORDER_MS_CAP), syncPageSize: savedPageSize }).where(eq(s.sourceConnections.id, conn.id));
      if (complete) {
        await rereadOrders(db, source, reread, { deadline, clock, runId, ctx, notes, windowStart, onUpsert: () => upserted++ });
        // Changes Shopify may not report through Order.updatedAt (a tracking number added to an
        // existing fulfilment, carrier delivery status): open orders are re-read by ID now and then.
        if (pass.step === "incremental") await recheckOpenOrders(db, source, { storeId: source.storeId, deadline, clock, runId, ctx, notes, windowStart, reread, onUpsert: () => upserted++ });
        return await finishPass(db, conn, check?.status ?? null, pass, initialPass, reread, { runId, pages, seen, upserted, rejected, notes, source });
      }
    }

    // Unfinished: progress is saved; the next run continues.
    const now = new Date();
    notes.push(`Imported ${pass.records} orders so far — continuing on the next sync`);
    const issues = rejected + truncated > 0;
    await db.update(s.syncRuns).set({ status: "partial", finishedAt: now, cursorTo: maxSeenUpdated, watermarkAdvanced: false, notes, pages, recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, retries: (source as { retries?: number }).retries ?? 0 }).where(eq(s.syncRuns.id, runId));
    await db
      .update(s.sourceConnections)
      .set({
        lastError: issues ? `Partial run: ${notes.filter((n) => n.startsWith("Rejected") || n.startsWith("Order ")).slice(0, 3).join("; ")}` : null,
        sourceDataAt: maxOf(conn.sourceDataAt, maxSeenUpdated),
        status: conn.status === "not_connected" || conn.status === "error" || conn.status === "stale" ? "coverage_incomplete" : conn.status,
        ...(reread.changed ? { syncRetryOrders: reread.value } : {}),
      })
      .where(eq(s.sourceConnections.id, conn.id));
    return { runId, status: "partial", recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, watermarkAdvanced: false, notes, inProgress: true, passRecords: pass.records, needsReread: reread.items.length };
  } catch (e) {
    if (e instanceof PassSupersededError) {
      notes.push(e.message);
      await db.update(s.syncRuns).set({ status: "partial", finishedAt: new Date(), notes, pages, recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected }).where(eq(s.syncRuns.id, runId));
      return { runId, status: "partial", recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, watermarkAdvanced: false, notes, skipped: true };
    }
    const msg = errMsg(e);
    const notConnected = e instanceof NotConnectedError;
    if (pass.records > 0) notes.push(`Progress kept: ${pass.records} orders imported so far in this sync; the next sync continues from there`);
    await db.update(s.syncRuns).set({ status: "failed", finishedAt: new Date(), error: msg, notes, pages, recordsSeen: seen, recordsUpserted: upserted }).where(eq(s.syncRuns.id, runId));
    await db.update(s.sourceConnections).set({ lastError: msg, status: notConnected && !conn.lastSuccessAt ? "not_connected" : "error" }).where(eq(s.sourceConnections.id, conn.id));
    // Re-read results of this run are kept (a failed page's own orders were rolled back and are read again).
    if (reread.changed) await db.update(s.sourceConnections).set({ syncRetryOrders: reread.value }).where(eq(s.sourceConnections.id, conn.id));
    return { runId, status: "failed", recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, watermarkAdvanced: false, error: msg, notes, inProgress: true, passRecords: pass.records, needsReread: reread.items.length };
  }
}

/**
 * Re-reads listed orders one by one (largest nested page sizes) when the run has time left
 * after its pass. An order that now reads completely leaves the list; one Shopify no longer
 * returns is dropped with a note. Automatic re-reads stop after MAX_REREAD_ATTEMPTS (the
 * order stays listed, and is re-read whenever a later pass sees it changed).
 */
async function rereadOrders(
  db: DB,
  source: ShopifySource,
  list: RereadList,
  r: { deadline: number; clock: () => number; runId: string; ctx: Awaited<ReturnType<typeof loadRoutingContext>>; notes: string[]; windowStart: Date; onUpsert: () => void; onlyNew?: boolean },
) {
  if (!source.fetchOrder) return;
  const due = list.items.filter((x) => (r.onlyNew ? x.attempts === 0 : x.attempts < MAX_REREAD_ATTEMPTS)).slice(0, r.onlyNew ? 1 : REREADS_PER_RUN);
  for (const item of due) {
    if (r.clock() + 2 * MIN_CALL_MS > r.deadline) break;
    let got: { order: NormalizedOrder | null; rejected?: string };
    try {
      got = await source.fetchOrder(item.id, { deadline: r.deadline });
    } catch (e) {
      if (e instanceof SyncBudgetError) break;
      item.attempts++;
      item.reason = `re-read failed: ${errMsg(e)}`.slice(0, 200);
      list.changed = true;
      continue;
    }
    item.attempts++;
    list.changed = true;
    if (!got.order) {
      if (got.rejected) item.reason = `rejected: ${got.rejected}`.slice(0, 200);
      else {
        list.remove(item.id);
        r.notes.push(`Order ${item.label} is no longer returned by Shopify; removed from the re-read list`);
      }
      continue;
    }
    const order = got.order;
    // Placed before the operations window: never imported, so it leaves the list (otherwise
    // one old order would keep the source "Coverage incomplete" for ever).
    if (order.createdAt < r.windowStart) {
      list.remove(item.id);
      r.notes.push(`Order ${order.orderNumber} was placed more than ${opsWindowDays()} days ago; not imported and removed from the re-read list`);
      continue;
    }
    const res = await db.transaction((tx) => upsertOrder(tx, order, r.ctx, { syncRunId: r.runId, importedVia: source.mode === "demo" ? "fixture" : "api", windowStart: r.windowStart }));
    if (!res.skipped) r.onUpsert();
    if (order.truncated) item.reason = "more line items or fulfillments than one read returns (over 50); record incomplete — check it in Shopify";
    else {
      list.remove(item.id);
      r.notes.push(`Re-read order ${order.orderNumber}: now complete`);
    }
  }
}

/** Slack on the carrier round gap (runCarrierSync): one scheduler tick (5 min). */
export const ROUND_GAP_SLACK_MS = 5 * 60000;

/** Hours between two re-checks of the same open order (recheckOpenOrders). */
export const RECHECK_OPEN_ORDERS_HOURS = 6;
/** Most orders re-checked in one run (time permitting). */
const RECHECK_MAX_PER_RUN = 100;

/**
 * Re-reads, by ID, orders placed in the window that are still open for tracking: they have a
 * fulfilment, and a fulfilment has no tracking number yet, or Shopify does not show the order
 * fulfilled, or no parcel is linked to it, or a linked parcel is not delivered / returned yet.
 * Shopify does not promise that adding or editing the tracking of an existing fulfilment, or a
 * carrier app's delivery status, changes Order.updatedAt — the incremental pass alone could
 * miss those for good. Each order is re-checked at most every RECHECK_OPEN_ORDERS_HOURS, least
 * recently checked first, within the run's time; an unchanged order is not rewritten.
 */
async function recheckOpenOrders(
  db: DB,
  source: ShopifySource,
  r: { storeId: string; deadline: number; clock: () => number; runId: string; ctx: Awaited<ReturnType<typeof loadRoutingContext>>; notes: string[]; windowStart: Date; reread: RereadList; onUpsert: () => void },
): Promise<void> {
  if (!source.fetchOrdersByIds) return;
  if (r.clock() + 2 * MIN_CALL_MS > r.deadline) return;
  const dueBefore = new Date(Date.now() - RECHECK_OPEN_ORDERS_HOURS * 3600000).toISOString();
  const live = sql`coalesce(upper(f.status), 'SUCCESS') not in ('CANCELLED', 'ERROR', 'FAILURE')`;
  const res = await db.execute(sql`
    select o.id, o.shopify_order_id as "shopifyOrderId"
    from orders o
    where o.store_id = ${r.storeId}
      and o.source_created_at >= ${r.windowStart.toISOString()}::timestamptz
      and o.cancelled_at is null and o.test = false
      and (o.shopify_checked_at is null or o.shopify_checked_at < ${dueBefore}::timestamptz)
      and exists (select 1 from shopify_fulfillments f where f.order_id = o.id and ${live})
      and (
        exists (select 1 from shopify_fulfillments f where f.order_id = o.id and ${live} and jsonb_array_length(f.tracking_numbers) = 0)
        or coalesce(o.shopify_fulfillment_status, '') <> 'FULFILLED'
        or not exists (select 1 from parcels p where p.order_id = o.id)
        or exists (select 1 from parcels p where p.order_id = o.id and p.physical_state not in ('delivered', 'returned'))
      )
    order by o.shopify_checked_at asc nulls first, o.source_created_at desc
    limit ${RECHECK_MAX_PER_RUN}`);
  const due = (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as { id: string; shopifyOrderId: string }[];
  if (!due.length) return;
  let checked = 0,
    changed = 0,
    partialReads = 0;
  const batch = Math.max(1, ORDERS_PAGE_SIZE);
  for (let i = 0; i < due.length; i += batch) {
    if (r.clock() + MIN_CALL_MS > r.deadline) break;
    const chunk = due.slice(i, i + batch);
    let got: Awaited<ReturnType<NonNullable<ShopifySource["fetchOrdersByIds"]>>>;
    try {
      got = await source.fetchOrdersByIds(
        chunk.map((x) => x.shopifyOrderId),
        { deadline: r.deadline },
      );
    } catch (e) {
      if (!(e instanceof SyncBudgetError)) r.notes.push(`Re-check of open orders stopped: ${errMsg(e).slice(0, 200)}`);
      break;
    }
    // A cut-down read (more lines or fulfilments than one read returns, and the full read ran out
    // of time or failed) would overwrite a complete stored order with partial quantities: it is
    // not written, and not stamped checked, so the next run re-checks it first. An order already
    // on the re-read list (it never reads whole) is left to that list and rotates as usual.
    const listed = new Set(r.reread.items.map((x) => x.id));
    const partial = got.orders.filter((o) => o.truncated).length;
    partialReads += partial;
    await db.transaction(async (tx) => {
      for (const o of got.orders) {
        if (o.truncated || o.createdAt < r.windowStart) continue;
        const w = await upsertOrder(tx, o, r.ctx, { syncRunId: r.runId, importedVia: source.mode === "demo" ? "fixture" : "api", windowStart: r.windowStart });
        if (!w.skipped) changed++, r.onUpsert();
      }
      // Every order answered counts as checked (also one Shopify no longer returns), so the list rotates.
      const answered = new Set([...got.orders.filter((o) => !o.truncated || listed.has(o.shopifyOrderId)).map((o) => o.shopifyOrderId), ...got.missing]);
      const ids = chunk.filter((x) => answered.has(x.shopifyOrderId)).map((x) => x.id);
      if (ids.length) await tx.update(s.orders).set({ shopifyCheckedAt: new Date() }).where(inArray(s.orders.id, ids));
      checked += ids.length;
    });
    if (got.budgetExhausted) break;
  }
  if (checked) r.notes.push(`Re-checked ${checked} open order(s) for tracking changes; ${changed} updated`);
  if (partialReads) r.notes.push(`${partialReads} open order(s) could not be read whole this time; kept as stored and re-checked on the next sync`);
}

async function finishPass(
  db: DB,
  conn: Conn,
  checkStatus: string | null,
  pass: PassState,
  initialPass: boolean,
  reread: RereadList,
  r: { runId: string; pages: number; seen: number; upserted: number; rejected: number; notes: string[]; source: ShopifySource },
): Promise<SyncOutcome> {
  const passClean = pass.issues === 0;
  const listed = reread.items.length;
  const now = new Date();
  // The pass read its whole window: the watermark moves even when some orders need a
  // re-read (those are on the re-read list and re-read by ID, so nothing is skipped).
  // A first/full pass that found nothing in its window still covers it up to its start.
  // Newest-first passes: an order changed while the pass ran moved to a page already read, so
  // the watermark is the pass's START (the next incremental reads everything changed since,
  // minus its overlap). Oldest-first passes: the newest updatedAt they read.
  const newMax = pass.maxUpdated ? (newestFirst(pass) ? pass.startedAt : pass.maxUpdated) : conn.completedWatermark ? null : pass.startedAt;
  const newWatermark = maxOf(conn.completedWatermark, newMax);
  const advanced = !!newWatermark && newWatermark.getTime() !== conn.completedWatermark?.getTime();
  let oldestCoveredAt = conn.oldestCoveredAt;
  let coverageNotes = conn.coverageNotes;
  if (initialPass && pass.since) {
    oldestCoveredAt = minOf(conn.oldestCoveredAt, pass.since);
    const line = `First Shopify import: orders placed since ${day(pass.since)} (${opsWindowText()}).`;
    coverageNotes = [...(conn.coverageNotes ?? "").split("\n").filter((l) => l && !l.startsWith("First Shopify import:")), line].join("\n");
  } else if (pass.step === "full") oldestCoveredAt = minOf(conn.oldestCoveredAt, pass.minCreated);
  if (passClean) r.notes.push(`Up to date: ${pass.records} orders read in this sync`);
  else r.notes.push(`Up to date: ${pass.records} orders read; ${pass.issues} could not be read completely and are re-read on their own on the next syncs`);
  const status: s.SyncRunStatus = passClean && !listed ? "succeeded" : "partial";
  await db
    .update(s.syncRuns)
    .set({ status, finishedAt: now, cursorTo: pass.maxUpdated, watermarkAdvanced: advanced, notes: r.notes, pages: r.pages, recordsSeen: r.seen, recordsUpserted: r.upserted, recordsRejected: r.rejected, retries: (r.source as { retries?: number }).retries ?? 0 })
    .where(eq(s.syncRuns.id, r.runId));
  const fixStatus = conn.status === "error" || conn.status === "stale" || conn.status === "not_connected" || (conn.status === "coverage_incomplete" && checkStatus === "connected");
  const done = await db
    .update(s.sourceConnections)
    .set({
      lastSuccessAt: now,
      lastError: rereadSummary(reread.items),
      completedWatermark: newWatermark,
      sourceDataAt: maxOf(conn.sourceDataAt, pass.maxUpdated),
      oldestCoveredAt,
      coverageNotes,
      // The re-read list (not the source) made it "Coverage incomplete": once empty, it is connected again.
      status: listed ? "coverage_incomplete" : fixStatus || (conn.syncRetryOrders?.length ?? 0) > 0 ? "connected" : conn.status,
      syncRetryOrders: reread.value,
      ...passColumns(null, new Date()),
    })
    .where(and(eq(s.sourceConnections.id, conn.id), eq(s.sourceConnections.syncPassStartedAt, pass.startedAt)))
    .returning({ id: s.sourceConnections.id });
  if (!done.length) r.notes.push("This import was finished by another sync at the same time; nothing more was changed");
  return { runId: r.runId, status, recordsSeen: r.seen, recordsUpserted: r.upserted, recordsRejected: r.rejected, watermarkAdvanced: advanced && done.length > 0, notes: r.notes, inProgress: false, passRecords: pass.records, needsReread: listed };
}

// ---------------------------------------------------------------- carriers

/**
 * Final parcel states: once the carrier reported one (verified mapping), the parcel is asked
 * again only for RECHECK_DAYS after that scan (a late correction), then never again.
 */
const TERMINAL: s.CanonicalStatus[] = ["delivered", "returned"];
/** Days a delivered / returned parcel is still asked about after its final scan (default). */
export const RECHECK_DAYS = 2;
/** Most time a carrier run spends re-mapping stored scans to changed status mappings. */
const REMAP_MAX_MS = 5_000;
/** AWBs asked per carrier call (SMSA bulk tracking). */
const CARRIER_BATCH = 50;

/** Step name of a carrier tracking round saved on the connection (syncPassStep). */
export const CARRIER_ROUND = "carrier_round";

/**
 * Carrier sync. SMSA has no known account-level list endpoint, so AWBs are discovered from
 * parcels we already know about (Shopify tracking numbers, manifests, ledger) that are not
 * yet delivered, plus any delivered within the recheck window. A failed track call keeps
 * every existing event and state.
 *
 * Time-budgeted rounds: a round asks every due AWB once, in batches, least recently checked
 * first, and may span several runs — a run stops between batches when its budget is used.
 * The round's start is saved on the connection (syncPassStep = "carrier_round",
 * syncPassStartedAt); an AWB is due in the round when it was last checked before the round
 * started (minus `freshMinutes`). When no due AWB is left the round completes: lastSuccessAt
 * and the watermark move, and the next run starts a new round. So a round finishes however
 * many AWBs there are and however often the schedule runs. AWBs whose call failed (network,
 * HTTP) stay due and are asked again; an AWB whose answer could not be read is counted as an
 * issue but does not hold the round open.
 *
 * Operations window (owner's rule): parcels of orders placed before the window start are not
 * tracked any more (they are never due, so they cannot hold a round open). Unmatched parcels
 * are tracked while they were booked (or added) inside the window, so a fresh AWB from a
 * manifest or "Add AWBs to tracking" is still followed until it matches an order.
 */
export async function runCarrierSync(
  db: DB,
  source: CarrierSource,
  opts: {
    kind: "incremental" | "retry" | "backfill" | "track";
    triggeredBy?: string | null;
    recheckDays?: number;
    batchSize?: number;
    /** AWBs asked within this many minutes before a round starts are fresh and not asked again in it (not on backfill). Default 10. */
    freshMinutes?: number;
    /** Clock for the operations window (default: the real time of this run). Demo seeding passes its anchor. */
    now?: Date;
    /**
     * Scheduled runs only: a NEW round starts only when the previous round started at least
     * this many minutes ago (an unfinished round always continues). Without it every tick
     * would ask the carrier about every open parcel again. Default 0 ("Sync now", tests).
     */
    minRoundGapMinutes?: number;
  } & BudgetOptions,
): Promise<SyncOutcome> {
  const clock = opts.clock ?? Date.now;
  const deadline = opts.deadline ?? clock() + (opts.budgetMs ?? syncTimeBudgetMs());
  const [conn] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, source.connectionId));
  if (!conn) throw new Error(`Unknown connection ${source.connectionId}`);
  const notes: string[] = [];
  // Stored scans follow the current status mappings (a mapping changed by a migration or SQL
  // reaches the board on the next sync). Bounded; the next run continues what is left.
  try {
    const remap = await applyStatusMappings(db, { carrier: source.carrier, deadline: Math.min(deadline - MIN_CALL_MS, clock() + REMAP_MAX_MS), clock });
    if (remap.changed) notes.push(`${remap.changed} stored scan(s) re-mapped to the current status mappings${remap.done ? "" : " (more on the next sync)"}`);
  } catch (e) {
    notes.push(`Stored scans could not be re-mapped this time: ${errMsg(e).slice(0, 200)}`);
  }
  const continuingRound = conn.syncPassStep === CARRIER_ROUND && !!conn.syncPassStartedAt;
  // Scheduled (incremental) runs only: "Sync now" (retry) and backfills always start a round.
  // The gap is measured from the previous round's start, which lies part-way into its tick (after
  // the Shopify share). The next interval's job arrives about one interval later, give or take
  // that share, so a slack of up to ROUND_GAP_SLACK_MS keeps it from missing its slot (and the
  // round from waiting a whole extra interval).
  const fullGapMs = opts.kind === "incremental" ? (opts.minRoundGapMinutes ?? 0) * 60000 : 0;
  const gapMs = Math.max(0, fullGapMs - Math.min(ROUND_GAP_SLACK_MS, fullGapMs / 3));
  if (!continuingRound && gapMs > 0 && conn.completedWatermark && Date.now() - conn.completedWatermark.getTime() < gapMs) {
    const mins = Math.max(1, Math.ceil((conn.completedWatermark.getTime() + gapMs - Date.now()) / 60000));
    return { runId: "", status: "succeeded", recordsSeen: 0, recordsUpserted: 0, recordsRejected: 0, watermarkAdvanced: false, notes: [...notes, `Every open parcel was checked in the last round; the next round starts in about ${mins} min`], skipped: true, inProgress: false };
  }
  const runId = await startRun(db, conn.id, opts.kind, opts.triggeredBy ?? null, conn.completedWatermark);
  if (!runId) return busyOutcome();
  let seen = 0,
    upserted = 0,
    rejected = 0,
    checked = 0,
    total = 0;
  let stopped = false;
  let transient = 0;
  /** The first carrier problem this run (no AWB, no values), shown as the connection's last error. */
  let firstError: string | undefined;
  let latestEvent: Date | null = null;
  // Continue the saved round, or start a new one now.
  const continuing = conn.syncPassStep === CARRIER_ROUND && !!conn.syncPassStartedAt;
  const roundStart = continuing ? conn.syncPassStartedAt! : new Date();
  let roundChecked = continuing ? (conn.syncPassRecords ?? 0) : 0;
  let roundIssues = continuing ? (conn.syncPassIssues ?? 0) : 0;
  if (!continuing) {
    await db
      .update(s.sourceConnections)
      .set({ syncPassStep: CARRIER_ROUND, syncPassStartedAt: roundStart, syncPassRecords: 0, syncPassIssues: 0, syncCursor: null, syncPassQuery: null, syncPassSince: null, syncPassMaxUpdatedAt: null, syncPassMinCreatedAt: null })
      .where(eq(s.sourceConnections.id, conn.id));
  }
  try {
    if (deadline - clock() < MIN_CALL_MS) throw new SyncBudgetError();
    // forTracking: only a refused key stops tracking; a status-list problem is a note.
    const check = await source.checkConnection({ deadline, forTracking: true });
    if (!check.ok) throw new NotConnectedError(check.error ?? "Connection check failed");
    // Format warnings from the check (structure only, no values) go into the run's notes.
    for (const n of check.coverageNotes ?? []) if (n.startsWith("Status code list not recognised") || n.startsWith("Status code list could not be read")) notes.push(n);
    const mappings = await db.select().from(s.statusMappings).where(eq(s.statusMappings.carrier, source.carrier));
    const recheckSince = new Date(Date.now() - (opts.recheckDays ?? RECHECK_DAYS) * 86400000);
    // Today's window (not the round's start: a round can continue for days after failures).
    const windowStart = opsWindowStart(opts.now ?? new Date());
    const windowIso = windowStart.toISOString();
    const known = await db
      .select({ awb: s.parcels.awb, lastTrackedAt: s.parcels.lastTrackedAt })
      .from(s.parcels)
      .where(
        and(
          eq(s.parcels.carrierAccountId, source.carrierAccountId),
          eq(s.parcels.pieceId, ""),
          // Not final, or final for less than the recheck window (by the final scan's time).
          or(
            notInArray(s.parcels.physicalState, TERMINAL),
            sql`coalesce(${s.parcels.deliveredAt}, ${s.parcels.latestEventAt}) is null`,
            sql`coalesce(${s.parcels.deliveredAt}, ${s.parcels.latestEventAt}) >= ${recheckSince.toISOString()}::timestamptz`,
          ),
          // Inside the operations window: the parcel's order was placed in it, or (no order yet)
          // the parcel itself was booked / added in it.
          or(
            sql`exists (select 1 from orders wo where wo.id = ${s.parcels.orderId} and wo.source_created_at >= ${windowIso}::timestamptz)`,
            and(isNull(s.parcels.orderId), sql`coalesce(${s.parcels.bookedAt}, ${s.parcels.createdAt}) >= ${windowIso}::timestamptz`),
          ),
        ),
      )
      .orderBy(sql`${s.parcels.lastTrackedAt} asc nulls first`, asc(s.parcels.awb));
    const write = async (shipments: NormalizedShipment[], stamp: string[]) => {
      await db.transaction(async (tx) => {
        for (const sh of shipments) {
          const r = await upsertShipment(tx, sh, { carrierAccountId: source.carrierAccountId, carrier: source.carrier, syncRunId: runId, source: source.mode === "demo" ? "fixture" : "api" }, mappings);
          if (r.newEvents) upserted++;
          for (const e of sh.events) if (!latestEvent || e.occurredAt > latestEvent) latestEvent = e.occurredAt;
        }
        if (stamp.length) {
          await tx
            .update(s.parcels)
            .set({ lastTrackedAt: new Date() })
            .where(and(eq(s.parcels.carrierAccountId, source.carrierAccountId), eq(s.parcels.pieceId, ""), inArray(s.parcels.awb, stamp)));
        }
        // Round progress is saved with the batch.
        await tx.update(s.sourceConnections).set({ syncPassRecords: roundChecked, syncPassIssues: roundIssues }).where(eq(s.sourceConnections.id, conn.id));
      });
      seen += shipments.length;
    };
    const listed = new Set<string>();
    let oldSkipped = 0;
    if (source.capabilities.listByDate && source.listShipments) {
      // Never further back than the operations window.
      const since = conn.completedWatermark ? new Date(Math.max(conn.completedWatermark.getTime() - 3600000, windowStart.getTime())) : windowStart;
      let cursor: string | null = null;
      do {
        if (clock() + MIN_CALL_MS > deadline) {
          stopped = true;
          break;
        }
        const page = await source.listShipments({ since, cursor });
        for (const sh of page.shipments) listed.add(sh.awb);
        // A listing returns every shipment with news since `since`, whatever its order's age:
        // parcels of orders placed before the window are skipped (not tracked any more).
        const inWindow = await shipmentsInWindow(db, source.carrierAccountId, page.shipments, windowStart);
        oldSkipped += page.shipments.length - inWindow.length;
        await write(inWindow, inWindow.map((x) => x.awb));
        cursor = page.nextCursor;
      } while (cursor);
      if (oldSkipped) notes.push(`${oldSkipped} parcel(s) of orders older than ${opsWindowDays()} days skipped (not tracked any more)`);
    }
    // Due in this round: not checked since the round started (minus the fresh window).
    const freshMs = opts.kind === "backfill" ? 0 : (opts.freshMinutes ?? 10) * 60000;
    const cutoff = roundStart.getTime() - freshMs;
    const due = known.filter((k) => !k.lastTrackedAt || k.lastTrackedAt.getTime() < cutoff);
    const awbs = [...new Set(due.map((k) => k.awb))].filter((a) => !listed.has(a));
    total = awbs.length;
    if (!stopped && awbs.length && source.capabilities.trackByAwb) {
      let lastBatchMs = 0;
      // The parcel with the most recent scan the carrier sent: lets the adapter tell an AWB the
      // carrier refuses from a refused request (see CarrierSource.trackAwbs). By latest scan, not
      // latest check: a parcel the carrier now refuses is still stamped as checked.
      const [control] = await db
        .select({ awb: s.parcels.awb })
        .from(s.parcels)
        .where(and(eq(s.parcels.carrierAccountId, source.carrierAccountId), eq(s.parcels.pieceId, ""), sql`${s.parcels.lastTrackedAt} is not null`, sql`${s.parcels.latestEventAt} is not null`))
        .orderBy(sql`${s.parcels.latestEventAt} desc`)
        .limit(1);
      for (let i = 0; i < awbs.length; ) {
        // At most what the carrier takes in one call (it can drop mid-run), so a batch is one call.
        const size = Math.max(1, Math.min(opts.batchSize ?? CARRIER_BATCH, source.bulkBatchSize ?? Infinity));
        const t0 = clock();
        if (t0 + Math.max(MIN_CALL_MS, lastBatchMs) > deadline) {
          stopped = true;
          break;
        }
        const batch = awbs.slice(i, i + size);
        i += batch.length;
        let tr: Awaited<ReturnType<CarrierSource["trackAwbs"]>>;
        try {
          tr = await source.trackAwbs(batch, { deadline, controlAwb: control?.awb });
        } catch (e) {
          if (e instanceof SyncBudgetError) {
            stopped = true;
            break;
          }
          throw e;
        }
        for (const nf of tr.notFound) notes.push(`AWB ${nf} not returned by carrier (no change made)`);
        const unreadable: string[] = [];
        for (const er of tr.errors) {
          firstError ??= er.error.replace(/^AWB \S+: /, "").slice(0, 300);
          rejected++;
          notes.push(`AWB ${er.awb}: ${er.error}`);
          if (er.transient) transient++;
          else if (er.awb !== "?") unreadable.push(er.awb);
        }
        const answered = tr.shipments.length + tr.notFound.length + unreadable.length;
        roundChecked += answered;
        roundIssues += unreadable.length;
        // Failed calls are not stamped: those AWBs stay due and are asked again first.
        // Unreadable answers are stamped (asked in this round) so they cannot hold it open.
        await write(tr.shipments, [...tr.shipments.map((x) => x.awb), ...tr.notFound, ...unreadable]);
        checked += answered + tr.errors.filter((er) => er.transient).length;
        lastBatchMs = clock() - t0;
        const answeredAwbs = new Set([...tr.shipments.map((x) => x.awb), ...tr.notFound, ...tr.errors.map((er) => er.awb)].map((a) => a.toUpperCase()));
        if (batch.some((a) => !answeredAwbs.has(a.toUpperCase()))) {
          // The adapter stopped early for the time budget: the rest waits for the next run.
          stopped = true;
          break;
        }
      }
    }
    if (stopped) notes.push(`Checked ${checked} of ${total} parcels — continuing on the next sync`);
    const roundDone = !stopped && transient === 0;
    const status: s.SyncRunStatus = roundDone && rejected === 0 && roundIssues === 0 ? "succeeded" : "partial";
    const now = new Date();
    if (roundDone) notes.push(`Round complete: ${roundChecked} parcel(s) checked${roundIssues ? `, ${roundIssues} answer(s) could not be read` : ""}`);
    await db.update(s.syncRuns).set({ status, finishedAt: now, recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, notes, watermarkAdvanced: roundDone }).where(eq(s.syncRuns.id, runId));
    await db
      .update(s.sourceConnections)
      .set({
        ...(roundDone
          ? {
              lastSuccessAt: now,
              completedWatermark: roundStart,
              lastError: roundIssues ? `Last round: ${roundIssues} AWB answer(s) could not be read (see Recent sync runs).${firstError ? ` First problem: ${firstError}` : ""}` : null,
              syncPassStep: null,
              syncPassStartedAt: null,
              syncPassRecords: null,
              syncPassIssues: null,
            }
          : transient
            ? { lastError: `Partial: ${transient} AWB(s) could not be asked (carrier call failed); they are asked again on the next sync.${firstError ? ` First problem: ${firstError}` : ""}` }
            : roundIssues && firstError
              ? { lastError: `${roundIssues} AWB answer(s) could not be read so far. First problem: ${firstError}` }
              : { lastError: null }),
        sourceDataAt: maxOf(conn.sourceDataAt, latestEvent),
        status: check.status === "connected" ? "connected" : "coverage_incomplete",
      })
      .where(eq(s.sourceConnections.id, conn.id));
    return { runId, status, recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, watermarkAdvanced: roundDone, notes, inProgress: !roundDone };
  } catch (e) {
    if (e instanceof SyncBudgetError) {
      notes.push("No time left in this run — continuing on the next sync");
      await db.update(s.syncRuns).set({ status: "partial", finishedAt: new Date(), notes }).where(eq(s.syncRuns.id, runId));
      return { runId, status: "partial", recordsSeen: 0, recordsUpserted: 0, recordsRejected: 0, watermarkAdvanced: false, notes, inProgress: true };
    }
    const msg = errMsg(e);
    await db.update(s.syncRuns).set({ status: "failed", finishedAt: new Date(), error: msg, notes }).where(eq(s.syncRuns.id, runId));
    await db
      .update(s.sourceConnections)
      .set({ lastError: msg, status: e instanceof NotConnectedError && !conn.lastSuccessAt ? "not_connected" : "error" })
      .where(eq(s.sourceConnections.id, conn.id));
    return { runId, status: "failed", recordsSeen: seen, recordsUpserted: upserted, recordsRejected: rejected, watermarkAdvanced: false, error: msg, notes };
  }
}

/**
 * The listed shipments whose parcel is inside the operations window: its order was placed in
 * the window, or (no order yet) the parcel was booked / added in it. A shipment for a parcel
 * not seen before counts by the carrier's booking date (unknown: kept, it is new to us).
 */
async function shipmentsInWindow(db: DB, carrierAccountId: string, shipments: NormalizedShipment[], windowStart: Date): Promise<NormalizedShipment[]> {
  if (!shipments.length) return [];
  const key = (sh: NormalizedShipment) => (sh.pieceId && sh.parentAwb ? sh.parentAwb : sh.awb).trim().toUpperCase();
  const awbs = [...new Set(shipments.map(key))];
  const rows = await db
    .select({ awb: s.parcels.awb, orderId: s.parcels.orderId, bookedAt: s.parcels.bookedAt, createdAt: s.parcels.createdAt, orderCreatedAt: s.orders.sourceCreatedAt })
    .from(s.parcels)
    .leftJoin(s.orders, eq(s.orders.id, s.parcels.orderId))
    .where(and(eq(s.parcels.carrierAccountId, carrierAccountId), eq(s.parcels.pieceId, ""), inArray(s.parcels.awb, awbs)));
  const byAwb = new Map(rows.map((r) => [r.awb.toUpperCase(), r]));
  const start = windowStart.getTime();
  return shipments.filter((sh) => {
    const p = byAwb.get(key(sh));
    if (!p) return !sh.bookedAt || sh.bookedAt.getTime() >= start;
    if (p.orderId) return !!p.orderCreatedAt && p.orderCreatedAt.getTime() >= start;
    return (p.bookedAt ?? p.createdAt).getTime() >= start;
  });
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

export { inArray, lt, sql };
