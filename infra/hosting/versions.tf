# SentinelVoice hosting on AWS Lightsail (decision 0023). A root module separate from infra/ so that
# `terraform destroy` here removes the hosting only (instance, static IP, data disk, key pair, firewall, DNS records)
# and nothing in infra/ (audit bucket, secrets).
#
# State: the default local backend in this folder. State files and variable files are git-ignored. No secret is
# written to state: the key pair imports the owner's public key, and the service's settings are copied to the
# instance by hand (docs/deploy-aws.md), never passed through Terraform.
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
      component  = "hosting"
    }
  }
}
