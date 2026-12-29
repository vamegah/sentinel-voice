// T-056: export encoders and column allowlist (src/admin/export.ts, decision 0017). Synthetic data only.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  EXPORT_ROW_LIMIT,
  auditColumns,
  auditRecord,
  csvCell,
  encodeExport,
  exportRequestSchema,
  ticketColumns,
  ticketRecord,
  toCsv,
} from "../../src/admin/export.js";
import type { TicketExportRow } from "../../src/persistence/admin.js";
import type { AuditRecord } from "../../src/domain/audit-chain.js";

const freeText = "Spill near bay 4, Alex Demo called 555-0100";

function ticket(overrides: Partial<Record<string, unknown>> = {}): TicketExportRow {
  return {
    summary: {
      reportId: "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d",
      idempotencyKey: "a".repeat(64),
      reference: "SV-0001",
      status: "acked",
      severityLevel: "S2",
      escalated: false,
      reviewFlag: true,
      createdAt: new Date("2027-01-02T10:00:00.000Z"),
    },
    payload: {
      reporter_token: "tok_DEMOEMPLOYEE00000001",
      severity: { level: "S2", matrix_version: "1.0.0", review_flag: true },
      incident: {
        location: freeText,
        hazard_type: freeText,
        corrective_action_taken: freeText,
        summary: freeText,
        regulatory_category: freeText,
        immediate_risk: "yes",
        people_involved: { count: 3, injured_count: 1, injury_type: "first_aid" },
      },
      transcript: freeText,
      ...overrides,
    },
  };
}

const audit: AuditRecord = {
  schema_version: "1.0.0",
  seq: 7,
  tenant_id: "5e1d0c4b-7a2f-4c9e-8b3d-1f6a2e9c0d47",
  correlation_id: "6f1d0c4b-7a2f-4c9e-8b3d-1f6a2e9c0d47",
  event_type: "config_change",
  event_key: "config.1",
  actor: "tok_DASHUSER0000000001",
  payload: { relay: true, change: "tenant_config" },
  created_at: "2027-01-02T10:00:00.000Z",
  prev_hash: "0".repeat(64),
  hash: "f".repeat(64),
};

describe("export request", () => {
  it("accepts the contract's fields only and an ordered range", () => {
    expect(exportRequestSchema.safeParse({ kind: "tickets", format: "csv" }).success).toBe(true);
    expect(exportRequestSchema.safeParse({ kind: "audit", format: "json", from: "2027-01-01T00:00:00Z", to: "2027-01-02T00:00:00.000Z" }).success).toBe(true);
    for (const bad of [
      {},
      { kind: "tickets" },
      { kind: "users", format: "csv" },
      { kind: "tickets", format: "xlsx" },
      { kind: "tickets", format: "csv", tenant_id: "5e1d0c4b-7a2f-4c9e-8b3d-1f6a2e9c0d47" },
      { kind: "tickets", format: "csv", from: "yesterday" },
      { kind: "tickets", format: "csv", from: "2027-01-02T00:00:00Z", to: "2027-01-01T00:00:00Z" },
    ]) {
      expect(exportRequestSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("ticket columns", () => {
  it("exports the allowlisted facts and never free text or transcripts", () => {
    const record = ticketRecord(ticket());
    expect(Object.keys(record)).toEqual([...ticketColumns]);
    expect(record).toMatchObject({ reference: "SV-0001", severity_level: "S2", matrix_version: "1.0.0", review_flag: true, immediate_risk: "yes", people_count: 3, injured_count: 1, injury_type: "first_aid" });
    const csv = encodeExport({ kind: "tickets", format: "csv" }, [record], new Date("2027-01-02T11:00:00.000Z")).body;
    const json = encodeExport({ kind: "tickets", format: "json" }, [record], new Date("2027-01-02T11:00:00.000Z")).body;
    for (const file of [csv, json]) {
      expect(file).not.toContain("Spill");
      expect(file).not.toContain("Alex");
      expect(file).not.toContain("555");
    }
  });

  it("drops stored values that do not have the expected shape", () => {
    const record = ticketRecord(
      ticket({
        reporter_token: "Alex Demo",
        severity: { level: "S2", matrix_version: "=cmd" },
        incident: { immediate_risk: "maybe", people_involved: { count: "3", injury_type: "broken arm" } },
      }),
    );
    expect(record.reporter_token).toBeUndefined();
    expect(record.matrix_version).toBeUndefined();
    expect(record.immediate_risk).toBeUndefined();
    expect(record.people_count).toBeUndefined();
    expect(record.injury_type).toBeUndefined();
  });
});

describe("audit columns", () => {
  it("keeps the chain fields and the payload as canonical JSON", () => {
    const record = auditRecord(audit);
    expect(Object.keys(record)).toEqual([...auditColumns]);
    expect(record.payload).toBe('{"change":"tenant_config","relay":true}');
    expect(record.call_id).toBeUndefined();
  });
});

describe("CSV", () => {
  it("quotes per RFC 4180 and neutralizes spreadsheet formulas", () => {
    expect(csvCell(undefined)).toBe("");
    expect(csvCell(12)).toBe("12");
    expect(csvCell(true)).toBe("true");
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell(" padded")).toBe('" padded"');
    for (const formula of ["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx"]) expect(csvCell(formula).replace(/^"/, "").startsWith("'")).toBe(true);
    // Negative numbers are numbers, not text a spreadsheet would evaluate as a formula.
    expect(csvCell(-1)).toBe("-1");
  });

  it("writes a header and CRLF rows, and every cell survives a round trip", async () => {
    expect(toCsv(["a", "b"], [{ a: "x", b: 1 }])).toBe("a,b\r\nx,1\r\n");
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 40 }), async (value) => {
        const cell = csvCell(value);
        const unquoted = cell.startsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell;
        const original = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
        expect(unquoted).toBe(original);
        await Promise.resolve();
      }),
      { numRuns: 1000 },
    );
  });
});

describe("files", () => {
  it("names the file by kind, time and format, with the matching content type", () => {
    const now = new Date("2027-01-02T11:22:33.456Z");
    expect(encodeExport({ kind: "audit", format: "csv" }, [], now)).toEqual({ body: `${auditColumns.join(",")}\r\n`, contentType: "text/csv; charset=utf-8", fileName: "sentinelvoice-audit-20270102T112233Z.csv" });
    expect(encodeExport({ kind: "tickets", format: "json" }, [], now)).toEqual({ body: "[]", contentType: "application/json; charset=utf-8", fileName: "sentinelvoice-tickets-20270102T112233Z.json" });
    expect(EXPORT_ROW_LIMIT).toBe(10_000);
  });
});
