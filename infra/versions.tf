# SentinelVoice infrastructure (T-055, decision 0020). Validated offline only: `terraform fmt -check`,
# `terraform init -backend=false` and `terraform validate`, in CI and with the pinned Docker image
# (infra/README.md). Nothing here has been applied; no plan or apply runs without the owner's approval.
#
# State: the default local backend. State files (*.tfstate) and variable files (*.tfvars) are git-ignored and must
# never be committed; a remote backend is a separate decision.
terraform {
  required_version = "= 1.17.3"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 6.75.0"
    }
    # Official Twilio provider, but its README says "PILOT and NOT under active development and maintenance";
    # last release 0.18.46 on 2024-06-07 (INT-23). Validated only; apply is PLANNED.
    twilio = {
      source  = "twilio/twilio"
      version = "= 0.18.46"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      project    = "sentinelvoice"
      managed_by = "terraform"
    }
  }
}

# Credentials come only from the environment (TWILIO_ACCOUNT_SID with TWILIO_API_KEY and TWILIO_API_SECRET);
# none are set in these files.
provider "twilio" {}
