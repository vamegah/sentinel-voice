-- 0008_sso (T-051): dashboard sign-in with OIDC and SAML (decision 0013).
-- * sso_states: short-lived, single-use sign-in state per tenant. kind 'oidc' holds the PKCE verifier and
--   nonce under the hash of the OAuth state; 'saml_request' holds an AuthnRequest ID until its response
--   arrives (InResponseTo); 'saml_assertion' remembers accepted assertion IDs so a replay is refused.
--   Keys are stored as SHA-256 hashes. Same row-level security rules as the other tenant tables.
-- * resolve_tenant_by_ref: the sign-in routes carry the tenant's public token because no session exists yet
--   (decision 0013 B). Like resolve_tenant_by_account_sid, it returns the one tenant with that token.

CREATE TABLE sso_states (
  tenant_id  uuid NOT NULL REFERENCES tenants (tenant_id),
  kind       text NOT NULL CHECK (kind IN ('oidc', 'saml_request', 'saml_assertion')),
  key_hash   text NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  value      text NOT NULL CHECK (length(value) <= 4096),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, kind, key_hash)
);
CREATE INDEX sso_states_expiry ON sso_states (tenant_id, expires_at);
ALTER TABLE sso_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE sso_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sso_states USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, DELETE ON sso_states TO sentinel_app;

CREATE FUNCTION resolve_tenant_by_ref(p_tenant_ref text)
  RETURNS TABLE (tenant_id uuid, tenant_ref text, region text, config jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT t.tenant_id, t.tenant_ref, t.region, t.config FROM tenants t WHERE t.tenant_ref = p_tenant_ref $$;
REVOKE ALL ON FUNCTION resolve_tenant_by_ref(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_tenant_by_ref(text) TO sentinel_app;
