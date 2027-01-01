variable "aws_region" {
  description = "Region of the state bucket and of the Lightsail resources the roles may manage."
  type        = string
  default     = "us-east-1"
}

variable "github_sub_prefix" {
  description = "Prefix of GitHub's OIDC sub claim for this repository. The repository uses GitHub's immutable subject format (owner and repository IDs), read from GET /repos/vamegah/sentinel-voice/actions/oidc/customization/sub on 2026-12-29 (INT-50). The IDs are public, not secrets."
  type        = string
  default     = "repo:vamegah@102638632/sentinel-voice@1509545106"
  validation {
    condition     = can(regex("^repo:[A-Za-z0-9-]+@[0-9]+/[A-Za-z0-9._-]+@[0-9]+$", var.github_sub_prefix))
    error_message = "github_sub_prefix must be repo:OWNER@OWNER-ID/REPO@REPO-ID."
  }
}

variable "name_prefix" {
  description = "Prefix of the Lightsail resources in infra/hosting (used in the state key and role names)."
  type        = string
  default     = "sentinelvoice"
}
variable "github_oidc_provider_arn" {
  description = "ARN of an existing token.actions.githubusercontent.com OIDC provider in this account (for example the one CrisisLine's bootstrap created). When set, it is used as is and never changed or deleted here; when null, this module creates the provider."
  type        = string
  default     = null
  validation {
    condition     = var.github_oidc_provider_arn == null || can(regex("^arn:aws:iam::[0-9]{12}:oidc-provider/token\\.actions\\.githubusercontent\\.com$", var.github_oidc_provider_arn))
    error_message = "github_oidc_provider_arn must be arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com."
  }
}