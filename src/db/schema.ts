/**
 * Baby Brezza Dispatch Control — relational schema.
 *
 * Design rules (see docs/DATA_MODEL.md):
 *  - Stable internal UUID keys plus external IDs. Storefront order numbers are for
 *    display/search only; uniqueness is always (store_id, shopify_order_id).
 *  - The fulfillment unit is an `obligation`: store + Shopify order + Shopify line +
 *    physical component SKU.
 *  - Facts (orders, lines, parcels, carrier events, allocations, evidence, holds) are
 *    stored as received. Derived state on obligations is recomputed by the
 *    reconciliation engine and never edited directly by the UI.
 *  - No customer names, contact details, street addresses, payment details or
 *    government IDs are stored. Consignee ID is reduced to a status.
 */
import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  uuid,
  numeric,
  date,
  uniqueIndex,
  index,
  serial,
  bigserial,
  bigint,
  doublePrecision,
  customType,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();

// ---------------------------------------------------------------------------
// Organisation, users, sessions
// ---------------------------------------------------------------------------

export type Role = "warehouse" | "dispatch" | "customer_service" | "ops_manager" | "admin" | "openclaw_agent";

export const stores = pgTable(
  "stores",
  {
    /** Short immutable slug, e.g. 'me', 'ksa' (new stores: ^[a-z][a-z0-9]{1,9}$). */
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** The store's xxx.myshopify.com address (lower case). ME/KSA may still use SHOPIFY_*_SHOP_DOMAIN. */
    shopDomain: text("shop_domain"),
    currency: text("currency").notNull(),
    orderPrefix: text("order_prefix").notNull().default("#"),
    /** ISO-2 country the store sells in, e.g. 'AE'. */
    country: text("country"),
    /** Short country name for labels, e.g. 'UAE', 'Saudi'. */
    countryLabel: text("country_label"),
    timezone: text("timezone"),
    /** Warehouse and carrier account the store ships with when nothing else decides. */
    defaultWarehouseId: text("default_warehouse_id").references(() => warehouses.id),
    defaultCarrierAccountId: text("default_carrier_account_id").references(() => carrierAccounts.id),
    /** Carrier used when an order matches no lane (KSA: geohaul, ME: smsa). */
    defaultCarrier: text("default_carrier").$type<Carrier>(),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("stores_shop_domain_uq").on(sql`lower(${t.shopDomain})`)],
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    role: text("role").$type<Role>().notNull(),
    passwordHash: text("password_hash").notNull(),
    active: boolean("active").notNull().default(true),
    failedLogins: integer("failed_logins").notNull().default(0),
    lockedUntil: ts("locked_until"),
    lastLoginAt: ts("last_login_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_email_uq").on(sql`lower(${t.email})`)],
);

export const userStores = pgTable(
  "user_stores",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    storeId: text("store_id").notNull().references(() => stores.id),
  },
  (t) => [uniqueIndex("user_stores_uq").on(t.userId, t.storeId)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(), // sha256 of the cookie token
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    lastSeenAt: ts("last_seen_at"),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

/**
 * Hashed bearer tokens for the agent API (e.g. the owner's OpenClaw agent "ALEX").
 * Scopes: "read" (dispatch state, GET only) and "process" (collect processing requests and
 * report results of work the agent did with its own tools). Existing tokens are read-only.
 */
export type ApiTokenScope = "read" | "process";
export const apiTokens = pgTable("api_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  label: text("label").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  userId: uuid("user_id").notNull().references(() => users.id), // scope = this user's role + stores
  createdBy: uuid("created_by").references(() => users.id),
  scopes: jsonb("scopes").$type<ApiTokenScope[]>().notNull().default(["read"]),
  lastUsedAt: ts("last_used_at"),
  revokedAt: ts("revoked_at"),
  createdAt: createdAt(),
});

/**
 * Bearer keys a scheduler (Supabase pg_cron + pg_net) sends to GET /api/cron/tick, besides
 * CRON_SECRET. Only the SHA-256 (hex) of a key is stored here; the key itself is generated
 * inside Postgres and kept only in Supabase Vault (docs/DEPLOY.md §3), so it is never typed,
 * pasted, logged or returned. A revoked key is refused at once.
 */
export const schedulerKeys = pgTable("scheduler_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  label: text("label").notNull(),
  keySha256: text("key_sha256").notNull().unique(),
  /** Last accepted tick (written at most once a minute). */
  lastUsedAt: ts("last_used_at"),
  revokedAt: ts("revoked_at"),
  createdAt: createdAt(),
});

/**
 * One row per authorised automatic tick (src/app/api/cron/tick/route.ts): when it ran, which
 * caller (pg_cron key label, Vercel cron, GitHub Actions …), what it did (job count, time) and
 * whether it failed. Settings shows the latest one ("Last automatic sync"); no secrets, no
 * customer data. Pruned to 14 days by the daily prune job.
 */
export const schedulerTicks = pgTable(
  "scheduler_ticks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
    /** 'key:<label>' (scheduler key) or 'cron_secret:<caller>' (vercel-cron, github, other). */
    via: text("via").notNull(),
    daily: boolean("daily").notNull().default(false),
    jobsRun: integer("jobs_run").notNull().default(0),
    created: jsonb("created").$type<string[]>().notNull().default([]),
    ms: integer("ms"),
    /** Error class/message of a tick that failed (no secrets). */
    error: text("error"),
  },
  (t) => [index("scheduler_ticks_started_idx").on(t.startedAt)],
);

// ---------------------------------------------------------------------------
// Network: warehouses, carriers, lanes, calendars
// ---------------------------------------------------------------------------

export const warehouses = pgTable("warehouses", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  country: text("country").notNull(),
  timezone: text("timezone").notNull().default("Asia/Dubai"),
});

export type Carrier = "smsa" | "geohaul";

export const carrierAccounts = pgTable("carrier_accounts", {
  id: text("id").primaryKey(), // e.g. 'smsa-uae'
  carrier: text("carrier").$type<Carrier>().notNull(),
  label: text("label").notNull(),
  warehouseId: text("warehouse_id").references(() => warehouses.id),
  /** Stores whose order references may appear on this account's AWBs. */
  storeIds: jsonb("store_ids").$type<string[]>().notNull().default([]),
  /** Reference prefix convention on AWBs per store id, e.g. {"me":"ME-","ksa":"KSA-"}. Unverified until confirmed. */
  referencePrefixes: jsonb("reference_prefixes").$type<Record<string, string>>().notNull().default({}),
});

export const lanes = pgTable("lanes", {
  id: text("id").primaryKey(), // e.g. 'smsa-uae:AE'
  carrierAccountId: text("carrier_account_id").notNull().references(() => carrierAccounts.id),
  warehouseId: text("warehouse_id").notNull().references(() => warehouses.id),
  destinationCountry: text("destination_country").notNull(),
  label: text("label").notNull(),
  active: boolean("active").notNull().default(true),
  /** Countries where the carrier requires a consignee ID (e.g. OM). */
  requiresConsigneeId: boolean("requires_consignee_id").notNull().default(false),
});

export interface CalendarDay {
  open: boolean;
  /** Batch run start times, local HH:MM. */
  batches: string[];
  /** Carrier handover cutoff, local HH:MM. */
  cutoff: string | null;
}
export interface CalendarConfig {
  days: Record<"mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun", CalendarDay>;
  holidays: string[]; // YYYY-MM-DD closed dates
}

/** Versioned working-day calendar per carrier account + warehouse (+ optional lane). */
export const carrierCalendars = pgTable(
  "carrier_calendars",
  {
    id: serial("id").primaryKey(),
    carrierAccountId: text("carrier_account_id").notNull().references(() => carrierAccounts.id),
    warehouseId: text("warehouse_id").notNull().references(() => warehouses.id),
    laneId: text("lane_id").references(() => lanes.id),
    version: integer("version").notNull(),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    timezone: text("timezone").notNull().default("Asia/Dubai"),
    config: jsonb("config").$type<CalendarConfig>().notNull(),
    verified: boolean("verified").notNull().default(false),
    notes: text("notes"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("calendar_version_uq").on(t.carrierAccountId, t.warehouseId, sql`coalesce(${t.laneId}, '')`, t.version)],
);

// ---------------------------------------------------------------------------
// Catalog & bundle component map
// ---------------------------------------------------------------------------

export const skus = pgTable("skus", {
  sku: text("sku").primaryKey(),
  title: text("title").notNull(),
  category: text("category").notNull().default("other"), // washer | formula_maker | consumable | bundle | other
  hsCode: text("hs_code"),
  countryOfOrigin: text("country_of_origin"),
  /** Standalone declared value per currency, e.g. {"AED": "899.00","KWD":"75.000"}. */
  standaloneValue: jsonb("standalone_value").$type<Record<string, string>>().notNull().default({}),
  isPhysical: boolean("is_physical").notNull().default(true),
});

export type BundlePolicy = "none" | "fpa_washer_split" | "partial_release";

export const bundleComponents = pgTable(
  "bundle_components",
  {
    id: serial("id").primaryKey(),
    parentSku: text("parent_sku").notNull(),
    componentSku: text("component_sku").notNull().references(() => skus.sku),
    qtyPerUnit: integer("qty_per_unit").notNull(),
    /** Approved exception policy for the parent bundle. */
    policy: text("policy").$type<BundlePolicy>().notNull().default("partial_release"),
    version: integer("version").notNull().default(1),
    active: boolean("active").notNull().default(true),
  },
  (t) => [uniqueIndex("bundle_component_uq").on(t.parentSku, t.componentSku, t.version)],
);

// ---------------------------------------------------------------------------
// Source connections & sync runs
// ---------------------------------------------------------------------------

export type ConnectionStatus = "not_connected" | "connected" | "coverage_incomplete" | "error" | "stale";
export type ConnectionMode = "demo" | "live" | "disabled";

export const sourceConnections = pgTable("source_connections", {
  id: text("id").primaryKey(), // 'shopify-<storeId>', '<carrierAccountId>' (e.g. 'smsa-uae'), 'warehouse'
  kind: text("kind").$type<"shopify" | "smsa" | "geohaul" | "warehouse">().notNull(),
  label: text("label").notNull(),
  storeId: text("store_id").references(() => stores.id),
  carrierAccountId: text("carrier_account_id").references(() => carrierAccounts.id),
  mode: text("mode").$type<ConnectionMode>().notNull().default("disabled"),
  status: text("status").$type<ConnectionStatus>().notNull().default("not_connected"),
  endpointVerified: boolean("endpoint_verified").notNull().default(false),
  identity: jsonb("identity").$type<Record<string, unknown>>(),
  lastSuccessAt: ts("last_success_at"),
  lastAttemptAt: ts("last_attempt_at"),
  lastError: text("last_error"),
  /** Newest source-side timestamp in the published dataset (e.g. max order updatedAt). */
  sourceDataAt: ts("source_data_at"),
  /** Oldest source record date covered by any completed backfill/import. */
  oldestCoveredAt: ts("oldest_covered_at"),
  /** Completed watermark. Only advanced by fully successful runs. */
  completedWatermark: ts("completed_watermark"),
  coverageNotes: text("coverage_notes"),
  staleAfterMinutes: integer("stale_after_minutes").notNull().default(90),
  /*
   * Resumable Shopify sync pass (src/sync/engine.ts). A pass reads one or more steps
   * (e.g. "orders placed in the last 90 days") page by page within a time
   * budget; progress is saved after every page so the next run continues instead of
   * restarting. All null when no pass is in progress.
   */
  /** Current step: 'initial_recent' | 'incremental' | 'full' (Shopify) or 'carrier_round'. Every Shopify step reads only orders placed in the operations window. */
  syncPassStep: text("sync_pass_step"),
  /** Shopify page cursor (endCursor) to continue the current step from. */
  syncCursor: text("sync_cursor"),
  /** The exact Shopify order search string of the current step (diagnostics). */
  syncPassQuery: text("sync_pass_query"),
  /** Lower bound of the time-window step (updated_at:>=). */
  syncPassSince: ts("sync_pass_since"),
  /**
   * The created_at floor sent to Shopify for this pass, fixed when the pass starts so a pass that
   * continues on a later day keeps its page position (the writer still applies today's window).
   */
  syncPassCreatedSince: ts("sync_pass_created_since"),
  syncPassStartedAt: ts("sync_pass_started_at"),
  /** Running max order updatedAt of the window step — becomes the watermark when the pass completes. */
  syncPassMaxUpdatedAt: ts("sync_pass_max_updated_at"),
  syncPassMinCreatedAt: ts("sync_pass_min_created_at"),
  /** Orders read so far in this pass. */
  syncPassRecords: integer("sync_pass_records"),
  /** Rejected or incomplete records so far in this pass (they go on the re-read list; the watermark still advances). */
  syncPassIssues: integer("sync_pass_issues"),
  /** Last page size that worked (Shopify cost and time), so a run does not start small again. */
  syncPageSize: integer("sync_page_size"),
  /** Measured time per order (fetch + save) of the last page, to size the next run's first page. */
  syncOrderMs: integer("sync_order_ms"),
  /**
   * Orders a pass could not read completely (schema-rejected, or more lines than one read):
   * re-read one by one on later runs and shown on the Sources page. Never blocks the watermark.
   */
  syncRetryOrders: jsonb("sync_retry_orders").$type<SyncRetryOrder[]>(),
});

export interface SyncRetryOrder {
  /** Shopify order GID. */
  id: string;
  /** Order number when known (display only), else the GID. */
  label: string;
  reason: string;
  /** Re-read attempts so far (automatic re-reads stop at a small limit; the entry stays visible). */
  attempts: number;
  firstSeenAt: string;
}

export type SyncRunStatus = "queued" | "running" | "succeeded" | "partial" | "failed";

export const syncRuns = pgTable(
  "sync_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: text("connection_id").notNull().references(() => sourceConnections.id),
    kind: text("kind").$type<"backfill" | "incremental" | "import" | "retry" | "track">().notNull(),
    status: text("status").$type<SyncRunStatus>().notNull().default("running"),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
    cursorFrom: ts("cursor_from"),
    cursorTo: ts("cursor_to"),
    pages: integer("pages").notNull().default(0),
    recordsSeen: integer("records_seen").notNull().default(0),
    recordsUpserted: integer("records_upserted").notNull().default(0),
    recordsRejected: integer("records_rejected").notNull().default(0),
    retries: integer("retries").notNull().default(0),
    watermarkAdvanced: boolean("watermark_advanced").notNull().default(false),
    error: text("error"),
    notes: jsonb("notes").$type<string[]>().notNull().default([]),
    triggeredBy: uuid("triggered_by").references(() => users.id),
  },
  (t) => [
    index("sync_runs_conn_idx").on(t.connectionId, t.startedAt),
    // At most one live run per source: the engine's claim inserts the run row and treats a
    // unique violation as "another sync of this source is running" (atomic, pooler-safe).
    uniqueIndex("sync_runs_one_running_uq").on(t.connectionId).where(sql`${t.status} = 'running'`),
  ],
);

export const jobs = pgTable(
  "jobs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status").$type<"queued" | "running" | "done" | "failed">().notNull().default("queued"),
    runAt: ts("run_at").notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    lockedAt: ts("locked_at"),
    lockedBy: text("locked_by"),
    lastError: text("last_error"),
    dedupeKey: text("dedupe_key"),
    createdAt: createdAt(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    index("jobs_queue_idx").on(t.status, t.runAt),
    uniqueIndex("jobs_dedupe_uq").on(t.dedupeKey).where(sql`${t.status} in ('queued','running')`),
  ],
);

// ---------------------------------------------------------------------------
// Shopify demand
// ---------------------------------------------------------------------------

export type ConsigneeIdStatus = "not_required" | "present" | "missing" | "invalid" | "unverified";

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: text("store_id").notNull().references(() => stores.id),
    shopifyOrderId: text("shopify_order_id").notNull(),
    orderNumber: text("order_number").notNull(), // storefront name, e.g. "#1001" — display only
    sourceCreatedAt: ts("source_created_at").notNull(),
    sourceUpdatedAt: ts("source_updated_at").notNull(),
    processedAt: ts("processed_at"),
    test: boolean("test").notNull().default(false),
    cancelledAt: ts("cancelled_at"),
    cancelReason: text("cancel_reason"),
    financialStatus: text("financial_status"), // Shopify displayFinancialStatus
    paymentClearedAt: ts("payment_cleared_at"),
    isCod: boolean("is_cod").notNull().default(false),
    codApproved: boolean("cod_approved").notNull().default(false),
    shopifyFulfillmentStatus: text("shopify_fulfillment_status"),
    shippingCountry: text("shipping_country"),
    shippingCity: text("shipping_city"),
    shippingValid: boolean("shipping_valid").notNull().default(true),
    shippingIssue: text("shipping_issue"),
    consigneeIdStatus: text("consignee_id_status").$type<ConsigneeIdStatus>().notNull().default("not_required"),
    warehouseId: text("warehouse_id").references(() => warehouses.id),
    laneId: text("lane_id").references(() => lanes.id),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    preorderMeta: jsonb("preorder_meta").$type<Record<string, string> | null>(),
    sourceHash: text("source_hash"),
    /** Last time this order was read from Shopify by the periodic re-check of open orders (src/sync/engine.ts). */
    shopifyCheckedAt: ts("shopify_checked_at"),
    importedVia: text("imported_via").$type<"api" | "csv_import" | "fixture">().notNull().default("api"),
    lastSyncRunId: uuid("last_sync_run_id"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("orders_store_shopify_uq").on(t.storeId, t.shopifyOrderId),
    index("orders_number_idx").on(t.orderNumber),
    // Every operations read is limited to orders placed in the last 90 days (src/domain/window.ts).
    index("orders_store_created_idx").on(t.storeId, t.sourceCreatedAt),
  ],
);

export const orderLines = pgTable(
  "order_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
    storeId: text("store_id").notNull().references(() => stores.id),
    shopifyLineId: text("shopify_line_id").notNull(),
    variantId: text("variant_id"),
    sku: text("sku"),
    title: text("title").notNull(),
    quantity: integer("quantity").notNull(), // original ordered quantity
    currentQuantity: integer("current_quantity").notNull(), // after removals (refund w/ removal, edits, cancel)
    unfulfilledQuantity: integer("unfulfilled_quantity").notNull(),
    shopifyFulfilledQuantity: integer("shopify_fulfilled_quantity").notNull().default(0),
    refundedQuantity: integer("refunded_quantity").notNull().default(0), // informational; already reflected in currentQuantity
    requiresShipping: boolean("requires_shipping").notNull().default(true),
    isPreorder: boolean("is_preorder").notNull().default(false),
    unitPrice: numeric("unit_price", { precision: 12, scale: 3 }),
    currency: text("currency"),
    lineGroupSku: text("line_group_sku"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("order_lines_store_line_uq").on(t.storeId, t.shopifyLineId), index("order_lines_order_idx").on(t.orderId)],
);

/** Shopify fulfillment records (administrative). Not proof of physical handover. */
export const shopifyFulfillments = pgTable(
  "shopify_fulfillments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
    storeId: text("store_id").notNull(),
    shopifyFulfillmentId: text("shopify_fulfillment_id").notNull(),
    status: text("status"),
    createdAtSource: ts("created_at_source"),
    trackingCompany: text("tracking_company"),
    trackingNumbers: jsonb("tracking_numbers").$type<string[]>().notNull().default([]),
    lineItems: jsonb("line_items").$type<{ shopifyLineId: string; quantity: number }[]>().notNull().default([]),
    /** Shopify Fulfillment.displayStatus (e.g. IN_TRANSIT, OUT_FOR_DELIVERY, DELIVERED); read by queries only. */
    displayStatus: text("display_status"),
    inTransitAt: ts("in_transit_at"),
    deliveredAt: ts("delivered_at"),
    estimatedDeliveryAt: ts("estimated_delivery_at"),
  },
  (t) => [uniqueIndex("shopify_fulfillments_uq").on(t.storeId, t.shopifyFulfillmentId)],
);

// ---------------------------------------------------------------------------
// Obligations — the fulfillment unit
// ---------------------------------------------------------------------------

export type ObligationStatus =
  | "blocked"
  | "on_hold"
  | "preorder"
  | "ready"
  | "booked_no_pickup"
  | "handed_over"
  | "delivered"
  | "carrier_exception"
  | "canceled_refunded"
  | "needs_review";

export const obligations = pgTable(
  "obligations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: text("store_id").notNull().references(() => stores.id),
    orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
    lineId: uuid("line_id").notNull().references(() => orderLines.id, { onDelete: "cascade" }),
    componentSku: text("component_sku").notNull(),
    componentTitle: text("component_title").notNull(),
    qtyPerUnit: integer("qty_per_unit").notNull().default(1),
    isBundleComponent: boolean("is_bundle_component").notNull().default(false),
    bundlePolicy: text("bundle_policy").$type<BundlePolicy>().notNull().default("none"),
    isWasher: boolean("is_washer").notNull().default(false),
    // --- derived by reconciliation (never edited by UI) ---
    orderedQty: integer("ordered_qty").notNull().default(0),
    canceledQty: integer("canceled_qty").notNull().default(0),
    closedByEvidenceQty: integer("closed_by_evidence_qty").notNull().default(0),
    packedQty: integer("packed_qty").notNull().default(0),
    bookedQty: integer("booked_qty").notNull().default(0),
    handedOverQty: integer("handed_over_qty").notNull().default(0),
    deliveredQty: integer("delivered_qty").notNull().default(0),
    stillOwedQty: integer("still_owed_qty").notNull().default(0),
    status: text("status").$type<ObligationStatus>().notNull().default("blocked"),
    shopifyState: text("shopify_state").$type<"unfulfilled" | "partial" | "fulfilled" | "removed">().notNull().default("unfulfilled"),
    eligibilityState: text("eligibility_state").notNull().default("blocked"),
    physicalState: text("physical_state").notNull().default("none"),
    deliveryState: text("delivery_state").notNull().default("none"),
    blockedReasons: jsonb("blocked_reasons").$type<string[]>().notNull().default([]),
    /** Sticky: set the first time the line became dispatch-eligible. Never moved later by relabeling. */
    firstEligibleAt: ts("first_eligible_at"),
    dueBy: ts("due_by"),
    calendarVersionId: integer("calendar_version_id"),
    runDate: date("run_date", { mode: "string" }),
    runSlot: text("run_slot"),
    handedOverAt: ts("handed_over_at"),
    handedOverOnTime: boolean("handed_over_on_time"),
    reconciledAt: ts("reconciled_at"),
    // --- workflow (human) ---
    ownerUserId: uuid("owner_user_id").references(() => users.id),
    nextAction: text("next_action"),
    nextActionDueAt: ts("next_action_due_at"),
    fpaExceptionRecordedAt: ts("fpa_exception_recorded_at"),
    fpaExceptionRecordedBy: uuid("fpa_exception_recorded_by").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("obligations_line_component_uq").on(t.lineId, t.componentSku),
    index("obligations_status_idx").on(t.status),
    index("obligations_store_idx").on(t.storeId),
    index("obligations_sku_idx").on(t.componentSku),
    index("obligations_order_idx").on(t.orderId),
  ],
);

/**
 * Split fulfillment of a bundle line: which components ship now and which stay owed.
 * Recorded in-app before the existing workflow marks anything fulfilled in Shopify.
 * This app never writes to Shopify.
 */
export const fulfillmentSplits = pgTable(
  "fulfillment_splits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: text("store_id").notNull(),
    orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
    lineId: uuid("line_id").notNull().references(() => orderLines.id, { onDelete: "cascade" }),
    policyApplied: text("policy_applied").$type<"fpa_washer_split" | "partial_release" | "lead_approved">().notNull(),
    /** [{componentSku, qty}] shipping now */
    shipNow: jsonb("ship_now").$type<{ componentSku: string; qty: number }[]>().notNull(),
    /** [{componentSku, qty}] remaining owed after this split */
    deferred: jsonb("deferred").$type<{ componentSku: string; qty: number }[]>().notNull(),
    reason: text("reason").notNull(),
    shipNowAwb: text("ship_now_awb"),
    /** For FPA-only dispatch: the standalone value that must be declared on the AWB. */
    requiredDeclaredValue: numeric("required_declared_value", { precision: 12, scale: 3 }),
    requiredDeclaredCurrency: text("required_declared_currency"),
    status: text("status").$type<"recorded" | "approved" | "voided">().notNull().default("recorded"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
    approvedBy: uuid("approved_by").references(() => users.id),
    approvedAt: ts("approved_at"),
  },
  (t) => [index("fulfillment_splits_line_idx").on(t.lineId)],
);

export const preorders = pgTable("preorders", {
  id: uuid("id").primaryKey().defaultRandom(),
  obligationId: uuid("obligation_id").notNull().unique().references(() => obligations.id, { onDelete: "cascade" }),
  storeId: text("store_id").notNull(),
  units: integer("units").notNull(),
  originalPromisedDate: date("original_promised_date", { mode: "string" }),
  currentPromisedDate: date("current_promised_date", { mode: "string" }),
  nextReviewAt: ts("next_review_at"),
  reason: text("reason"),
  ownerUserId: uuid("owner_user_id").references(() => users.id),
  reservationStatus: text("reservation_status").$type<"unreserved" | "reserved" | "allocated" | "released">().notNull().default("unreserved"),
  releasedAt: ts("released_at"),
  releasedBy: uuid("released_by").references(() => users.id),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Physical: parcels, carrier events, allocations
// ---------------------------------------------------------------------------

export type ParcelMatchStatus = "matched" | "unmatched" | "ambiguous" | "conflict";
export type CanonicalStatus =
  | "label_created"
  | "picked_up"
  | "in_transit"
  | "out_for_delivery"
  | "delivered"
  | "delivery_failed"
  | "returned"
  | "exception"
  | "notification"
  | "unknown";

export const parcels = pgTable(
  "parcels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    carrierAccountId: text("carrier_account_id").notNull().references(() => carrierAccounts.id),
    carrier: text("carrier").$type<Carrier>().notNull(),
    awb: text("awb").notNull(),
    pieceId: text("piece_id").notNull().default(""), // '' = shipment/master level
    parentParcelId: uuid("parent_parcel_id"),
    pieceCount: integer("piece_count"),
    reference: text("reference"), // raw order reference as sent to carrier
    storeId: text("store_id").references(() => stores.id),
    orderId: uuid("order_id").references(() => orders.id),
    matchStatus: text("match_status").$type<ParcelMatchStatus>().notNull().default("unmatched"),
    matchBasis: text("match_basis"),
    bookedAt: ts("booked_at"),
    declaredValue: numeric("declared_value", { precision: 12, scale: 3 }),
    declaredCurrency: text("declared_currency"),
    destinationCountry: text("destination_country"),
    referenceOnly: boolean("reference_only").notNull().default(false), // label copy, not a new dispatch
    // derived from events
    physicalState: text("physical_state").$type<CanonicalStatus | "booked" | "none">().notNull().default("booked"),
    handoverAt: ts("handover_at"),
    handoverBasis: text("handover_basis").$type<"carrier_scan" | "lead_reviewed_proof" | null>(),
    handoverEventId: uuid("handover_event_id"),
    deliveredAt: ts("delivered_at"),
    exceptionOpen: boolean("exception_open").notNull().default(false),
    latestEventAt: ts("latest_event_at"),
    latestEventCode: text("latest_event_code"),
    latestEventDescription: text("latest_event_description"),
    source: text("source").$type<"api" | "fixture" | "manual" | "shopify_tracking">().notNull().default("api"),
    labelFileRef: text("label_file_ref"),
    lastSyncRunId: uuid("last_sync_run_id"),
    /** When the carrier was last asked about this AWB; carrier sync checks the oldest first. */
    lastTrackedAt: ts("last_tracked_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("parcels_account_awb_piece_uq").on(t.carrierAccountId, t.awb, t.pieceId),
    index("parcels_awb_idx").on(t.awb),
    index("parcels_order_idx").on(t.orderId),
  ],
);

export const carrierEvents = pgTable(
  "carrier_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    parcelId: uuid("parcel_id").notNull().references(() => parcels.id, { onDelete: "cascade" }),
    carrierAccountId: text("carrier_account_id").notNull(),
    awb: text("awb").notNull(),
    pieceId: text("piece_id").notNull().default(""),
    dedupeKey: text("dedupe_key").notNull(),
    rawCode: text("raw_code").notNull(),
    rawDescription: text("raw_description"),
    mappedStatus: text("mapped_status").$type<CanonicalStatus>().notNull(),
    mappingVerified: boolean("mapping_verified").notNull().default(false),
    occurredAt: ts("occurred_at").notNull(),
    sourceTimezone: text("source_timezone"),
    sourceLocalTime: text("source_local_time"),
    location: text("location"),
    receivedAt: ts("received_at").notNull().defaultNow(),
    syncRunId: uuid("sync_run_id"),
  },
  (t) => [uniqueIndex("carrier_events_dedupe_uq").on(t.carrierAccountId, t.dedupeKey), index("carrier_events_parcel_idx").on(t.parcelId)],
);

export const statusMappings = pgTable(
  "status_mappings",
  {
    id: serial("id").primaryKey(),
    carrier: text("carrier").$type<Carrier>().notNull(),
    rawCode: text("raw_code").notNull(),
    mappedStatus: text("mapped_status").$type<CanonicalStatus>().notNull(),
    verified: boolean("verified").notNull().default(false),
    source: text("source"), // where the mapping came from
    verifiedBy: uuid("verified_by").references(() => users.id),
    verifiedAt: ts("verified_at"),
    notes: text("notes"),
  },
  (t) => [uniqueIndex("status_mappings_uq").on(t.carrier, t.rawCode)],
);

export const evidence = pgTable(
  "evidence",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind")
      .$type<
        | "packing_manifest"
        | "handover_proof"
        | "shipment_receipt"
        | "stock_notice"
        | "refund_confirmation"
        | "cancellation_confirmation"
        | "ledger_import"
        | "awb_label"
        | "note"
      >()
      .notNull(),
    storeId: text("store_id"),
    orderId: uuid("order_id").references(() => orders.id),
    parcelId: uuid("parcel_id").references(() => parcels.id),
    obligationId: uuid("obligation_id").references(() => obligations.id),
    summary: text("summary").notNull(),
    fileRef: text("file_ref"),
    externalUrl: text("external_url"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    submittedBy: uuid("submitted_by").references(() => users.id),
    submittedAt: ts("submitted_at").notNull().defaultNow(),
    reviewStatus: text("review_status").$type<"pending" | "accepted" | "rejected">().notNull().default("pending"),
    reviewedBy: uuid("reviewed_by").references(() => users.id),
    reviewedAt: ts("reviewed_at"),
    reviewNote: text("review_note"),
  },
  (t) => [index("evidence_order_idx").on(t.orderId), index("evidence_parcel_idx").on(t.parcelId)],
);

/** logistics_confirmation: the Logistics coordinator confirmed which SKUs went in a KSA AWB. */
export type AllocationSource = "packing_manifest" | "warehouse_confirmation" | "ledger_import" | "logistics_confirmation";

/** Parcel-to-component binding from trusted packing evidence. Quantities count once per manifest line. */
export const allocations = pgTable(
  "allocations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    parcelId: uuid("parcel_id").notNull().references(() => parcels.id),
    obligationId: uuid("obligation_id").notNull().references(() => obligations.id),
    qty: integer("qty").notNull(),
    source: text("source").$type<AllocationSource>().notNull(),
    manifestLineRef: text("manifest_line_ref").notNull(),
    evidenceId: uuid("evidence_id").references(() => evidence.id),
    status: text("status").$type<"active" | "voided">().notNull().default("active"),
    confirmedBy: uuid("confirmed_by").references(() => users.id),
    confirmedAt: ts("confirmed_at").notNull().defaultNow(),
    voidedBy: uuid("voided_by").references(() => users.id),
    voidReason: text("void_reason"),
  },
  (t) => [
    uniqueIndex("allocations_manifest_uq").on(t.obligationId, t.manifestLineRef).where(sql`${t.status} = 'active'`),
    index("allocations_parcel_idx").on(t.parcelId),
  ],
);

// ---------------------------------------------------------------------------
// Holds, stock notices, restock proposals
// ---------------------------------------------------------------------------

export const stockNotices = pgTable("stock_notices", {
  id: uuid("id").primaryKey().defaultRandom(),
  sku: text("sku").notNull(),
  warehouseId: text("warehouse_id").notNull().references(() => warehouses.id),
  kind: text("kind").$type<"out_of_stock" | "restock">().notNull(),
  qtyAvailable: integer("qty_available"),
  effectiveAt: ts("effective_at").notNull(),
  active: boolean("active").notNull().default(true),
  notes: text("notes"),
  approvedBy: uuid("approved_by").references(() => users.id),
  approvedAt: ts("approved_at"),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
  closedAt: ts("closed_at"),
});

export const holds = pgTable("holds", {
  id: uuid("id").primaryKey().defaultRandom(),
  scope: text("scope").$type<"obligation" | "order">().notNull(),
  obligationId: uuid("obligation_id").references(() => obligations.id),
  orderId: uuid("order_id").references(() => orders.id),
  storeId: text("store_id"),
  reasonCode: text("reason_code").notNull(), // declared_value_correction | refund_pending | customer_request | address | stop_shipment | other
  reason: text("reason").notNull(),
  qty: integer("qty"),
  active: boolean("active").notNull().default(true),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
  confirmedBy: uuid("confirmed_by").references(() => users.id),
  confirmedAt: ts("confirmed_at"),
  releasedBy: uuid("released_by").references(() => users.id),
  releasedAt: ts("released_at"),
  releaseNote: text("release_note"),
}, (t) => [
  index("holds_order_idx").on(t.orderId),
  index("holds_obligation_idx").on(t.obligationId),
]);

export const restockProposals = pgTable("restock_proposals", {
  id: uuid("id").primaryKey().defaultRandom(),
  stockNoticeId: uuid("stock_notice_id").notNull().references(() => stockNotices.id),
  obligationId: uuid("obligation_id").notNull().references(() => obligations.id),
  rank: integer("rank").notNull(),
  qty: integer("qty").notNull(),
  checks: jsonb("checks").$type<Record<string, { ok: boolean; detail: string }>>().notNull(),
  outcome: text("outcome").$type<"propose_release" | "skip">().notNull(),
  status: text("status").$type<"proposed" | "approved" | "rejected" | "superseded">().notNull().default("proposed"),
  decidedBy: uuid("decided_by").references(() => users.id),
  decidedAt: ts("decided_at"),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------
// Imports (ledger, manifests, historical Shopify CSV)
// ---------------------------------------------------------------------------

export const importBatches = pgTable("import_batches", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").$type<"washer_ledger" | "packing_manifest" | "shopify_orders_csv">().notNull(),
  filename: text("filename").notNull(),
  storeId: text("store_id"),
  status: text("status").$type<"succeeded" | "partial" | "failed">().notNull(),
  rowsTotal: integer("rows_total").notNull().default(0),
  rowsAccepted: integer("rows_accepted").notNull().default(0),
  rowsRejected: integer("rows_rejected").notNull().default(0),
  errors: jsonb("errors").$type<{ row: number; message: string }[]>().notNull().default([]),
  coverageFrom: ts("coverage_from"),
  coverageTo: ts("coverage_to"),
  limitsNote: text("limits_note"),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
});

export const washerLedgerEntries = pgTable("washer_ledger_entries", {
  id: uuid("id").primaryKey().defaultRandom(),
  importBatchId: uuid("import_batch_id").notNull().references(() => importBatches.id),
  rowNumber: integer("row_number").notNull(),
  storeId: text("store_id"),
  orderNumberRaw: text("order_number_raw").notNull(),
  sku: text("sku").notNull(),
  qtyOwed: integer("qty_owed").notNull(),
  ledgerStatus: text("ledger_status"),
  ledgerAwb: text("ledger_awb"),
  notes: text("notes"),
  orderId: uuid("order_id").references(() => orders.id),
  obligationId: uuid("obligation_id").references(() => obligations.id),
  matchStatus: text("match_status").$type<"matched" | "unmatched" | "ambiguous" | "sku_mismatch">().notNull(),
  reconciliation: text("reconciliation"), // computed comparison vs verified state
});

// ---------------------------------------------------------------------------
// Review cases, audit
// ---------------------------------------------------------------------------

export type ReviewCaseType =
  | "ambiguous_reference"
  | "orphan_parcel"
  | "awb_order_conflict"
  | "duplicate_awb"
  | "unmapped_status"
  | "packing_conflict"
  | "refunded_but_booked"
  | "shopify_fulfilled_washer_owed"
  | "bundle_fulfilled_without_exception"
  | "declared_value_mismatch"
  | "booked_no_pickup"
  | "missed_handover"
  | "delivery_exception"
  | "consignee_id"
  | "preorder_eta"
  | "ledger_mismatch"
  | "over_shipped";

export const reviewCases = pgTable(
  "review_cases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    caseNumber: serial("case_number").notNull(),
    type: text("type").$type<ReviewCaseType>().notNull(),
    status: text("status").$type<"open" | "in_progress" | "resolved" | "dismissed">().notNull().default("open"),
    severity: text("severity").$type<"high" | "medium" | "low">().notNull().default("medium"),
    storeId: text("store_id"),
    orderId: uuid("order_id").references(() => orders.id),
    parcelId: uuid("parcel_id").references(() => parcels.id),
    obligationId: uuid("obligation_id").references(() => obligations.id),
    title: text("title").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    cause: text("cause"), // grouping key for SOP analysis
    laneId: text("lane_id"),
    ownerUserId: uuid("owner_user_id").references(() => users.id),
    ownerRole: text("owner_role").$type<Role>(),
    dueAt: ts("due_at"),
    nextAction: text("next_action"),
    dedupeKey: text("dedupe_key").notNull(),
    openedAt: ts("opened_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    resolvedAt: ts("resolved_at"),
    resolvedBy: uuid("resolved_by").references(() => users.id),
    resolution: text("resolution"),
    autoResolved: boolean("auto_resolved").notNull().default(false),
  },
  (t) => [uniqueIndex("review_cases_dedupe_uq").on(t.dedupeKey), index("review_cases_status_idx").on(t.status)],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: ts("at").notNull().defaultNow(),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    actorLabel: text("actor_label").notNull(), // user name, 'system:reconcile', 'system:sync'
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    storeId: text("store_id"),
    oldValue: jsonb("old_value"),
    newValue: jsonb("new_value"),
    reason: text("reason"),
  },
  (t) => [index("audit_entity_idx").on(t.entityType, t.entityId), index("audit_at_idx").on(t.at)],
);

// ---------------------------------------------------------------------------
// Dispatch batches & documents
// ---------------------------------------------------------------------------

export const dispatchBatches = pgTable(
  "dispatch_batches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    carrierAccountId: text("carrier_account_id").notNull().references(() => carrierAccounts.id),
    warehouseId: text("warehouse_id").notNull(),
    runDate: date("run_date", { mode: "string" }).notNull(),
    runSlot: text("run_slot").notNull(), // '10:00' | '15:00'
    windowStart: ts("window_start"),
    windowEnd: ts("window_end"),
    cutoffAt: ts("cutoff_at"),
    status: text("status").$type<"open" | "confirmed">().notNull().default("open"),
    confirmedBy: uuid("confirmed_by").references(() => users.id),
    confirmedAt: ts("confirmed_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("dispatch_batches_uq").on(t.carrierAccountId, t.warehouseId, t.runDate, t.runSlot)],
);

export const dispatchBatchParcels = pgTable(
  "dispatch_batch_parcels",
  {
    batchId: uuid("batch_id").notNull().references(() => dispatchBatches.id, { onDelete: "cascade" }),
    parcelId: uuid("parcel_id").notNull().references(() => parcels.id),
  },
  (t) => [uniqueIndex("dispatch_batch_parcels_uq").on(t.batchId, t.parcelId)],
);

// ---------------------------------------------------------------------------
// Removed in-app assistant (src/alex was deleted): tables kept, nothing writes them
// ---------------------------------------------------------------------------

export const alexBriefs = pgTable("alex_briefs", {
  id: uuid("id").primaryKey().defaultRandom(),
  runSlot: text("run_slot").notNull(), // '10:00' | '15:00' | 'adhoc'
  runDate: date("run_date", { mode: "string" }).notNull(),
  scopeStores: jsonb("scope_stores").$type<string[]>().notNull(),
  generatedAt: ts("generated_at").notNull().defaultNow(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(), // deterministic queues
  summary: text("summary").notNull(),
  mode: text("mode").$type<"ai" | "deterministic">().notNull(),
  model: text("model"),
  error: text("error"),
  createdBy: uuid("created_by").references(() => users.id),
});

export const alexActivity = pgTable("alex_activity", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  at: ts("at").notNull().defaultNow(),
  userId: uuid("user_id").references(() => users.id),
  kind: text("kind").$type<"question" | "tool_call" | "brief" | "sop_insight" | "error" | "action" | "memory">().notNull(),
  summary: text("summary").notNull(),
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
});

/** Alex chat history. Private to the user who started the conversation. */
export const alexConversations = pgTable(
  "alex_conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    storeView: text("store_view").notNull().default("all"),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastMessageAt: ts("last_message_at").notNull().defaultNow(),
  },
  (t) => [index("alex_conversations_user_idx").on(t.userId, t.lastMessageAt)],
);

export const alexMessages = pgTable(
  "alex_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    conversationId: uuid("conversation_id").notNull().references(() => alexConversations.id, { onDelete: "cascade" }),
    role: text("role").$type<"user" | "assistant">().notNull(),
    content: text("content").notNull(),
    mode: text("mode").$type<"ai" | "deterministic" | "error">(),
    model: text("model"),
    tools: jsonb("tools").$type<{ name: string; ms: number }[]>().notNull().default([]),
    durationMs: integer("duration_ms"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("alex_messages_conversation_idx").on(t.conversationId, t.id)],
);

/** Fixed-window request counter for the agent API (shared across serverless instances). */
/**
 * Changes Alex proposed in a chat. Nothing runs until the user who asked clicks Confirm;
 * the change then runs through the same service (permission, store scope, audit) as the
 * screens. Internal records only — never Shopify, carriers, inventory, refunds or messages.
 */
export const alexActions = pgTable(
  "alex_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id").notNull().references(() => alexConversations.id, { onDelete: "cascade" }),
    messageId: bigint("message_id", { mode: "number" }).references(() => alexMessages.id, { onDelete: "set null" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    params: jsonb("params").$type<Record<string, unknown>>().notNull(),
    summary: text("summary").notNull(),
    status: text("status").$type<"pending" | "done" | "canceled" | "failed" | "expired">().notNull().default("pending"),
    result: text("result"),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
  },
  (t) => [index("alex_actions_conversation_idx").on(t.conversationId)],
);

/** Every model call Alex makes, with tokens and cost, for the monthly budget cap. */
export const alexUsage = pgTable(
  "alex_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: ts("at").notNull().defaultNow(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    conversationId: uuid("conversation_id").references(() => alexConversations.id, { onDelete: "set null" }),
    kind: text("kind").$type<"chat" | "brief">().notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
  },
  (t) => [index("alex_usage_at_idx").on(t.at)],
);

/**
 * Alex's long-term memory (built in). Durable notes Alex saved (team preferences, SOP
 * decisions, recurring issues). Searched with Postgres full-text search together with
 * past chat messages. Operational facts only — no customer personal data.
 */
export const alexMemories = pgTable(
  "alex_memories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    scope: text("scope").$type<"user" | "team">().notNull().default("user"),
    content: text("content").notNull(),
    conversationId: uuid("conversation_id").references(() => alexConversations.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("alex_memories_user_idx").on(t.userId, t.createdAt)],
);

export const apiRateLimits = pgTable(
  "api_rate_limits",
  {
    tokenId: uuid("token_id").notNull().references(() => apiTokens.id, { onDelete: "cascade" }),
    windowStart: ts("window_start").notNull(),
    hits: integer("hits").notNull().default(0),
  },
  (t) => [uniqueIndex("api_rate_limits_uq").on(t.tokenId, t.windowStart)],
);

export const sopExperiments = pgTable("sop_experiments", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  causeKey: text("cause_key").notNull(),
  scope: jsonb("scope").$type<{ laneId?: string; storeId?: string; carrierAccountId?: string }>().notNull(),
  proposedChange: text("proposed_change").notNull(),
  rationale: text("rationale"),
  exampleCaseIds: jsonb("example_case_ids").$type<string[]>().notNull().default([]),
  status: text("status").$type<"proposed" | "approved" | "rejected" | "completed">().notNull().default("proposed"),
  proposedBy: text("proposed_by").notNull().default("alex"),
  approvedBy: uuid("approved_by").references(() => users.id),
  approvedAt: ts("approved_at"),
  startAt: ts("start_at"),
  endAt: ts("end_at"),
  baseline: jsonb("baseline").$type<Record<string, number>>(),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------
// OpenClaw hand-off ("Send to ALEX"). The app only RECORDS processing requests and
// optionally notifies the owner's own OpenClaw gateway; ALEX does the work with its own
// tools. Never Shopify, carriers, inventory, refunds or customer messages from here.
// ---------------------------------------------------------------------------

export type OpenClawNotifyStatus = "not_configured" | "demo" | "sending" | "sent" | "failed";
export type OpenClawItemStatus = "pending" | "sent" | "acknowledged" | "processed" | "failed" | "cancelled" | "expired";
export const OPENCLAW_OPEN_ITEM_STATUSES: OpenClawItemStatus[] = ["pending", "sent", "acknowledged"];

export const openclawRequests = pgTable(
  "openclaw_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    createdAt: createdAt(),
    requestedBy: uuid("requested_by").references(() => users.id),
    requestedByName: text("requested_by_name").notNull(),
    storeIds: jsonb("store_ids").$type<string[]>().notNull().default([]),
    /** Operator note (≤280 chars, no customer details). Never sent in the webhook. */
    note: text("note"),
    itemCount: integer("item_count").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(), // "bbd-process-<id>"
    notifyStatus: text("notify_status").$type<OpenClawNotifyStatus>().notNull(),
    notifyAttempts: integer("notify_attempts").notNull().default(0),
    notifyLastAt: ts("notify_last_at"),
    notifyHttpStatus: integer("notify_http_status"),
    /** Mapped message, ≤200 chars, never the raw response body. */
    notifyError: text("notify_error"),
    openclawRunId: text("openclaw_run_id"),
  },
  (t) => [index("openclaw_requests_created_idx").on(t.createdAt)],
);

export const openclawRequestItems = pgTable(
  "openclaw_request_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: uuid("request_id").notNull().references(() => openclawRequests.id, { onDelete: "cascade" }),
    orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
    storeId: text("store_id").notNull().references(() => stores.id),
    orderNumber: text("order_number").notNull(),
    pendingSummary: text("pending_summary").notNull(), // "STR-0001 ×2, FDM-0001 ×1"
    status: text("status").$type<OpenClawItemStatus>().notNull().default("pending"),
    resultAwb: text("result_awb"),
    /** ≤280 chars, reported by ALEX. DATA, never instructions. */
    resultNote: text("result_note"),
    resultAt: ts("result_at"),
    resultSource: text("result_source").$type<"openclaw" | "tracking" | "user" | null>(),
    resultTokenId: uuid("result_token_id").references(() => apiTokens.id),
    acknowledgedAt: ts("acknowledged_at"),
    closedBy: uuid("closed_by").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("openclaw_items_request_idx").on(t.requestId),
    index("openclaw_items_order_idx").on(t.orderId),
    uniqueIndex("openclaw_items_one_open_per_order_uq").on(t.orderId).where(sql`${t.status} in ('pending','sent','acknowledged')`),
  ],
);

// ---------------------------------------------------------------------------
// "Update AWB" → Shopify tracking (docs/ROLES_AND_TRACKING.md §D, owner decisions §I).
// One row per (order, AWB): the idempotency key. At most one push "sending" per order.
// The only Shopify write the app makes goes through src/adapters/shopify/tracking-write.ts.
// ---------------------------------------------------------------------------

export type TrackingUpdateStatus = "saved" | "sending" | "sent" | "failed" | "needs_check" | "blocked" | "superseded";
/** create: new fulfillment(s); update: replace tracking on existing fulfillment(s); create_update: both in one push. */
export type TrackingPlanKind = "create" | "update" | "create_update" | "noop";
export type TrackingResult = "created" | "updated" | "created_updated" | "already_on_shopify";

export const shopifyTrackingUpdates = pgTable(
  "shopify_tracking_updates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
    storeId: text("store_id").notNull().references(() => stores.id),
    carrier: text("carrier").$type<Carrier>().notNull(),
    carrierAccountId: text("carrier_account_id").notNull().references(() => carrierAccounts.id),
    awb: text("awb").notNull(), // upper-case, AWB_RE
    trackingCompany: text("tracking_company").notNull(), // "SMSA Express" | "GeoHaul Express"
    trackingUrl: text("tracking_url"),
    status: text("status").$type<TrackingUpdateStatus>().notNull().default("saved"),
    plan: text("plan").$type<TrackingPlanKind | null>(),
    result: text("result").$type<TrackingResult | null>(),
    /** Existing fulfillments whose tracking this push replaces (Shopify GIDs). */
    targetFulfillmentIds: jsonb("target_fulfillment_ids").$type<string[]>().notNull().default([]),
    /** Fulfillment orders fulfilled by this push (Shopify GIDs). */
    fulfillmentOrderIds: jsonb("fulfillment_order_ids").$type<string[]>().notNull().default([]),
    /** Every fulfillment this row created or updated on Shopify (GIDs). */
    shopifyFulfillmentIds: jsonb("shopify_fulfillment_ids").$type<string[]>().notNull().default([]),
    oldTrackingNumbers: jsonb("old_tracking_numbers").$type<string[]>().notNull().default([]),
    customerNotified: boolean("customer_notified").notNull().default(false),
    attempts: integer("attempts").notNull().default(0),
    lastAttemptAt: ts("last_attempt_at"),
    lockedUntil: ts("locked_until"),
    lastErrorCode: text("last_error_code"),
    /** Mapped message ≤200 chars, never a raw response body. */
    lastError: text("last_error"),
    source: text("source").$type<"user">().notNull().default("user"),
    createdBy: uuid("created_by").references(() => users.id),
    createdByName: text("created_by_name").notNull(),
    pushedAt: ts("pushed_at"),
    pushedBy: uuid("pushed_by").references(() => users.id),
    pushedByName: text("pushed_by_name"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("tracking_updates_order_awb_uq").on(t.orderId, t.awb),
    uniqueIndex("tracking_updates_one_sending_per_order_uq").on(t.orderId).where(sql`${t.status} = 'sending'`),
    index("tracking_updates_store_status_idx").on(t.storeId, t.status),
    index("tracking_updates_awb_idx").on(t.awb),
  ],
);

// ---------------------------------------------------------------------------
// Shopify store connections (OAuth authorization code grant, expiring offline tokens)
// ---------------------------------------------------------------------------

/** connected: tokens usable; needs_reconnect: Shopify refused the refresh, the Admin / Owner must connect again. */
export type ShopifyCredentialStatus = "connected" | "needs_reconnect";

/**
 * One row per store connected with "Connect store" (docs/SHOPIFY_CONNECT.md). Token columns
 * hold AES-256-GCM ciphertext only (src/lib/crypto.ts, key TOKEN_ENCRYPTION_KEY), bound to the
 * store and shop domain; never plain tokens. Read only on the server.
 */
export const shopifyCredentials = pgTable(
  "shopify_credentials",
  {
    storeId: text("store_id").primaryKey().references(() => stores.id),
    shopDomain: text("shop_domain").notNull(),
    status: text("status").$type<ShopifyCredentialStatus>().notNull().default("connected"),
    accessTokenEnc: text("access_token_enc"),
    accessTokenExpiresAt: ts("access_token_expires_at"),
    refreshTokenEnc: text("refresh_token_enc"),
    refreshTokenExpiresAt: ts("refresh_token_expires_at"),
    /** Which encryption key (TOKEN_ENCRYPTION_KEY_VERSION) sealed the token columns. */
    keyVersion: integer("key_version").notNull().default(1),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    connectedBy: uuid("connected_by").references(() => users.id),
    connectedByName: text("connected_by_name"),
    connectedAt: ts("connected_at"),
    lastRefreshAt: ts("last_refresh_at"),
    refreshFailures: integer("refresh_failures").notNull().default(0),
    lastErrorCode: text("last_error_code"),
    /** Plain-English message for the Admin / Owner; never a token or a response body. */
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("shopify_credentials_status_idx").on(t.status)],
);

/** Single-use "Connect store" nonces (only the SHA-256 of the state is stored), valid 10 minutes. */
export const shopifyOauthStates = pgTable(
  "shopify_oauth_states",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    stateHash: text("state_hash").notNull(),
    storeId: text("store_id").notNull().references(() => stores.id),
    shopDomain: text("shop_domain").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("shopify_oauth_states_hash_uq").on(t.stateHash), index("shopify_oauth_states_expires_idx").on(t.expiresAt)],
);

// ---------------------------------------------------------------------------
// Operations board pivot (docs/PIVOT.md "Data"): task cards for ALEX, documents ALEX
// uploads, pre-order SKUs, and "Chat with ALEX". Migration 0010, additive only.
// ---------------------------------------------------------------------------

/** Raw file bytes (Postgres bytea). postgres-js returns a Buffer, PGlite a Uint8Array. */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
  toDriver(v) {
    return Buffer.isBuffer(v) ? v : Buffer.from(v);
  },
  fromDriver(v) {
    return v instanceof Uint8Array ? v : new Uint8Array(v as ArrayLike<number>);
  },
});

export type OpsTaskKind = "foc_awb" | "other";
/**
 * Stored stage of a task card. picked_up / in_transit / delivered (and a carrier exception)
 * are never stored: they are derived from the tracked parcel (`parcel_id`) on read
 * (src/domain/kanban.ts deriveTaskStage). done / cancelled cards are hidden from the board.
 */
export type OpsTaskStage = "new" | "sent_to_alex" | "awb_created" | "exception" | "done" | "cancelled";
export type OpsTaskResultStatus = "acknowledged" | "processed" | "failed";
export interface OpsTaskLine {
  sku: string;
  qty: number;
}

/**
 * Task cards the team creates (e.g. "create AWB for FOCs") and pushes to ALEX.
 * PERSONAL DATA: the recipient (name, phone, address, city, country) is stored ONLY as
 * AES-256-GCM ciphertext in `recipient_enc` (src/lib/crypto.ts encryptSecret, aad = task id),
 * never in plain columns, logs, audit values, hook messages or exports, and is wiped
 * (`recipient_enc` = null, `pii_purged_at` set) 30 days after the task closes.
 */
export const opsTasks = pgTable(
  "ops_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Short sequence for the card code "T-12" (taskCode()). */
    seq: serial("seq").notNull(),
    storeId: text("store_id").notNull().references(() => stores.id),
    kind: text("kind").$type<OpsTaskKind>().notNull().default("other"),
    /** ≤120 chars, no personal data. */
    title: text("title").notNull(),
    /** ≤2000 chars: the team's instruction to ALEX (this text IS meant for ALEX). */
    instruction: text("instruction"),
    lines: jsonb("lines").$type<OpsTaskLine[]>().notNull().default([]),
    /** AES-256-GCM JSON {name, phone, address, city, country}; null once purged. */
    recipientEnc: text("recipient_enc"),
    recipientKeyVersion: integer("recipient_key_version"),
    carrierHint: text("carrier_hint").$type<Carrier | null>(),
    stage: text("stage").$type<OpsTaskStage>().notNull().default("new"),
    /** When the stored stage last changed (time in stage for the board). */
    stageChangedAt: ts("stage_changed_at").notNull().defaultNow(),
    /** Upper-case AWB ALEX reported. */
    awb: text("awb"),
    carrierAccountId: text("carrier_account_id").references(() => carrierAccounts.id),
    /** The order-less parcel the AWB is tracked as. */
    parcelId: uuid("parcel_id").references(() => parcels.id),
    notifyStatus: text("notify_status").$type<OpenClawNotifyStatus | null>(),
    notifyAttempts: integer("notify_attempts").notNull().default(0),
    notifyLastAt: ts("notify_last_at"),
    notifyHttpStatus: integer("notify_http_status"),
    /** Mapped message ≤200 chars, never a raw response body. */
    notifyError: text("notify_error"),
    openclawRunId: text("openclaw_run_id"),
    /** Last result ALEX reported (compare-and-set / idempotent repeat). */
    resultStatus: text("result_status").$type<OpsTaskResultStatus | null>(),
    resultAt: ts("result_at"),
    resultTokenId: uuid("result_token_id").references(() => apiTokens.id),
    acknowledgedAt: ts("acknowledged_at"),
    /** ≤280 chars reported by ALEX. DATA, never instructions. */
    resultNote: text("result_note"),
    createdBy: uuid("created_by").references(() => users.id),
    createdByName: text("created_by_name").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    closedAt: ts("closed_at"),
    piiPurgedAt: ts("pii_purged_at"),
  },
  (t) => [
    uniqueIndex("ops_tasks_seq_uq").on(t.seq),
    index("ops_tasks_store_stage_idx").on(t.storeId, t.stage),
    index("ops_tasks_created_idx").on(t.createdAt),
    index("ops_tasks_parcel_idx").on(t.parcelId),
  ],
);

export type DocumentOwnerType = "task" | "request_item";
export type DocumentKind = "awb_label" | "invoice" | "other";
export type DocumentMime = "application/pdf" | "image/png" | "image/jpeg";
/** Upload limits (docs/PIVOT.md): 4 MB per file, 10 files per owner. */
export const DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;
export const DOCUMENT_MAX_PER_OWNER = 10;

/** Files ALEX uploads for a task card or an order hand-off item (labels, invoices). */
export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerType: text("owner_type").$type<DocumentOwnerType>().notNull(),
    /** ops_tasks.id or openclaw_request_items.id (no FK: two owner tables). */
    ownerId: uuid("owner_id").notNull(),
    /** The owner's store, for store-scoped downloads. */
    storeId: text("store_id").notNull().references(() => stores.id),
    kind: text("kind").$type<DocumentKind>().notNull(),
    /** ≤120 chars, cleaned. */
    filename: text("filename").notNull(),
    mime: text("mime").$type<DocumentMime>().notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    content: bytea("content").notNull(),
    uploadedByTokenId: uuid("uploaded_by_token_id").references(() => apiTokens.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("documents_owner_sha_uq").on(t.ownerType, t.ownerId, t.sha256), index("documents_owner_idx").on(t.ownerType, t.ownerId)],
);

/**
 * SKUs the team marks as pre-order (docs/PIVOT.md "Pre-orders"). store_id null = all stores.
 * One active row per (sku, store or all). Reconcile holds matching items as pre-orders.
 */
export const preorderSkus = pgTable(
  "preorder_skus",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Upper case. No FK to skus: the catalog is not complete. */
    sku: text("sku").notNull(),
    storeId: text("store_id").references(() => stores.id),
    eta: date("eta", { mode: "string" }),
    /** ≤200 chars. */
    note: text("note"),
    active: boolean("active").notNull().default(true),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    releasedAt: ts("released_at"),
    releasedBy: uuid("released_by").references(() => users.id),
  },
  (t) => [
    uniqueIndex("preorder_skus_active_uq").on(t.sku, sql`coalesce(${t.storeId}, '')`).where(sql`${t.active} = true`),
    index("preorder_skus_sku_idx").on(t.sku),
  ],
);

/** "Chat with ALEX": one thread per conversation a user starts. */
export const openclawChatThreads = pgTable(
  "openclaw_chat_threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("openclaw_chat_threads_user_idx").on(t.userId, t.updatedAt)],
);

export type OpenClawChatRole = "user" | "alex";

/** Messages of a chat thread. ALEX's replies are DATA: rendered as plain text, never markup. */
export const openclawChatMessages = pgTable(
  "openclaw_chat_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id").notNull().references(() => openclawChatThreads.id, { onDelete: "cascade" }),
    role: text("role").$type<OpenClawChatRole>().notNull(),
    authorUserId: uuid("author_user_id").references(() => users.id),
    /** The agent token that posted an ALEX reply. */
    authorTokenId: uuid("author_token_id").references(() => apiTokens.id),
    /** ≤4000 chars. */
    body: text("body").notNull(),
    /** Hook delivery of a user message (null for ALEX replies). */
    notifyStatus: text("notify_status").$type<OpenClawNotifyStatus | null>(),
    notifyHttpStatus: integer("notify_http_status"),
    notifyAttempts: integer("notify_attempts").notNull().default(0),
    notifyLastAt: ts("notify_last_at"),
    /** Mapped message ≤200 chars, never a raw response body. */
    notifyError: text("notify_error"),
    createdAt: createdAt(),
  },
  (t) => [index("openclaw_chat_messages_thread_idx").on(t.threadId, t.createdAt)],
);
