CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"store_id" text NOT NULL,
	"kind" text NOT NULL,
	"filename" text NOT NULL,
	"mime" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"content" "bytea" NOT NULL,
	"uploaded_by_token_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "openclaw_chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"thread_id" uuid NOT NULL,
	"role" text NOT NULL,
	"author_user_id" uuid,
	"author_token_id" uuid,
	"body" text NOT NULL,
	"notify_status" text,
	"notify_http_status" integer,
	"notify_attempts" integer DEFAULT 0 NOT NULL,
	"notify_last_at" timestamp with time zone,
	"notify_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "openclaw_chat_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ops_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" serial NOT NULL,
	"store_id" text NOT NULL,
	"kind" text DEFAULT 'other' NOT NULL,
	"title" text NOT NULL,
	"instruction" text,
	"lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recipient_enc" text,
	"recipient_key_version" integer,
	"carrier_hint" text,
	"stage" text DEFAULT 'new' NOT NULL,
	"stage_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"awb" text,
	"carrier_account_id" text,
	"parcel_id" uuid,
	"notify_status" text,
	"notify_attempts" integer DEFAULT 0 NOT NULL,
	"notify_last_at" timestamp with time zone,
	"notify_http_status" integer,
	"notify_error" text,
	"openclaw_run_id" text,
	"result_status" text,
	"result_at" timestamp with time zone,
	"result_token_id" uuid,
	"acknowledged_at" timestamp with time zone,
	"result_note" text,
	"created_by" uuid,
	"created_by_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"pii_purged_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "preorder_skus" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sku" text NOT NULL,
	"store_id" text,
	"eta" date,
	"note" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"released_by" uuid
);
--> statement-breakpoint
ALTER TABLE "shopify_fulfillments" ADD COLUMN "display_status" text;--> statement-breakpoint
ALTER TABLE "shopify_fulfillments" ADD COLUMN "in_transit_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shopify_fulfillments" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shopify_fulfillments" ADD COLUMN "estimated_delivery_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_uploaded_by_token_id_api_tokens_id_fk" FOREIGN KEY ("uploaded_by_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openclaw_chat_messages" ADD CONSTRAINT "openclaw_chat_messages_thread_id_openclaw_chat_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."openclaw_chat_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openclaw_chat_messages" ADD CONSTRAINT "openclaw_chat_messages_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openclaw_chat_messages" ADD CONSTRAINT "openclaw_chat_messages_author_token_id_api_tokens_id_fk" FOREIGN KEY ("author_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openclaw_chat_threads" ADD CONSTRAINT "openclaw_chat_threads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops_tasks" ADD CONSTRAINT "ops_tasks_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops_tasks" ADD CONSTRAINT "ops_tasks_carrier_account_id_carrier_accounts_id_fk" FOREIGN KEY ("carrier_account_id") REFERENCES "public"."carrier_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops_tasks" ADD CONSTRAINT "ops_tasks_parcel_id_parcels_id_fk" FOREIGN KEY ("parcel_id") REFERENCES "public"."parcels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops_tasks" ADD CONSTRAINT "ops_tasks_result_token_id_api_tokens_id_fk" FOREIGN KEY ("result_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops_tasks" ADD CONSTRAINT "ops_tasks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preorder_skus" ADD CONSTRAINT "preorder_skus_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preorder_skus" ADD CONSTRAINT "preorder_skus_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preorder_skus" ADD CONSTRAINT "preorder_skus_released_by_users_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_owner_sha_uq" ON "documents" USING btree ("owner_type","owner_id","sha256");--> statement-breakpoint
CREATE INDEX "documents_owner_idx" ON "documents" USING btree ("owner_type","owner_id");--> statement-breakpoint
CREATE INDEX "openclaw_chat_messages_thread_idx" ON "openclaw_chat_messages" USING btree ("thread_id","created_at");--> statement-breakpoint
CREATE INDEX "openclaw_chat_threads_user_idx" ON "openclaw_chat_threads" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ops_tasks_seq_uq" ON "ops_tasks" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "ops_tasks_store_stage_idx" ON "ops_tasks" USING btree ("store_id","stage");--> statement-breakpoint
CREATE INDEX "ops_tasks_created_idx" ON "ops_tasks" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "ops_tasks_parcel_idx" ON "ops_tasks" USING btree ("parcel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "preorder_skus_active_uq" ON "preorder_skus" USING btree ("sku",coalesce("store_id", '')) WHERE "preorder_skus"."active" = true;--> statement-breakpoint
CREATE INDEX "preorder_skus_sku_idx" ON "preorder_skus" USING btree ("sku");--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ops_tasks','documents','preorder_skus','openclaw_chat_threads','openclaw_chat_messages'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
    END IF;
  END LOOP;
END $$;
