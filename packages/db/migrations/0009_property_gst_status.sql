-- Whether a property charges GST. "unset" refuses room charges until the owner chooses, so tax is never zero by accident.
ALTER TABLE "properties" ADD COLUMN IF NOT EXISTS "gst_status" text DEFAULT 'unset' NOT NULL;
--> statement-breakpoint
ALTER TABLE "properties" DROP CONSTRAINT IF EXISTS "properties_gst_status_ck";
--> statement-breakpoint
ALTER TABLE "properties" ADD CONSTRAINT "properties_gst_status_ck" CHECK ("gst_status" IN ('unset', 'registered', 'not_registered'));
--> statement-breakpoint
-- Existing properties keep what their room tax rules already say: any rate above zero means registered, a zero-rate
-- rule means the owner chose not to charge GST. Safe to run again: only "unset" properties change.
UPDATE "properties" p SET "gst_status" = CASE
  WHEN EXISTS (SELECT 1 FROM "tax_rules" t, jsonb_array_elements(t."components") c
               WHERE t."tenant_id" = p."tenant_id" AND t."property_id" = p."id" AND t."category" = 'room' AND (c->>'rateBp')::int > 0) THEN 'registered'
  WHEN EXISTS (SELECT 1 FROM "tax_rules" t WHERE t."tenant_id" = p."tenant_id" AND t."property_id" = p."id" AND t."category" = 'room') THEN 'not_registered'
  ELSE 'unset'
END
WHERE p."gst_status" = 'unset';
