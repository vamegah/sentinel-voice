// Test harness for scripted calls (T-023): wires the orchestrator to the deterministic fakes. All data is
// synthetic. The Account SIDs come from tests/fixtures/tenants.ts (built at runtime).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { InMemoryIdempotency } from "../../src/adapters/fakes/idempotency.js";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import {
  FakeAudit,
  FakeCallRecords,
  FakeIdentity,
  FakeNotifier,
  FakeReportStore,
  FakeTelephony,
  FakeTicketLedger,
  FakeTicketing,
  FakeTranscriptStore,
  ScriptedLlm,
  type FakeEmployee,
} from "../../src/adapters/fakes/services.js";
import { InMemorySessionStore, SessionBacking } from "../../src/adapters/session/in-memory.js";
import { parseSeverityMatrix } from "../../src/domain/severity.js";
import { createLogger } from "../../src/observability/log.js";
import type { CallMetrics } from "../../src/observability/metrics.js";
import type { CallTracing } from "../../src/observability/trace.js";
import { CallOrchestrator, type HandleOutcome, type OrchestratorDependencies } from "../../src/orchestrator/call-orchestrator.js";
import type { LlmResponse } from "../../src/ports/services.js";
import type { InboundCallEvent } from "../../src/ports/telephony.js";
import { parseTenantConfig, type TenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext, type TenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";

export const matrix = parseSeverityMatrix(JSON.parse(readFileSync(join(process.cwd(), "fixtures", "matrix-demo.json"), "utf8")));
export const configA: TenantConfig = parseTenantConfig(demoTenantConfig());
export const configB: TenantConfig = parseTenantConfig(demoTenantConfigB());
export const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
export const contextA: TenantContext = issueTenantContext({ tenantId: configA.tenant_id, tenantRef: configA.tenant_ref, region: configA.region, correlationId });
export const contextB: TenantContext = issueTenantContext({ tenantId: configB.tenant_id, tenantRef: configB.tenant_ref, region: configB.region, correlationId });

export const employeeA: FakeEmployee = { employeeId: "0427", employeeToken: "tok_EMPA0000000000000001", displayName: "Jane Doe" };

export const extract = (args: Record<string, unknown>): LlmResponse => ({ toolCalls: [{ tool: "extract_incident_fields", arguments: args }] });
export const classify = (level: string): unknown => ({ tool: "classify_severity", arguments: { proposed_level: level } });

export function createHarness(
  options: {
    llm?: readonly LlmResponse[];
    directory?: Record<string, FakeEmployee[]>;
    backing?: SessionBacking;
    clock?: FakeClock;
    tracing?: CallTracing;
    metrics?: CallMetrics;
    monotonicMs?: () => number;
    tenantFailedIdChecksPerHour?: number;
  } = {},
) {
  const clock = options.clock ?? new FakeClock("2027-01-02T10:00:00.000Z");
  const logLines: string[] = [];
  const fakes = {
    identity: new FakeIdentity(options.directory ?? { [contextA.tenantId]: [employeeA], [contextB.tenantId]: [] }),
    calls: new FakeCallRecords(),
    llm: new ScriptedLlm(options.llm ?? []),
    ticketing: new FakeTicketing(),
    audit: new FakeAudit(),
    notifier: new FakeNotifier(),
    telephony: new FakeTelephony(),
    reports: new FakeReportStore(),
    transcripts: new FakeTranscriptStore(),
    tickets: new FakeTicketLedger(),
  };
  const backing = options.backing ?? new SessionBacking();
  const deps: OrchestratorDependencies = {
    ...fakes,
    sessions: new InMemorySessionStore(backing, clock),
    idempotency: new InMemoryIdempotency(),
    clock,
    ids: new SequentialIds("9e8d7c6b-5a4f-4e3d-9c2b"),
    logger: createLogger({ level: "trace", clock, sink: (line) => logLines.push(line) }),
    matrixFor: () => matrix,
    limits: { maxAuthAttempts: 3, maxConsentTimeouts: 2, maxSilenceTimeouts: 3, maxLowConfidenceTurns: 2 },
    minSpeechConfidence: 0.5,
    maxTicketAttempts: 1,
    employeeLockSeconds: 900,
    sessionTtlSeconds: 900,
    ...(options.tracing === undefined ? {} : { tracing: options.tracing }),
    ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
    ...(options.monotonicMs === undefined ? {} : { monotonicMs: options.monotonicMs }),
    ...(options.tenantFailedIdChecksPerHour === undefined ? {} : { tenantFailedIdChecksPerHour: options.tenantFailedIdChecksPerHour }),
  };
  const orchestrator = new CallOrchestrator(deps);
  async function run(events: readonly InboundCallEvent[], callSid = "CALLDEMO0001", context = contextA, config = configA): Promise<HandleOutcome[]> {
    const outcomes: HandleOutcome[] = [];
    for (const event of events) outcomes.push(await orchestrator.handle(context, config, callSid, event));
    return outcomes;
  }
  const said = () => fakes.telephony.sent.filter((entry) => entry.action.kind === "say").map((entry) => (entry.action.kind === "say" ? entry.action.text : ""));
  return { ...fakes, deps, orchestrator, run, clock, backing, logLines, said };
}
