// T-041: the responder notifier. In-memory notice store and report reader; webhook delivery to the local
// receiver (scripts/dev/ticket-receiver.ts), which checks the signature and the responder-notice contract.
// Acceptance: the responder record exists before the dial (checked at the moment the end message is sent).
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTicketReceiver, listen } from "../../scripts/dev/ticket-receiver.js";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { noticeIdFor, ResponderNotifier, type DeliveryStatus, type NoticeStore, type StoredNotice } from "../../src/adapters/notifier/responder.js";
import { createLogger } from "../../src/observability/log.js";
import { CallOrchestrator } from "../../src/orchestrator/call-orchestrator.js";
import type { OutboundAction } from "../../src/ports/telephony.js";
import { parseTenantConfig, type TenantConfig } from "../../src/tenancy/config.js";
import type { TenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig } from "../fixtures/tenants.js";
import { contextA, createHarness, extract } from "../orchestrator/harness.js";

const key = "synthetic-notice-key-0123456789";
const reportId = "9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b";
const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const configWith = parseTenantConfig(demoTenantConfig({ notifier: { kind: "webhook", endpoint_ref: "secret:tenants/a/notice-url", credentials_ref: "secret:tenants/a/notice-key" } }));
const configWithout = parseTenantConfig(demoTenantConfig());

class MemoryNoticeStore implements NoticeStore {
  readonly rows = new Map<string, StoredNotice>();
  insert(context: TenantContext, notice: StoredNotice): Promise<boolean> {
    const duplicate = [...this.rows.values()].some((row) => row.reportId === notice.reportId && row.reasonCode === notice.reasonCode);
    if (duplicate) return Promise.resolve(false);
    this.rows.set(`${context.tenantId}|${notice.noticeId}`, notice);
    return Promise.resolve(true);
  }
  setDelivery(context: TenantContext, noticeId: string, status: DeliveryStatus): Promise<void> {
    const key = `${context.tenantId}|${noticeId}`;
    const row = this.rows.get(key);
    if (row !== undefined) this.rows.set(key, { ...row, deliveryStatus: status });
    return Promise.resolve();
  }
}

describe("ResponderNotifier", () => {
  const printed: string[] = [];
  const receiver = createTicketReceiver(key, process.cwd(), (line) => printed.push(line));
  let server: Server;
  let url = "";
  const lines: string[] = [];

  beforeAll(async () => {
    server = await listen(receiver, 0);
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/notices`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function notifier(options: { config?: TenantConfig; url?: string; key?: string; fetch?: typeof fetch } = {}) {
    const store = new MemoryNoticeStore();
    const values = new Map([
      ["secret:tenants/a/notice-url", options.url ?? url],
      ["secret:tenants/a/notice-key", options.key ?? key],
    ]);
    const instance = new ResponderNotifier({
      store,
      reports: {
        slots: () => Promise.resolve({ location: "Tank farm", hazard_type: "chemical leak", immediate_risk: "yes" }),
        transcript: () => Promise.resolve(["there is a chemical leak at the tank farm", "[name] is still inside"]),
      },
      secrets: { resolve: (_context, reference) => (values.has(reference) ? Promise.resolve(values.get(reference) ?? "") : Promise.reject(new Error("missing"))) },
      configFor: () => Promise.resolve(options.config ?? configWith),
      clock: new FakeClock("2027-01-02T10:00:00.000Z"),
      logger: createLogger({ level: "trace", clock: new FakeClock(), sink: (line) => lines.push(line) }),
      timeoutMs: 1000,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    return { store, instance };
  }

  const notice = { reportId, correlationId, severityLevel: "S1" as const, reasonCode: "critical_incident" as const };

  it("stores the notice, then delivers a contract-valid, signed notice to the webhook", async () => {
    const { store, instance } = notifier();
    await instance.notifyResponder(contextA, notice);
    const id = noticeIdFor(contextA.tenantId, reportId, "critical_incident");
    expect(store.rows.get(`${contextA.tenantId}|${id}`)?.deliveryStatus).toBe("recorded");
    await instance.drain();
    expect(store.rows.get(`${contextA.tenantId}|${id}`)?.deliveryStatus).toBe("delivered");
    const received = receiver.notices.get(id);
    expect(received?.["incident"]).toEqual({ location: "Tank farm", hazard_type: "chemical leak", immediate_risk: "yes" });
    expect(received?.["transcript"]).toEqual(["there is a chemical leak at the tank farm", "[name] is still inside"]);
    expect(printed.at(-1)).toBe(`notice critical_incident severity=S1 fields=3 transcript_turns=2 report=${reportId}`);
  });

  it("returns before a slow webhook answers", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowFetch: typeof fetch = async () => {
      await gate;
      return new Response("{}", { status: 200 });
    };
    const { store, instance } = notifier({ fetch: slowFetch });
    await instance.notifyResponder(contextA, notice);
    expect([...store.rows.values()][0]?.deliveryStatus).toBe("recorded");
    release();
    await instance.drain();
    expect([...store.rows.values()][0]?.deliveryStatus).toBe("delivered");
  });

  it("stores and sends one notice per report and reason, even when called again", async () => {
    let sent = 0;
    const countingFetch: typeof fetch = () => {
      sent += 1;
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    const { store, instance } = notifier({ fetch: countingFetch });
    await instance.notifyResponder(contextA, notice);
    await instance.notifyResponder(contextA, notice);
    await instance.notifyResponder(contextA, { ...notice, reasonCode: "handoff_failed" });
    await instance.drain();
    expect(store.rows.size).toBe(2);
    expect(sent).toBe(2);
  });

  it("records not_configured, and sends nothing, for a tenant without a notification webhook", async () => {
    let sent = 0;
    const { store, instance } = notifier({ config: configWithout, fetch: () => ((sent += 1), Promise.resolve(new Response("{}"))) });
    await instance.notifyResponder(contextA, notice);
    await instance.drain();
    expect([...store.rows.values()][0]?.deliveryStatus).toBe("not_configured");
    expect(sent).toBe(0);
  });

  it.each([
    ["a wrong signing key", { key: "wrong-key-0123456789abcdef" }],
    ["an unreachable endpoint", { url: "http://127.0.0.1:1/notices" }],
    ["a non-https remote endpoint", { url: "http://notices.example.test/x" }],
  ])("marks the notice failed for %s", async (_label, options) => {
    const { store, instance } = notifier(options);
    await instance.notifyResponder(contextA, notice);
    await instance.drain();
    expect([...store.rows.values()][0]?.deliveryStatus).toBe("failed");
  });

  it("keeps report text, transcript and keys out of the log", () => {
    const logs = lines.join("\n");
    for (const value of ["Tank farm", "chemical leak", key]) expect(logs).not.toContain(value);
  });
});

describe("responder record before the dial (T-041 acceptance)", () => {
  it("has stored the notice when the orchestrator sends the end message that starts the dial", async () => {
    const h = createHarness({ llm: [extract({ location: "Tank farm", hazard_type: "chemical leak", immediate_risk: "yes" })] });
    const store = new MemoryNoticeStore();
    const notifierInstance = new ResponderNotifier({
      store,
      reports: { slots: () => Promise.resolve({}), transcript: () => Promise.resolve([]) },
      secrets: { resolve: () => Promise.reject(new Error("none")) },
      configFor: () => Promise.resolve(configWithout),
      clock: h.clock,
      logger: h.deps.logger,
    });
    const recordsAtEnd: number[] = [];
    const telephony = {
      send: (_callRef: string, action: OutboundAction) => {
        if (action.kind === "end" && action.handoffData !== undefined) recordsAtEnd.push(store.rows.size);
        return Promise.resolve();
      },
    };
    const orchestrator = new CallOrchestrator({ ...h.deps, notifier: notifierInstance, telephony });
    for (const event of new CallScript().connected().dtmf("1").dtmf("0427").speech("chemical leak at the tank farm").build()) {
      await orchestrator.handle(contextA, configWithout, "CALLDEMO0001", event);
    }
    expect(recordsAtEnd).toEqual([1]);
  });

  it("still starts the dial when the notice cannot be stored", async () => {
    const h = createHarness({ llm: [extract({ location: "Tank farm", hazard_type: "chemical leak", immediate_risk: "yes" })] });
    h.notifier.faults.plan("notify", "error");
    const outcomes = await h.run(new CallScript().connected().dtmf("1").dtmf("0427").speech("chemical leak at the tank farm").build());
    expect(outcomes.at(-1)).toEqual({ status: "handled", state: "Escalated" });
    expect(h.telephony.sent.at(-1)?.action).toMatchObject({ kind: "end" });
  });
});
