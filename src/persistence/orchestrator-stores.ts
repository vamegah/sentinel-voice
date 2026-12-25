// PostgreSQL implementations of the orchestrator's storage ports (T-031; M1 gate finding F-2).
// The repositories in repositories.ts use storage-shaped names (calls.startOrGet, reports.save,
// transcripts.append); these classes adapt them to CallRecordPort, ReportStorePort and TranscriptStorePort,
// so the orchestrator runs unchanged on PostgreSQL. Audit and idempotency already implement their ports
// (PostgresAuditStore, PostgresIdempotency).
import type { RedactedText } from "../domain/redact.js";
import type { CallRecordPort, ReportStorePort, StoredReport, TranscriptStorePort } from "../ports/services.js";
import type { TenantContext } from "../tenancy/context.js";
import type { createRepositories } from "./repositories.js";

type Repositories = ReturnType<typeof createRepositories>;

export class PostgresCallRecords implements CallRecordPort {
  constructor(private readonly repositories: Repositories) {}

  startCall(context: TenantContext, call: { proposedCallId: string; callSid: string; startedAt: Date }): Promise<string> {
    return this.repositories.calls.startOrGet(context, { callId: call.proposedCallId, callSid: call.callSid, startedAt: call.startedAt });
  }

  async finishCall(context: TenantContext, callId: string, finalState: string, endedAt: Date): Promise<void> {
    await this.repositories.calls.finish(context, callId, finalState, endedAt);
  }
}

export class PostgresReportStore implements ReportStorePort {
  constructor(private readonly repositories: Repositories) {}

  saveReport(context: TenantContext, report: StoredReport, at: Date): Promise<void> {
    return this.repositories.reports.save(context, report, at);
  }
}

export class PostgresTranscriptStore implements TranscriptStorePort {
  constructor(private readonly repositories: Repositories) {}

  appendSegment(context: TenantContext, segment: { callId: string; seq: number; text: RedactedText; at: Date; expiresAt: Date }): Promise<void> {
    return this.repositories.transcripts.append(context, segment);
  }
}
