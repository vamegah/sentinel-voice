// T-049a: the admin API contract (contracts/openapi/admin.json). Acceptance: each operation lists the roles
// allowed. These tests keep the contract consistent with the RBAC policy (src/domain/rbac.ts), the tenant
// config model and the other contracts, and check the rules the owner approved (decision 0011): tenant from the
// session only, CSRF header on every change, no secrets in responses, problem details for errors.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { actions, grantFor, roles, type Action } from "../../src/domain/rbac.js";
import { ErrorCode } from "../../src/errors/index.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { demoTenantConfig } from "../fixtures/tenants.js";

function read(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(process.cwd(), path), "utf8")) as Record<string, unknown>;
}
interface Operation {
  operationId?: string;
  "x-action"?: string;
  "x-actions"?: string[];
  "x-roles"?: string[];
  security?: Record<string, unknown>[];
  parameters?: { $ref?: string; name?: string; in?: string }[];
  responses: Record<string, unknown>;
}
const admin = read("contracts/openapi/admin.json") as {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Record<string, unknown>>; parameters: Record<string, { name: string; in: string }> };
};
const auditSchema = read("contracts/schemas/audit-event.schema.json");
const ticketSchema = read("contracts/schemas/ticket-webhook.schema.json") as { properties: Record<string, { properties?: Record<string, unknown> }> };
const methods = ["get", "post", "put", "patch", "delete"];
const operations = Object.entries(admin.paths).flatMap(([path, item]) =>
  Object.entries(item)
    .filter(([method]) => methods.includes(method))
    .map(([method, operation]) => ({ path, method, operation })),
);

// The whole document is added under an $id next to the audit schema, so its relative $ref resolves.
const base = "https://github.com/vamegah/sentinel-voice/contracts/openapi/admin.json";
const ajv = new Ajv2020({ strict: true, allErrors: true });
for (const keyword of ["components", "openapi", "info", "servers", "security", "paths"]) ajv.addKeyword(keyword);
ajv.addSchema(auditSchema);
ajv.addSchema({ $id: base, ...admin });
const schema = (name: string) => ajv.getSchema(`${base}#/components/schemas/${name}`) ?? ajv.compile({ $ref: `${base}#/components/schemas/${name}` });

function parameterNames(operation: Operation): string[] {
  return (operation.parameters ?? []).map((parameter) => {
    if (parameter.$ref === undefined) return parameter.name ?? "";
    return admin.components.parameters[parameter.$ref.split("/").at(-1) ?? ""]?.name ?? "";
  });
}

describe("admin OpenAPI contract", () => {
  it("lists for every operation the RBAC action and exactly the roles the policy grants it", () => {
    expect(operations.length).toBeGreaterThanOrEqual(13);
    for (const { path, method, operation } of operations) {
      const label = `${method} ${path}`;
      expect(operation.operationId, label).toMatch(/^[a-z][A-Za-z]+$/);
      const allowed = operation["x-roles"];
      expect(allowed, label).toBeDefined();
      if (operation["x-action"] === "sign_in") {
        // Sign-in routes (T-051): no session exists yet, so no role applies.
        expect(allowed, label).toEqual([]);
        expect(operation.security, label).toEqual([]);
        continue;
      }
      if (operation["x-action"] === "session") {
        // Any signed-in user, also one with no roles yet (decision D).
        expect(allowed, label).toEqual([...roles]);
        continue;
      }
      const needed = operation["x-actions"] ?? [operation["x-action"] ?? ""];
      for (const action of needed) expect(actions, label).toContain(action);
      const granted = roles.filter((role) => needed.every((action) => grantFor(role, action as Action) !== "none"));
      expect(allowed, label).toEqual(granted);
    }
  });

  it("uses every RBAC action that a dashboard user can hold", () => {
    const used = new Set(operations.flatMap(({ operation }) => operation["x-actions"] ?? [operation["x-action"] ?? ""]));
    expect(operations.filter(({ operation }) => operation["x-action"] === "sign_in").map(({ path, method }) => `${method} ${path}`)).toEqual([
      "get /sso/{tenantRef}/login",
      "get /sso/{tenantRef}/oidc/callback",
      "post /sso/{tenantRef}/saml/acs",
    ]);
    for (const action of actions) if (action !== "report.create") expect(used, action).toContain(action);
  });

  it("requires the CSRF header on every change and only the session cookie on reads", () => {
    for (const { path, method, operation } of operations.filter((entry) => entry.operation["x-action"] !== "sign_in")) {
      const label = `${method} ${path}`;
      if (method === "get") expect(operation.security, label).toBeUndefined();
      else expect(operation.security, label).toEqual([{ sessionCookie: [], csrfHeader: [] }]);
    }
  });

  it("takes the tenant from the session only: no tenant in any path, query, header or request body", () => {
    for (const { path, method, operation } of operations) {
      if (operation["x-action"] === "sign_in") {
        // The one exception (decision 0013 B): the tenant's public token, and nothing else tenant-related.
        expect(path).toMatch(/^\/sso\/\{tenantRef\}\//);
        continue;
      }
      expect(path).not.toMatch(/tenant(_?id|Id|_ref|Ref)/);
      for (const name of parameterNames(operation)) expect(name.toLowerCase(), `${method} ${path}`).not.toContain("tenant");
    }
    for (const name of ["ExportRequest", "TenantConfigUpdate", "RoleUpdate", "PersonalDataDeletionRequest"]) {
      expect(Object.keys((admin.components.schemas[name]?.["properties"] ?? {}) as object).some((key) => key.includes("tenant"))).toBe(false);
    }
  });

  it("answers 401 everywhere, 403 on protected operations and 404 where a path names a resource", () => {
    for (const { path, method, operation } of operations) {
      const label = `${method} ${path}`;
      if (operation["x-action"] === "sign_in") {
        expect(Object.keys(operation.responses), label).toContain("404");
        continue;
      }
      expect(Object.keys(operation.responses), label).toContain("401");
      if (operation["x-action"] !== "session" || method !== "get") expect(Object.keys(operation.responses), label).toContain("403");
      if (path.includes("{")) expect(Object.keys(operation.responses), label).toContain("404");
    }
  });

  it("compiles every schema in strict mode", () => {
    for (const name of Object.keys(admin.components.schemas)) expect(() => schema(name), name).not.toThrow();
  });

  it("describes errors as problem details with the service's error codes", () => {
    const problem = schema("Problem");
    for (const code of Object.values(ErrorCode)) expect(problem({ type: "about:blank", title: "Denied", status: 403, code }), code).toBe(true);
    expect(problem({ type: "about:blank", title: "x", status: 403, code: "SV-AUTHZ-001", value: "echoed input" })).toBe(false);
  });

  it("matches the tenant config model: a real config's editable part validates, and the view has no secrets", () => {
    const config = parseTenantConfig(demoTenantConfig());
    const editable = {
      consent_text: config.consent_text,
      on_call_numbers: config.on_call_numbers,
      retention: { reports_days: config.retention.reports_days, transcripts_days: config.retention.transcripts_days },
      relay: { interrupt_sensitivity: config.relay.interrupt_sensitivity, turn_min_silence_ms: config.relay.turn_min_silence_ms, ignore_backchannel: config.relay.ignore_backchannel },
      blocked_caller_hashes: config.blocked_caller_hashes,
      cross_region_opt_in: config.cross_region_opt_in,
    };
    expect(schema("EditableConfig")(editable)).toBe(true);
    const view = {
      editable,
      read_only: {
        tenant_ref: config.tenant_ref,
        region: config.region,
        llm_provider: config.llm.provider,
        llm_model: config.llm.model,
        ticketing_kind: config.ticketing.kind,
        severity_matrix_version: config.severity_matrix_version,
      },
    };
    expect(schema("TenantConfigView")(view)).toBe(true);
    expect(schema("TenantConfigView")({ ...view, read_only: { ...view.read_only, api_key_ref: config.llm.api_key_ref } })).toBe(false);
    expect(schema("TenantConfigView")({ ...view, read_only: { ...view.read_only, twilio_account_sid: config.twilio_account_sid } })).toBe(false);
    // No property anywhere in the view or the editable settings may carry a secret reference or Twilio account.
    const propertyNames = (node: unknown): string[] => {
      if (typeof node !== "object" || node === null) return [];
      const properties = (node as { properties?: Record<string, unknown> }).properties ?? {};
      return [...Object.keys(properties), ...Object.values(properties).flatMap(propertyNames)];
    };
    const viewProperties = [...propertyNames(admin.components.schemas["TenantConfigView"]), ...propertyNames(admin.components.schemas["EditableConfig"])];
    expect(viewProperties.length).toBeGreaterThan(10);
    for (const name of viewProperties.filter((property) => property !== "tenant_ref")) expect(name, name).not.toMatch(/(_ref$|secret|account_sid|credential|api_key)/);
    expect(viewProperties.filter((name) => name.endsWith("_ref"))).toEqual(["tenant_ref"]);
    expect(schema("TenantConfigUpdate")({ consent_text: "This call is recorded for safety reporting." })).toBe(true);
    expect(schema("TenantConfigUpdate")({})).toBe(false);
    expect(schema("TenantConfigUpdate")({ llm: { provider: "openai" } })).toBe(false);
    expect(schema("TenantConfigUpdate")({ twilio_account_sid: config.twilio_account_sid })).toBe(false);
  });

  it("uses the ticket webhook's incident fields and the stored ticket statuses", () => {
    expect(Object.keys((admin.components.schemas["Incident"]?.["properties"] ?? {}) as object).sort()).toEqual(Object.keys(ticketSchema.properties["incident"]?.properties ?? {}).sort());
    expect((admin.components.schemas["TicketSummary"]?.["properties"] as Record<string, { enum?: string[] }>)["status"]?.enum).toEqual(["pending", "acked", "retrying", "dead"]);
  });

  it("accepts stored audit records in an audit page", () => {
    const record = {
      schema_version: "1.0.0",
      seq: 1,
      tenant_id: "11111111-1111-4111-8111-111111111111",
      correlation_id: "33333333-3333-4333-8333-333333333333",
      event_type: "export",
      event_key: "seal.1",
      actor: "system",
      payload: { segment_no: 1 },
      created_at: "2027-01-02T10:00:00.000Z",
      prev_hash: "0".repeat(64),
      hash: "a".repeat(64),
    };
    expect(schema("AuditPage")({ items: [record] })).toBe(true);
    expect(schema("AuditPage")({ items: [{ ...record, payload: { note: "free text with spaces" } }] })).toBe(false);
  });

  it("keeps page sizes at 100 or fewer", () => {
    for (const name of ["TicketPage", "AuditPage", "UserPage", "NoticePage"]) {
      const items = (admin.components.schemas[name]?.["properties"] as Record<string, { maxItems?: number }>)["items"];
      expect(items?.maxItems, name).toBe(100);
    }
  });
});
