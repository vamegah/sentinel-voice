# SentinelVoice hosting on AWS Lightsail (decision 0023). A root module separate from infra/ so that
# `terraform destroy` here removes the hosting only (instance, static IP, data disk, key pair, firewall, DNS records)
# and nothing in infra/ (audit bucket, secrets).
#
# State: S3 (decision 0024), in the bucket created by infra/bootstrap, with S3 lock files. The bucket name is passed
# at init: `terraform init -backend-config=bucket=<TF_STATE_BUCKET>`. No secret is written to state: the key pair
# imports the owner's public key, and the service's settings reach the instance only through the deploy job.
terraform {
  required_version = "= 1.17.3"
  backend "s3" {
    key          = "hosting/terraform.tfstate"
    region       = "us-east-1"
    use_lockfile = true
    encrypt      = true
  }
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
