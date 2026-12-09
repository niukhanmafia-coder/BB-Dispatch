-- Lock Dispatch's tables down for Supabase (harmless on plain PostgreSQL).
-- Supabase exposes the public schema through its Data API to the `anon` and
-- `authenticated` roles. This app never uses the Data API: the server connects as the
-- table owner, which bypasses RLS. Enabling RLS with no policies, and revoking the API
-- roles' privileges, means the public anon key can read or write nothing here.
-- Only Dispatch's own tables are touched, so a shared database is left alone.
-- New tables must enable RLS in their own migration: tests/deploy.test.ts fails otherwise.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['alex_activity','alex_briefs','alex_conversations','alex_messages','allocations','api_rate_limits','api_tokens','audit_log','bundle_components','carrier_accounts','carrier_calendars','carrier_events','dispatch_batch_parcels','dispatch_batches','evidence','fulfillment_splits','holds','import_batches','jobs','lanes','obligations','order_lines','orders','parcels','preorders','restock_proposals','review_cases','sessions','shopify_fulfillments','skus','sop_experiments','source_connections','status_mappings','stock_notices','stores','sync_runs','user_stores','users','warehouses','washer_ledger_entries','__bbd_migrations'] LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
      END IF;
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
DECLARE s record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    FOR s IN SELECT c.relname FROM pg_class c JOIN pg_depend d ON d.objid = c.oid JOIN pg_class t ON t.oid = d.refobjid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind = 'S' AND n.nspname = 'public' AND t.relname = ANY (ARRAY['alex_activity','alex_briefs','alex_conversations','alex_messages','allocations','api_rate_limits','api_tokens','audit_log','bundle_components','carrier_accounts','carrier_calendars','carrier_events','dispatch_batch_parcels','dispatch_batches','evidence','fulfillment_splits','holds','import_batches','jobs','lanes','obligations','order_lines','orders','parcels','preorders','restock_proposals','review_cases','sessions','shopify_fulfillments','skus','sop_experiments','source_connections','status_mappings','stock_notices','stores','sync_runs','user_stores','users','warehouses','washer_ledger_entries','__bbd_migrations']) LOOP
      EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM anon, authenticated', s.relname);
    END LOOP;
  END IF;
END $$;
