-- 0004_retention (T-044): retention jobs and personal-data deletion (requirements 6 Audit & Compliance;
-- design Retention; decisions D-05 and 0007).
-- The service role gets no new DELETE grants. It deletes only through these two functions, which run as the
-- owner and:
-- * act only on the tenant of the current transaction (app.tenant_id); any other tenant ID is refused;
-- * filter every statement by that tenant ID, so they stay tenant-scoped even where the owner is not
--   bound by row-level security;
-- * take the retention periods from the tenant's stored config and the time from the database clock, so the
--   caller cannot make data expire early;
-- * never touch audit_log, which holds tokens and hashes only, so the hash chain still verifies.

-- Deletes the tenant's expired data and returns what was removed.
-- * Redacted transcript segments past their expires_at.
-- * Reports older than retention.reports_days, with their tickets (including the stored ticket payload),
--   ticket attempts, responder notices, transcript segments and call row.
-- * Calls older than retention.reports_days that have no report left.
-- The defaults match src/tenancy/config.ts (2555 days, about 7 years) and apply when the stored config has
-- no value. A stored value below 1 is treated as 1.
CREATE FUNCTION purge_expired(p_tenant uuid)
  RETURNS TABLE (deleted_transcripts integer, deleted_reports integer, deleted_tickets integer, deleted_attempts integer, deleted_notices integer, deleted_calls integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE
  report_days integer;
  cutoff timestamptz;
  n_transcripts integer := 0;
  n_more integer := 0;
  n_reports integer := 0;
  n_tickets integer := 0;
  n_attempts integer := 0;
  n_notices integer := 0;
  n_calls integer := 0;
  report_ids uuid[];
  call_ids uuid[];
BEGIN
  IF p_tenant IS NULL OR app_tenant_id() IS NULL OR p_tenant <> app_tenant_id() THEN
    RAISE EXCEPTION 'purge_expired: tenant does not match the transaction tenant' USING ERRCODE = '42501';
  END IF;
  SELECT GREATEST(1, COALESCE((t.config -> 'retention' ->> 'reports_days')::integer, 2555)) INTO report_days
    FROM tenants t WHERE t.tenant_id = p_tenant;
  IF report_days IS NULL THEN
    RAISE EXCEPTION 'purge_expired: unknown tenant' USING ERRCODE = '42501';
  END IF;
  cutoff := now() - make_interval(days => report_days);

  DELETE FROM transcript_segments s WHERE s.tenant_id = p_tenant AND s.expires_at <= now();
  GET DIAGNOSTICS n_transcripts = ROW_COUNT;

  SELECT COALESCE(array_agg(r.report_id), '{}') INTO report_ids FROM reports r WHERE r.tenant_id = p_tenant AND r.created_at < cutoff;

  DELETE FROM ticket_attempts a USING tickets k
    WHERE a.tenant_id = p_tenant AND k.tenant_id = p_tenant AND a.idempotency_key = k.idempotency_key AND k.report_id = ANY (report_ids);
  GET DIAGNOSTICS n_attempts = ROW_COUNT;
  DELETE FROM tickets k WHERE k.tenant_id = p_tenant AND k.report_id = ANY (report_ids);
  GET DIAGNOSTICS n_tickets = ROW_COUNT;
  DELETE FROM responder_notices n WHERE n.tenant_id = p_tenant AND n.report_id = ANY (report_ids);
  GET DIAGNOSTICS n_notices = ROW_COUNT;
  DELETE FROM reports r WHERE r.tenant_id = p_tenant AND r.report_id = ANY (report_ids);
  GET DIAGNOSTICS n_reports = ROW_COUNT;

  -- Calls past the cutoff with no report left: their remaining transcript segments go first (foreign key).
  SELECT COALESCE(array_agg(c.call_id), '{}') INTO call_ids FROM calls c
    WHERE c.tenant_id = p_tenant AND c.started_at < cutoff
      AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.tenant_id = p_tenant AND r.call_id = c.call_id);
  DELETE FROM transcript_segments s WHERE s.tenant_id = p_tenant AND s.call_id = ANY (call_ids);
  GET DIAGNOSTICS n_more = ROW_COUNT;
  n_transcripts := n_transcripts + n_more;
  DELETE FROM calls c WHERE c.tenant_id = p_tenant AND c.call_id = ANY (call_ids);
  GET DIAGNOSTICS n_calls = ROW_COUNT;

  RETURN QUERY SELECT n_transcripts, n_reports, n_tickets, n_attempts, n_notices, n_calls;
END
$$;
REVOKE ALL ON FUNCTION purge_expired(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_expired(uuid) TO sentinel_app;

-- Deletes one person's personal data in the tenant (D-05): their personal_data_map rows, their employee row
-- (which holds the hashed employee ID) and the redacted transcript segments of calls they made. Calls are
-- found through the audit log (actor = the token; an audit record's call_id is the report ID) and through
-- the stored ticket payload (reporter_token). Reports, tickets and the audit log keep the token, which no
-- longer links to a name or ID. Running it again deletes nothing more.
CREATE FUNCTION delete_personal_data(p_tenant uuid, p_token text)
  RETURNS TABLE (deleted_values integer, deleted_employees integer, deleted_transcripts integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE
  n_values integer := 0;
  n_employees integer := 0;
  n_transcripts integer := 0;
BEGIN
  IF p_tenant IS NULL OR app_tenant_id() IS NULL OR p_tenant <> app_tenant_id() THEN
    RAISE EXCEPTION 'delete_personal_data: tenant does not match the transaction tenant' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR p_token !~ '^tok_[A-Za-z0-9]{16,64}$' THEN
    RAISE EXCEPTION 'delete_personal_data: invalid token' USING ERRCODE = '22023';
  END IF;

  DELETE FROM transcript_segments s
    WHERE s.tenant_id = p_tenant AND s.call_id IN (
      SELECT r.call_id FROM reports r
      WHERE r.tenant_id = p_tenant AND (
        r.report_id IN (SELECT a.call_id FROM audit_log a WHERE a.tenant_id = p_tenant AND a.actor = p_token AND a.call_id IS NOT NULL)
        OR r.report_id IN (SELECT k.report_id FROM tickets k WHERE k.tenant_id = p_tenant AND k.payload ->> 'reporter_token' = p_token)));
  GET DIAGNOSTICS n_transcripts = ROW_COUNT;
  DELETE FROM personal_data_map m WHERE m.tenant_id = p_tenant AND m.token = p_token;
  GET DIAGNOSTICS n_values = ROW_COUNT;
  DELETE FROM employees e WHERE e.tenant_id = p_tenant AND e.employee_token = p_token;
  GET DIAGNOSTICS n_employees = ROW_COUNT;
  RETURN QUERY SELECT n_values, n_employees, n_transcripts;
END
$$;
REVOKE ALL ON FUNCTION delete_personal_data(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_personal_data(uuid, text) TO sentinel_app;
