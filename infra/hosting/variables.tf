variable "aws_region" {
  description = "Lightsail region. us-east-1 keeps the voice service near Twilio US1 (decision 0023 A)."
  type        = string
  default     = "us-east-1"
}

variable "availability_zone" {
  description = "Lightsail availability zone in aws_region; the instance and the data disk must be in the same zone."
  type        = string
  default     = "us-east-1a"
}

variable "name_prefix" {
  description = "Prefix for every Lightsail resource name."
  type        = string
  default     = "sentinelvoice"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.name_prefix))
    error_message = "name_prefix must be 3 to 31 lowercase letters, digits or hyphens."
  }
}

variable "bundle_id" {
  description = "Lightsail bundle. Check with `aws lightsail get-bundles` before the first apply (docs/deploy-aws.md); the 2 GB Linux bundle was $12 per month on 2026-12-29 (INT-49)."
  type        = string
  default     = "small_3_0"
}

variable "blueprint_id" {
  description = "Lightsail OS image. Check with `aws lightsail get-blueprints` before the first apply; bootstrap.sh expects Ubuntu (apt, docker.io, docker-compose-v2)."
  type        = string
  default     = "ubuntu_24_04"
}

variable "ssh_public_key" {
  description = "The owner's SSH public key (contents of the .pub file). Only the public key is imported; the private key never leaves the owner's machine."
  type        = string
  validation {
    condition     = can(regex("^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+/=]+( .*)?$", trimspace(var.ssh_public_key)))
    error_message = "ssh_public_key must be an OpenSSH public key line (ssh-ed25519, ssh-rsa or ecdsa-sha2-nistp256)."
  }
}

variable "ssh_allowed_cidr" {
  description = "The only IPv4 range allowed to reach SSH (port 22), normally the owner's address as x.x.x.x/32. Sensitive so plan output in the public repository's Actions logs does not show it."
  type        = string
  sensitive   = true
  validation {
    condition     = can(cidrhost(var.ssh_allowed_cidr, 0)) && !contains(["0.0.0.0/0"], var.ssh_allowed_cidr)
    error_message = "ssh_allowed_cidr must be an IPv4 CIDR and not 0.0.0.0/0."
  }
}

variable "git_commit" {
  description = "Full 40-character commit SHA of this repository that the first boot checks out (bootstrap.sh). It must be pushed to GitHub first. Changing it later replaces the instance; use deploy.sh for code updates instead."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-f]{40}$", var.git_commit))
    error_message = "git_commit must be a full 40-character lowercase commit SHA."
  }
}

variable "data_disk_gb" {
  description = "Size of the separate PostgreSQL data disk in GB ($0.10 per GB-month on 2026-12-29)."
  type        = number
  default     = 8
  validation {
    condition     = var.data_disk_gb >= 8 && var.data_disk_gb <= 64
    error_message = "data_disk_gb must be from 8 to 64."
  }
}

variable "snapshot_time_utc" {
  description = "Daily automatic snapshot time of the instance, HH:00 in UTC."
  type        = string
  default     = "08:00"
  validation {
    condition     = can(regex("^([01][0-9]|2[0-3]):00$", var.snapshot_time_utc))
    error_message = "snapshot_time_utc must be HH:00."
  }
}

variable "voice_host" {
  description = "Public name of the voice service (Twilio webhooks and the Conversation Relay WebSocket)."
  type        = string
  default     = "voice.aerobriefs.com"
}

variable "admin_host" {
  description = "Public name of the admin API and dashboard."
  type        = string
  default     = "admin.aerobriefs.com"
}

variable "route53_zone_id" {
  description = "Route 53 hosted zone ID of the domain, if its DNS is in Route 53; then Terraform creates the two A records. Leave null to add them at the DNS provider by hand (the output lists them)."
  type        = string
  default     = null
}
