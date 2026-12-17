-- SMSA status mappings from live tracking (Dec 2026), and the stored scans re-mapped to them.
-- Every SMSA scan so far was stored as "unknown" (no mapping, or only unverified guesses), so
-- no parcel ever left "booked" although hundreds have a "DL" (Delivered) scan. The code list is
-- src/domain/smsa-status-codes.ts (a test keeps this file and that list identical).
-- Data only: no schema change, no event deleted. Does nothing on a database without an SMSA
-- carrier account (a fresh database is seeded with the same rows by bootstrapConfig).
--
-- 1. Insert the codes; update an existing SMSA row only when no admin has set it (no verifier
--    and no "status_mapping" audit entry from Settings → Status mappings): admin choices win.
INSERT INTO "status_mappings" ("carrier", "raw_code", "mapped_status", "verified", "source", "notes", "verified_at")
SELECT v.carrier, v.raw_code, v.mapped_status, v.verified, v.source, v.notes, CASE WHEN v.verified THEN now() END
FROM (VALUES
  ('smsa', 'BLANK', 'label_created', true, 'SMSA scan description ''Shipment Is Not Received Yet From Shipper'' observed in live tracking (Dec 2026)', 'AWB created, not picked up (blank scan type)'),
  ('smsa', 'PU', 'picked_up', true, 'SMSA scan description ''Shipment Picked up from the shipper'' observed in live tracking (Dec 2026)', 'Handover scan'),
  ('smsa', 'SOP', 'in_transit', true, 'SMSA scan description ''Shipment Departed SMSA Origin Facility'' observed in live tracking (Dec 2026)', 'Origin facility move'),
  ('smsa', 'HIP', 'in_transit', true, 'SMSA scan description ''Shipment Received at SMSA Sorting Facility'' observed in live tracking (Dec 2026)', 'Sorting facility move'),
  ('smsa', 'HOP', 'in_transit', true, 'SMSA scan description ''Shipment Departed SMSA Sorting Facility'' observed in live tracking (Dec 2026)', 'Sorting facility move'),
  ('smsa', 'ST77', 'in_transit', true, 'SMSA scan description ''Shipment Departed Origin Country'' observed in live tracking (Dec 2026)', 'Cross-border move'),
  ('smsa', 'BTRO', 'in_transit', true, 'SMSA scan description ''Shipment departed at the border - In Transit to destination'' observed in live tracking (Dec 2026)', 'Border crossing'),
  ('smsa', 'BTRI', 'in_transit', true, 'SMSA scan description ''Shipment departed at the border - In Transit to destination'' observed in live tracking (Dec 2026)', 'Border crossing'),
  ('smsa', 'IC', 'in_transit', true, 'SMSA scan description ''Shipment Arrived at Destination Country - Under clearance process'' observed in live tracking (Dec 2026)', 'Normal customs clearance on GCC lanes; no action needed'),
  ('smsa', 'CR', 'in_transit', true, 'SMSA scan description ''Customs Released'' observed in live tracking (Dec 2026)', 'Normal customs release'),
  ('smsa', 'AF', 'in_transit', true, 'SMSA scan description ''Arrived Delivery Facility'' observed in live tracking (Dec 2026)', 'At the delivery facility'),
  ('smsa', 'DEX29', 'in_transit', true, 'SMSA scan description ''Shipment Is Being Rerouted To New Address'' observed in live tracking (Dec 2026)', 'Rerouted, still moving'),
  ('smsa', 'DEX17', 'in_transit', true, 'SMSA scan description ''Customer Rescheduled Delivery Time'' observed in live tracking (Dec 2026)', 'Customer chose a new time: no failure, no action'),
  ('smsa', 'OD', 'out_for_delivery', true, 'SMSA scan description ''Out for Delivery'' observed in live tracking (Dec 2026)', 'With the courier'),
  ('smsa', 'DL', 'delivered', true, 'SMSA scan description ''Delivered'' observed in live tracking (Dec 2026)', 'Delivered to the consignee'),
  ('smsa', 'RTOPS', 'delivered', false, 'SMSA scan description ''Collected from Retail'' observed in live tracking (Dec 2026)', 'UNVERIFIED: most likely collected by the consignee at an SMSA retail point after RTI; confirm on a few parcels before verifying'),
  ('smsa', 'DEX03-1', 'delivery_failed', true, 'SMSA scan description ''Attempted Delivery - Consignee No Response'' observed in live tracking (Dec 2026)', 'Failed attempt'),
  ('smsa', 'DEX03-2', 'delivery_failed', true, 'SMSA scan description ''Attempted Delivery - Consignee Mobile Off'' observed in live tracking (Dec 2026)', 'Failed attempt'),
  ('smsa', 'DEX03-4', 'delivery_failed', true, 'SMSA scan description ''Attempted Delivery - Consignee Contact Number Is Incorrect'' observed in live tracking (Dec 2026)', 'Failed attempt'),
  ('smsa', 'DEX03-10', 'delivery_failed', true, 'SMSA scan description ''Attempted Delivery - Consignee Changed Delivery Address'' observed in live tracking (Dec 2026)', 'Failed attempt'),
  ('smsa', 'DEX03-16', 'delivery_failed', true, 'SMSA scan description ''Attempted Delivery - Consignee Address Is Incorrect'' observed in live tracking (Dec 2026)', 'Failed attempt'),
  ('smsa', 'DEX07-8', 'delivery_failed', true, 'SMSA scan description ''Attempted Delivery - Shipment Refused By The Consignee'' observed in live tracking (Dec 2026)', 'Refused by the consignee'),
  ('smsa', 'DEX08', 'delivery_failed', true, 'SMSA scan description ''Delivery Attempted - Customer Not Available/Delivery Rescheduled'' observed in live tracking (Dec 2026)', 'Failed attempt'),
  ('smsa', 'DEX42', 'delivery_failed', true, 'SMSA scan description ''Customer Address Is Closed for Holiday/Weekend'' observed in live tracking (Dec 2026)', 'Failed attempt'),
  ('smsa', 'RTI', 'delivery_failed', true, 'SMSA scan description ''Shipment Arrived SMSA Branch - Customer Must Collect it'' observed in live tracking (Dec 2026)', 'Waiting at an SMSA branch for the customer: not delivered, tell the customer'),
  ('smsa', 'DEX14', 'delivery_failed', true, 'SMSA scan description ''Shipment Is Under Return Process To SMSA Facility'' observed in live tracking (Dec 2026)', 'Going back to the SMSA facility (not yet to the shipper)'),
  ('smsa', 'RTS', 'returned', true, 'SMSA scan description ''Shipment Has Been Returned To Shipper'' observed in live tracking (Dec 2026)', 'Returned to the shipper'),
  ('smsa', 'PUX43', 'exception', true, 'SMSA scan description ''Shipment has been cancelled by shipper'' observed in live tracking (Dec 2026)', 'AWB cancelled: re-book or confirm the order is cancelled'),
  ('smsa', 'UTI', 'exception', true, 'SMSA scan description ''Shipment On Hold - Attempting For Customer Address Validation'' observed in live tracking (Dec 2026)', 'Confirm the address with the customer'),
  ('smsa', 'ST60-5', 'exception', true, 'SMSA scan description ''Shipment On Hold At Customs - Missing Paperwork'' observed in live tracking (Dec 2026)', 'Customs hold: paperwork needed'),
  ('smsa', 'ST50', 'exception', true, 'SMSA scan description ''Customs Update - Improper/Missing Clearance Paperwork'' observed in live tracking (Dec 2026)', 'Customs hold: paperwork needed'),
  ('smsa', 'DEX84', 'notification', true, 'SMSA scan description ''Shipment Has Delay Caused Beyond Control'' observed in live tracking (Dec 2026)', 'Delay notice; the slow-delivery rule still flags late orders'),
  ('smsa', 'ADV', 'notification', true, 'SMSA scan description ''Customer Contacted - Delivery Address Updated'' observed in live tracking (Dec 2026)', 'Information only'),
  ('smsa', 'ADVH', 'notification', true, 'SMSA scan description ''Customer Contacted - Delivery Address Updated'' observed in live tracking (Dec 2026)', 'Information only'),
  ('smsa', 'SMS', 'notification', true, 'SMSA scan description ''SMS sent to consignee'' observed in live tracking (Dec 2026)', 'Information only'),
  ('smsa', 'VEX03-2', 'notification', true, 'SMSA scan description ''Call attempt - Consignee mobile off'' observed in live tracking (Dec 2026)', 'Call attempt only; a failed delivery comes as its own DEX03 scan')
) AS v(carrier, raw_code, mapped_status, verified, source, notes)
WHERE EXISTS (SELECT 1 FROM "carrier_accounts" WHERE "carrier" = 'smsa')
ON CONFLICT ("carrier", "raw_code") DO UPDATE
SET "mapped_status" = EXCLUDED."mapped_status",
    "verified" = EXCLUDED."verified",
    "source" = EXCLUDED."source",
    "notes" = EXCLUDED."notes",
    "verified_at" = EXCLUDED."verified_at"
WHERE "status_mappings"."verified_by" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "audit_log" a
    WHERE a."action" = 'status_mapping'
      AND a."entity_id" = "status_mappings"."carrier" || ':' || "status_mappings"."raw_code"
  );
--> statement-breakpoint
-- 2. Earlier unverified guesses never seen in SMSA tracking (DEX09, POD, RTO): removed when no
--    admin touched them and no stored scan uses them, so if SMSA ever sends one it raises an
--    "unmapped status" check instead of being silently ignored.
DELETE FROM "status_mappings" m
WHERE m."carrier" = 'smsa'
  AND m."raw_code" IN ('DEX09', 'POD', 'RTO')
  AND m."verified" = false
  AND m."verified_by" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "audit_log" a WHERE a."action" = 'status_mapping' AND a."entity_id" = 'smsa:' || m."raw_code")
  AND NOT EXISTS (
    SELECT 1 FROM "carrier_events" e JOIN "carrier_accounts" ca ON ca."id" = e."carrier_account_id"
    WHERE ca."carrier" = 'smsa' AND upper(e."raw_code") = m."raw_code"
  );
--> statement-breakpoint
-- 3. Stored scans follow the current mappings (same rule as applyStatusMappings in
--    src/sync/writer.ts; codes without a mapping row are left as they are).
--    The mapping is chosen first (exact-case match, then oldest row) and only then compared.
WITH chosen AS (
  SELECT DISTINCT ON (e."id") e."id", e."mapped_status" AS cur_ms, e."mapping_verified" AS cur_v, m."mapped_status" AS ms, m."verified" AS v
  FROM "carrier_events" e
  JOIN "carrier_accounts" ca ON ca."id" = e."carrier_account_id"
  JOIN "status_mappings" m ON m."carrier" = ca."carrier" AND upper(m."raw_code") = upper(e."raw_code")
  ORDER BY e."id", (m."raw_code" = e."raw_code") DESC, m."id"
), todo AS (
  SELECT "id", ms, v FROM chosen WHERE (cur_ms, cur_v) IS DISTINCT FROM (ms, v)
)
UPDATE "carrier_events" e
SET "mapped_status" = todo.ms, "mapping_verified" = todo.v
FROM todo
WHERE e."id" = todo."id";
--> statement-breakpoint
-- 4. "Unmapped status" checks for codes that now have a mapping are closed.
UPDATE "review_cases"
SET "status" = 'resolved',
    "resolved_at" = now(),
    "resolution" = 'Mapped: SMSA codes from live tracking (release 0012)'
WHERE "type" = 'unmapped_status'
  AND "status" IN ('open', 'in_progress')
  AND upper("dedupe_key") IN (SELECT upper('unmapped:' || m."carrier" || ':' || m."raw_code") FROM "status_mappings" m);
--> statement-breakpoint
-- 5. Re-derive every parcel (state, handover, delivered, exception) from the re-mapped scans:
--    a reconcile job the next cron tick runs first, with a whole tick's time.
INSERT INTO "jobs" ("type", "payload", "dedupe_key")
SELECT 'reconcile', '{}'::jsonb, 'reconcile:0012_smsa_status_mappings'
WHERE EXISTS (SELECT 1 FROM "carrier_events")
ON CONFLICT DO NOTHING;
