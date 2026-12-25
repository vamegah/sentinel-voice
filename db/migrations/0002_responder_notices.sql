-- 0002_responder_notices (T-041): the responder notices the dashboard shows (requirements 3 "Priya"; D-01).
-- A notice is written before the responder dial starts and holds IDs, codes and the delivery status only;
-- the report fields and redacted transcript stay in their own tables. One notice per report and reason,
-- so a retried escalation or dial result cannot create a second one. Same RLS rules as 0001.
CREATE TABLE responder_notices (
  tenant_id       uuid NOT NULL REFERENCES tenants (tenant_id),
  notice_id       uuid NOT NULL,
  report_id       uuid NOT NULL,
  correlation_id  uuid NOT NULL,
  reason_code     text NOT NULL CHECK (reason_code IN ('critical_incident', 'handoff_failed', 'ticket_failed')),
  severity_level  text NOT NULL CHECK (severity_level IN ('S1', 'S2', 'S3', 'S4')),
  -- recorded: stored for the dashboard; delivered or failed: the tenant webhook outcome; not_configured: no webhook.
  delivery_status text NOT NULL CHECK (delivery_status IN ('recorded', 'delivered', 'failed', 'not_configured')),
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, notice_id),
  UNIQUE (tenant_id, report_id, reason_code),
  FOREIGN KEY (tenant_id, report_id) REFERENCES reports (tenant_id, report_id)
);
ALTER TABLE responder_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE responder_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON responder_notices USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE ON responder_notices TO sentinel_app;
