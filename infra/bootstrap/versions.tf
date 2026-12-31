# One-time AWS setup for the gated GitHub deploy (decision 0024). Run once, by the owner's admin login, from a
# developer machine (docs/deploy-aws.md section 1). Creates the GitHub OIDC identity provider, the S3 bucket for the
# hosting module's Terraform state, and two IAM roles GitHub Actions can assume: sentinelvoice-plan (read only, no
# approval needed) and sentinelvoice-deploy (writes, only for jobs in the approval-gated GitHub environments).
#
# State: the default local backend in this folder (git-ignored). This module holds no secrets.
terraform {
  required_version = "= 1.17.3"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 6.75.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
  default_tags {
    tags = {
      project    = "sentinelvoice"
      managed_by = "terraform"
      component  = "bootstrap"
    }
  }
}
