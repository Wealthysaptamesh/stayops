-- Reviewed by hand. Extends tenant isolation and append-only rules to the P1 tables.

CREATE TRIGGER attendance_punches_immutable BEFORE UPDATE OR DELETE ON attendance_punches
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER stock_movements_immutable BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER bill_payments_immutable BEFORE UPDATE OR DELETE ON bill_payments
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER settlement_matches_immutable BEFORE UPDATE OR DELETE ON settlement_matches
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER settlements_immutable BEFORE UPDATE OR DELETE ON settlements
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER supplier_bills_immutable BEFORE UPDATE OR DELETE ON supplier_bills
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER goods_receipt_lines_immutable BEFORE UPDATE OR DELETE ON goods_receipt_lines
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER close_input_changes_immutable BEFORE UPDATE OR DELETE ON close_input_changes
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint

-- The first version of this function granted UPDATE and DELETE to every table, so calling it again would have
-- undone the revokes on the ledger. A table with an <table>_immutable trigger now never receives them.
CREATE OR REPLACE FUNCTION app_apply_tenant_rls() RETURNS void
  LANGUAGE plpgsql
  AS $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', r.table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', r.table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', r.table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      r.table_name
    );
    EXECUTE format('GRANT SELECT, INSERT ON %I TO stayops_app', r.table_name);
    IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = format('%I', r.table_name)::regclass AND tgname = r.table_name || '_immutable') THEN
      EXECUTE format('REVOKE UPDATE, DELETE ON %I FROM stayops_app', r.table_name);
    ELSE
      EXECUTE format('GRANT UPDATE, DELETE ON %I TO stayops_app', r.table_name);
    END IF;
  END LOOP;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO stayops_app;
END;
$$;
--> statement-breakpoint

SELECT app_apply_tenant_rls();
--> statement-breakpoint

-- The unique claim guard includes property_id, so a room from a sister hotel could otherwise be claimed twice.
ALTER TABLE rooms ADD CONSTRAINT rooms_tenant_property_id_uq UNIQUE (tenant_id, property_id, id);
--> statement-breakpoint
ALTER TABLE room_night_claims ADD CONSTRAINT room_night_claims_room_property_fk
  FOREIGN KEY (tenant_id, property_id, room_id) REFERENCES rooms (tenant_id, property_id, id);
--> statement-breakpoint

-- Properties created before this release need the new accounts.
INSERT INTO accounts (tenant_id, property_id, code, name, type)
  SELECT p.tenant_id, p.id, a.code, a.name, a.type
  FROM properties p
  CROSS JOIN (VALUES
    ('1025', 'Settlement clearing', 'asset'),
    ('2010', 'Goods received, not yet billed', 'liability')
  ) AS a(code, name, type)
ON CONFLICT DO NOTHING;
