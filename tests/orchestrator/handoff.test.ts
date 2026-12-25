// T-040 unit tests: the handoff executor (dial TwiML, whisper, dial result) on the in-memory session store and
// fakes, and parity of its handoff-data parser with contracts/schemas/handoff-data.schema.json.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { HANDOFF_FAILED_TEXT, HANDOFF_UNAVAILABLE_TEXT, HandoffExecutor, parseHandoffData } from "../../src/orchestrator/handoff.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { demoTenantConfig } from "../fixtures/tenants.js";
import { configA, contextA, createHarness, extract } from "../orchestrator/harness.js";

const contract = new Ajv2020({ strict: true }).compile(JSON.parse(readFileSync(join(process.cwd(), "contracts", "schemas", "handoff-data.schema.json"), "utf8")) as Record<string, unknown>);
const urls = { whisperUrl: "https://voice.example.test/handoff/whisper", dialResultUrl: "https://voice.example.test/handoff/dial-result" };
const callSid = "CALLDEMO0001";

async function escalated(config = configA) {
  const h = createHarness({ llm: [extract({ location: "Tank farm", hazard_type: "chemical leak", immediate_risk: "yes" })] });
  await h.run(new CallScript().connected().dtmf("1").dtmf("0427").speech("chemical leak at the tank farm").build(), callSid, contextA, config);
  const end = h.telephony.sent.at(-1)?.action;
  const handoffData = end?.kind === "end" ? (end.handoffData ?? "") : "";
  const executor = new HandoffExecutor({ sessions: h.deps.sessions, audit: h.audit, notifier: h.notifier, matrixFor: h.deps.matrixFor, logger: h.deps.logger });
  return { h, executor, handoffData };
}

describe("handoff data", () => {
  it("accepts exactly what the contract accepts", () => {
    const valid = { schema_version: "1.0.0", reason_code: "critical_incident", report_id: "9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b", correlation_id: "0f1e2d3c-4b5a-4968-8776-655443322110", severity_level: "S1" };
    const samples: unknown[] = [valid, { ...valid, caller: "+15005550199" }, { ...valid, reason_code: "caller_request" }, { ...valid, report_id: "not-a-uuid" }, { schema_version: "1.0.0" }, [], "S1"];
    for (const sample of samples) expect(parseHandoffData(JSON.stringify(sample)) !== undefined).toBe(contract(sample));
    expect(parseHandoffData("{not json")).toBeUndefined();
  });
});

describe("dial TwiML", () => {
  it("rings every on-call number with the whisper, the tenant's number as caller ID and a result URL", async () => {
    const config = parseTenantConfig(demoTenantConfig({ on_call_numbers: ["+15005550101", "+15005550104"] }));
    const { executor, handoffData } = await escalated(config);
    const twiml = await executor.dialTwiml(contextA, config, { callSid, to: "+15005550100", handoffData }, urls);
    expect(twiml).toContain(`<Dial answerOnBridge="true" timeout="25" timeLimit="900" action="${urls.dialResultUrl}" method="POST" callerId="+15005550100">`);
    expect(twiml).toContain(`<Number url="${urls.whisperUrl}" method="POST">+15005550101</Number>`);
    expect(twiml).toContain(`<Number url="${urls.whisperUrl}" method="POST">+15005550104</Number>`);
  });

  it("falls back to the tenant's first number as caller ID when To is not one of its numbers", async () => {
    const { executor, handoffData } = await escalated();
    expect(await executor.dialTwiml(contextA, configA, { callSid, to: "+15005550177", handoffData }, urls)).toContain('callerId="+15005550100"');
  });

  it("dials nobody for handoff data that does not match the call's own report, or for a call that did not escalate", async () => {
    const { executor, handoffData } = await escalated();
    const forged = JSON.stringify({ ...JSON.parse(handoffData), report_id: "00000000-0000-4000-8000-000000000099" });
    for (const data of [forged, "{}", "not json"]) {
      const twiml = await executor.dialTwiml(contextA, configA, { callSid, to: undefined, handoffData: data }, urls);
      expect(twiml).not.toContain("<Dial");
      expect(twiml).toContain(HANDOFF_UNAVAILABLE_TEXT);
    }
    expect(await executor.dialTwiml(contextA, configA, { callSid: "CALLOTHER0001", to: undefined, handoffData }, urls)).not.toContain("<Dial");
  });
});

describe("whisper", () => {
  it("reads the rules-engine level and the report's own fields to the responder", async () => {
    const { executor } = await escalated();
    const twiml = await executor.whisperTwiml(contextA, configA, callSid);
    expect(twiml).toContain("SentinelVoice safety escalation. Severity S 1. Location: Tank farm. What happened: chemical leak. Immediate danger: yes.");
    expect(twiml).not.toMatch(/0427|tok_|5005550/);
  });

  it("returns empty TwiML, so the responder is still connected, when the report is unknown", async () => {
    const { executor } = await escalated();
    expect(await executor.whisperTwiml(contextA, configA, undefined)).toBe('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    expect(await executor.whisperTwiml(contextA, configA, "CALLOTHER0001")).toBe('<?xml version="1.0" encoding="UTF-8"?><Response/>');
  });
});

describe("dial result", () => {
  it("audits a connected responder and ends the call", async () => {
    const { h, executor } = await escalated();
    const twiml = await executor.dialResult(contextA, configA, { callSid, dialCallStatus: "completed" });
    expect(twiml).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    expect(h.audit.eventTypes(contextA.tenantId).at(-1)).toBe("call_ended");
    expect(await h.audit.verify(contextA)).toMatchObject({ valid: true });
  });

  it.each(["no-answer", "busy", "failed", "canceled"])("on %s tells the caller, audits handoff_failed and alerts the responder once", async (status) => {
    const { h, executor } = await escalated();
    const first = await executor.dialResult(contextA, configA, { callSid, dialCallStatus: status });
    await executor.dialResult(contextA, configA, { callSid, dialCallStatus: status });
    expect(first).toContain(HANDOFF_FAILED_TEXT);
    expect(first).toContain("<Hangup/>");
    expect(h.audit.eventTypes(contextA.tenantId).filter((type) => type === "handoff_failed")).toHaveLength(1);
    expect(h.notifier.notices.map((entry) => entry.notice.reasonCode)).toEqual(["critical_incident", "handoff_failed"]);
    expect(h.notifier.notices.at(-1)?.notice.severityLevel).toBe("S1");
  });

  it("ends the call safely when it has no session", async () => {
    const { executor } = await escalated();
    expect(await executor.dialResult(contextA, configA, { callSid: "CALLOTHER0001", dialCallStatus: "no-answer" })).toContain(HANDOFF_UNAVAILABLE_TEXT);
  });
});
