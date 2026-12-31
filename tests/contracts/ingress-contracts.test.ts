// T-029: ingress contracts. Checks that the OpenAPI and AsyncAPI documents are internally consistent,
// that every message cites evidence, that the official docs examples validate against our schemas, and
// that our own outgoing messages (handoff end message, config) validate too. Example Account SIDs in the
// contracts use X placeholders; tests swap in zeros at runtime so the SID pattern can be checked.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

const read = (path: string) => JSON.parse(readFileSync(join(process.cwd(), path), "utf8")) as Record<string, unknown>;
const asyncapi = read("contracts/asyncapi/conversation-relay.json") as {
  components: { messages: Record<string, { payload: Record<string, unknown>; examples?: { payload: unknown }[]; "x-evidence"?: string }> };
  operations: Record<string, { action: string; messages: { $ref: string }[] }>;
};
const openapi = read("contracts/openapi/ingress.json") as {
  paths: Record<string, Record<string, { operationId?: string; parameters?: { $ref?: string; name?: string; required?: boolean; "x-decision"?: string }[] }>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const handoffSchema = read("contracts/schemas/handoff-data.schema.json");

const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addKeyword("x-evidence");
ajv.addKeyword("x-unverified");

const placeholderSid = new RegExp(`AC${"X".repeat(32)}`, "g");
const withTestSids = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(placeholderSid, `AC${"0".repeat(32)}`)) as T;

const messageNames = (direction: "receive" | "send") =>
  Object.values(asyncapi.operations)
    .filter((operation) => operation.action === direction)
    .flatMap((operation) => operation.messages.map((message) => message.$ref.split("/").at(-1) ?? ""));

describe("Conversation Relay AsyncAPI contract", () => {
  const messages = asyncapi.components.messages;

  it("covers the messages SentinelVoice handles, each with evidence", () => {
    expect(messageNames("receive").sort()).toEqual(["dtmf", "error", "info", "interrupt", "prompt", "setup"]);
    expect(messageNames("send").sort()).toEqual(["config", "end", "text"]);
    for (const [name, message] of Object.entries(messages)) expect(message["x-evidence"], name).toMatch(/^INT-/);
  });

  it("accepts extra fields from Twilio and refuses extra fields we would send", () => {
    for (const name of messageNames("receive")) expect(messages[name]?.payload["additionalProperties"], name).toBe(true);
    for (const name of messageNames("send")) expect(messages[name]?.payload["additionalProperties"], name).toBe(false);
  });

  it.each(Object.keys(asyncapi.components.messages))("%s: the documented example validates", (name) => {
    const message = messages[name];
    const validate = ajv.compile(message?.payload ?? {});
    for (const example of message?.examples ?? []) expect(validate(withTestSids(example.payload)), JSON.stringify(validate.errors)).toBe(true);
  });

  it("rejects malformed messages", () => {
    const prompt = ajv.compile(messages["prompt"]?.payload ?? {});
    expect(prompt({ type: "prompt", last: true })).toBe(false);
    const dtmf = ajv.compile(messages["dtmf"]?.payload ?? {});
    expect(dtmf({ type: "dtmf", digit: "12" })).toBe(false);
    const text = ajv.compile(messages["text"]?.payload ?? {});
    expect(text({ type: "text", token: "hi", voice: "x" })).toBe(false);
    const config = ajv.compile(messages["config"]?.payload ?? {});
    expect(config({ type: "config", session: {} })).toBe(false);
    expect(config({ type: "config", session: { turnMinSilence: 50 } })).toBe(false);
  });

  it("our handoff end message validates against both the relay contract and the handoff schema", () => {
    const handoffData = {
      schema_version: "1.0.0",
      reason_code: "critical_incident",
      report_id: "9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b",
      correlation_id: "0f1e2d3c-4b5a-4968-8776-655443322110",
      severity_level: "S1",
    };
    const end = ajv.compile(messages["end"]?.payload ?? {});
    expect(end({ type: "end", handoffData: JSON.stringify(handoffData) })).toBe(true);
    expect(ajv.compile(handoffSchema)(handoffData)).toBe(true);
  });
});

describe("ingress OpenAPI contract", () => {
  it("requires the Twilio signature header on every operation except the spend callback (decision 0025)", () => {
    for (const [path, item] of Object.entries(openapi.paths)) {
      for (const [method, operation] of Object.entries(item)) {
        if (operation.operationId === "usageTriggerFired") continue;
        expect(operation.parameters?.map((parameter) => parameter.$ref), `${method} ${path}`).toContain("#/components/parameters/TwilioSignature");
      }
    }
  });

  it("declares the signature header on the spend callback as optional only under decision 0025, and nowhere else", () => {
    const optional: string[] = [];
    for (const [path, item] of Object.entries(openapi.paths)) {
      for (const [method, operation] of Object.entries(item)) {
        for (const parameter of operation.parameters ?? []) {
          if (parameter.name === "X-Twilio-Signature" && parameter.required === false) optional.push(`${method} ${path} ${String(operation.operationId)} ${String(parameter["x-decision"])}`);
        }
      }
    }
    expect(optional).toEqual(["post /twilio/usage-trigger usageTriggerFired 0025"]);
  });

  it("lets Twilio add request parameters (signature validation must cover all of them)", () => {
    expect(openapi.components.schemas["VoiceRequest"]?.["additionalProperties"]).toBe(true);
    expect(openapi.components.schemas["RelayCallback"]?.["additionalProperties"]).toBe(true);
    expect(openapi.components.schemas["WhisperRequest"]?.["additionalProperties"]).toBe(true);
    expect(openapi.components.schemas["DialResult"]?.["additionalProperties"]).toBe(true);
  });

  it("validates the documented callback examples and a synthetic incoming-call request", () => {
    const callback = { ...openapi.components.schemas["RelayCallback"] };
    const examples = (callback["examples"] as unknown[] | undefined) ?? [];
    delete callback["examples"];
    const validateCallback = ajv.compile(callback);
    expect(examples).toHaveLength(3);
    for (const example of examples) expect(validateCallback(withTestSids(example)), JSON.stringify(validateCallback.errors)).toBe(true);
    expect(validateCallback({ AccountSid: `AC${"0".repeat(32)}`, CallSid: "CA1", SessionStatus: "paused" })).toBe(false);

    const validateVoice = ajv.compile(openapi.components.schemas["VoiceRequest"] ?? {});
    const request = { CallSid: "CA1", AccountSid: `AC${"0".repeat(32)}`, From: "+15005550100", To: "+15005550101", CallStatus: "ringing", Direction: "inbound", FromCity: "X" };
    expect(validateVoice(request)).toBe(true);
    expect(validateVoice({ ...request, AccountSid: "XX" })).toBe(false);
  });

  it("keeps SID-shaped placeholders out of the committed contracts", () => {
    const raw = readFileSync(join(process.cwd(), "contracts", "openapi", "ingress.json"), "utf8") + readFileSync(join(process.cwd(), "contracts", "asyncapi", "conversation-relay.json"), "utf8");
    expect(raw).not.toMatch(/\bAC[0-9a-fA-F]{32}\b/);
  });
});
