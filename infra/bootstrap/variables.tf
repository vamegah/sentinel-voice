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
