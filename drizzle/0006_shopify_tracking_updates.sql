CREATE TABLE "shopify_tracking_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"store_id" text NOT NULL,
	"carrier" text NOT NULL,
	"carrier_account_id" text NOT NULL,
	"awb" text NOT NULL,
	"tracking_company" text NOT NULL,
	"tracking_url" text,
	"status" text DEFAULT 'saved' NOT NULL,
	"plan" text,
	"result" text,
	"target_fulfillment_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fulfillment_order_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"shopify_fulfillment_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"old_tracking_numbers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"customer_notified" boolean DEFAULT false NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"locked_until" timestamp with time zone,
	"last_error_code" text,
	"last_error" text,
	"source" text DEFAULT 'user' NOT NULL,
	"created_by" uuid,
	"created_by_name" text NOT NULL,
	"pushed_at" timestamp with time zone,
	"pushed_by" uuid,
	"pushed_by_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shopify_tracking_updates" ADD CONSTRAINT "shopify_tracking_updates_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shopify_tracking_updates" ADD CONSTRAINT "shopify_tracking_updates_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shopify_tracking_updates" ADD CONSTRAINT "shopify_tracking_updates_carrier_account_id_carrier_accounts_id_fk" FOREIGN KEY ("carrier_account_id") REFERENCES "public"."carrier_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shopify_tracking_updates" ADD CONSTRAINT "shopify_tracking_updates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shopify_tracking_updates" ADD CONSTRAINT "shopify_tracking_updates_pushed_by_users_id_fk" FOREIGN KEY ("pushed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_updates_order_awb_uq" ON "shopify_tracking_updates" USING btree ("order_id","awb");--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_updates_one_sending_per_order_uq" ON "shopify_tracking_updates" USING btree ("order_id") WHERE "shopify_tracking_updates"."status" = 'sending';--> statement-breakpoint
CREATE INDEX "tracking_updates_store_status_idx" ON "shopify_tracking_updates" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "tracking_updates_awb_idx" ON "shopify_tracking_updates" USING btree ("awb");--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shopify_tracking_updates'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
    END IF;
  END LOOP;
END $$;
