-- Reviewed by hand. Tenant isolation, ledger immutability and narrow system lookups.
-- The stayops_app role is created by the migration runner before this file executes.

-- NULLIF matters: after a transaction-local set_config ends, a pooled connection reports '' rather than NULL.
CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;
--> statement-breakpoint

-- Applies isolation to every table holding tenant_id. Each later migration that adds tables calls it again.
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
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO stayops_app', r.table_name);
  END LOOP;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO stayops_app;
END;
$$;
--> statement-breakpoint

SELECT app_apply_tenant_rls();
--> statement-breakpoint

-- Tenants: a session sees only its own tenant row and cannot create or delete tenants.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_self ON tenants USING (id = app_current_tenant());
--> statement-breakpoint
GRANT SELECT ON tenants TO stayops_app;
--> statement-breakpoint

-- Identities: visible only when the user belongs to the current tenant.
ALTER TABLE user_identities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE user_identities FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY identity_in_tenant ON user_identities USING (
  EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = user_identities.id AND m.tenant_id = app_current_tenant())
);
--> statement-breakpoint
GRANT SELECT ON user_identities TO stayops_app;
--> statement-breakpoint

-- Append-only records.
CREATE OR REPLACE FUNCTION app_forbid_mutation() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: post a reversal or a new record instead', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint

CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER journal_lines_immutable BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER folio_charges_immutable BEFORE UPDATE OR DELETE ON folio_charges
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER payments_immutable BEFORE UPDATE OR DELETE ON payments
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER payment_allocations_immutable BEFORE UPDATE OR DELETE ON payment_allocations
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER invoices_immutable BEFORE UPDATE OR DELETE ON invoices
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER day_close_snapshots_immutable BEFORE UPDATE OR DELETE ON day_close_snapshots
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
--> statement-breakpoint

REVOKE UPDATE, DELETE ON journal_entries, journal_lines, folio_charges, payments, payment_allocations,
  invoices, day_close_snapshots, audit_log FROM stayops_app;
--> statement-breakpoint

-- Every entry must balance and carry lines by the time its transaction commits.
CREATE OR REPLACE FUNCTION app_check_entry_balanced() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  v_entry uuid;
  v_debit bigint;
  v_credit bigint;
  v_lines int;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    v_entry := NEW.id;
  ELSE
    v_entry := NEW.entry_id;
  END IF;
  SELECT COALESCE(SUM(debit_minor), 0), COALESCE(SUM(credit_minor), 0), COUNT(*)
    INTO v_debit, v_credit, v_lines
    FROM journal_lines WHERE entry_id = v_entry;
  IF v_lines < 2 OR v_debit <> v_credit THEN
    RAISE EXCEPTION 'unbalanced journal entry %: debit %, credit %, lines %', v_entry, v_debit, v_credit, v_lines
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE CONSTRAINT TRIGGER journal_entries_balanced AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app_check_entry_balanced();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_lines_balanced AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app_check_entry_balanced();
--> statement-breakpoint

-- Narrow system lookups. Each returns only what is needed to establish a verified tenant context.
CREATE OR REPLACE FUNCTION app_find_identity(p_subject text)
  RETURNS TABLE (user_id uuid, email text, display_name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT id, email, display_name FROM user_identities WHERE external_subject = p_subject $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_list_memberships(p_user_id uuid)
  RETURNS TABLE (tenant_id uuid, membership_id uuid, tenant_name text, tenant_status text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
    SELECT m.tenant_id, m.id, t.name, t.status
    FROM memberships m JOIN tenants t ON t.id = m.tenant_id
    WHERE m.user_id = p_user_id AND m.status = 'active'
  $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_resolve_site_host(p_host text)
  RETURNS TABLE (tenant_id uuid, property_id uuid, site_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
    SELECT s.tenant_id, s.property_id, s.id
    FROM site_domains d JOIN sites s ON s.id = d.site_id AND s.tenant_id = d.tenant_id
    WHERE d.host = lower(p_host) AND d.verified_at IS NOT NULL AND s.status = 'published'
  $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_resolve_connection(p_connection_id uuid)
  RETURNS TABLE (tenant_id uuid, property_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT tenant_id, property_id FROM channel_connections WHERE id = p_connection_id $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_resolve_payment_order(p_provider text, p_order_id text)
  RETURNS TABLE (tenant_id uuid, property_id uuid, payment_intent_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT tenant_id, property_id, id FROM payment_intents WHERE provider = p_provider AND provider_order_id = p_order_id $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_tenants_with_work()
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT id FROM tenants WHERE status <> 'suspended' $$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app_find_identity(text), app_list_memberships(uuid), app_resolve_site_host(text),
  app_resolve_connection(uuid), app_resolve_payment_order(text, text), app_tenants_with_work() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_find_identity(text), app_list_memberships(uuid), app_resolve_site_host(text),
  app_resolve_connection(uuid), app_resolve_payment_order(text, text), app_tenants_with_work() TO stayops_app;
