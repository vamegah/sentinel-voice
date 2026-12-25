// Synthetic tenant configs for tests. Account SIDs are built at runtime from placeholder digits so no
// literal Twilio identifier sits in the repository (rule 50). Phone numbers use the 555-01xx fictional range.

export const demoSidA = `AC${"0".repeat(31)}1`;
export const demoSidB = `AC${"0".repeat(31)}2`;

export function demoTenantConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant_id: "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10",
    tenant_ref: "tok_TENANTA000000000001",
    twilio_account_sid: demoSidA,
    region: "US",
    phone_numbers: ["+15005550100"],
    on_call_numbers: ["+15005550101"],
    severity_matrix_version: "1.0.0",
    consent_text: "This call is recorded as a safety report. Press 1 or say yes to continue.",
    retention: {},
    twilio_credentials: { auth_token_ref: "secret:tenants/a/twilio-auth-token", api_key_ref: "secret:tenants/a/twilio-api-key", api_secret_ref: "secret:tenants/a/twilio-api-secret" },
    employee_id_key_ref: "secret:tenants/a/employee-id-key",
    llm: { provider: "openai", model: "demo-model", api_key_ref: "secret:tenants/a/llm" },
    ticketing: { kind: "webhook", endpoint_ref: "secret:tenants/a/ticket-url", credentials_ref: "secret:tenants/a/ticket-key" },
    relay: { interrupt_sensitivity: "low", turn_min_silence_ms: 700, ignore_backchannel: true, dtmf_detection: true },
    ...overrides,
  };
}

export function demoTenantConfigB(): Record<string, unknown> {
  return demoTenantConfig({
    tenant_id: "7a2d3b0f-1c8e-4d4f-8b62-3e9f5a7b8c21",
    tenant_ref: "tok_TENANTB000000000002",
    twilio_account_sid: demoSidB,
    region: "EU",
    phone_numbers: ["+15005550102"],
    on_call_numbers: ["+15005550103"],
    twilio_credentials: { auth_token_ref: "secret:tenants/b/twilio-auth-token", api_key_ref: "secret:tenants/b/twilio-api-key", api_secret_ref: "secret:tenants/b/twilio-api-secret" },
    employee_id_key_ref: "secret:tenants/b/employee-id-key",
    llm: { provider: "openai", model: "demo-model", api_key_ref: "secret:tenants/b/llm" },
    ticketing: { kind: "webhook", endpoint_ref: "secret:tenants/b/ticket-url", credentials_ref: "secret:tenants/b/ticket-key" },
  });
}
