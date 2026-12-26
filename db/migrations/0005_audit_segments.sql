-- 0005_audit_segments (T-045): sealed audit segments exported to S3 with Object Lock (requirements 4.4 and
-- 6 Audit & Compliance; design Audit; D-06; decision 0008).
-- One row per segment of a tenant's audit chain: the sequence range, the chain hash of its last record, the
-- SHA-256 of the exported file and where it was written. status 'uploaded' means the object was written;
-- 'lock_verified' means the bucket's versioning and Object Lock configuration and the object's own lock mode,
-- retain-until date and checksum were read back and matched. Only 'lock_verified' segments may be called
-- immutable (D-06). The service role may insert and update rows, never delete them.
CREATE TABLE audit_segments (
  tenant_id      uuid NOT NULL REFERENCES tenants (tenant_id),
  segment_no     integer NOT NULL CHECK (segment_no >= 1),
  first_seq      bigint NOT NULL CHECK (first_seq >= 1),
  last_seq       bigint NOT NULL,
  last_hash      text NOT NULL CHECK (last_hash ~ '^[0-9a-f]{64}$'),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  bucket_region  text NOT NULL CHECK (bucket_region IN ('US', 'EU', 'APAC')),
  object_key     text NOT NULL CHECK (length(object_key) BETWEEN 1 AND 512),
  version_id     text CHECK (version_id IS NULL OR length(version_id) BETWEEN 1 AND 1024),
  status         text NOT NULL CHECK (status IN ('uploaded', 'lock_verified')),
  lock_mode      text CHECK (lock_mode IN ('GOVERNANCE', 'COMPLIANCE')),
  retain_until   timestamptz,
  created_at     timestamptz NOT NULL,
  verified_at    timestamptz,
  PRIMARY KEY (tenant_id, segment_no),
  UNIQUE (tenant_id, first_seq),
  CHECK (last_seq >= first_seq),
  CHECK (status <> 'lock_verified' OR (lock_mode IS NOT NULL AND retain_until IS NOT NULL AND verified_at IS NOT NULL))
);
ALTER TABLE audit_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_segments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_segments USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE ON audit_segments TO sentinel_app;
