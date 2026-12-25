// Opt-in live check of the OpenAI adapter (T-034; steering rules 00 and 40: no paid or live calls in default
// tests). Skipped unless all of these are set in the environment, never in the repository:
//   SENTINEL_LIVE_TESTS=1           explicit opt-in for tests/live (vitest.config.ts), after the owner approves the spend
//   SENTINEL_LIVE_OPENAI_KEY        an API key
//   SENTINEL_LIVE_OPENAI_MODEL      the model name to call
// It sends one synthetic, redacted caller turn and checks that the answer passes the tool interpreter.
import { describe, expect, it } from "vitest";
import { InMemorySecrets } from "../../src/adapters/fakes/secrets.js";
import { OpenAiLlm } from "../../src/adapters/llm/openai.js";
import { interpretToolCalls } from "../../src/orchestrator/tools.js";
import { configA, contextA } from "../orchestrator/harness.js";

const key = process.env["SENTINEL_LIVE_OPENAI_KEY"];
const model = process.env["SENTINEL_LIVE_OPENAI_MODEL"];
const enabled = process.env["SENTINEL_LIVE_TESTS"] === "1" && key !== undefined && key !== "" && model !== undefined && model !== "";

describe.skipIf(!enabled)("OpenAI adapter (live, opt-in)", () => {
  it("extracts fields from a synthetic turn with strict tool calls", async () => {
    const llm = new OpenAiLlm({
      secrets: new InMemorySecrets().set(configA.tenant_id, configA.llm.api_key_ref, key ?? ""),
      llmConfigFor: () => Promise.resolve({ ...configA.llm, model: model ?? "" }),
      timeoutMs: 15_000,
    });
    const response = await llm.propose(contextA, {
      turn: "It happened at the bay four loading dock. A forklift reversed without a spotter.",
      missingSlots: ["location", "hazard_type", "people_involved", "immediate_risk", "corrective_action_taken"],
      allowedTools: ["extract_incident_fields", "classify_severity"],
    });
    const interpretation = interpretToolCalls(response);
    expect(interpretation.usable).toBe(true);
    expect(interpretation.slotUpdate.location).toBeDefined();
  }, 20_000);
});
