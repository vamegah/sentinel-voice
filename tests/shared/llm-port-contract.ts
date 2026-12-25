// Shared behavior tests for every LlmPort implementation (T-034 acceptance: "adapter passes the same tests
// as the fake"). Run against ScriptedLlm (tests/adapters/llm-contract.test.ts) and against OpenAiLlm on a
// local fake Responses API server (tests/adapters/openai.test.ts).
import { expect, it } from "vitest";
import { ExternalFailureError, ExternalTimeoutError } from "../../src/errors/index.js";
import { interpretToolCalls } from "../../src/orchestrator/tools.js";
import type { LlmPort, LlmRequest } from "../../src/ports/services.js";
import type { TenantContext } from "../../src/tenancy/context.js";

export type LlmStep =
  | { readonly kind: "calls"; readonly calls: readonly { readonly tool: string; readonly arguments: Record<string, unknown> }[] }
  | { readonly kind: "malformed" }
  | { readonly kind: "timeout" }
  | { readonly kind: "error" };

export interface LlmSubject {
  readonly port: LlmPort;
  /** Caller turns the backend received, in order, with the tenant they were sent for. */
  seen(): readonly { readonly tenantId: string; readonly turn: string }[];
}

const request: LlmRequest = {
  turn: "It was at bay four, a forklift reversed without a spotter. [name] saw it.",
  missingSlots: ["location", "hazard_type", "people_involved", "immediate_risk", "corrective_action_taken"],
  allowedTools: ["extract_incident_fields", "classify_severity"],
};

export function llmPortContract(make: (step: LlmStep) => Promise<LlmSubject> | LlmSubject, tenantA: TenantContext, tenantB: TenantContext): void {
  it("returns the model's tool calls in a shape the tool interpreter accepts", async () => {
    const subject = await make({
      kind: "calls",
      calls: [
        { tool: "extract_incident_fields", arguments: { location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" } },
        { tool: "classify_severity", arguments: { proposed_level: "S3" } },
      ],
    });
    const interpretation = interpretToolCalls(await subject.port.propose(tenantA, request));
    expect(interpretation).toEqual({
      slotUpdate: { location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" },
      proposedLevel: "S3",
      rejected: 0,
      usable: true,
    });
  });

  it("passes malformed output through as untrusted candidates that the interpreter rejects", async () => {
    const subject = await make({ kind: "malformed" });
    const interpretation = interpretToolCalls(await subject.port.propose(tenantA, request));
    expect(interpretation.usable).toBe(false);
    expect(interpretation.rejected).toBeGreaterThan(0);
  });

  it("passes fields the model must never supply to the interpreter, which rejects them", async () => {
    const subject = await make({
      kind: "calls",
      calls: [{ tool: "extract_incident_fields", arguments: { location: "Bay 4", tenant_id: "another-tenant" } }],
    });
    const interpretation = interpretToolCalls(await subject.port.propose(tenantA, request));
    expect(interpretation).toEqual({ slotUpdate: {}, rejected: 1, usable: false });
  });

  it("rejects with ExternalTimeoutError when the model does not answer in time", async () => {
    const subject = await make({ kind: "timeout" });
    await expect(subject.port.propose(tenantA, request)).rejects.toBeInstanceOf(ExternalTimeoutError);
  });

  it("rejects with ExternalFailureError when the provider fails", async () => {
    const subject = await make({ kind: "error" });
    await expect(subject.port.propose(tenantA, request)).rejects.toBeInstanceOf(ExternalFailureError);
  });

  it("sends the redacted turn for the tenant that asked, and nothing for another", async () => {
    const subject = await make({ kind: "calls", calls: [] });
    await subject.port.propose(tenantB, request);
    expect(subject.seen()).toEqual([{ tenantId: tenantB.tenantId, turn: request.turn }]);
  });
}
