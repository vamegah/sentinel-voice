// T-054: ops/alerts.yml against the metrics the service exposes (decision 0019). PromQL syntax is checked by
// `promtool check rules` in CI (.github/workflows/ci.yml); this test catches a rule using a metric name the
// code does not produce, or a malformed rule file, in the default offline run.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { exposedSeriesNames } from "../../src/observability/metrics.js";

interface Rule {
  alert?: unknown;
  expr?: unknown;
  for?: unknown;
  labels?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

const file = parse(readFileSync(join(process.cwd(), "ops", "alerts.yml"), "utf8")) as { groups?: { name?: unknown; rules?: Rule[] }[] };
const rules = (file.groups ?? []).flatMap((group) => group.rules ?? []);

describe("alert rules", () => {
  it("has one group of well-formed alerting rules with unique names", () => {
    expect(file.groups).toHaveLength(1);
    expect(file.groups?.[0]?.name).toBe("sentinelvoice");
    expect(rules.length).toBeGreaterThanOrEqual(4);
    const names = rules.map((rule) => rule.alert);
    expect(new Set(names).size).toBe(names.length);
    for (const rule of rules) {
      expect(typeof rule.alert).toBe("string");
      expect(String(rule.alert)).toMatch(/^SentinelVoice[A-Za-z0-9]+$/);
      expect(typeof rule.expr).toBe("string");
      expect(["warning", "critical"]).toContain(rule.labels?.["severity"]);
      expect(typeof rule.annotations?.["summary"]).toBe("string");
      if (rule.for !== undefined) expect(String(rule.for)).toMatch(/^[0-9]+[smh]$/);
    }
  });

  it("uses only metric names the service exposes", () => {
    const exposed = new Set(exposedSeriesNames());
    for (const rule of rules) {
      const used = [...String(rule.expr).matchAll(/\bsv_[a-z0-9_]+/g)].map((match) => match[0]);
      expect(used.length, String(rule.alert)).toBeGreaterThan(0);
      for (const name of used) expect(exposed.has(name), `${String(rule.alert)}: ${name}`).toBe(true);
    }
  });

  it("covers the design's alerts: p95 turn latency at 1.2 s and ticket failures", () => {
    const exprs = rules.map((rule) => String(rule.expr)).join("\n");
    expect(exprs).toMatch(/histogram_quantile\(0\.95,[^\n]*sv_turn_latency_seconds_bucket/);
    expect(exprs).toContain("> 1.2");
    expect(exprs).toContain('sv_tickets_total{outcome="not_acked"}');
    expect(exprs).toContain('sv_ticket_retries_total{outcome="dead"}');
  });

  it("expresses SLO-2: acked within 300 s over tickets finalized, per 24 h, below 99.5%", () => {
    const rule = rules.find((entry) => entry.alert === "SentinelVoiceTicketAckSLOBreached");
    const expr = String(rule?.expr);
    expect(expr).toContain('sv_ticket_ack_delay_seconds_bucket{le="300"}[24h]');
    expect(expr).toContain("sum(increase(sv_tickets_total[24h]))");
    expect(expr).toContain("< 0.995");
  });
});
