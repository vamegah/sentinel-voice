# Lightsail hosting for the voice service (decision 0023 A, C, D, F, G).
locals {
  # Lightsail user data must be a single line (provider docs, aws_lightsail_instance). It fetches bootstrap.sh from
  # the public repository at the pinned commit, so the script that runs is the reviewed one at that commit.
  bootstrap_url = "https://raw.githubusercontent.com/vamegah/sentinel-voice/${var.git_commit}/deploy/aws/bootstrap.sh"
  user_data     = "curl -fsSL ${local.bootstrap_url} -o /root/sentinelvoice-bootstrap.sh && bash /root/sentinelvoice-bootstrap.sh ${var.git_commit}"
}

resource "aws_lightsail_key_pair" "owner" {
  name       = "${var.name_prefix}-owner"
  public_key = trimspace(var.ssh_public_key)
}

resource "aws_lightsail_instance" "voice" {
  name              = "${var.name_prefix}-voice"
  availability_zone = var.availability_zone
  blueprint_id      = var.blueprint_id
  bundle_id         = var.bundle_id
  key_pair_name     = aws_lightsail_key_pair.owner.name
  ip_address_type   = "ipv4"
  user_data         = local.user_data

  add_on {
    type          = "AutoSnapshot"
    snapshot_time = var.snapshot_time_utc
    status        = "Enabled"
  }

  # user_data runs on first boot only; a new git_commit must not replace the instance. Code updates go through the
  # deploy job (deploy/aws/deploy.sh), decision 0024.
  lifecycle {
    ignore_changes = [user_data]
  }
}

resource "aws_lightsail_static_ip" "voice" {
  name = "${var.name_prefix}-ip"
}

resource "aws_lightsail_static_ip_attachment" "voice" {
  static_ip_name = aws_lightsail_static_ip.voice.name
  instance_name  = aws_lightsail_instance.voice.name
}

# Firewall: AWS closes every port not listed here. 80 and 443 for Caddy (Let's Encrypt and https), 22 for the
# owner only. PostgreSQL, the admin port and the ticket receiver are never published (deploy/aws/compose.yml).
resource "aws_lightsail_instance_public_ports" "voice" {
  instance_name = aws_lightsail_instance.voice.name

  port_info {
    protocol  = "tcp"
    from_port = 80
    to_port   = 80
    cidrs     = ["0.0.0.0/0"]
  }

  port_info {
    protocol  = "tcp"
    from_port = 443
    to_port   = 443
    cidrs     = ["0.0.0.0/0"]
  }

  port_info {
    protocol  = "tcp"
    from_port = 22
    to_port   = 22
    cidrs     = [var.ssh_allowed_cidr]
  }
}

# PostgreSQL data lives on its own disk, so replacing the instance keeps the data. `terraform destroy` deletes it.
resource "aws_lightsail_disk" "data" {
  name              = "${var.name_prefix}-data"
  availability_zone = var.availability_zone
  size_in_gb        = var.data_disk_gb
}

resource "aws_lightsail_disk_attachment" "data" {
  disk_name     = aws_lightsail_disk.data.name
  instance_name = aws_lightsail_instance.voice.name
  disk_path     = "/dev/xvdf"
}

# DNS only when the domain is in Route 53; otherwise the output lists the records to add by hand.
resource "aws_route53_record" "hosts" {
  for_each = var.route53_zone_id == null ? toset([]) : toset([var.voice_host, var.admin_host])
  zone_id  = var.route53_zone_id
  name     = each.value
  type     = "A"
  ttl      = 300
  records  = [aws_lightsail_static_ip.voice.ip_address]
}
