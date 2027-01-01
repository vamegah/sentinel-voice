data "aws_caller_identity" "current" {}

locals {
  state_bucket = "${var.name_prefix}-tfstate-${data.aws_caller_identity.current.account_id}"
  state_key    = "hosting/terraform.tfstate"
  # Jobs without an environment have sub "<prefix>:ref:refs/heads/main"; jobs in an environment have
  # "<prefix>:environment:<name>" (GitHub OIDC reference, INT-50). The environments limit themselves to main.
  plan_subjects   = ["${var.github_sub_prefix}:ref:refs/heads/main"]
  deploy_subjects = ["${var.github_sub_prefix}:environment:production", "${var.github_sub_prefix}:environment:production-destroy"]
  # Lightsail writes for infra/hosting (same list as infra/hosting/iam-policy.json), plus opening and closing
  # SSH for the runner during a deploy.
  lightsail_writes = [
    "lightsail:ImportKeyPair",
    "lightsail:DeleteKeyPair",
    "lightsail:CreateInstances",
    "lightsail:DeleteInstance",
    "lightsail:EnableAddOn",
    "lightsail:DisableAddOn",
    "lightsail:AllocateStaticIp",
    "lightsail:AttachStaticIp",
    "lightsail:DetachStaticIp",
    "lightsail:ReleaseStaticIp",
    "lightsail:PutInstancePublicPorts",
    "lightsail:OpenInstancePublicPorts",
    "lightsail:CloseInstancePublicPorts",
    "lightsail:CreateDisk",
    "lightsail:AttachDisk",
    "lightsail:DetachDisk",
    "lightsail:DeleteDisk",
    "lightsail:DeleteInstanceSnapshot",
    "lightsail:DeleteAutoSnapshot",
    "lightsail:TagResource",
    "lightsail:UntagResource",
  ]
}

# ---- GitHub OIDC identity provider ----
# An account has at most one provider for token.actions.githubusercontent.com. When another stack already owns it
# (for example CrisisLine's bootstrap in the same account), pass its ARN in github_oidc_provider_arn: this module
# then only reads it, and never changes or deletes it. Otherwise the provider is created here.
# AWS validates GitHub's tokens against its own trusted CAs, so no thumbprint is set (provider docs, INT-50).
resource "aws_iam_openid_connect_provider" "github" {
  count          = var.github_oidc_provider_arn == null ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}
data "aws_iam_openid_connect_provider" "existing" {
  count = var.github_oidc_provider_arn == null ? 0 : 1
  arn   = var.github_oidc_provider_arn
  lifecycle {
    postcondition {
      condition     = contains(self.client_id_list, "sts.amazonaws.com")
      error_message = "The existing GitHub OIDC provider must list the audience sts.amazonaws.com."
    }
  }
}
locals {
  github_oidc_provider_arn = var.github_oidc_provider_arn == null ? aws_iam_openid_connect_provider.github[0].arn : data.aws_iam_openid_connect_provider.existing[0].arn
}

# ---- Terraform state for infra/hosting ----
resource "aws_s3_bucket" "state" {
  bucket = local.state_bucket
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

data "aws_iam_policy_document" "state_bucket" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.state.arn, "${aws_s3_bucket.state.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "state" {
  bucket = aws_s3_bucket.state.id
  policy = data.aws_iam_policy_document.state_bucket.json
}

# ---- Trust policies ----
data "aws_iam_policy_document" "trust_plan" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.github_oidc_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = local.plan_subjects
    }
  }
}

data "aws_iam_policy_document" "trust_deploy" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.github_oidc_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = local.deploy_subjects
    }
  }
}

# ---- Permissions ----
# GetInstanceAccessDetails is a "Get" call but returns a temporary SSH private key for the instance, so it is
# denied explicitly in both roles.
data "aws_iam_policy_document" "plan" {
  statement {
    sid       = "LightsailRead"
    actions   = ["lightsail:Get*"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = [var.aws_region]
    }
  }
  statement {
    sid       = "NoTemporarySshKeys"
    effect    = "Deny"
    actions   = ["lightsail:GetInstanceAccessDetails"]
    resources = ["*"]
  }
  # Unconditioned: with no state object yet, S3 answers GetObject with 404 only for callers allowed ListBucket
  # (otherwise 403, which Terraform treats as an error). The bucket holds only this state.
  statement {
    sid       = "StateList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.state.arn]
  }
  statement {
    sid       = "StateRead"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.state.arn}/${local.state_key}"]
  }
  statement {
    sid       = "StateLock"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.state.arn}/${local.state_key}.tflock"]
  }
}

data "aws_iam_policy_document" "deploy" {
  statement {
    sid       = "LightsailRead"
    actions   = ["lightsail:Get*"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = [var.aws_region]
    }
  }
  statement {
    sid       = "LightsailHostingWrites"
    actions   = local.lightsail_writes
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = [var.aws_region]
    }
  }
  statement {
    sid       = "NoTemporarySshKeys"
    effect    = "Deny"
    actions   = ["lightsail:GetInstanceAccessDetails"]
    resources = ["*"]
  }
  # Unconditioned: with no state object yet, S3 answers GetObject with 404 only for callers allowed ListBucket
  # (otherwise 403, which Terraform treats as an error). The bucket holds only this state.
  statement {
    sid       = "StateList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.state.arn]
  }
  statement {
    sid       = "StateReadWrite"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.state.arn}/${local.state_key}"]
  }
  statement {
    sid       = "StateLock"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.state.arn}/${local.state_key}.tflock"]
  }
}

resource "aws_iam_role" "plan" {
  name                 = "${var.name_prefix}-plan"
  description          = "GitHub Actions on main, no approval: terraform plan for infra/hosting (read only)"
  assume_role_policy   = data.aws_iam_policy_document.trust_plan.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy" "plan" {
  name   = "plan"
  role   = aws_iam_role.plan.id
  policy = data.aws_iam_policy_document.plan.json
}

resource "aws_iam_role" "deploy" {
  name                 = "${var.name_prefix}-deploy"
  description          = "GitHub Actions jobs in the approval-gated environments production and production-destroy"
  assume_role_policy   = data.aws_iam_policy_document.trust_deploy.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy" "deploy" {
  name   = "deploy"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy.json
}
