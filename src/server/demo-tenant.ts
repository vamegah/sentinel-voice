// Synthetic demo tenant for the M2 live calls (decision 0005; D-14 synthetic tenant and employees only).
// Built from environment variables so no Account SID, phone number or employee ID sits in the repository.
// Every credential is a secret: reference under "demo/", resolved by the environment secrets adapter.
import pg from "pg";
import { employeeIdHash } from "../adapters/identity/postgres.js";
import { ConfigError, type ConfigIssue } from "../errors/index.js";
import { runMigrations } from "../persistence/migrate.js";
import { parseTenantConfig, type TenantConfig } from "../tenancy/config.js";

export const DEMO_TENANT_ID = "5e1d0c4b-7a2f-4c9e-8b3d-1f6a2e9c0d47";
export const DEMO_TENANT_REF = "tok_DEMOTENANT0000000001";
export const DEMO_SECRET_PREFIX = "demo/";
export const DEMO_EMPLOYEE_TOKEN = "tok_DEMOEMPLOYEE00000001";
/** Synthetic display name, used only so the transcript redactor has a directory entry. */
export const DEMO_EMPLOYEE_NAME = "Alex Demo";
export const DEMO_CONSENT_TEXT =
  "You have reached the SentinelVoice safety reporting line, a demonstration service. " +
  "This call is transcribed for your report and the transcript is redacted. No audio is stored. " +
  "Press 1 or say yes to continue.";

type Environment = Readonly<Record<string, string | undefined>>;

function required(environment: Environment, name: string, issues: ConfigIssue[]): string {
  const value = environment[name]?.trim() ?? "";
  if (value === "") issues.push({ path: name, message: "is required" });
  return value;
}

export interface DemoTenant {
  readonly config: TenantConfig;
  readonly employeeIdHash: string;
}

/** OIDC client ID the demo tenant uses with the local fake issuer (scripts/dev/fake-idp.ts). */
export const DEMO_SSO_CLIENT_ID = "sentinel-demo";

/** Builds and validates the demo tenant. Throws ConfigError naming the missing or invalid variables, never values. */
export function buildDemoTenant(environment: Environment): DemoTenant {
  const issues: ConfigIssue[] = [];
  const accountSid = required(environment, "SENTINEL_DEMO_ACCOUNT_SID", issues);
  const phone = required(environment, "SENTINEL_DEMO_PHONE_NUMBER", issues);
  const onCall = required(environment, "SENTINEL_DEMO_ON_CALL_NUMBER", issues);
  const employeeId = required(environment, "SENTINEL_DEMO_EMPLOYEE_ID", issues);
  const model = required(environment, "SENTINEL_DEMO_LLM_MODEL", issues);
  const idKey = required(environment, "SENTINEL_SECRET_DEMO_EMPLOYEE_ID_KEY", issues);
  const ssoIssuer = (environment["SENTINEL_DEMO_SSO_ISSUER"] ?? "").trim();
  if (employeeId !== "" && !/^[0-9]{4}$/.test(employeeId)) issues.push({ path: "SENTINEL_DEMO_EMPLOYEE_ID", message: "must be 4 digits" });
  if (idKey !== "" && idKey.length < 16) issues.push({ path: "SENTINEL_SECRET_DEMO_EMPLOYEE_ID_KEY", message: "must be at least 16 characters" });
  if (issues.length > 0) throw new ConfigError(issues);
  let config: TenantConfig;
  try {
    config = parseTenantConfig({
      tenant_id: DEMO_TENANT_ID,
      tenant_ref: DEMO_TENANT_REF,
      twilio_account_sid: accountSid,
      region: "US",
    // OpenRouter documents no processing region (INT-37), so the residency guard needs this opt-in for the
    // demo tenant (decision 0009). The demo does not claim data residency.
    cross_region_opt_in: true,
      phone_numbers: [phone],
      on_call_numbers: [onCall],
      severity_matrix_version: "1.0.0",
      consent_text: DEMO_CONSENT_TEXT,
      retention: {},
      twilio_credentials: {
        auth_token_ref: "secret:demo/twilio-auth-token",
        api_key_ref: "secret:demo/twilio-api-key",
        api_secret_ref: "secret:demo/twilio-api-secret",
      },
      employee_id_key_ref: "secret:demo/employee-id-key",
      llm: { provider: "openrouter", model, api_key_ref: "secret:demo/llm" },
      ticketing: { kind: "webhook", endpoint_ref: "secret:demo/ticket-url", credentials_ref: "secret:demo/ticket-key" },
      // Same local receiver and signing key as tickets (scripts/dev/ticket-receiver.ts, path /notices).
      notifier: { kind: "webhook", endpoint_ref: "secret:demo/notice-url", credentials_ref: "secret:demo/ticket-key" },
      relay: { interrupt_sensitivity: "medium", turn_min_silence_ms: 600, ignore_backchannel: true, dtmf_detection: true },
      // Dashboard sign-in for demos (T-052, decision 0014): the local fake OIDC issuer from `npm run dev:idp`,
      // only when SENTINEL_DEMO_SSO_ISSUER is set. Its client secret is SENTINEL_SECRET_DEMO_SSO. SIMULATED identity provider.
      ...(ssoIssuer === "" ? {} : { sso: { kind: "oidc", issuer: ssoIssuer, client_id: DEMO_SSO_CLIENT_ID, client_secret_ref: "secret:demo/sso" } }),
    });
  } catch (error) {
    const paths = error instanceof Error && "paths" in error ? (error as { paths: readonly string[] }).paths : ["(tenant)"];
    throw new ConfigError(paths.map((path) => ({ path: `demo tenant ${path}`, message: "is invalid" })));
  }
  return { config, employeeIdHash: employeeIdHash(idKey, DEMO_TENANT_ID, employeeId) };
}

/** Applies migrations and writes the demo tenant, its synthetic employee and display name. Safe to repeat. */
export async function seedDemoTenant(ownerPool: pg.Pool, migrationsDirectory: string, tenant: DemoTenant): Promise<void> {
  await runMigrations(ownerPool, migrationsDirectory);
  const client = await ownerPool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id) DO UPDATE SET twilio_account_sid = EXCLUDED.twilio_account_sid, region = EXCLUDED.region, config = EXCLUDED.config`,
      [tenant.config.tenant_id, tenant.config.tenant_ref, tenant.config.twilio_account_sid, tenant.config.region, JSON.stringify(tenant.config)],
    );
    // Tenant tables force row-level security; set the tenant for this transaction like the service does.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.config.tenant_id]);
    await client.query(
      `INSERT INTO employees (tenant_id, employee_token, employee_id_hash, active) VALUES ($1, $2, $3, true)
       ON CONFLICT (tenant_id, employee_token) DO UPDATE SET employee_id_hash = EXCLUDED.employee_id_hash, active = true`,
      [tenant.config.tenant_id, DEMO_EMPLOYEE_TOKEN, tenant.employeeIdHash],
    );
    await client.query(
      `INSERT INTO personal_data_map (tenant_id, token, kind, value) VALUES ($1, $2, 'display_name', $3)
       ON CONFLICT (tenant_id, token, kind) DO UPDATE SET value = EXCLUDED.value`,
      [tenant.config.tenant_id, DEMO_EMPLOYEE_TOKEN, DEMO_EMPLOYEE_NAME],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
