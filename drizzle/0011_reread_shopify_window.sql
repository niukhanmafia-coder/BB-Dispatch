-- One-time re-read of every Shopify order in the operations window (docs/PIVOT.md "KSA / GeoHaul").
-- Orders synced before this release were written without the new rules: a fulfilment whose
-- tracking company names no known carrier ("Other", empty) now gets a parcel on the store's
-- default carrier (KSA: GeoHaul), and Shopify's fulfilment status moves GeoHaul parcels. The
-- incremental sync only re-reads orders Shopify changes later, so this starts a "full" pass
-- (every order placed inside the window) on each Shopify store that has finished a sync and has
-- no pass in progress. The next sync ticks continue it page by page; the watermark never moves
-- back (src/sync/engine.ts finishPass), and incremental syncs resume when it completes.
-- Data only: no schema change, nothing deleted.
UPDATE "source_connections"
SET "sync_pass_step" = 'full',
    "sync_cursor" = NULL,
    "sync_pass_query" = NULL,
    "sync_pass_since" = NULL,
    "sync_pass_started_at" = now(),
    "sync_pass_max_updated_at" = NULL,
    "sync_pass_min_created_at" = NULL,
    "sync_pass_records" = 0,
    "sync_pass_issues" = 0
WHERE "kind" = 'shopify'
  AND "completed_watermark" IS NOT NULL
  AND "sync_pass_step" IS NULL;
--> statement-breakpoint
-- The re-read must apply the new rules even to an order whose Shopify data has not changed:
-- forget the "same snapshot" hash of recent orders (the newer-snapshot guard still applies).
UPDATE "orders"
SET "source_hash" = NULL
WHERE "source_created_at" >= now() - interval '90 days';
