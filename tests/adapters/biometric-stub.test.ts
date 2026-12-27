// T-048: the voice biometric STUB (D-12). It must never look like a verification: every answer is
// "unavailable" and labeled STUB, and the port is not wired into the call flow.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BIOMETRIC_STUB_RESULT, StubBiometric } from "../../src/adapters/biometric/stub.js";
import { issueTenantContext } from "../../src/tenancy/context.js";

const context = issueTenantContext({
  tenantId: "11111111-1111-4111-8111-111111111111",
  tenantRef: "tok_BIOTENANT000000001",
  region: "US",
  correlationId: "33333333-3333-4333-8333-333333333333",
});

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : [];
  });
}

describe("StubBiometric", () => {
  it("answers unavailable, labeled STUB, for every request", async () => {
    const stub = new StubBiometric();
    for (const employeeToken of ["tok_EMPLOYEE0000000001", "tok_EMPLOYEE0000000002"]) {
      expect(await stub.verify(context, { employeeToken, callRef: "call_0123456789abcdef" })).toEqual({ outcome: "unavailable", implementation: "STUB", reason: "no_provider" });
    }
    expect(stub.calls).toHaveLength(2);
  });

  it("cannot be changed into another answer", () => {
    expect(Object.isFrozen(BIOMETRIC_STUB_RESULT)).toBe(true);
  });

  it("is not used by the call flow or the service (authentication stays employee ID plus DTMF)", () => {
    const root = join(process.cwd(), "src");
    const users = sourceFiles(root)
      .filter((path) => !path.includes(join("src", "ports", "biometric.ts")) && !path.includes(join("src", "adapters", "biometric")))
      .filter((path) => /biometric/i.test(readFileSync(path, "utf8")));
    expect(users).toEqual([]);
  });
});
