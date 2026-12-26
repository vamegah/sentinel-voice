// T-010: error taxonomy. Codes are stable and unique, and public messages never carry input values.
import { describe, expect, it } from "vitest";
import {
  AppError,
  ConfigError,
  ErrorCode,
  ExternalFailureError,
  ExternalTimeoutError,
  ForbiddenError,
  InvalidTransitionError,
  TenantUnresolvedError,
  ValidationError,
} from "../../src/errors/index.js";

describe("error taxonomy", () => {
  const samples: AppError[] = [
    new ConfigError([{ path: "DATABASE_URL", message: "is required" }]),
    new InvalidTransitionError("Collecting", "consent_ack"),
    new ValidationError("extract_incident_fields", ["arguments.tenant_id"]),
    new TenantUnresolvedError(),
    new ExternalTimeoutError("llm", 3000),
    new ExternalFailureError("ticketing", { cause: new Error("secret upstream detail") }),
    new ForbiddenError("retention.manage", "no_role_grants_action"),
  ];

  it("gives every error class a unique, stable code", () => {
    const codes = samples.map((error) => error.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.sort()).toEqual(Object.values(ErrorCode).sort());
    for (const code of codes) expect(code).toMatch(/^SV-[A-Z]+-[0-9]{3}$/);
  });

  it("keeps public messages free of input values", () => {
    for (const error of samples) {
      expect(error).toBeInstanceOf(AppError);
      expect(error.publicMessage).not.toMatch(/DATABASE_URL|Collecting|tenant_id|ticketing|secret|3000/);
    }
  });

  it("records the state and event of an invalid transition", () => {
    const error = new InvalidTransitionError("Collecting", "consent_ack");
    expect(error.state).toBe("Collecting");
    expect(error.event).toBe("consent_ack");
  });
});
