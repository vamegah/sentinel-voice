-- 0009_session_state (R-20; decisions D-16 and 0016): the shared call-session store in PostgreSQL, so call
-- state, processed event IDs, rate counters, concurrency slots and flags (employee ID locks) survive a
-- WebSocket reconnect or a webhook that reaches another instance. Implements src/ports/session-store.ts.
-- * Same RLS rules as 0001: tenant_id on every row, RLS enabled and forced, policy on app_tenant_id().
-- * Every row has expires_at. Reads treat a row with expires_at <= the caller's time as absent, so "delete"
--   in the store is an UPDATE of expires_at. The service role gets no DELETE grant (decision 0007); expired
--   rows are removed only by purge_session_state below.
-- * Values are short-lived (the session TTL is 1 hour). call_session bodies hold the call state as JSON:
--   slot values, tokens and hashes, and while a keypad entry is being typed, up to three of its digits.

CREATE TABLE session_calls (
  tenant_id  uuid NOT NULL REFERENCES tenants (tenant_id),
  call_sid   text NOT NULL CHECK (call_sid ~ '^[A-Za-z0-9_-]{1,64}$'),
  version    integer NOT NULL CHECK (version >= 1),
  body       jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, call_sid)
);

CREATE TABLE session_events (
  tenant_id  uuid NOT NULL REFERENCES tenants (tenant_id),
  call_sid   text NOT NULL CHECK (call_sid ~ '^[A-Za-z0-9_-]{1,64}$'),
  event_id   text NOT NULL CHECK (event_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, call_sid, event_id)
);

CREATE TABLE session_counters (
  tenant_id      uuid NOT NULL REFERENCES tenants (tenant_id),
  counter_key    text NOT NULL CHECK (counter_key ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  window_seconds integer NOT NULL CHECK (window_seconds BETWEEN 1 AND 86400),
  window_start   bigint NOT NULL,
  count          integer NOT NULL CHECK (count >= 1),
  expires_at     timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, counter_key, window_seconds, window_start)
);

CREATE TABLE session_slots (
  tenant_id  uuid NOT NULL REFERENCES tenants (tenant_id),
  slot_key   text NOT NULL CHECK (slot_key ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  holder     text NOT NULL CHECK (holder ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, slot_key, holder)
);

CREATE TABLE session_flags (
  tenant_id  uuid NOT NULL REFERENCES tenants (tenant_id),
  flag_key   text NOT NULL CHECK (flag_key ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, flag_key)
);

DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['session_calls', 'session_events', 'session_counters', 'session_slots', 'session_flags'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO sentinel_app', name);
    EXECUTE format('CREATE INDEX %I ON %I (tenant_id, expires_at)', name || '_expiry', name);
  END LOOP;
END
$$;

-- Removes the tenant's expired session rows and returns how many. Acts only on the tenant of the current
-- transaction, filters every statement by it, and uses the database clock, like purge_expired (0004).
CREATE FUNCTION purge_session_state(p_tenant uuid)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE
  n integer := 0;
  total integer := 0;
BEGIN
  IF p_tenant IS NULL OR app_tenant_id() IS NULL OR p_tenant <> app_tenant_id() THEN
    RAISE EXCEPTION 'purge_session_state: tenant does not match the transaction tenant' USING ERRCODE = '42501';
  END IF;
  DELETE FROM session_calls WHERE tenant_id = p_tenant AND expires_at <= now();
  GET DIAGNOSTICS n = ROW_COUNT;
  total := total + n;
  DELETE FROM session_events WHERE tenant_id = p_tenant AND expires_at <= now();
  GET DIAGNOSTICS n = ROW_COUNT;
  total := total + n;
  DELETE FROM session_counters WHERE tenant_id = p_tenant AND expires_at <= now();
  GET DIAGNOSTICS n = ROW_COUNT;
  total := total + n;
  DELETE FROM session_slots WHERE tenant_id = p_tenant AND expires_at <= now();
  GET DIAGNOSTICS n = ROW_COUNT;
  total := total + n;
  DELETE FROM session_flags WHERE tenant_id = p_tenant AND expires_at <= now();
  GET DIAGNOSTICS n = ROW_COUNT;
  total := total + n;
  RETURN total;
END
$$;
REVOKE ALL ON FUNCTION purge_session_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_session_state(uuid) TO sentinel_app;
