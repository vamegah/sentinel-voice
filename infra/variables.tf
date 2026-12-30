# Inputs. No default holds an account ID, SID, phone number, URL or secret; set them in a git-ignored *.tfvars
# file or TF_VAR_* environment variables.

variable "aws_region" {
  description = "AWS region for the US tenant region's resources (D-07: US only is expected to be configured)."
  type        = string
  default     = "us-east-1"
}

variable "audit_seal_bucket_name" {
  description = "Name of the S3 bucket for sealed audit segments (decision 0008); globally unique, chosen by the operator."
  type        = string
  default     = null
  nullable    = true

  validation {
    condition     = var.audit_seal_bucket_name == null || can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", var.audit_seal_bucket_name))
    error_message = "audit_seal_bucket_name must be a valid S3 bucket name (3 to 63 lowercase letters, digits, dots and hyphens)."
  }
}

variable "audit_seal_lock_mode" {
  description = "Default Object Lock mode. GOVERNANCE by default; COMPLIANCE cannot be shortened or removed by anyone (D-06)."
  type        = string
  default     = "GOVERNANCE"

  validation {
    condition     = contains(["GOVERNANCE", "COMPLIANCE"], var.audit_seal_lock_mode)
    error_message = "audit_seal_lock_mode must be GOVERNANCE or COMPLIANCE."
  }
}

variable "audit_seal_lock_days" {
  description = "Default Object Lock retention in days (decision 0008 default 1)."
  type        = number
  default     = 1

  validation {
    condition     = var.audit_seal_lock_days >= 1 && var.audit_seal_lock_days <= 3650 && floor(var.audit_seal_lock_days) == var.audit_seal_lock_days
    error_message = "audit_seal_lock_days must be a whole number from 1 to 3650."
  }
}

variable "secrets_name_prefix" {
  description = "Prefix of Secrets Manager names (SENTINEL_SECRETS_NAME_PREFIX, decision 0010)."
  type        = string
  default     = "sentinelvoice/"

  validation {
    condition     = can(regex("^[A-Za-z0-9/_+=.@-]{1,64}/$", var.secrets_name_prefix))
    error_message = "secrets_name_prefix must end with / and use Secrets Manager name characters only."
  }
}

variable "secret_paths" {
  description = "Secret paths to create as empty secrets, e.g. demo/twilio-auth-token. Values are set outside Terraform."
  type        = set(string)
  default     = []

  validation {
    condition     = alltrue([for path in var.secret_paths : can(regex("^[a-z0-9][a-z0-9/_-]{0,190}$", path))])
    error_message = "Each secret path uses lowercase letters, digits, /, _ and - only."
  }
}

variable "manage_twilio" {
  description = "Manage the demo number's voice webhook and the spend trigger. Off by default; the Twilio provider is a pilot."
  type        = bool
  default     = false
}

variable "twilio_number_sid" {
  description = "SID (PN...) of the number already bought in the Twilio Console. Terraform imports it and never buys one."
  type        = string
  default     = null
  nullable    = true

  validation {
    condition     = var.twilio_number_sid == null || can(regex("^PN[0-9a-f]{32}$", var.twilio_number_sid))
    error_message = "twilio_number_sid must be a phone number SID (PN followed by 32 hex characters)."
  }
}

variable "public_base_url" {
  description = "Public https base URL of the voice service (SENTINEL_PUBLIC_BASE_URL); the number's voice URL is <this>/twiml."
  type        = string
  default     = null
  nullable    = true

  validation {
    condition     = var.public_base_url == null || can(regex("^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$", var.public_base_url))
    error_message = "public_base_url must be an https origin (scheme and host, optional port) without a path."
  }
}

variable "spend_alert_url" {
  description = "https URL that receives the daily spend trigger callback (R-04). No route in the service handles it yet."
  type        = string
  default     = null
  nullable    = true

  validation {
    condition     = var.spend_alert_url == null || can(regex("^https://", var.spend_alert_url))
    error_message = "spend_alert_url must be an https URL."
  }
}

variable "daily_spend_limit_usd" {
  description = "Daily account spend in USD at which the trigger fires (Twilio usage category totalprice, by price)."
  type        = number
  default     = 5

  validation {
    condition     = var.daily_spend_limit_usd > 0 && var.daily_spend_limit_usd <= 1000
    error_message = "daily_spend_limit_usd must be above 0 and at most 1000."
  }
}
