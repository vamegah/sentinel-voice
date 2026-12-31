// Tenant configuration model (T-012; requirements 4.5, 6; design Data Models; decisions D-02 to D-09, D-14).
// Secrets are never stored as values: every credential field is a "secret:" reference resolved by
// SecretsPort at use time (requirements 6 Security, steering rule 00).
import { z } from "zod";
import { ValidationError } from "../errors/index.js";

export const regions = ["US", "EU", "APAC"] as const;
export type Region = (typeof regions)[number];

/** Twilio home Region per tenant region (D-07; INT-18: Conversation Relay and TAC support outside US1 is UNVERIFIED). */
export const twilioRegionFor: Readonly<Record<Region, "us1" | "ie1" | "au1">> = { US: "us1", EU: "ie1", APAC: "au1" };

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a lower-case UUID");
const token = z.string().regex(/^tok_[A-Za-z0-9]{16,64}$/, "must be a tok_ token");
const e164 = z.string().regex(/^\+[1-9][0-9]{6,14}$/, "must be an E.164 phone number");
/**
 * Numbers the responder handoff dials (T-040). Limited to the North American Numbering Plan in E.164 form (+1, then
 * a 3-digit area code and a 7-digit number, neither starting with 0 or 1), so a Tenant Admin cannot point the dial at
 * an expensive international route (review finding F-07; Twilio Anti-Fraud Developer's Guide: validate entered
 * numbers by country code, INT-51). +1 also covers some Caribbean countries; the account's Voice geographic
 * permissions are what limit dialing to the US.
 */
const onCallNumber = z.string().regex(/^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/, "must be a +1 North American number in E.164 form");
const secretRef = z.string().regex(/^secret:[A-Za-z0-9/_.-]{1,200}$/, "must be a secret: reference, never a raw credential");
const accountSid = z.string().regex(/^AC[0-9a-f]{32}$/, "must be a Twilio Account SID");
const semver = z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/, "must be a version like 1.0.0");
/** https, or http for 127.0.0.1 and localhost only (local tests); no credentials, query or fragment. */
export function isSsoUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    return (url.protocol === "https:" || (url.protocol === "http:" && local)) && url.username === "" && url.password === "" && url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

export const tenantConfigSchema = z
  .object({
    tenant_id: uuid,
    tenant_ref: token,
    twilio_account_sid: accountSid,
    region: z.enum(regions),
    /** Explicit tenant opt-in for any cross-region data flow (requirements 6 Data Residency, D-07). */
    cross_region_opt_in: z.boolean().default(false),
    phone_numbers: z.array(e164).min(1),
    on_call_numbers: z.array(onCallNumber).min(1),
    severity_matrix_version: semver,
    consent_text: z.string().min(1).max(600),
    retention: z
      .object({
        reports_days: z.number().int().min(1).max(3650).default(2555),
        transcripts_days: z.number().int().min(0).max(3650).default(90),
        /** Raw audio is never stored by the application (D-04); only 0 is accepted. */
        audio_days: z.literal(0).default(0),
      })
      .strict(),
    /**
     * Twilio credentials of the tenant's (sub)account, by reference (T-031). The TAC SDK requires an auth
     * token (webhook and WebSocket signature validation) and an API key and secret for every tenant
     * (TACConfigSchema in twilio-agent-connect 2.8.0; INT-03, INT-09).
     */
    twilio_credentials: z
      .object({
        auth_token_ref: secretRef,
        api_key_ref: secretRef,
        api_secret_ref: secretRef,
      })
      .strict(),
    /**
     * Responder notification webhook (T-041; contracts/schemas/responder-notice.schema.json). Optional: without
     * it, notices are only stored for the dashboard.
     */
    notifier: z
      .object({
        kind: z.literal("webhook"),
        endpoint_ref: secretRef,
        credentials_ref: secretRef,
      })
      .strict()
      .optional(),
    /** Key for the HMAC of employee IDs in the employees table (D-03, D-05; migration 0001). */
    employee_id_key_ref: secretRef,
    llm: z
      .object({
        /** openrouter: the OpenRouter Responses API, same adapter as openai (decision 0005, INT-32). */
        provider: z.enum(["openai", "openrouter", "anthropic", "gemini"]),
        /** Provider-prefixed names such as openai/gpt-4o-mini are allowed for OpenRouter (INT-32). */
        model: z.string().regex(/^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)?$/, "must be a model name").max(100),
        api_key_ref: secretRef,
        /**
         * OpenAI only (T-046, decision 0009, INT-37): send requests to the regional domain of the tenant's
         * region. Needs an API key from an OpenAI project created in that region. Default: global endpoint.
         */
        regional_endpoint: z.boolean().default(false),
      })
      .strict()
      .superRefine((llm, context) => {
        if (llm.regional_endpoint && llm.provider !== "openai") context.addIssue({ code: "custom", path: ["regional_endpoint"], message: "is only available for openai" });
      }),
    /**
     * System of record (D-09). endpoint_ref: the webhook URL, or the instance base URL for ServiceNow and JSM.
     * credentials_ref: the webhook signing key, or "user:password" (ServiceNow basic auth) or
     * "email:api_token" (JSM basic auth). options: non-secret settings (T-043); JSM needs both IDs.
     */
    ticketing: z
      .object({
        kind: z.enum(["webhook", "servicenow", "jsm"]),
        endpoint_ref: secretRef,
        credentials_ref: secretRef,
        options: z
          .object({
            /** ServiceNow table for the record. Default incident. */
            table: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/, "must be a table name").optional(),
            service_desk_id: z.string().regex(/^[0-9]{1,18}$/, "must be a numeric ID").optional(),
            request_type_id: z.string().regex(/^[0-9]{1,18}$/, "must be a numeric ID").optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .superRefine((ticketing, context) => {
        if (ticketing.kind === "jsm") {
          for (const field of ["service_desk_id", "request_type_id"] as const) {
            if (ticketing.options?.[field] === undefined) context.addIssue({ code: "custom", path: ["options", field], message: "is required for jsm" });
          }
        }
      }),
    /**
     * Tenant blocklist of caller numbers (D-03, T-037), stored as hashes so the config holds no phone numbers.
     * Each entry is callerHash(tenant_id, number) from src/abuse/admission.ts.
     */
    blocked_caller_hashes: z
      .array(z.string().regex(/^[0-9a-f]{64}$/, "must be a SHA-256 caller hash"))
      .max(10_000)
      .default([]),
    /**
     * Dashboard sign-in (T-051, decision 0013). Without it, nobody can sign in to this tenant's dashboard.
     * OIDC: the IdP's issuer URL, our client ID and a secret: reference to the client secret.
     * SAML: the IdP's entity ID, its SSO URL and its public signing certificate (PEM certificate or public key).
     * URLs must be https; http is accepted only for 127.0.0.1 and localhost, for local tests.
     */
    sso: z
      .discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("oidc"),
            issuer: z.string().max(500).refine(isSsoUrl, "must be an https URL (http only for localhost)"),
            client_id: z.string().regex(/^[A-Za-z0-9._:@/-]{1,200}$/, "must be a client ID"),
            client_secret_ref: secretRef,
          })
          .strict(),
        z
          .object({
            kind: z.literal("saml"),
            idp_entity_id: z.string().min(1).max(500).regex(/^\S+$/, "must not contain spaces"),
            idp_sso_url: z.string().max(500).refine(isSsoUrl, "must be an https URL (http only for localhost)"),
            idp_cert: z
              .string()
              .max(8000)
              .regex(/^-----BEGIN (CERTIFICATE|PUBLIC KEY)-----[\s\S]+-----END (CERTIFICATE|PUBLIC KEY)-----\s*$/, "must be a PEM certificate or public key"),
          })
          .strict(),
      ])
      .optional(),
    relay: z
      .object({
        // Per-tenant tuning (requirements 4.1). No defaults: values are tuned per tenant, not assumed.
        interrupt_sensitivity: z.enum(["high", "medium", "low"]),
        /** INT-06: allowed values 100 to 2000 ms. */
        turn_min_silence_ms: z.number().int().min(100).max(2000),
        ignore_backchannel: z.boolean(),
        /** DTMF fallback is required (requirements 4.1, 4.2). */
        dtmf_detection: z.literal(true),
      })
      .strict(),
  })
  .strict();

export type TenantConfig = z.output<typeof tenantConfigSchema>;

/** Validates raw tenant configuration. Throws ValidationError with the failing field paths only. */
export function parseTenantConfig(raw: unknown): TenantConfig {
  const result = tenantConfigSchema.safeParse(raw);
  if (!result.success) {
    const paths = [...new Set(result.error.issues.map((issue) => issue.path.map(String).join(".") || "(root)"))];
    throw new ValidationError("tenant config", paths);
  }
  return result.data;
}
