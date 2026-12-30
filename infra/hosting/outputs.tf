output "static_ip" {
  description = "Public IPv4 address of the instance."
  value       = aws_lightsail_static_ip.voice.ip_address
}

output "ssh" {
  description = "SSH command (Ubuntu blueprint user). Use the private key that matches ssh_public_key."
  value       = "ssh ubuntu@${aws_lightsail_static_ip.voice.ip_address}"
}

output "dns_records" {
  description = "A records the two names need. Created here only when route53_zone_id is set."
  value = {
    for host in [var.voice_host, var.admin_host] : host => {
      type    = "A"
      value   = aws_lightsail_static_ip.voice.ip_address
      managed = var.route53_zone_id != null
    }
  }
}
