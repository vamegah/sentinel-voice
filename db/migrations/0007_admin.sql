-- 0007_admin (T-050): dashboard users, roles and sessions, and the two privileged functions the admin API
-- needs (contracts/openapi/admin.json; decisions 0011 and 0012).
-- * admin_users: created on first SSO sign-in (T-051) with no roles; the IdP subject is stored as a hash.
-- * admin_user_roles: the four RBAC roles of src/domain/rbac.ts.
-- * admin_sessions: the SHA-256 of the session ID only, never the ID itself; the CSRF token is stored as is
--   (it is checked against a request header and is not a credential on its own).
-- Row-level security is enabled on all three. admin_users is also FORCED. admin_sessions and admin_user_roles
-- are not forced, like tenants in 0001: the owner-run resolve_admin_session reads them before any tenant is
-- known, and the service role is never the owner, so row-level security still binds it there.

CREATE TABLE admin_users (
  tenant_id       uuid NOT NULL REFERENCES tenants (tenant_id),
  user_ref        text NOT NULL CHECK (user_ref ~ '^tok_[A-Za-z0-9]{16,64}$'),
  subject_hash    text NOT NULL CHECK (subject_hash ~ '^[0-9a-f]{64}$'),
  created_at      timestamptz NOT NULL,
  last_sign_in_at timestamptz,
  PRIMARY KEY (tenant_id, user_ref),
  UNIQUE (tenant_id, subject_hash)
);

CREATE TABLE admin_user_roles (
  tenant_id uuid NOT NULL,
  user_ref  text NOT NULL,
  role      text NOT NULL CHECK (role IN ('field_worker', 'compliance_officer', 'on_call_responder', 'tenant_admin')),
  PRIMARY KEY (tenant_id, user_ref, role),
  FOREIGN KEY (tenant_id, user_ref) REFERENCES admin_users (tenant_id, user_ref) ON DELETE CASCADE
);

CREATE TABLE admin_sessions (
  session_hash text PRIMARY KEY CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  tenant_id    uuid NOT NULL,
  user_ref     text NOT NULL,
  csrf_token   text NOT NULL CHECK (csrf_token ~ '^[A-Za-z0-9_-]{32,128}$'),
  created_at   timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, user_ref) REFERENCES admin_users (tenant_id, user_ref) ON DELETE CASCADE
);
CREATE INDEX admin_sessions_user ON admin_sessions (tenant_id, user_ref);

ALTER TABLE admin_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_users FORCE ROW LEVEL SECURITY;
ALTER TABLE admin_user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON admin_users USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
CREATE POLICY tenant_isolation ON admin_user_roles USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
CREATE POLICY tenant_isolation ON admin_sessions USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE ON admin_users TO sentinel_app;
GRANT SELECT, INSERT, DELETE ON admin_user_roles TO sentinel_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON admin_sessions TO sentinel_app;

-- A dashboard request carries only its session cookie, so the tenant is not known yet. This function returns
-- the one session with this hash (and its tenant and roles), like resolve_tenant_by_account_sid does for a
-- verified Account SID. Expiry is checked by the caller with its own clock.
CREATE FUNCTION resolve_admin_session(p_session_hash text)
  RETURNS TABLE (tenant_id uuid, tenant_ref text, region text, config jsonb, user_ref text, csrf_token text,
                 created_at timestamptz, last_seen_at timestamptz, expires_at timestamptz, roles text[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
    SELECT s.tenant_id, t.tenant_ref, t.region, t.config, s.user_ref, s.csrf_token, s.created_at, s.last_seen_at, s.expires_at,
           COALESCE((SELECT array_agg(r.role ORDER BY r.role) FROM admin_user_roles r
                     WHERE r.tenant_id = s.tenant_id AND r.user_ref = s.user_ref), '{}')
    FROM admin_sessions s JOIN tenants t ON t.tenant_id = s.tenant_id
    WHERE s.session_hash = p_session_hash
  $$;
REVOKE ALL ON FUNCTION resolve_admin_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_admin_session(text) TO sentinel_app;

-- The only way the service role changes a tenant config (decision 0011 C). It acts on the transaction's tenant
-- only, refuses keys other than the six editable ones, merges retention and relay so the fields that are not
-- editable keep their values (audio_days, dtmf_detection), and applies the change only if the stored config
-- still has the expected hash (the ETag). Returns the new config, or no row when the hash no longer matches.
-- The caller validates the values against the tenant config model before calling.
CREATE FUNCTION update_tenant_config(p_tenant uuid, p_expected_hash text, p_changes jsonb)
  RETURNS TABLE (new_config jsonb)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE
  current_config jsonb;
  next_config jsonb;
BEGIN
  IF p_tenant IS NULL OR app_tenant_id() IS NULL OR p_tenant <> app_tenant_id() THEN
    RAISE EXCEPTION 'update_tenant_config: tenant does not match the transaction tenant' USING ERRCODE = '42501';
  END IF;
  IF p_changes IS NULL OR jsonb_typeof(p_changes) <> 'object' OR EXISTS (
    SELECT 1 FROM jsonb_object_keys(p_changes) k
    WHERE k NOT IN ('consent_text', 'on_call_numbers', 'retention', 'relay', 'blocked_caller_hashes', 'cross_region_opt_in')
  ) THEN
    RAISE EXCEPTION 'update_tenant_config: only editable settings may change' USING ERRCODE = '22023';
  END IF;
  SELECT t.config INTO current_config FROM tenants t WHERE t.tenant_id = p_tenant FOR UPDATE;
  IF current_config IS NULL THEN
    RAISE EXCEPTION 'update_tenant_config: unknown tenant' USING ERRCODE = '42501';
  END IF;
  IF encode(sha256(convert_to(current_config::text, 'UTF8')), 'hex') <> p_expected_hash THEN
    RETURN;
  END IF;
  next_config := current_config || (p_changes - 'retention' - 'relay');
  IF p_changes ? 'retention' THEN
    next_config := jsonb_set(next_config, '{retention}', COALESCE(current_config -> 'retention', '{}'::jsonb) || (p_changes -> 'retention'));
  END IF;
  IF p_changes ? 'relay' THEN
    next_config := jsonb_set(next_config, '{relay}', COALESCE(current_config -> 'relay', '{}'::jsonb) || (p_changes -> 'relay') || '{"dtmf_detection": true}'::jsonb);
  END IF;
  UPDATE tenants t SET config = next_config WHERE t.tenant_id = p_tenant;
  RETURN QUERY SELECT next_config;
END
$$;
REVOKE ALL ON FUNCTION update_tenant_config(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION update_tenant_config(uuid, text, jsonb) TO sentinel_app;
