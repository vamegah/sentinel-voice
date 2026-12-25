// T-009 contract tests. Validates synthetic fixture samples against the JSON Schemas in
// contracts/schemas/ and checks the data-minimization rules for handoff and audit payloads.
// All IDs and tokens below are synthetic and belong to no real person or account.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

const schemaDir = join(process.cwd(), "contracts", "schemas");
const schemaNames = ["llm-tools", "ticket-webhook", "handoff-data", "audit-event", "responder-notice"] as const;
type SchemaName = (typeof schemaNames)[number];

function loadSchema(name: SchemaName): Record<string, unknown> {
  return JSON.parse(readFileSync(join(schemaDir, `${name}.schema.json`), "utf8")) as Record<string, unknown>;
}

const ajv = new Ajv2020({ strict: true, allErrors: true });
const validators = Object.fromEntries(schemaNames.map((name) => [name, ajv.compile(loadSchema(name))])) as Record<
  SchemaName,
  ReturnType<typeof ajv.compile>
>;

function isValid(name: SchemaName, value: unknown): boolean {
  return validators[name](value) === true;
}

const ids = {
  tenant: "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10",
  call: "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d",
  report: "9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b",
  correlation: "0f1e2d3c-4b5a-4968-8776-655443322110",
};
const zeroHash = "0".repeat(64);
const sampleHash = "a".repeat(64);

describe("llm-tools schema", () => {
  const validCalls: unknown[] = [
    {
      tool: "extract_incident_fields",
      arguments: {
        location: "Level 3 scaffold, north stair",
        hazard_type: "fall from height",
        people_involved: { count: 1, injured_count: 0, injury_type: "none" },
        immediate_risk: "no",
        corrective_action_taken: "Area taped off",
      },
    },
    { tool: "extract_incident_fields", arguments: {} },
    { tool: "classify_severity", arguments: { proposed_level: "S3", rationale: "near-miss, no injury" } },
    { tool: "lookup_employee", arguments: { employee_id: "0427" } },
    { tool: "create_ticket", arguments: { summary: "Near-miss at north stair scaffold" } },
  ];

  it.each(validCalls.map((call, index) => [index, call]))("accepts valid tool call %i", (_index, call) => {
    expect(isValid("llm-tools", call)).toBe(true);
  });

  const trustedFields = ["tenant_id", "role", "call_id", "ticket_target"];
  it.each(trustedFields)("rejects a model-supplied %s on every tool", (field) => {
    for (const call of validCalls as { tool: string; arguments: Record<string, unknown> }[]) {
      expect(isValid("llm-tools", { ...call, arguments: { ...call.arguments, [field]: "x" } })).toBe(false);
      expect(isValid("llm-tools", { ...call, [field]: "x" })).toBe(false);
    }
  });

  it("rejects unknown tools, bad employee IDs and bad severity levels", () => {
    expect(isValid("llm-tools", { tool: "delete_ticket", arguments: {} })).toBe(false);
    expect(isValid("llm-tools", { tool: "lookup_employee", arguments: { employee_id: "42" } })).toBe(false);
    expect(isValid("llm-tools", { tool: "lookup_employee", arguments: { employee_id: "12345" } })).toBe(false);
    expect(isValid("llm-tools", { tool: "classify_severity", arguments: { proposed_level: "S0" } })).toBe(false);
    expect(isValid("llm-tools", { tool: "classify_severity", arguments: {} })).toBe(false);
  });
});

describe("ticket-webhook schema", () => {
  const valid = {
    schema_version: "1.0.0",
    idempotency_key: sampleHash,
    report_id: ids.report,
    report_version: 1,
    correlation_id: ids.correlation,
    created_at: "2027-01-02T10:15:00.000Z",
    reporter_token: "tok_DEMO0000000000000001",
    severity: { level: "S3", matrix_version: "1.0.0", review_flag: false },
    escalated: false,
    incident: {
      location: "Level 3 scaffold, north stair",
      hazard_type: "fall from height",
      people_involved: { count: 1, injured_count: 0, injury_type: "none" },
      immediate_risk: "no",
      corrective_action_taken: "Area taped off",
    },
  };

  it("accepts a complete payload", () => {
    expect(isValid("ticket-webhook", valid)).toBe(true);
  });

  it.each(["idempotency_key", "severity", "incident", "reporter_token"])("rejects a payload without %s", (field) => {
    const copy = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field));
    expect(isValid("ticket-webhook", copy)).toBe(false);
  });

  it("rejects a raw employee ID or phone number in place of the reporter token", () => {
    expect(isValid("ticket-webhook", { ...valid, reporter_token: "0427" })).toBe(false);
    expect(isValid("ticket-webhook", { ...valid, reporter_phone: "+15005550006" })).toBe(false);
  });
});

describe("handoff-data schema", () => {
  const valid = {
    schema_version: "1.0.0",
    reason_code: "critical_incident",
    report_id: ids.report,
    correlation_id: ids.correlation,
    severity_level: "S1",
  };

  it("accepts IDs and codes", () => {
    expect(isValid("handoff-data", valid)).toBe(true);
  });

  it.each(["caller_phone", "summary", "transcript", "employee_id", "location"])("rejects %s", (field) => {
    expect(isValid("handoff-data", { ...valid, [field]: "anything" })).toBe(false);
  });

  it("stays small when JSON-encoded into the handoffData string", () => {
    expect(JSON.stringify(valid).length).toBeLessThan(256);
  });
});

describe("audit-event schema", () => {
  const valid = {
    schema_version: "1.0.0",
    seq: 1,
    tenant_id: ids.tenant,
    call_id: ids.call,
    correlation_id: ids.correlation,
    event_type: "auth_fail",
    event_key: "attempt-1",
    actor: "tok_DEMO0000000000000001",
    payload: { attempts_left: 2, method: "dtmf", employee_ref: "sha256:" + sampleHash.slice(0, 32) },
    created_at: "2027-01-02T10:15:00Z",
    prev_hash: zeroHash,
    hash: sampleHash,
  };

  it("accepts tokens, codes, numbers and booleans", () => {
    expect(isValid("audit-event", valid)).toBe(true);
    const tenantLevel: Record<string, unknown> = { ...valid, event_type: "export", payload: { format: "csv" } };
    delete tenantLevel["call_id"];
    expect(isValid("audit-event", tenantLevel)).toBe(true);
  });

  it("rejects free text in the payload", () => {
    expect(isValid("audit-event", { ...valid, payload: { note: "caller said Jane Doe fell" } })).toBe(false);
    expect(isValid("audit-event", { ...valid, payload: { phone: "+1 500 555 0006" } })).toBe(false);
    expect(isValid("audit-event", { ...valid, payload: { nested: { a: 1 } } })).toBe(false);
  });

  it("rejects bad hashes, unknown event types and extra top-level fields", () => {
    expect(isValid("audit-event", { ...valid, hash: "abc" })).toBe(false);
    expect(isValid("audit-event", { ...valid, event_type: "something_else" })).toBe(false);
    expect(isValid("audit-event", { ...valid, transcript: "x" })).toBe(false);
  });
});

describe("data minimization in handoff and audit schemas", () => {
  const denied = /(phone|name|email|transcript|employee_id|address|audio)/i;

  function propertyNames(node: unknown, found: string[] = []): string[] {
    if (node !== null && typeof node === "object") {
      const record = node as Record<string, unknown>;
      const properties = record["properties"];
      if (properties !== null && typeof properties === "object") {
        found.push(...Object.keys(properties as Record<string, unknown>));
      }
      for (const value of Object.values(record)) propertyNames(value, found);
    }
    return found;
  }

  it.each(["handoff-data", "audit-event"] as const)("%s declares no personal-data fields", (name) => {
    const offending = propertyNames(loadSchema(name)).filter((property) => denied.test(property));
    expect(offending).toEqual([]);
  });
});

describe("responder-notice.schema.json (T-041)", () => {
  const notice = {
    schema_version: "1.0.0",
    notice_id: "1b2c3d4e-5f60-8a1b-9c2d-3e4f5a6b7c8d",
    report_id: ids.report,
    correlation_id: ids.correlation,
    created_at: "2027-01-02T10:00:00.000Z",
    reason_code: "critical_incident",
    severity_level: "S1",
    incident: { location: "Tank farm", immediate_risk: "yes" },
    transcript: ["there is a chemical leak at the tank farm"],
  };

  it("accepts a notice with partial incident fields and redacted turns", () => {
    expect(isValid("responder-notice", notice)).toBe(true);
  });

  it.each(["caller_phone", "employee_id", "reporter_name"])("rejects a %s field", (field) => {
    expect(isValid("responder-notice", { ...notice, [field]: "x" })).toBe(false);
    expect(isValid("responder-notice", { ...notice, incident: { ...notice.incident, [field]: "x" } })).toBe(false);
  });

  it("rejects more than 20 transcript turns and unknown reason codes", () => {
    expect(isValid("responder-notice", { ...notice, transcript: Array.from({ length: 21 }, () => "turn") })).toBe(false);
    expect(isValid("responder-notice", { ...notice, reason_code: "caller_request" })).toBe(false);
  });
});