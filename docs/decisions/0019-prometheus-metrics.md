# 0019 Prometheus metrics and alert rules (T-054, R-16)
Date: 2026-12-29. Status: ACCEPTED. Approver: product owner, 2026-12-29 (metrics package option A: OpenTelemetry metrics SDK and Prometheus exporter, line 2; rule validation options 1 and 2: promtool in CI plus a unit test with the `yaml` package).
## Context
Requirements 4.6 and 6 ask for Prometheus metrics and alerting on p95 latency and ticket-creation failure rate. The design lists a turn latency histogram (SLO-1, D-11), ticket success and retry counters, audit write failures, active calls, rate-limit rejections and auth failures, with an internal-only scrape endpoint. `prom-client` is deprecated on npm; `@prometheus-io/client` is new (0.16); line 3 of the OpenTelemetry exporter needs Node 22.15.0 or later (INT-45).
## Decision
- **A. Packages:** `@opentelemetry/sdk-metrics` 2.12.2 and `@opentelemetry/exporter-prometheus` 0.223.3, on the same `@opentelemetry/api` 1.9.1 as the traces (decision 0018). Dev only: `yaml` 2.9.1.
- **B. Metrics** (`src/observability/metrics.ts`), named as Prometheus shows them: `sv_turn_latency_seconds` (histogram, buckets 0.1 to 10 s around 1.2 s), `sv_tickets_total{outcome, path}`, `sv_ticket_retries_total{outcome}`, `sv_audit_write_failures_total`, `sv_active_calls` (gauge, per process), `sv_calls_rejected_total{reason_code}`, `sv_auth_failures_total{reason_code}`; every series also has `tenant_ref`.
- **C. Labels:** fixed names; every value from a closed list of codes, tenant tokens by shape, anything else becomes `other`. No phone number, call ID, employee ID or free text can be a label value.
- **D. SLO-1 measurement:** in the call orchestrator, from the start of handling a final caller transcript in the Collecting or Confirming state to the first response text sent to the telephony output (monotonic clock). Ingress time before the orchestrator is not included.
- **E. Endpoint:** off by default. With `SENTINEL_METRICS_PORT` set, the exporter's own server listens on `127.0.0.1:<port>/metrics` only; `target_info` is left out. Started in `src/server/main.ts` before the service is built, because the metrics API has no proxy for a provider registered later.
- **F. Alert rules** (`ops/alerts.yml`): p95 turn latency above 1.2 s over 1 h with at least 50 turns; more than 5% of in-call ticket deliveries not acknowledged over 1 h (at least 10); any dead-lettered ticket; any failed audit write. Checked by `promtool check rules` in CI (`prom/prometheus` v3.17.0 pinned by digest) and by `tests/observability/alerts.test.ts`, which fails if a rule uses a metric name the code does not produce.
## Consequences
- A ticket failure alert counts first attempts during calls.
- Addendum 2026-12-29 (owner approved the open finding "no SLO-2 alert rule"): `sv_ticket_ack_delay_seconds` (histogram, buckets 1 to 7200 s with 300 as a bound) records each ticket once when it is acked, during the call or by the retry worker, measured from the ticket's stored `created_at`. Rule `SentinelVoiceTicketAckSLOBreached`: acked within 300 s divided by `sv_tickets_total` over 24 h below 0.995 (target from the requirements, window from D-11). A ticket acked after the window it was finalized in is counted in the later window; this is an approximation, stated in `ops/alerts.yml`.
- On Vercel each function instance has its own counters and no scrape endpoint; metrics there would need OTLP push, a separate decision.
- Thresholds are starting values, not tuned on traffic.
## Alternatives considered
- `@prometheus-io/client` 0.16.1: exact names, but a young 0.x package and a second instrumentation API next to OpenTelemetry.
- `prom-client`: deprecated.
- Scrape route on the admin or voice server: the exporter's loopback server keeps metrics off the public routes.
- Only one rule check: promtool alone misses renamed metrics; the yaml test alone misses PromQL errors.
## Not verified
- Scrape by a real Prometheus and Alertmanager delivery. (`promtool check rules` passes locally: "SUCCESS: 4 rules found".)
