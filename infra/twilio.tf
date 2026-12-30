# Twilio resources (T-055, decision 0020, INT-23), off unless manage_twilio = true. PLANNED for apply: the
# provider is a pilot that is not maintained, and nothing here has been applied.
#
# The demo number is bought in the Twilio Console (R-01) and only imported here. Creating an IncomingPhoneNumber
# through the API buys a number, so this configuration never sets phone_number or area_code, and prevent_destroy
# stops a plan from releasing the number.

locals {
  twilio_number = var.manage_twilio && var.twilio_number_sid != null ? toset([var.twilio_number_sid]) : toset([])
  spend_trigger = var.manage_twilio && var.spend_alert_url != null
}

# The provider's import ID format for this resource is UNVERIFIED (INT-23); check it before the first import.
import {
  for_each = local.twilio_number
  to       = twilio_api_accounts_incoming_phone_numbers.demo[each.value]
  id       = each.value
}

resource "twilio_api_accounts_incoming_phone_numbers" "demo" {
  for_each = local.twilio_number

  voice_url    = "${var.public_base_url}/twiml"
  voice_method = "POST"

  lifecycle {
    prevent_destroy = true

    precondition {
      condition     = var.public_base_url != null
      error_message = "Set public_base_url when manage_twilio is true."
    }
  }
}

# Daily spend alarm (R-04): fires once a day when the account's total price passes the limit. Values from
# https://www.twilio.com/docs/usage/api/usage-trigger (usage_category totalprice, trigger_by price, recurring daily).
resource "twilio_api_accounts_usage_triggers" "daily_spend" {
  count = local.spend_trigger ? 1 : 0

  friendly_name   = "sentinelvoice-daily-spend"
  usage_category  = "totalprice"
  trigger_by      = "price"
  recurring       = "daily"
  trigger_value   = tostring(var.daily_spend_limit_usd)
  callback_url    = var.spend_alert_url
  callback_method = "POST"
}
