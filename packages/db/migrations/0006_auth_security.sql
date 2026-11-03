-- Reviewed by hand. Sessions under tenant isolation, and system lookups that no longer depend on a superuser.
-- The stayops_lookup role is created by the migration runner before this file executes.

SELECT app_apply_tenant_rls();
--> statement-breakpoint

-- Session check before any tenant is known. Takes the keyed hash, never the token.
CREATE OR REPLACE FUNCTION app_find_session(p_token_hash text)
  RETURNS TABLE (id uuid, tenant_id uuid, user_id uuid, membership_id uuid, provider text, mfa boolean, last_seen_at timestamptz, idle_expires_at timestamptz, expires_at timestamptz, revoked_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
    SELECT s.id, s.tenant_id, s.user_id, s.membership_id, s.provider, s.mfa, s.last_seen_at, s.idle_expires_at, s.expires_at, s.revoked_at
    FROM auth_sessions s WHERE s.token_hash = p_token_hash
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_find_session(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_find_session(text) TO stayops_app;
--> statement-breakpoint

-- The narrow lookups used to run as the migration owner. That worked only because the local owner is a superuser:
-- FORCE ROW LEVEL SECURITY would have hidden every row from a plain owner, and a superuser is far more than they need.
-- They now run as a role that cannot log in and can read exactly these tables.
GRANT USAGE ON SCHEMA public TO stayops_lookup;
--> statement-breakpoint
GRANT SELECT ON user_identities, memberships, tenants, site_domains, sites, channel_connections, payment_intents, auth_sessions TO stayops_lookup;
--> statement-breakpoint
CREATE POLICY lookup_read ON user_identities FOR SELECT TO stayops_lookup USING (true);
--> statement-breakpoint
CREATE POLICY lookup_read ON memberships FOR SELECT TO stayops_lookup USING (true);
--> statement-breakpoint
CREATE POLICY lookup_read ON tenants FOR SELECT TO stayops_lookup USING (true);
--> statement-breakpoint
CREATE POLICY lookup_read ON site_domains FOR SELECT TO stayops_lookup USING (true);
--> statement-breakpoint
CREATE POLICY lookup_read ON sites FOR SELECT TO stayops_lookup USING (true);
--> statement-breakpoint
CREATE POLICY lookup_read ON channel_connections FOR SELECT TO stayops_lookup USING (true);
--> statement-breakpoint
CREATE POLICY lookup_read ON payment_intents FOR SELECT TO stayops_lookup USING (true);
--> statement-breakpoint
CREATE POLICY lookup_read ON auth_sessions FOR SELECT TO stayops_lookup USING (true);
--> statement-breakpoint

-- Changing a function's owner needs CREATE on its schema, for that one moment.
GRANT CREATE ON SCHEMA public TO stayops_lookup;
--> statement-breakpoint
ALTER FUNCTION app_find_identity(text) OWNER TO stayops_lookup;
--> statement-breakpoint
ALTER FUNCTION app_list_memberships(uuid) OWNER TO stayops_lookup;
--> statement-breakpoint
ALTER FUNCTION app_resolve_site_host(text) OWNER TO stayops_lookup;
--> statement-breakpoint
ALTER FUNCTION app_resolve_connection(uuid) OWNER TO stayops_lookup;
--> statement-breakpoint
ALTER FUNCTION app_resolve_payment_order(text, text) OWNER TO stayops_lookup;
--> statement-breakpoint
ALTER FUNCTION app_tenants_with_work() OWNER TO stayops_lookup;
--> statement-breakpoint
ALTER FUNCTION app_find_session(text) OWNER TO stayops_lookup;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM stayops_lookup;
--> statement-breakpoint

-- Tenants and identities exist before any tenant context can. Whoever runs this migration provisions them, and
-- already owns these tables, so this grants nothing new. On a superuser it changes nothing at all.
CREATE POLICY provisioning ON tenants TO CURRENT_USER USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY provisioning ON user_identities TO CURRENT_USER USING (true) WITH CHECK (true);
