/**
 * Base configuration (stores, warehouses, carrier accounts, lanes, calendars, catalog,
 * bundle map, status mappings, connections). Idempotent: existing rows are left alone so
 * admin edits survive a re-run.
 */
import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { BUNDLES, CALENDARS, CARRIER_ACCOUNTS, CONNECTIONS, DEMO_STATUS_MAPPINGS, LANES, LIVE_STATUS_MAPPINGS, SKUS, STORES, WAREHOUSES } from "@/fixtures/network";

export async function bootstrapConfig(db: DB, opts: { mode: "demo" | "live" }) {
  await db.transaction(async (tx) => {
    // Stores point at their default warehouse and carrier account, so those come first.
    await tx.insert(s.warehouses).values(WAREHOUSES).onConflictDoNothing();
    await tx.insert(s.carrierAccounts).values(CARRIER_ACCOUNTS).onConflictDoNothing();
    await tx.insert(s.stores).values(STORES).onConflictDoNothing();
    await tx.insert(s.lanes).values(LANES).onConflictDoNothing();
    const cals = await tx.select({ id: s.carrierCalendars.id }).from(s.carrierCalendars).limit(1);
    if (!cals.length) await tx.insert(s.carrierCalendars).values(CALENDARS);
    await tx.insert(s.skus).values(SKUS).onConflictDoNothing();
    const comps = await tx.select({ id: s.bundleComponents.id }).from(s.bundleComponents).limit(1);
    if (!comps.length) await tx.insert(s.bundleComponents).values(BUNDLES);
    await tx.insert(s.statusMappings).values(opts.mode === "demo" ? DEMO_STATUS_MAPPINGS : LIVE_STATUS_MAPPINGS).onConflictDoNothing();
    await tx
      .insert(s.sourceConnections)
      .values(CONNECTIONS.map((c) => ({ ...c, mode: c.kind === "warehouse" ? ("live" as const) : opts.mode, status: "not_connected" as const })))
      .onConflictDoNothing();
  });
}

/** Wipes ALL operational and configuration data. Demo reset only — refused in production by the caller. */
export async function wipeAll(db: DB) {
  const tables = [
    "documents", "openclaw_chat_messages", "openclaw_chat_threads", "ops_tasks", "preorder_skus",
    "shopify_oauth_states", "shopify_credentials", "shopify_tracking_updates", "alex_activity", "alex_briefs", "sop_experiments", "dispatch_batch_parcels", "dispatch_batches", "audit_log", "review_cases",
    "washer_ledger_entries", "import_batches", "restock_proposals", "holds", "stock_notices", "allocations", "evidence", "carrier_events",
    "parcels", "preorders", "fulfillment_splits", "obligations", "shopify_fulfillments", "order_lines", "orders", "jobs", "sync_runs",
    "source_connections", "status_mappings", "bundle_components", "skus", "carrier_calendars", "lanes", "carrier_accounts", "warehouses",
    "scheduler_ticks", "scheduler_keys", "api_tokens", "sessions", "user_stores", "users", "stores",
  ];
  await db.execute(sql.raw(`truncate table ${tables.map((t) => `"${t}"`).join(", ")} restart identity cascade`));
}
