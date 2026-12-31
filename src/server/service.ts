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
import { TwilioUsageTriggers } from "../adapters/twilio/usage-triggers.js";
import { OpenAiLlm } from "../adapters/llm/openai.js";
import { EnvSecrets } from "../adapters/secrets/env.js";
import { AwsSecretsManagerSecrets } from "../adapters/secrets/vault.js";
import { InMemorySessionStore, SessionBacking } from "../adapters/session/in-memory.js";
import { systemClock } from "../adapters/system/clock.js";
import { uuidIds } from "../adapters/system/id.js";
import { WebhookTicketing } from "../adapters/ticketing/webhook.js";
import { AnthropicLlm } from "../adapters/llm/anthropic.js";
import { GeminiLlm } from "../adapters/llm/gemini.js";
import { LlmRouter } from "../adapters/llm/router.js";
import { JsmTicketing } from "../adapters/ticketing/jsm.js";
import { TicketingRouter } from "../adapters/ticketing/router.js";
import { ServiceNowTicketing } from "../adapters/ticketing/servicenow.js";
import type { AppConfig } from "../config/index.js";
import { parseSeverityMatrix, type SeverityMatrix } from "../domain/severity.js";
import { LiveCallRegistry } from "../ingress/relay-output.js";
import { createTacIngress, type TacIngress } from "../ingress/tac-ingress.js";
import { createLogger, type Logger } from "../observability/log.js";
import { CallMetrics } from "../observability/metrics.js";
import { CallOrchestrator } from "../orchestrator/call-orchestrator.js";
import { HandoffExecutor } from "../orchestrator/handoff.js";
import { TicketRetryWorker, startTicketRetryLoop } from "../orchestrator/ticket-retry.js";
import { PostgresAuditStore } from "../persistence/audit.js";
import { TenantDatabase } from "../persistence/db.js";
import { PostgresIdempotency } from "../persistence/idempotency.js";
import { PostgresCallRecords, PostgresReportStore, PostgresTranscriptStore } from "../persistence/orchestrator-stores.js";
import { createRepositories } from "../persistence/repositories.js";
import { PostgresRetention, RetentionService, startRetentionLoop } from "../persistence/retention.js";
import { PostgresSegmentLedger, SealService, startSealLoop } from "../persistence/seal.js";
import { createAdminServer, type AdminServer } from "../admin/server.js";
import { PostgresAdminStore } from "../persistence/admin.js";
import { PostgresSsoStates } from "../persistence/sso.js";
import { S3SealStore } from "../persistence/seal-s3.js";
import type { SealStorePort } from "../ports/seal-store.js";
import type { SecretsPort } from "../ports/secrets.js";
import { PostgresTenantResolver } from "../persistence/tenant-resolver.js";
import type { Region, TenantConfig } from "../tenancy/config.js";
import type { TenantContext } from "../tenancy/context.js";
import { ResponderNotifier } from "../adapters/notifier/responder.js";
import { RememberingTenantResolver } from "./tenant-configs.js";
import { PostgresSessionStore } from "../adapters/session/postgres.js";
import { registerJobsRoute, type Job } from "./jobs.js";

/** How often the ticket retry worker looks for due tickets (T-042). The first retry waits 30 s. */
export const TICKET_RETRY_INTERVAL_MS = 15_000;
/** How often expired data is purged (T-044). Retention periods are in days, so hourly is enough. */
export const RETENTION_INTERVAL_MS = 3_600_000;
/** How often full audit segments are sealed to S3 (T-045), when any region has a bucket configured. */
export const SEAL_INTERVAL_MS = 600_000;

/** Severity matrices shipped with the service, by version. Only the synthetic demo matrix so far (D-02). */
export function loadMatrices(rootDirectory: string): ReadonlyMap<string, SeverityMatrix> {
  const demo = parseSeverityMatrix(JSON.parse(readFileSync(join(rootDirectory, "fixtures", "matrix-demo.json"), "utf8")));
  return new Map([[demo.matrix_version, demo]]);
}

export interface Service {
  readonly ingress: TacIngress;
  /** The admin API and dashboard server (SENTINEL_ADMIN_PORT). */
  readonly admin: AdminServer;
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
  /**
   * Tests only: sends every OpenAI-compatible LLM request to this base URL instead of the provider's, for a
   * local fake. The adapter accepts http only for 127.0.0.1 and localhost. Not read from the environment.
   */
  readonly llmBaseUrl?: URL;
}

export function buildService(config: AppConfig, options: ServiceOptions): Service {
  const clock = systemClock;
  const logger = createLogger({ level: config.logLevel, clock, ...(options.logSink === undefined ? {} : { sink: options.logSink }) });
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
  const database = new TenantDatabase(pool);
  const repositories = createRepositories(database);
  const databaseTenants = new PostgresTenantResolver(database);
  const tenants = new RememberingTenantResolver(databaseTenants);
  const configFor = tenants.configFor.bind(tenants);
  // Secret references (T-047, decision 0010): environment variables by default, AWS Secrets Manager when set.
  const secrets: SecretsPort =
    config.secrets.backend === "aws"
      ? AwsSecretsManagerSecrets.create({ awsRegions: config.secrets.awsRegions, tenantPrefixes: config.tenantSecretPrefixes, namePrefix: config.secrets.namePrefix, clock })
      : new EnvSecrets(options.environment, config.tenantSecretPrefixes);
  // Shared session store (decision 0016 B): in memory for one process, PostgreSQL when instances share calls.
  const postgresSessions = config.hosting.sessionStore === "postgres" ? new PostgresSessionStore(database, clock) : undefined;
  const sessions = postgresSessions ?? new InMemorySessionStore(new SessionBacking(), clock);
  const audit = new PostgresAuditStore(database, clock);
  const liveCalls = new LiveCallRegistry();
  // Metrics (T-054, decision 0019): the global meter at this point; a no-op unless startMetricsExport ran first.
  const callMetrics = new CallMetrics();
  callMetrics.observeActiveCalls(() => liveCalls.size);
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
  // The webhook adapter resolves each tenant's ticketing settings from its stored config (no request needed),
  // so the retry worker can use it too. configFor only knows tenants this process resolved, so the worker
  // gets its own lookup from the database list.
  const idempotency = new PostgresIdempotency(database, clock);
  const ticketingFor = async (context: TenantContext) => (await configFor(context)).ticketing;
  const ticketing = new TicketingRouter(ticketingFor, {
    webhook: new WebhookTicketing({ secrets, ticketingFor, logger }),
    // Mock-tested only (D-09, T-043): not yet run against a real ServiceNow or JSM instance.
    servicenow: new ServiceNowTicketing({ secrets, ticketingFor }),
    jsm: new JsmTicketing({ secrets, ticketingFor }),
  });
  // One LLM adapter per provider family (T-049); the router picks it from the verified tenant's config.
  const llmConfigFor = async (context: TenantContext) => (await configFor(context)).llm;
  const openAiLlm = new OpenAiLlm({ secrets, llmConfigFor, residencyFor: configFor, logger, ...(options.llmBaseUrl === undefined ? {} : { baseUrl: options.llmBaseUrl }) });
  const llm = new LlmRouter(llmConfigFor, {
    openai: openAiLlm,
    openrouter: openAiLlm,
    // Mock-tested only (T-049, INT-39): not yet called against the real Anthropic or Gemini API.
    anthropic: new AnthropicLlm({ secrets, llmConfigFor, residencyFor: configFor, logger }),
    gemini: new GeminiLlm({ secrets, llmConfigFor, residencyFor: configFor, logger }),
  });
  const orchestrator = new CallOrchestrator({
    identity: new PostgresIdentity(repositories, secrets, configFor),
    calls: new PostgresCallRecords(repositories),
    llm,
    ticketing,
    tickets: repositories.tickets,

    audit,
    notifier,
    telephony: liveCalls,
    sessions,
    idempotency,
    reports: new PostgresReportStore(repositories),
    transcripts: new PostgresTranscriptStore(repositories),
    clock,
    ids: uuidIds,
    logger,
    matrixFor,
    limits: { maxAuthAttempts: 3, maxConsentTimeouts: 2, maxSilenceTimeouts: 3, maxLowConfidenceTurns: 2 },
    minSpeechConfidence: 0.5,
    // One attempt during the call; the retry worker continues with backoff (T-042, M1 finding F-3).
    maxTicketAttempts: 1,
    employeeLockSeconds: 900,
    tenantFailedIdChecksPerHour: config.limits.tenantFailedIdChecksPerHour,
    sessionTtlSeconds: 3600,
    metrics: callMetrics,
  });

  const ingress = createTacIngress({
    publicBaseUrl: config.publicBaseUrl,
    tenants,
    secrets,
    orchestrator,
    liveCalls,
    ids: uuidIds,
    logger,
    admission: new AdmissionControl({ sessions, audit, logger, clock, limits: config.limits, deploymentRegion: config.deploymentRegion, metrics: callMetrics }),
    // F-09 (decision 0025): unsigned spend callbacks are confirmed with Twilio's REST API for US tenants.
    usageTrigger: { audit, idempotency, metrics: callMetrics, confirm: { triggers: new TwilioUsageTriggers(secrets), sessions, clock } },
    handoff: new HandoffExecutor({ sessions, audit, notifier, matrixFor, logger }),
    sessions,
    clock,
    maxCallSeconds: config.limits.maxCallSeconds,
    host: config.host,
    port: config.port,
    // With scheduled jobs (Vercel Hobby: once a day), each ended call also starts one ticket retry pass.
    // Best effort: leases make an interrupted or overlapping pass safe (decision 0016 D).
    ...(config.hosting.jobs === "cron" ? { onCallEnded: () => void retryWorker.runOnce() } : {}),
  });

  // Durable ticket retries (T-042). The worker's tenant list comes from the database, and the same configs
  // are made known to configFor so the adapters can read each tenant's settings.
  const retryWorker = new TicketRetryWorker({
    tenants: async () => {
      const all = await databaseTenants.listTenants(uuidIds.newId());
      tenants.remember(all);
      return all;
    },
    tickets: repositories.tickets,
    ticketing,
    idempotency,
    audit,
    notifier,
    clock,
    logger,
    metrics: callMetrics,
  });
  // Retention (T-044, decision 0007): an hourly pass over every tenant through purge_expired.
  const retention = new RetentionService({
    store: new PostgresRetention(database),
    audit,
    ids: uuidIds,
    logger,
    tenants: () => databaseTenants.listTenants(uuidIds.newId()),
  });
  let stopRetries: (() => Promise<void>) | undefined;
  let stopRetention: (() => Promise<void>) | undefined;

  // Sealed audit export (T-045, decision 0008): only for regions with a bucket; off when none is configured.
  const sealStores = new Map<Region, SealStorePort>();
  for (const [region, target] of Object.entries(config.auditSeal.targets) as [Region, { awsRegion: string; bucket: string }][]) {
    sealStores.set(region, S3SealStore.create(target, config.auditSeal.expectedBucketOwner));
  }
  const seal =
    sealStores.size === 0
      ? undefined
      : new SealService({
          ledger: new PostgresSegmentLedger(database),
          records: audit,
          storeFor: (region) => sealStores.get(region),
          audit,
          clock,
          logger,
          settings: config.auditSeal,
          tenants: () => databaseTenants.listTenants(uuidIds.newId()),
        });
  let stopSeal: (() => Promise<void>) | undefined;

  // Admin API (T-050, decisions 0011 and 0012): its own server on SENTINEL_ADMIN_PORT. A config change replaces
  // this process's cached tenant config; other instances pick it up on their next resolution.
  const adminStore = new PostgresAdminStore(database);
  const admin = createAdminServer(
    {
      store: adminStore,
      audit,
      segments: new PostgresSegmentLedger(database),
      retention,
      clock,
      ids: uuidIds,
      logger,
      onConfigChanged: (tenant) => {
        tenants.remember([tenant]);
      },
      // Dashboard (T-052): HTML and CSS from the repository, browser scripts from `npm run build`.
      web: {
        staticDir: join(options.rootDirectory, "src", "admin", "web", "static"),
        scriptsDir: join(options.rootDirectory, "dist", "web"),
      },
      ...(config.adminPublicUrl === undefined
        ? {}
        : {
            sso: {
              states: new PostgresSsoStates(database, clock),
              store: adminStore,
              secrets,
              publicUrl: config.adminPublicUrl,
              clock,
              ids: uuidIds,
              logger,
            },
          }),
    },
    { host: config.host, port: config.adminPort },
  );

  // Scheduled jobs (decision 0016 D): timers in this process, or one pass per signed request on the voice server.
  const runsVoice = config.hosting.serviceRole !== "admin";
  const runsAdmin = config.hosting.serviceRole !== "voice";
  const jobs: Job[] = [
    { name: "ticket_retry", run: () => retryWorker.runOnce() },
    { name: "retention", run: () => retention.runOnce() },
    ...(seal === undefined ? [] : [{ name: "audit_seal" as const, run: () => seal.runOnce() }]),
    ...(postgresSessions === undefined
      ? []
      : [
          {
            name: "session_purge" as const,
            run: async () => {
              for (const tenant of await databaseTenants.listTenants(uuidIds.newId())) await postgresSessions.purgeExpired(tenant.context);
            },
          },
        ]),
  ];
  if (config.hosting.jobs === "cron" && runsVoice) {
    if (config.hosting.cronSecret === undefined) throw new RangeError("CRON_SECRET is required when SENTINEL_JOBS is cron");
    registerJobsRoute(ingress.server.fastify, { secret: config.hosting.cronSecret, jobs, logger });
  }

  return {
    ingress,
    admin,
    logger,
    async start() {
      let port = 0;
      if (runsVoice) port = await ingress.start();
      if (runsAdmin) {
        const adminPort = await admin.start();
        if (!runsVoice) port = adminPort;
      }
      if (config.hosting.jobs === "loop") {
        stopRetries = startTicketRetryLoop(retryWorker, TICKET_RETRY_INTERVAL_MS);
        stopRetention = startRetentionLoop(retention, RETENTION_INTERVAL_MS);
        if (seal !== undefined) stopSeal = startSealLoop(seal, SEAL_INTERVAL_MS);
      }
      return port;
    },
    async stop() {
      await stopRetries?.();
      await stopRetention?.();
      await stopSeal?.();
      if (runsAdmin) await admin.stop();
      if (runsVoice) await ingress.stop();
      await notifier.drain();
      await pool.end();
    },
  };
}
