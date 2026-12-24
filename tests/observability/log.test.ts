// T-011: structured logger. Every record carries one correlation ID; phone numbers, employee IDs,
// emails and transcript text never reach the output. Includes a log-scan test over all captured lines.
// All values below are synthetic.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { ExternalFailureError, ValidationError } from "../../src/errors/index.js";
import { createLogger, errorFields, redactString, type LogFields } from "../../src/observability/log.js";

function capture() {
  const lines: string[] = [];
  return { lines, sink: (line: string) => lines.push(line), records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";

describe("records", () => {
  it("writes one JSON object per line with ts, level, event and correlation_id", () => {
    const out = capture();
    const log = createLogger({ level: "info", clock: new FakeClock("2027-01-02T10:00:00.000Z"), sink: out.sink });
    log.info("service.started", { status: "ok" });
    expect(out.records()).toEqual([
      { ts: "2027-01-02T10:00:00.000Z", level: "info", event: "service.started", status: "ok", correlation_id: "system" },
    ]);
  });

  it("filters by level", () => {
    const out = capture();
    const log = createLogger({ level: "warn", clock: new FakeClock(), sink: out.sink });
    log.debug("a.debug");
    log.info("a.info");
    log.warn("a.warn");
    log.error("a.error");
    expect(out.records().map((record) => record["level"])).toEqual(["warn", "error"]);
  });

  it("replaces malformed event names", () => {
    const out = capture();
    createLogger({ level: "info", clock: new FakeClock(), sink: out.sink }).info("Caller said 0427");
    expect(out.records()[0]?.["event"]).toBe("invalid_event");
  });
});

describe("correlation IDs", () => {
  it("puts the same single correlation ID on every record of a call logger", () => {
    const out = capture();
    const root = createLogger({ level: "trace", clock: new FakeClock(), sink: out.sink });
    const call = root.child({ correlationId, fields: { call_ref: "tok_DEMO0000000000000001" } });
    call.info("call.connected");
    call.child({ fields: { state: "Authenticating" } }).warn("auth.failed", { attempt: 1 });
    call.error("ticket.failed", { dependency: "ticketing" });
    const records = out.records();
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(record["correlation_id"]).toBe(correlationId);
      expect(Object.keys(record).filter((key) => key === "correlation_id")).toHaveLength(1);
      expect(record["call_ref"]).toBe("tok_DEMO0000000000000001");
    }
  });

  it("does not let fields override the bound correlation ID", () => {
    const out = capture();
    const call = createLogger({ level: "info", clock: new FakeClock(), sink: out.sink }).child({ correlationId });
    call.info("x.y", { correlation_id: "forged" } as LogFields);
    expect(out.records()[0]?.["correlation_id"]).toBe(correlationId);
  });

  it("rejects malformed correlation IDs", () => {
    const out = capture();
    createLogger({ level: "info", clock: new FakeClock(), sink: out.sink }).child({ correlationId: "bad id\n" }).info("x.y");
    expect(out.records()[0]?.["correlation_id"]).toBe("invalid");
  });
});

describe("redaction", () => {
  it.each([
    ["+1 (500) 555-0006", "[phone]"],
    ["call me on 5005550006 please", "call me on [phone] please"],
    ["employee 0427 reporting", "employee [digits] reporting"],
    ["jane.doe@example.invalid", "[email]"],
  ])("redacts %s", (input, expected) => {
    expect(redactString(input)).toBe(expected);
  });

  it("passes service-generated opaque identifiers unchanged", () => {
    expect(redactString("tok_DEMO0000000000000001")).toBe("tok_DEMO0000000000000001");
    expect(redactString(correlationId)).toBe(correlationId);
    expect(redactString(`sha256:${"a".repeat(32)}`)).toBe(`sha256:${"a".repeat(32)}`);
    expect(redactString("tok_short0427")).toBe("tok_short[digits]");
  });

  it("truncates long strings and strips control characters", () => {
    expect(redactString("a".repeat(200))).toBe(`${"a".repeat(128)}[truncated]`);
    expect(redactString("line1\nline2")).toBe("line1 line2");
  });

  it("drops fields that are not on the allowlist and reports only their names", () => {
    const out = capture();
    createLogger({ level: "info", clock: new FakeClock(), sink: out.sink }).info("turn.received", {
      transcript: "There was a fall near the north stair, Jane Doe saw it",
      caller_phone: "+15005550006",
      employee_id: "0427",
      status: "ok",
    });
    const record = out.records()[0] ?? {};
    expect(record["status"]).toBe("ok");
    expect(record["dropped_fields"]).toBe("transcript,caller_phone,employee_id");
    expect(JSON.stringify(record)).not.toMatch(/Jane|north stair|5005550006|0427/);
  });

  it("replaces prose in allowed fields, keeps codes", () => {
    const out = capture();
    createLogger({ level: "info", clock: new FakeClock(), sink: out.sink }).info("x.y", {
      status: "the caller said there was a fall",
      reason_code: "no_match",
      route: "/twiml",
    });
    const record = out.records()[0] ?? {};
    expect(record["status"]).toBe("[text]");
    expect(record["reason_code"]).toBe("no_match");
    expect(record["route"]).toBe("/twiml");
  });

  it("drops objects and arrays even under allowed names", () => {
    const out = capture();
    createLogger({ level: "info", clock: new FakeClock(), sink: out.sink }).info("x.y", {
      status: { text: "Jane Doe" } as unknown as string,
      count: [1, 2] as unknown as number,
    });
    const record = out.records()[0] ?? {};
    expect(record["status"]).toBeUndefined();
    expect(record["count"]).toBeUndefined();
    expect(record["dropped_fields"]).toBe("status,count");
  });

  it("reduces errors to code and name, never the message", () => {
    const out = capture();
    const log = createLogger({ level: "info", clock: new FakeClock(), sink: out.sink });
    log.error("ticket.failed", errorFields(new ExternalFailureError("ticketing", { cause: new Error("token=abc123 for 0427") })));
    log.error("tool.invalid", errorFields(new ValidationError("lookup_employee", ["arguments.employee_id"])));
    log.error("unexpected", errorFields(new Error("caller +15005550006 said hello")));
    const text = out.lines.join("\n");
    expect(text).toContain("SV-EXTERNAL-002");
    expect(text).toContain("SV-VALIDATION-001");
    expect(text).not.toMatch(/abc123|0427|5005550006|hello|employee_id/);
  });
});

describe("log scan", () => {
  // Planted values that must never appear in any output line.
  const planted = ["+15005550006", "5005550006", "0427", "jane.doe@example.invalid", "Jane Doe", "north stair"];

  it("finds no planted personal data in a scripted call's log output", () => {
    const out = capture();
    const root = createLogger({ level: "trace", clock: new FakeClock(), sink: out.sink });
    const call = root.child({ correlationId, fields: { call_ref: "tok_DEMO0000000000000001", tenant_ref: "tok_TENANT00000000000001" } });
    call.info("call.connected", { route: "/twiml", status: "From +15005550006" });
    call.info("consent.ack");
    call.warn("auth.failed", { attempt: 1, status: "entered 0427", reason_code: "no_match" });
    call.debug("turn.received", { transcript: "Jane Doe slipped near the north stair" } as LogFields);
    call.info("slots.updated", { count: 3, status: "location north stair" });
    call.error("ticket.failed", { ...errorFields(new Error("jane.doe@example.invalid")), dependency: "ticketing" });
    call.info("call.ended", { duration_ms: 61000 });
    const scanned = out.lines.join("\n");
    for (const value of planted) expect(scanned).not.toContain(value);
    expect(scanned).not.toContain("slipped");
    expect(scanned).not.toContain("location");
    for (const record of out.records()) expect(record["correlation_id"]).toBe(correlationId);
  });

  it("never outputs a planted phone number, 4-digit ID or email inside arbitrary text (property test)", async () => {
    const secretArbitrary = fc.oneof(
      fc.stringMatching(/^\+1[2-9][0-9]{9}$/),
      fc.stringMatching(/^[0-9]{4}$/),
      fc.stringMatching(/^[a-z]{3,8}@example\.invalid$/),
    );
    const safeText = fc.string({ maxLength: 40 }).map((text) => text.replace(/[0-9@]/g, " "));
    await fc.assert(
      fc.property(safeText, secretArbitrary, safeText, (before, secret, after) => {
        const out = capture();
        const log = createLogger({ level: "info", clock: new FakeClock(), sink: out.sink });
        log.info("x.y", { status: `${before} ${secret} ${after}` });
        log.info("x.y", { status: `${before}${secret}${after}`.replace(/\s/g, "") });
        // Scan every field except the timestamp, whose digits are not caller data.
        return out.records().every((record) => {
          const rest = Object.entries(record).filter(([key]) => key !== "ts");
          return !JSON.stringify(rest).includes(secret);
        });
      }),
      { numRuns: 500 },
    );
  });
});
