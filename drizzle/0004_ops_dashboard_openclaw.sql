CREATE TABLE "openclaw_request_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"store_id" text NOT NULL,
	"order_number" text NOT NULL,
	"pending_summary" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result_awb" text,
	"result_note" text,
	"result_at" timestamp with time zone,
	"result_source" text,
	"result_token_id" uuid,
	"acknowledged_at" timestamp with time zone,
	"closed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "openclaw_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by" uuid,
	"requested_by_name" text NOT NULL,
	"store_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text,
	"item_count" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"notify_status" text NOT NULL,
	"notify_attempts" integer DEFAULT 0 NOT NULL,
	"notify_last_at" timestamp with time zone,
	"notify_http_status" integer,
	"notify_error" text,
	"openclaw_run_id" text,
	CONSTRAINT "openclaw_requests_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "scopes" jsonb DEFAULT '["read"]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "openclaw_request_items" ADD CONSTRAINT "openclaw_request_items_request_id_openclaw_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."openclaw_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openclaw_request_items" ADD CONSTRAINT "openclaw_request_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openclaw_request_items" ADD CONSTRAINT "openclaw_request_items_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openclaw_request_items" ADD CONSTRAINT "openclaw_request_items_result_token_id_api_tokens_id_fk" FOREIGN KEY ("result_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openclaw_request_items" ADD CONSTRAINT "openclaw_request_items_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openclaw_requests" ADD CONSTRAINT "openclaw_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "openclaw_items_request_idx" ON "openclaw_request_items" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "openclaw_items_order_idx" ON "openclaw_request_items" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "openclaw_items_one_open_per_order_uq" ON "openclaw_request_items" USING btree ("order_id") WHERE "openclaw_request_items"."status" in ('pending','sent','acknowledged');--> statement-breakpoint
CREATE INDEX "openclaw_requests_created_idx" ON "openclaw_requests" USING btree ("created_at");--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['openclaw_requests','openclaw_request_items'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
    END IF;
  END LOOP;
END $$;
