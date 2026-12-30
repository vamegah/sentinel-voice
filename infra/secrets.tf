# Secrets Manager secrets for vault references (T-047, decision 0010). Terraform creates the empty secrets only:
# a secret version here would put the value into the Terraform state file. The operator sets each value outside
# Terraform (Console or `aws secretsmanager put-secret-value`).

resource "aws_secretsmanager_secret" "tenant" {
  for_each = var.secret_paths

  name        = "${var.secrets_name_prefix}${each.value}"
  description = "SentinelVoice secret reference secret:${each.value}; value set outside Terraform."
}

# Least privilege for the service: read the current value of secrets under the prefix only.
data "aws_iam_policy_document" "secrets_reader" {
  statement {
    sid       = "ReadTenantSecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["arn:aws:secretsmanager:${var.aws_region}:*:secret:${var.secrets_name_prefix}*"]
  }
}

resource "aws_iam_policy" "secrets_reader" {
  count = length(var.secret_paths) > 0 ? 1 : 0

  name        = "sentinelvoice-secrets-reader"
  description = "SentinelVoice service: read secret values under ${var.secrets_name_prefix} (decision 0010)."
  policy      = data.aws_iam_policy_document.secrets_reader.json
}
