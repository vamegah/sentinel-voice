// Composition of the voice service for local and demo runs (M2; decision 0005). Wires the TAC ingress to the
// call orchestrator and the real adapters:
//   PostgreSQL: tenants, calls, reports, transcripts, audit chain, idempotency, employees (RLS per tenant)
//   environment secrets (EnvSecrets), OpenAI-compatible LLM (OpenAI or OpenRouter), webhook ticketing
// and two pieces that are not production-grade yet, labeled as such:
//   - InMemorySessionStore: call state and limits live in this process, so run ONE instance (OQ-34 decides
//     the shared Redis-compatible store that D-16 needs for more).
//   (Responder notices: ResponderNotifier, stored for the dashboard and sent to the tenant webhook, T-041.)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { AdmissionControl } from "../abuse/admission.js";
import { PostgresIdentity } from "../adapters/identity/postgres.js";
import { OpenAiLlm } from "../adapters/llm/openai.js";
import { EnvSecrets } from "../adapters/secrets/env.js";
import { InMemorySessionStore, SessionBacking } from "../adapters/session/in-memory.js";
import { systemClock } from "../adapters/system/clock.js";
import { uuidIds } from "../adapters/system/id.js";
import { WebhookTicketing } from "../adapters/ticketing/webhook.js";
import type { AppConfig } from "../config/index.js";
import { parseSeverityMatrix, type SeverityMatrix } from "../domain/severity.js";
import { LiveCallRegistry } from "../ingress/relay-output.js";
import { createTacIngress, type TacIngress } from "../ingress/tac-ingress.js";
import { createLogger, type Logger } from "../observability/log.js";
import { CallOrchestrator } from "../orchestrator/call-orchestrator.js";
import { HandoffExecutor } from "../orchestrator/handoff.js";
import { PostgresAuditStore } from "../persistence/audit.js";
import { TenantDatabase } from "../persistence/db.js";
import { PostgresIdempotency } from "../persistence/idempotency.js";
import { PostgresCallRecords, PostgresReportStore, PostgresTranscriptStore } from "../persistence/orchestrator-stores.js";
import { createRepositories } from "../persistence/repositories.js";
import { PostgresTenantResolver } from "../persistence/tenant-resolver.js";
import type { TenantConfig } from "../tenancy/config.js";
import { ResponderNotifier } from "../adapters/notifier/responder.js";
import { RememberingTenantResolver } from "./tenant-configs.js";

/** Severity matrices shipped with the service, by version. Only the synthetic demo matrix so far (D-02). */
export function loadMatrices(rootDirectory: string): ReadonlyMap<string, SeverityMatrix> {
  const demo = parseSeverityMatrix(JSON.parse(readFileSync(join(rootDirectory, "fixtures", "matrix-demo.json"), "utf8")));
  return new Map([[demo.matrix_version, demo]]);
}

export interface Service {
  readonly ingress: TacIngress;
  readonly logger: Logger;
  /** Starts listening; returns the bound port. */
  start(): Promise<number>;
  stop(): Promise<void>;
}

export interface ServiceOptions {
  /** Repository root, for the severity matrices. */
  readonly rootDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly logSink?: (line: string) => void;
}

export function buildService(config: AppConfig, options: ServiceOptions): Service {
  const clock = systemClock;
  const logger = createLogger({ level: config.logLevel, clock, ...(options.logSink === undefined ? {} : { sink: options.logSink }) });
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
  const database = new TenantDatabase(pool);
  const repositories = createRepositories(database);
  const tenants = new RememberingTenantResolver(new PostgresTenantResolver(database));
  const configFor = tenants.configFor.bind(tenants);
  const secrets = new EnvSecrets(options.environment, config.tenantSecretPrefixes);
  const sessions = new InMemorySessionStore(new SessionBacking(), clock);
  const audit = new PostgresAuditStore(database, clock);
  const liveCalls = new LiveCallRegistry();
  const matrices = loadMatrices(options.rootDirectory);
  const matrixFor = (tenant: TenantConfig): SeverityMatrix => {
    const matrix = matrices.get(tenant.severity_matrix_version);
    if (matrix === undefined) throw new RangeError("no severity matrix for the tenant's matrix version");
    return matrix;
  };

  const notifier = new ResponderNotifier({
    store: repositories.notices,
    reports: {
      slots: async (context, reportId) => (await repositories.reports.get(context, reportId))?.slots,
      transcript: async (context, reportId) => (await repositories.transcripts.list(context, reportId)).map((segment) => segment.text),
    },
    secrets,
    configFor,
    clock,
    logger,
  });
  const orchestrator = new CallOrchestrator({
    identity: new PostgresIdentity(repositories, secrets, configFor),
    calls: new PostgresCallRecords(repositories),
    llm: new OpenAiLlm({ secrets, llmConfigFor: async (context) => (await configFor(context)).llm, logger }),
    ticketing: new WebhookTicketing({ secrets, ticketingFor: async (context) => (await configFor(context)).ticketing, logger }),
    audit,
    notifier,
    telephony: liveCalls,
    sessions,
    idempotency: new PostgresIdempotency(database, clock),
    reports: new PostgresReportStore(repositories),
    transcripts: new PostgresTranscriptStore(repositories),
    clock,
    ids: uuidIds,
    logger,
    matrixFor,
    limits: { maxAuthAttempts: 3, maxConsentTimeouts: 2, maxSilenceTimeouts: 3, maxLowConfidenceTurns: 2 },
    minSpeechConfidence: 0.5,
    maxTicketAttempts: 3,
    employeeLockSeconds: 900,
    sessionTtlSeconds: 3600,
  });

  const ingress = createTacIngress({
    publicBaseUrl: config.publicBaseUrl,
    tenants,
    secrets,
    orchestrator,
    liveCalls,
    ids: uuidIds,
    logger,
    admission: new AdmissionControl({ sessions, audit, logger, limits: config.limits }),
    handoff: new HandoffExecutor({ sessions, audit, notifier, matrixFor, logger }),
    sessions,
    clock,
    maxCallSeconds: config.limits.maxCallSeconds,
    host: config.host,
    port: config.port,
  });

  return {
    ingress,
    logger,
    start: () => ingress.start(),
    async stop() {
      await ingress.stop();
      await notifier.drain();
      await pool.end();
    },
  };
}
