// T-012: tenant context, tenant config model and resolver port.
import { describe, expect, expectTypeOf, it } from "vitest";
import { configUpdateSchema } from "../../src/admin/views.js";
import { InMemoryTenantResolver } from "../../src/adapters/fakes/tenants.js";
import { TenantUnresolvedError, ValidationError } from "../../src/errors/index.js";
import { parseTenantConfig, twilioRegionFor } from "../../src/tenancy/config.js";
import { defineRepository, issueTenantContext, type TenantContext } from "../../src/tenancy/context.js";
import { demoSidA, demoSidB, demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";

const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";

function failingPaths(raw: unknown): string[] {
  try {
    parseTenantConfig(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return [...(error as ValidationError).paths];
  }
  throw new Error("expected parseTenantConfig to throw");
}

describe("tenant config", () => {
  it("accepts a valid config and applies retention defaults (D-05)", () => {
    const config = parseTenantConfig(demoTenantConfig());
    expect(config.retention).toEqual({ reports_days: 2555, transcripts_days: 90, audio_days: 0 });
    expect(config.cross_region_opt_in).toBe(false);
  });

  it.each([
    ["llm.api_key_ref", { llm: { provider: "openai", model: "m", api_key_ref: "sk-not-a-reference" } }],
    ["twilio_credentials.auth_token_ref", { twilio_credentials: { auth_token_ref: "raw-token-value", api_key_ref: "secret:k", api_secret_ref: "secret:s" } }],
    ["twilio_credentials", { twilio_credentials: undefined }],
    ["ticketing.credentials_ref", { ticketing: { kind: "webhook", endpoint_ref: "secret:x", credentials_ref: "plain-password" } }],
    ["retention.audio_days", { retention: { audio_days: 30 } }],
    ["relay.turn_min_silence_ms", { relay: { interrupt_sensitivity: "low", turn_min_silence_ms: 50, ignore_backchannel: true, dtmf_detection: true } }],
    ["relay.dtmf_detection", { relay: { interrupt_sensitivity: "low", turn_min_silence_ms: 700, ignore_backchannel: true, dtmf_detection: false } }],
    ["region", { region: "MARS" }],
    ["on_call_numbers", { on_call_numbers: [] }],
    // F-07: the handoff dials these numbers, so only +1 North American numbers are accepted (toll fraud).
    ["on_call_numbers.0", { on_call_numbers: ["+447700900123"] }],
    ["on_call_numbers.1", { on_call_numbers: ["+15005550101", "+37120000000"] }],
    ["on_call_numbers.0", { on_call_numbers: ["+11005550101"] }],
    ["on_call_numbers.0", { on_call_numbers: ["+15001550101"] }],
    ["on_call_numbers.0", { on_call_numbers: ["15005550101"] }],
    ["on_call_numbers.0", { on_call_numbers: ["+1500555010"] }],
    ["phone_numbers.0", { phone_numbers: ["555-0100"] }],
    ["twilio_account_sid", { twilio_account_sid: "not-a-sid" }],
  ])("rejects an invalid %s", (path, override) => {
    expect(failingPaths(demoTenantConfig(override))).toEqual([path]);
  });

  it("accepts +1 North American on-call numbers, and still accepts any E.164 tenant phone number", () => {
    const config = parseTenantConfig(demoTenantConfig({ on_call_numbers: ["+15005550101", "+12025550123"], phone_numbers: ["+447700900123"] }));
    expect(config.on_call_numbers).toEqual(["+15005550101", "+12025550123"]);
    expect(config.phone_numbers).toEqual(["+447700900123"]);
  });

  it("refuses an international on-call number in a Tenant Admin's settings update (F-07)", () => {
    expect(configUpdateSchema.safeParse({ on_call_numbers: ["+37120000000"] }).success).toBe(false);
    expect(configUpdateSchema.safeParse({ on_call_numbers: ["+15005550101"] }).success).toBe(true);
  });

  it("rejects unknown fields, including a raw secret value", () => {
    expect(failingPaths(demoTenantConfig({ llm_api_key: "raw" }))).toEqual(["(root)"]);
  });

  it("does not put configured values into the error", () => {
    try {
      parseTenantConfig(demoTenantConfig({ llm: { provider: "openai", model: "m", api_key_ref: "sk-demo-secret-value" } }));
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("sk-demo-secret-value");
    }
  });

  it("maps tenant regions to Twilio home Regions (D-07)", () => {
    expect(twilioRegionFor).toEqual({ US: "us1", EU: "ie1", APAC: "au1" });
  });
});

describe("tenant context", () => {
  it("is issued only with valid identifiers and is frozen", () => {
    const context = issueTenantContext({
      tenantId: "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10",
      tenantRef: "tok_TENANTA000000000001",
      region: "US",
      correlationId,
    });
    expect(Object.isFrozen(context)).toBe(true);
    expect(() => issueTenantContext({ tenantId: "1", tenantRef: "tok_TENANTA000000000001", region: "US", correlationId })).toThrow(RangeError);
    expect(() => issueTenantContext({ tenantId: context.tenantId, tenantRef: "acme", region: "US", correlationId })).toThrow(RangeError);
  });

  it("cannot be satisfied by a plain object (type-level)", () => {
    const plain = { tenantId: "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10", tenantRef: "tok_TENANTA000000000001", region: "US" as const, correlationId };
    expectTypeOf(plain).not.toMatchTypeOf<TenantContext>();
  });
});

describe("defineRepository", () => {
  it("accepts methods that take a TenantContext first", () => {
    const repository = defineRepository({
      findReport: (context: TenantContext, reportId: string) => Promise.resolve({ tenant: context.tenantId, reportId }),
      countReports: (context: TenantContext) => Promise.resolve(context.tenantId.length),
    });
    expect(Object.keys(repository)).toEqual(["findReport", "countReports"]);
  });

  it("rejects a method without a TenantContext at compile time", () => {
    // The ts-expect-error lines below are checked by `npm run typecheck`: if a context-less method ever
    // compiled, the directive itself would become an error and fail the release check.
    defineRepository({
      // @ts-expect-error a repository method must take TenantContext as its first parameter
      findReport: (reportId: string) => Promise.resolve(reportId),
    });
    defineRepository({
      // @ts-expect-error a tenant ID string is not a TenantContext
      findReport: (tenantId: string, reportId: string) => Promise.resolve(tenantId + reportId),
    });
    defineRepository({
      // @ts-expect-error a method with no parameters has no tenant scope
      countAll: () => Promise.resolve(0),
    });
    defineRepository({
      // @ts-expect-error an optional context is not allowed either
      findMaybe: (context?: TenantContext) => Promise.resolve(context),
    });
    expect(true).toBe(true);
  });
});

describe("InMemoryTenantResolver", () => {
  const resolver = new InMemoryTenantResolver([demoTenantConfig(), demoTenantConfigB()]);

  it("resolves each tenant from its own Account SID", async () => {
    const a = await resolver.resolveByAccountSid(demoSidA, correlationId);
    const b = await resolver.resolveByAccountSid(demoSidB, correlationId);
    expect(a.context.tenantRef).toBe("tok_TENANTA000000000001");
    expect(b.context.tenantRef).toBe("tok_TENANTB000000000002");
    expect(a.context.tenantId).not.toBe(b.context.tenantId);
    expect(b.context.region).toBe("EU");
    expect(a.context.correlationId).toBe(correlationId);
  });

  it("rejects an unknown Account SID with TenantUnresolvedError", async () => {
    await expect(resolver.resolveByAccountSid(`AC${"f".repeat(32)}`, correlationId)).rejects.toBeInstanceOf(TenantUnresolvedError);
  });

  it("refuses duplicate Account SIDs and invalid configs at construction", () => {
    expect(() => new InMemoryTenantResolver([demoTenantConfig(), demoTenantConfig()])).toThrow(RangeError);
    expect(() => new InMemoryTenantResolver([demoTenantConfig({ region: "MARS" })])).toThrow(ValidationError);
  });
});
