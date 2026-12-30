-- 0010_idempotency_retention (OQ-37, owner decision 2026-12-29 option (i); decision 0022).
-- Retention for idempotency_keys, which had none (decision 0007 D):
-- * ticket_create keys go with their ticket: a key whose ticket row no longer exists (purge_expired deletes
--   tickets with their report) is deleted. The ticket row is stored before its first send (T-042), so a key
--   never exists before its ticket.
-- * every other scope (inbound_event, audit_append, export, usage_trigger) expires after the tenant's report
--   retention period (retention.reports_days, default 2555 days as in purge_expired and src/tenancy/config.ts),
--   counted from the key's created_at.
-- Same rules as purge_expired (0004): acts only on the transaction's tenant, filters every statement by it,
-- takes the period from the stored config and the time from the database clock, never touches audit_log.
CREATE FUNCTION purge_idempotency_keys(p_tenant uuid)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE
  report_days integer;
  n integer := 0;
  total integer := 0;
BEGIN
  IF p_tenant IS NULL OR app_tenant_id() IS NULL OR p_tenant <> app_tenant_id() THEN
    RAISE EXCEPTION 'purge_idempotency_keys: tenant does not match the transaction tenant' USING ERRCODE = '42501';
  END IF;
  SELECT GREATEST(1, COALESCE((t.config -> 'retention' ->> 'reports_days')::integer, 2555)) INTO report_days
    FROM tenants t WHERE t.tenant_id = p_tenant;
  IF report_days IS NULL THEN
    RAISE EXCEPTION 'purge_idempotency_keys: unknown tenant' USING ERRCODE = '42501';
  END IF;

  DELETE FROM idempotency_keys i
    WHERE i.tenant_id = p_tenant AND i.scope = 'ticket_create'
      AND NOT EXISTS (SELECT 1 FROM tickets k WHERE k.tenant_id = p_tenant AND k.idempotency_key = i.key);
  GET DIAGNOSTICS n = ROW_COUNT;
  total := total + n;

  DELETE FROM idempotency_keys i
    WHERE i.tenant_id = p_tenant AND i.scope <> 'ticket_create' AND i.created_at < now() - make_interval(days => report_days);
  GET DIAGNOSTICS n = ROW_COUNT;
  total := total + n;

  RETURN total;
END
$$;
REVOKE ALL ON FUNCTION purge_idempotency_keys(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_idempotency_keys(uuid) TO sentinel_app;
