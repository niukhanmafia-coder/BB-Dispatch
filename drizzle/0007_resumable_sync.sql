ALTER TABLE "parcels" ADD COLUMN "last_tracked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_pass_step" text;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_cursor" text;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_pass_query" text;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_pass_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_pass_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_pass_max_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_pass_min_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_pass_records" integer;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_pass_issues" integer;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_page_size" integer;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_order_ms" integer;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_retry_orders" jsonb;--> statement-breakpoint
-- Close run rows left "running" by functions that were stopped by the platform's time limit
-- (and any duplicate live row per source), so the one-running-run-per-source index can be built.
UPDATE "sync_runs" SET "status" = 'failed', "finished_at" = now(), "error" = 'Stopped before finishing (time limit reached). Progress up to the last saved page is kept.' WHERE "status" = 'running' AND ("started_at" < now() - interval '90 seconds' OR "id" NOT IN (SELECT DISTINCT ON ("connection_id") "id" FROM "sync_runs" WHERE "status" = 'running' ORDER BY "connection_id", "started_at" DESC));--> statement-breakpoint
CREATE UNIQUE INDEX "sync_runs_one_running_uq" ON "sync_runs" USING btree ("connection_id") WHERE "sync_runs"."status" = 'running';