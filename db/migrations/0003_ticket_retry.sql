-- 0003_ticket_retry (T-042): durable ticket delivery (design Error Handling "Ticket delivery":
-- Pending -> Sent -> Acked, or Sent -> Retrying -> Dead; stored before sending; exponential backoff with a cap).
-- The payload is kept so a retry sends exactly the same body with the same idempotency key.
ALTER TABLE tickets ADD COLUMN payload jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE tickets ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0);
-- When the retry worker may next claim the ticket. Set while retrying; NULL once acked or dead.
ALTER TABLE tickets ADD COLUMN next_attempt_at timestamptz;
CREATE INDEX tickets_due ON tickets (tenant_id, next_attempt_at) WHERE status = 'retrying';

-- The retry worker runs without an incoming request, so it cannot resolve a tenant from a verified
-- Account SID. This function lists the tenants (the same columns the Account SID resolver returns) so the
-- worker can work through each tenant's tickets under that tenant's context and row-level security.
CREATE FUNCTION list_tenants()
  RETURNS TABLE (tenant_id uuid, tenant_ref text, region text, config jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT t.tenant_id, t.tenant_ref, t.region, t.config FROM tenants t ORDER BY t.tenant_id $$;
REVOKE ALL ON FUNCTION list_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_tenants() TO sentinel_app;
