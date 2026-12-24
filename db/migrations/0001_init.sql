-- 0001_init (T-020): core tenant-scoped tables, row-level security and the application role.
-- Requirements 6 (Multi-tenancy, Audit), design Data Models, decisions D-05 and D-06.
-- Rules:
-- * Every tenant table carries tenant_id and has RLS ENABLED and FORCED.
-- * Policies compare tenant_id with app.tenant_id, which the service sets per transaction
--   (set_config(..., true)). With no setting, no rows are visible and no rows can be written.
-- * The service connects as sentinel_app: not the table owner, not a superuser, no BYPASSRLS.
-- * Cross-table references include tenant_id, so a row can never point at another tenant's row.
-- * audit_log is insert-only for sentinel_app (tamper evidence, D-06; hash chain logic is T-022).
-- Tables for users, roles, severity matrices, blocklist and sealed segments come with their tasks.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sentinel_app') THEN
    CREATE ROLE sentinel_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

CREATE FUNCTION app_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE TABLE tenants (
  tenant_id          uuid PRIMARY KEY,
  tenant_ref         text NOT NULL UNIQUE CHECK (tenant_ref ~ '^tok_[A-Za-z0-9]{16,64}$'),
  twilio_account_sid text NOT NULL UNIQUE CHECK (twilio_account_sid ~ '^AC[0-9a-f]{32}$'),
  region             text NOT NULL CHECK (region IN ('US', 'EU', 'APAC')),
  config             jsonb NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE employees (
  tenant_id        uuid NOT NULL REFERENCES tenants (tenant_id),
  employee_token   text NOT NULL CHECK (employee_token ~ '^tok_[A-Za-z0-9]{16,64}$'),
  -- HMAC of the 4-digit ID with a per-tenant key (D-03, D-05); the clear ID is never stored.
  employee_id_hash text NOT NULL CHECK (employee_id_hash ~ '^[0-9a-f]{64}$'),
  active           boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, employee_token),
  UNIQUE (tenant_id, employee_id_hash)
);

-- Token to personal value (names, phone numbers). Deleting rows honors a deletion request without
-- touching the audit chain, which holds tokens only (D-05).
CREATE TABLE personal_data_map (
  tenant_id  uuid NOT NULL REFERENCES tenants (tenant_id),
  token      text NOT NULL CHECK (token ~ '^tok_[A-Za-z0-9]{16,64}$'),
  kind       text NOT NULL CHECK (kind IN ('display_name', 'phone_number')),
  value      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, token, kind)
);

CREATE TABLE calls (
  tenant_id      uuid NOT NULL REFERENCES tenants (tenant_id),
  call_id        uuid NOT NULL,
  -- SHA-256 of the Twilio call SID, so raw Twilio identifiers are not stored with call data.
  call_sid_hash  text NOT NULL CHECK (call_sid_hash ~ '^[0-9a-f]{64}$'),
  correlation_id uuid NOT NULL,
  started_at     timestamptz NOT NULL,
  ended_at       timestamptz,
  final_state    text,
  PRIMARY KEY (tenant_id, call_id),
  UNIQUE (tenant_id, call_sid_hash)
);

CREATE TABLE reports (
  tenant_id      uuid NOT NULL,
  report_id      uuid NOT NULL,
  call_id        uuid NOT NULL,
  version        integer NOT NULL CHECK (version >= 1),
  slots          jsonb NOT NULL,
  severity_level text CHECK (severity_level IN ('S1', 'S2', 'S3', 'S4')),
  matrix_version text CHECK (matrix_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  review_flag    boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL,
  updated_at     timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, report_id),
  FOREIGN KEY (tenant_id, call_id) REFERENCES calls (tenant_id, call_id)
);

-- Redacted transcript text only (D-04); expires per retention policy (D-05).
CREATE TABLE transcript_segments (
  tenant_id  uuid NOT NULL,
  call_id    uuid NOT NULL,
  seq        integer NOT NULL CHECK (seq >= 1),
  text       text NOT NULL CHECK (length(text) <= 2000),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, call_id, seq),
  FOREIGN KEY (tenant_id, call_id) REFERENCES calls (tenant_id, call_id)
);

CREATE TABLE tickets (
  tenant_id       uuid NOT NULL,
  report_id       uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[0-9a-f]{64}$'),
  status          text NOT NULL CHECK (status IN ('pending', 'sent', 'acked', 'retrying', 'dead')),
  reference       text,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, report_id) REFERENCES reports (tenant_id, report_id)
);

CREATE TABLE ticket_attempts (
  tenant_id       uuid NOT NULL,
  idempotency_key text NOT NULL,
  attempt         integer NOT NULL CHECK (attempt >= 1),
  outcome         text NOT NULL CHECK (outcome IN ('acked', 'timeout', 'error')),
  attempted_at    timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, idempotency_key, attempt),
  FOREIGN KEY (tenant_id, idempotency_key) REFERENCES tickets (tenant_id, idempotency_key)
);

CREATE TABLE idempotency_keys (
  tenant_id  uuid NOT NULL REFERENCES tenants (tenant_id),
  scope      text NOT NULL CHECK (scope ~ '^[a-z_]{1,32}$'),
  key        text NOT NULL CHECK (length(key) BETWEEN 1 AND 128),
  result     jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, scope, key)
);

-- Columns follow contracts/schemas/audit-event.schema.json.
CREATE TABLE audit_log (
  tenant_id      uuid NOT NULL REFERENCES tenants (tenant_id),
  seq            bigint NOT NULL CHECK (seq >= 1),
  call_id        uuid,
  correlation_id uuid NOT NULL,
  event_type     text NOT NULL,
  event_key      text NOT NULL,
  actor          text NOT NULL,
  payload        jsonb NOT NULL,
  created_at     timestamptz NOT NULL,
  prev_hash      text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash           text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, seq)
);
CREATE UNIQUE INDEX audit_log_event_once
  ON audit_log (tenant_id, COALESCE(call_id, '00000000-0000-0000-0000-000000000000'::uuid), event_type, event_key);

-- Row-level security on every tenant table.
DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['tenants', 'employees', 'personal_data_map', 'calls', 'reports', 'transcript_segments',
                              'tickets', 'ticket_attempts', 'idempotency_keys', 'audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
    -- FORCE also binds the table owner. tenants is not forced, so the owner-run SECURITY DEFINER
    -- resolver below can read it; the service role is never the owner, so RLS still binds it there.
    IF name <> 'tenants' THEN
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', name);
    END IF;
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())',
      name);
  END LOOP;
END
$$;

-- Tenant lookup happens before a tenant context exists: only through this function, which returns
-- the row for one verified Account SID (INT-03, INT-09) and nothing else.
CREATE FUNCTION resolve_tenant_by_account_sid(account_sid text)
  RETURNS TABLE (tenant_id uuid, tenant_ref text, region text, config jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT t.tenant_id, t.tenant_ref, t.region, t.config FROM tenants t WHERE t.twilio_account_sid = account_sid $$;
REVOKE ALL ON FUNCTION resolve_tenant_by_account_sid(text) FROM PUBLIC;

-- Privileges for the service role. No DELETE or UPDATE on audit_log; no access to schema_migrations.
GRANT USAGE ON SCHEMA public TO sentinel_app;
GRANT EXECUTE ON FUNCTION app_tenant_id() TO sentinel_app;
GRANT EXECUTE ON FUNCTION resolve_tenant_by_account_sid(text) TO sentinel_app;
GRANT SELECT ON tenants TO sentinel_app;
GRANT SELECT, INSERT, UPDATE ON employees, calls, reports, tickets TO sentinel_app;
GRANT SELECT, INSERT ON ticket_attempts, idempotency_keys TO sentinel_app;
GRANT SELECT, INSERT, DELETE ON personal_data_map, transcript_segments TO sentinel_app;
GRANT SELECT, INSERT ON audit_log TO sentinel_app;
