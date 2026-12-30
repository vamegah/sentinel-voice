# 0018 OpenTelemetry lifecycle spans (T-053, R-15)
Date: 2026-12-29. Status: ACCEPTED. Approver: product owner, 2026-12-29 (T-053 first among the M4 offline items; "the full set" of runtime packages: API, tracing SDK, OTLP/HTTP exporter; "line 2" of the OpenTelemetry JS packages).
## Context
Requirements 4.6 ask for OpenTelemetry traces for every call lifecycle (inbound, auth, conversation, extraction, ticket creation, audit write), and the design lists spans for inbound, consent, auth, conversation turn, extraction, rules, ticket, audit write and handoff, with no personal data in spans. The tracing SDK the owner first approved, `@opentelemetry/sdk-trace-base`, is deprecated in favour of `@opentelemetry/sdk-trace`, and the current OpenTelemetry JS line (3.x) needs Node 22.15.0 or later, above this project's minimum (INT-44).
## Decision
- **A. Packages:** line 2: `@opentelemetry/api` 1.9.1, `@opentelemetry/sdk-trace` 2.12.2, `@opentelemetry/exporter-trace-otlp-http` 0.223.3. No change to the Node minimum or CI. Line 2 gets high-severity and security fixes until 2027-09-30 (INT-44); moving to line 3 is a later decision together with raising the Node minimum.
- **B. Where:** `src/observability/trace.ts` holds the span names, the attribute allowlist and the `CallTracing` wrapper. The call orchestrator opens one `sv.inbound` span per inbound event and child spans `sv.consent`, `sv.auth`, `sv.turn`, `sv.extraction`, `sv.rules`, `sv.ticket`, `sv.audit_write` and `sv.handoff`. The model call and the rules nest under the caller turn; a ticket's audit write nests under the ticket; the escalated ticket nests under the handoff.
- **C. One trace per call:** the trace ID and a parent span ID are derived from the call's opaque reference (SHA-256), so every event of a call, also on another instance after a reconnect (D-16), is in one trace. The derived parent is never exported, so a trace viewer shows the event spans as children of a missing parent.
- **D. No personal data:** attribute names are an allowlist written as `sv.<name>`; string values go through the logger's redaction, and anything with whitespace becomes `[text]`. Failures set status ERROR with an error code and class name only; exception messages, stacks and span events are never recorded.
- **E. Parents passed explicitly:** no async context manager is installed (`@opentelemetry/context-async-hooks` was not approved), so the orchestrator passes the parent context to each stage. Library auto-instrumentation is not used.
- **F. Export:** off by default. When `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set, the voice service entry point (`src/server/main.ts`) registers a global provider with a batch processor and the OTLP/HTTP exporter, and shuts it down on stop. Without an endpoint the API stays a no-op.
## Consequences
- Tests use a local provider with the in-memory exporter injected into the orchestrator; no global state.
- Not covered yet: the ingress before the orchestrator, and the Vercel entry point (export is wired in `main.ts` only). A resource and service name are not set.
## Addendum 2026-12-29: spans outside calls
Approver: product owner, 2026-12-29 (open finding "the retry worker and admin API have no spans").
- **G. Retry worker:** one `sv.ticket_retry` span per attempt, with `tenant_ref`, `attempt` and `outcome` (acked, retrying, dead). Retrying and dead set status ERROR. Every attempt of one ticket is in one trace, derived from its idempotency key (already a SHA-256 digest) the same way as C. The span holds nothing from the ticket body.
- **H. Admin API:** one `sv.admin_request` span per request, opened in Fastify's `onRequest` hook and ended in `onResponse` (or `onRequestAbort`, outcome `aborted`). Attributes: `route` (the route template, or `(unmatched)`), `method`, `status_code`, and after sign-in `tenant_ref` and `roles` (role names, comma-separated). A 5xx sets status ERROR. The requested URL, query, body, headers and cookies are never recorded. Each request is its own trace.
- New allowlisted attribute names: `route`, `method`, `status_code`, `roles`. Tests: `tests/observability/background-spans.test.ts`.
- Prometheus metrics (T-054) build on these stages.
## Alternatives considered
- Line 3 (current): needs Node 22.15.0 or later and an amended toolchain decision 0002.
- API only, SDK as a dev dependency: smaller, but spans would go nowhere until a later task.
- `@opentelemetry/context-async-hooks` for automatic context: one more runtime package; explicit parents are enough for one orchestrator.
- A new trace per event linked by an attribute: harder to read a call end to end.
## Not verified
- Export to a real collector, and span export on Vercel.
