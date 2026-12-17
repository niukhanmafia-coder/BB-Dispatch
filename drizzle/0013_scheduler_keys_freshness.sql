CREATE TABLE "scheduler_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"label" text NOT NULL,
	"key_sha256" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduler_keys_key_sha256_unique" UNIQUE("key_sha256")
);
--> statement-breakpoint
CREATE TABLE "scheduler_ticks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"via" text NOT NULL,
	"daily" boolean DEFAULT false NOT NULL,
	"jobs_run" integer DEFAULT 0 NOT NULL,
	"created" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ms" integer,
	"error" text
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shopify_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_connections" ADD COLUMN "sync_pass_created_since" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "scheduler_ticks_started_idx" ON "scheduler_ticks" USING btree ("started_at");--> statement-breakpoint
-- Supabase exposes the public schema through its Data API: RLS on (no policies) and no grants
-- for the API roles, as for every other table (0002). The app connects as the table owner.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['scheduler_keys','scheduler_ticks'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
    END IF;
  END LOOP;
END $$;
