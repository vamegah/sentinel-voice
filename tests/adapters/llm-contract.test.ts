// T-034: the scripted LLM fake held to the shared LlmPort contract.
import { describe } from "vitest";
import { FaultPlan } from "../../src/adapters/fakes/faults.js";
import { ScriptedLlm } from "../../src/adapters/fakes/services.js";
import { contextA, contextB } from "../orchestrator/harness.js";
import { llmPortContract, type LlmStep } from "../shared/llm-port-contract.js";

function make(step: LlmStep) {
  const faults = new FaultPlan();
  if (step.kind === "timeout") faults.plan("propose", "timeout");
  if (step.kind === "error") faults.plan("propose", "error");
  const responses = step.kind === "calls" ? [{ toolCalls: step.calls }] : step.kind === "malformed" ? [{ toolCalls: ["not an object", { tool: 7 }] }] : [];
  const llm = new ScriptedLlm(responses, faults);
  return { port: llm, seen: () => llm.requests.map((entry) => ({ tenantId: entry.tenantId, turn: entry.request.turn })) };
}

describe("ScriptedLlm (LlmPort contract)", () => {
  llmPortContract(make, contextA, contextB);
});
