# Sealed audit segment bucket (T-045, decision 0008, INT-36), created only when audit_seal_bucket_name is set.
# Versioning and Object Lock are what src/persistence/seal-s3.ts checks before it calls a segment immutable.

locals {
  seal_enabled = var.audit_seal_bucket_name != null
}

resource "aws_s3_bucket" "audit_seal" {
  count = local.seal_enabled ? 1 : 0

  bucket              = var.audit_seal_bucket_name
  object_lock_enabled = true

  lifecycle {
    # Locked objects cannot be removed before their retain-until date anyway; never let a plan destroy the bucket.
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "audit_seal" {
  count = local.seal_enabled ? 1 : 0

  bucket = aws_s3_bucket.audit_seal[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_object_lock_configuration" "audit_seal" {
  count = local.seal_enabled ? 1 : 0

  bucket = aws_s3_bucket.audit_seal[0].id
  rule {
    default_retention {
      mode = var.audit_seal_lock_mode
      days = var.audit_seal_lock_days
    }
  }

  depends_on = [aws_s3_bucket_versioning.audit_seal]
}

resource "aws_s3_bucket_public_access_block" "audit_seal" {
  count = local.seal_enabled ? 1 : 0

  bucket                  = aws_s3_bucket.audit_seal[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "audit_seal" {
  count = local.seal_enabled ? 1 : 0

  bucket = aws_s3_bucket.audit_seal[0].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "audit_seal" {
  count = local.seal_enabled ? 1 : 0

  bucket = aws_s3_bucket.audit_seal[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Least privilege for the service: exactly the calls seal-s3.ts makes. PutObject with lock headers needs
# s3:PutObjectRetention; HeadObject needs s3:GetObject, and s3:GetObjectRetention to return the lock headers.
# No delete, and no s3:BypassGovernanceRetention.
data "aws_iam_policy_document" "audit_seal_writer" {
  count = local.seal_enabled ? 1 : 0

  statement {
    sid       = "WriteAndReadBackSegments"
    actions   = ["s3:PutObject", "s3:PutObjectRetention", "s3:GetObject", "s3:GetObjectRetention"]
    resources = ["${aws_s3_bucket.audit_seal[0].arn}/*"]
  }

  statement {
    sid       = "CheckBucketLock"
    actions   = ["s3:GetBucketVersioning", "s3:GetBucketObjectLockConfiguration"]
    resources = [aws_s3_bucket.audit_seal[0].arn]
  }
}

resource "aws_iam_policy" "audit_seal_writer" {
  count = local.seal_enabled ? 1 : 0

  name        = "sentinelvoice-audit-seal-writer"
  description = "SentinelVoice service: upload and verify sealed audit segments; no delete (decision 0008)."
  policy      = data.aws_iam_policy_document.audit_seal_writer[0].json
}

output "audit_seal_bucket_arn" {
  description = "ARN of the sealed audit bucket, or null when not created."
  value       = local.seal_enabled ? aws_s3_bucket.audit_seal[0].arn : null
}
