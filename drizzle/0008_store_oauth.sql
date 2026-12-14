CREATE TABLE "shopify_credentials" (
	"store_id" text PRIMARY KEY NOT NULL,
	"shop_domain" text NOT NULL,
	"status" text DEFAULT 'connected' NOT NULL,
	"access_token_enc" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_enc" text,
	"refresh_token_expires_at" timestamp with time zone,
	"key_version" integer DEFAULT 1 NOT NULL,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"connected_by" uuid,
	"connected_by_name" text,
	"connected_at" timestamp with time zone,
	"last_refresh_at" timestamp with time zone,
	"refresh_failures" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shopify_oauth_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"state_hash" text NOT NULL,
	"store_id" text NOT NULL,
	"shop_domain" text NOT NULL,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "country_label" text;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "timezone" text;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "default_warehouse_id" text;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "default_carrier_account_id" text;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "default_carrier" text;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "sort_order" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "shopify_credentials" ADD CONSTRAINT "shopify_credentials_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shopify_credentials" ADD CONSTRAINT "shopify_credentials_connected_by_users_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shopify_oauth_states" ADD CONSTRAINT "shopify_oauth_states_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shopify_oauth_states" ADD CONSTRAINT "shopify_oauth_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shopify_credentials_status_idx" ON "shopify_credentials" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "shopify_oauth_states_hash_uq" ON "shopify_oauth_states" USING btree ("state_hash");--> statement-breakpoint
CREATE INDEX "shopify_oauth_states_expires_idx" ON "shopify_oauth_states" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_default_warehouse_id_warehouses_id_fk" FOREIGN KEY ("default_warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_default_carrier_account_id_carrier_accounts_id_fk" FOREIGN KEY ("default_carrier_account_id") REFERENCES "public"."carrier_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stores_shop_domain_uq" ON "stores" USING btree (lower("shop_domain"));--> statement-breakpoint
-- Backfill the two existing stores so behaviour stays exactly as before (rows that are not
-- there yet are created by the seed with the same values).
UPDATE "stores" SET "country" = 'AE', "country_label" = 'UAE', "timezone" = 'Asia/Dubai', "default_carrier" = 'smsa', "sort_order" = 0, "default_warehouse_id" = (SELECT "id" FROM "warehouses" WHERE "id" = 'dxb'), "default_carrier_account_id" = (SELECT "id" FROM "carrier_accounts" WHERE "id" = 'smsa-uae') WHERE "id" = 'me';--> statement-breakpoint
UPDATE "stores" SET "country" = 'SA', "country_label" = 'Saudi', "timezone" = 'Asia/Riyadh', "default_carrier" = 'geohaul', "sort_order" = 1, "default_warehouse_id" = (SELECT "id" FROM "warehouses" WHERE "id" = 'ruh'), "default_carrier_account_id" = (SELECT "id" FROM "carrier_accounts" WHERE "id" = 'geohaul-ksa') WHERE "id" = 'ksa';--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shopify_credentials','shopify_oauth_states'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
    END IF;
  END LOOP;
END $$;
