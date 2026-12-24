# Requirements Document

## Introduction

**SentinelVoice — Voice-Activated Incident & Compliance Reporting Hotline — Source Requirements**

Track 1: SentinelVoice — Voice-Activated Incident & Compliance Reporting Hotline for Regulated Field Workforces

> Source brief as supplied by the user (re-supplied 2026-12-23). The brief text is unchanged. Only headings were added or re-leveled to match the Kiro spec format: sections 1 to 3 sit under Introduction and sections 4 to 8 under Requirements. The Glossary is an added reading aid and is not a requirement. Contest rules are tracked separately in `docs/contest-requirements.md`. The former trailing "Shared project comparison" section was moved to `docs/archive/original-shared-project-comparison.md`.

### 1. Executive Summary

SentinelVoice is a multi-tenant, voice-first incident reporting and compliance hotline for industries with distributed, hands-on workforces (construction, energy, pharmaceuticals, logistics). Field workers call a dedicated phone number, authenticate by voice + DTMF PIN, and report safety incidents, near-misses, or regulatory violations through a natural conversation. The agent extracts structured data (location, severity, parties involved, regulatory category), creates a ticket in the enterprise's system of record, and escalates critical events to on-call human responders — all while maintaining a tamper-evident audit trail and enforcing data-residency rules.

This is not a generic support bot. It is an enterprise voice middleware layer that sits between regulated workers and compliance databases, with RBAC, multi-tenancy, and human-in-the-loop escalation baked in from day one.

### 2. Problem & Opportunity

Field incident reporting is broken: paper forms are lost, phone trees are slow, and workers hesitate to report near-misses. Compliance teams face audit exposure because reports are incomplete, delayed, or stored inconsistently. Existing hotlines are either IVR-only (no natural language) or generic chatbots that cannot handle the nuance of a safety report. SentinelVoice turns a phone call into a structured, auditable compliance record in under 90 seconds — without requiring the worker to install an app or fill out a form.

The voice AI market for enterprise compliance is growing, and Twilio's Agent Connect + Conversation Relay stack is explicitly designed for exactly this kind of decoupled, multi-tenant voice middleware pattern.

### 3. Target Users & Personas

| Persona | Role | Pain Point | How SentinelVoice Helps |
|---|---|---|---|
| Field Worker (Maria) | Construction site foreman | Reporting a near-miss means filling a paper form or waiting on hold. | Calls a number, speaks naturally for 60 seconds, gets a confirmation. |
| Compliance Officer (David) | EHS manager, multi-site enterprise | Reports arrive late, inconsistently formatted, and scattered across email. | Receives structured tickets with severity scoring and audit metadata. |
| On-Call Responder (Priya) | Safety escalation lead | Critical incidents are buried in a queue; no context before calling back. | Gets a warm handoff with transcript summary and severity classification. |
| Tenant Admin (Alex) | Enterprise IT/security | Needs SSO, data residency, and audit logs for regulatory review. | Configures tenant isolation, RBAC, retention policies, and export controls. |

## Glossary

Non-normative. Terms as used in this brief and in `design.md`.

| Term | Meaning |
|---|---|
| TAC | Twilio Agent Connect, the SDK named in §5 that connects the agent to Twilio channels |
| Conversation Relay | Twilio service that handles speech-to-text, text-to-speech and interruption on a call and talks to the application over a WebSocket |
| DTMF | Telephone keypad tones; used for ID entry and as a fallback in noisy places (§4.1, §4.2) |
| Barge-in | The caller interrupting the agent while it speaks (§4.1) |
| Tenant | One enterprise customer served by the shared deployment (§4.5) |
| Severity matrix | The tenant-defined classification of incidents, for example "injury with lost time" vs "near-miss" (§4.3) |
| Warm transfer | Handing a live call to an on-call responder together with context (§4.3) |
| System of record | The enterprise ticketing system that stores the report, for example ServiceNow or Jira Service Management (§4.4) |
| Audit store | Append-only record of every call event for compliance review (§4.4, §6) |
| RBAC | Role-based access control with the four roles in §3 and §6 |
| RLS | Row-level security in the database (§4.4, §6) |
| SSO | Single sign-on (SAML or OIDC) for the admin dashboard (§4.5) |
| Idempotency key | A key that makes a repeated request take effect only once (§4.4, §6) |
| SLO | Service-level objective (§4.6) |
| Data residency | Keeping tenant data processing and storage in a chosen region (§6) |

## Requirements

### 4. Core Features (Beyond MVP)

#### 4.1 Conversational Incident Intake

- Natural-language slot filling for location, hazard type, severity, people involved, immediate risk, and corrective action already taken.
- Barge-in support with Conversation Relay's `interruptSensitivity` and `turnMinSilence` tuning so workers can correct the agent mid-sentence without fighting a robotic menu.
- Graceful fallback to DTMF keypad for noisy environments or low-confidence speech.

#### 4.2 Voice + PIN Authentication

- Caller speaks a 4-digit employee ID or enters it via DTMF; the agent verifies the caller against the tenant's identity store via a secure lookup.
- Optional voice-biometric verification (via a third-party provider) for high-severity report categories.

#### 4.3 Intelligent Severity Triage & Escalation

- The agent classifies the incident into a tenant-defined severity matrix (e.g., "injury with lost time" vs. "near-miss") using the LLM + a deterministic rules engine. The LLM proposes; the rules engine disposes. This avoids the common failure mode of letting a model decide what is "critical."
- Critical incidents trigger an immediate warm transfer to an on-call human responder, passing along the partial transcript and extracted fields.

#### 4.4 System-of-Record Integration

- Creates tickets in ServiceNow, Jira Service Management, or a custom webhook with idempotency keys to prevent duplicate reports.
- Writes a structured event to an append-only audit store (e.g., PostgreSQL with row-level security + S3 immutable object lock) for compliance review.

#### 4.5 Multi-Tenant Enterprise Controls

- One deployment serves multiple enterprise accounts; each tenant has its own Twilio subaccount, phone number pool, AI configuration, and data partition. Twilio's Agent Connect SDK explicitly supports this pattern via `getTAC` tenant routing and idle-instance eviction.
- RBAC: Field workers can only report; compliance officers can view/export; on-call responders can receive transfers; tenant admins manage configuration.
- SSO (SAML/OIDC) for the admin dashboard; phone-based authentication is separate and uses the tenant's employee directory.

#### 4.6 Observability & Reliability

- Structured logging with correlation IDs across Twilio webhooks, the AI orchestrator, and downstream ticketing calls.
- OpenTelemetry traces for every call lifecycle (inbound → auth → conversation → extraction → ticket creation → audit write).
- SLOs: p95 end-to-end latency under 1.2 seconds for agent responses; ticket creation success rate ≥ 99.5%; audit write durability 100%.

### 5. Technical Architecture

```text
[PSTN Caller]
    │
    ▼
[Twilio Phone Number] ──► [Twilio Agent Connect (TAC) SDK on Node.js/TypeScript]
    │                              │
    │                              ├──► [LLM Orchestrator] (OpenAI / Anthropic / Gemini)
    │                              ├──► [Slot-Filling & Rules Engine] (deterministic severity triage)
    │                              ├──► [Identity Service] (employee lookup + PIN/voice verification)
    │                              ├──► [Ticketing Adapter] (ServiceNow / Jira / Webhook, idempotent)
    │                              └──► [Audit Store] (append-only PostgreSQL + S3 Object Lock)
    │
    ▼
[Warm Transfer] ──► [On-Call Human Responder] (via Twilio <Dial> or Agent Connect handoff)
```

Why Agent Connect over raw Conversation Relay: Agent Connect gives you a hosted SDK that decouples agent logic from telephony plumbing, handles WebSocket lifecycle, and provides universal tool definitions for LLMs. It is the recommended starting point for builders who want to keep their agent logic portable and add enterprise controls without writing custom TwiML for every edge case. Conversation Relay handles STT/TTS/interruption on the Twilio side, so the team focuses on the orchestration layer.

AI backend choice: Any LLM can be swapped in. The requirement doc assumes a tool-calling architecture where the LLM can invoke `extract_incident_fields()`, `classify_severity()`, `lookup_employee()`, and `create_ticket()`. The rules engine validates and overrides model outputs where regulatory precision is non-negotiable.

### 6. Enterprise-Grade Requirements (Day 1)

| Category | Requirement | Rationale |
|---|---|---|
| Multi-tenancy | Tenant isolation at the Twilio subaccount level, database row-level security, per-tenant LLM API keys and voice configs | Prevents cross-tenant data leakage; required for enterprise sales. |
| RBAC | Four roles: Field Worker, Compliance Officer, On-Call Responder, Tenant Admin | Least-privilege access; auditors can verify who can see/export what. |
| Audit & Compliance | Immutable audit log for every call event (start, auth result, extracted fields, ticket ID, transfer event); configurable retention (e.g., 7 years for safety records) | Regulatory defensibility; supports GDPR/CCPA data-subject requests. |
| Data Residency | Tenant-pinned LLM and storage regions (US, EU, APAC) via configuration; no cross-region data flow without explicit tenant opt-in | Required by many EU and public-sector enterprises. |
| Security | Twilio webhook signature validation, mTLS to downstream ticketing systems, secrets in a managed vault (AWS Secrets Manager / HashiCorp Vault), encrypted-at-rest storage | Prevents spoofed webhooks and credential leakage. |
| Human Handoff | Deterministic escalation path for high-severity incidents with transcript summary passed to responder | Regulatory and safety-critical workflows cannot rely on AI alone. |
| Observability | OpenTelemetry traces, structured logs, Prometheus metrics, alerting on p95 latency and ticket-creation failure rate | Enterprise ops teams need SLOs, not just logs. |
| CI/CD & IaC | Terraform for Twilio resources (phone numbers, subaccounts, webhooks), GitHub Actions pipeline with integration tests against a Twilio test account | Reproducible deployments; judges can verify the repo is production-ready. |
| Rate Limiting & Abuse Protection | API gateway rate limits per tenant and per caller; blocklist for known abusive numbers | Prevents toll fraud and denial-of-service. |
| Idempotency | Idempotency keys on ticket creation and audit writes; exactly-once semantics for critical events | Duplicate reports undermine compliance data quality. |

### 7. Mapping to Hackathon Judging Criteria

| Criterion | How SentinelVoice Satisfies It |
|---|---|
| Technological Implementation | Uses Agent Connect as the middleware layer, handles real-time interruptions with tuned Conversation Relay, deterministic rules engine + LLM hybrid, non-trivial multi-tenant architecture. |
| Design | Natural turn-taking, barge-in support, graceful DTMF fallback, warm transfer with context — the call feels like a competent human intake specialist, not an IVR. |
| Potential Impact | Directly solves a real, expensive compliance problem for regulated industries; the demo can show a worker reporting a near-miss in 60 seconds and a compliance officer seeing the structured ticket in real time. |
| Innovation | Moves beyond "support bot" into voice-driven compliance middleware with tenant isolation, audit immutability, and hybrid LLM/rules triage — a pattern enterprises actually need. |
| Presentation | Demo video can open with a live call in the first 10 seconds, then cut to the compliance dashboard showing the ticket and audit trail — a complete end-to-end story. |

### 8. Submission Checklist (Hackathon Requirements)

- ✅ Working voice agent with Agent Connect + Conversation Relay
- ✅ Text description covering what it does, who it's for, and how it uses Twilio
- ✅ Public open-source repo with license visible at top (Apache 2.0 or MIT)
- ✅ Demo video under 3 minutes, live call in first 10–15 seconds
- ✅ Phone number for judges to dial (or outbound trigger)
- ✅ Architecture write-up (optional but strongly recommended for enterprise projects)
- ✅ English-language materials
