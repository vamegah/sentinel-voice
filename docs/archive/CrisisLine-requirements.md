# CrisisLine — Voice-First NPC for High-Stakes Negotiation & Crisis Simulation Training — Source Requirements

Track 2: CrisisLine — Voice-First NPC for High-Stakes Negotiation & Crisis Simulation Training

> ARCHIVED REFERENCE ONLY. The contest entry is Track 1 (SentinelVoice), per user decision on 2026-12-23. This Track 2 brief was saved verbatim as supplied, is not an active spec, and must not drive implementation.

## 1. Executive Summary

CrisisLine is a voice-first simulation training platform where corporate teams practice high-stakes negotiations and crisis response by calling a phone number and interacting with AI-driven non-player characters (NPCs). Scenarios include ransomware negotiation with a cybercriminal, de-escalation of a hostile customer, supplier crisis communication, and internal incident command. Each NPC has a distinct personality, voice, hidden agenda, and dynamic reaction model. The platform records the session, scores the trainee on negotiation frameworks (e.g., tactical empathy, calibrated questions), and provides a trainer dashboard for cohort management and analytics.

This is Track 2 done as an enterprise learning product, not a novelty game. The "NPC" is the training medium; the enterprise value is scalable, repeatable, measurable crisis-rehearsal without hiring actors or scheduling role-play sessions.

## 2. Problem & Opportunity

Corporate crisis negotiation training is expensive, inconsistent, and hard to scale. Professional role-play actors cost thousands per day; scheduling across global teams is a logistical nightmare; and there is no standardized scoring. Generic e-learning modules are passive and fail to build under-pressure verbal reflexes. CrisisLine turns any phone into a psychologically realistic simulation powered by an LLM-backed NPC, with enterprise features for tracking, compliance, and content governance.

The Twilio Voice AI Hackathon Track 2 explicitly welcomes "a persona, character, or fictional entity that comes to life over a real-time phone call" — CrisisLine satisfies that while wrapping it in a training-ops product that L&D and security teams would actually buy.

## 3. Target Users & Personas

| Persona | Role | Pain Point | How CrisisLine Helps |
|---|---|---|---|
| Trainee (Jordan) | Incident response analyst | Has read the playbook but has never practiced under pressure. | Calls a number, gets a realistic 15-minute ransomware negotiation, receives a scorecard. |
| Trainer (Sam) | L&D / security training lead | Cannot scale role-play; no visibility into who is struggling. | Assigns scenarios, reviews transcripts and scores, identifies weak spots. |
| Program Admin (Taylor) | Enterprise security / compliance | Needs SSO, audit logs, content versioning. | Manages tenant config, SCORM/xAPI export, and data retention. |
| Scenario Author (Chris) | Subject-matter expert | Wants to create new NPC personas without writing code. | Uses a prompt/character config interface to define traits, secrets, and branching triggers. |

## 4. Core Features (Beyond MVP)

### 4.1 Multi-Persona NPC Engine

- Each scenario defines one or more NPCs with personality traits, secret information, emotional triggers, and negotiation levers. The LLM system prompt is assembled from structured character sheets, not free-form prose, so behavior is reproducible and auditable.
- Voice selection per NPC (e.g., ElevenLabs or Twilio TTS voices) to create distinct, memorable characters.
- Mid-call character handoff: the trainee can request to "speak to the supervisor" or "escalate to legal," and the call seamlessly transfers to a second NPC session with context carryover. This is a known Track 2 differentiator — demonstrated by prior hackathon projects that use `<Connect action>` handoffs between character sessions.

### 4.2 Dynamic Scenario State & Branching

- The NPC tracks hidden state variables (e.g., "ransom demand met," "trainee has established rapport," "time pressure increased") and adjusts behavior accordingly.
- Consequence narration: if the trainee makes a poor move (e.g., insults the hostage-taker), the NPC reacts visibly and the state degrades, creating a realistic feedback loop.

### 4.3 Real-Time Scoring & Post-Call Scorecard

- A deterministic scoring engine (not the LLM alone) evaluates the transcript against a rubric: did the trainee use open-ended questions? Did they acknowledge emotion? Did they avoid making unauthorized promises?
- Post-call, the trainee receives a structured scorecard via SMS or email, with timestamped highlights and coaching recommendations.
- Trainers see aggregate dashboards: completion rates, average scores by scenario, and frequently missed rubric items.

### 4.4 Enterprise Training Ops

- Cohort management: assign scenarios to teams, set deadlines, track completion.
- SCORM/xAPI export: integrate scores and completion data into existing LMS platforms (Cornerstone, Docebo, Moodle).
- Content versioning: scenario authors can publish new NPC versions; historical sessions remain linked to the version used, so audits are reproducible.
- SSO + RBAC: admins, trainers, and trainees have separate permissions; trainee data is isolated per tenant.

### 4.5 Session Recording & Compliance

- Recording disclosure at the start of every call ("This simulation is recorded for training purposes…") — mandatory for GDPR/CCPA compliance and for psychological safety.
- Transcript redaction: PII patterns (names, emails, phone numbers) are scrubbed from transcripts before storage; raw audio retention is configurable per tenant.
- Consent capture: trainees must acknowledge recording consent before the simulation begins; consent evidence is stored in the audit log.

## 5. Technical Architecture

```text
[Trainee Phone] ──► [Twilio Number] ──► [Conversation Relay]
                                              │
                                              ▼
                                    [NPC Orchestrator (FastAPI/Node.js)]
                                              │
                        ┌─────────────────────┼─────────────────────┐
                        ▼                     ▼                     ▼
              [Character State Store]   [LLM (Claude/OpenAI)]   [Scoring Engine]
              (Redis + PostgreSQL)       (tool-calling)          (deterministic rubric)
                        │                     │                     │
                        └─────────────────────┼─────────────────────┘
                                              ▼
                                    [Session & Audit Store]
                                    (PostgreSQL + S3, append-only)
                                              │
                                              ▼
                                    [Trainer Dashboard] (SSO, RBAC, analytics)
```

Why Conversation Relay is the right choice here: CrisisLine needs fine-grained control over turn-taking and interruption because the NPC's realism depends on reacting naturally when the trainee interrupts, hesitates, or changes tone. Conversation Relay exposes `interruptSensitivity` (high/medium/low) and `turnMinSilence` tuning, and supports `ignoreBackchannel` to prevent "mm-hmm" from cutting the NPC off — critical for a psychologically believable character. It also handles STT/TTS so the team focuses on the character engine and scoring, not raw audio plumbing.

Mid-call handoff pattern: When the trainee says "let me speak to your manager," the orchestrator ends the current Conversation Relay session and initiates a new one with the next NPC, passing the character state via the `<Connect action>` callback. This creates a seamless multi-character experience without dropping the call.

## 6. Enterprise-Grade Requirements (Day 1)

| Category | Requirement | Rationale |
|---|---|---|
| Multi-tenancy | Each enterprise customer is a tenant with isolated scenarios, trainee data, and API keys; shared infrastructure with row-level security | Training data and performance scores are sensitive; isolation is non-negotiable. |
| RBAC | Roles: Trainee (call + view own scores), Trainer (assign + view cohort), Scenario Author (create/edit NPCs), Tenant Admin (config + SSO + retention) | Mirrors real enterprise L&D org structures. |
| SSO | SAML/OIDC integration for the dashboard; phone access uses trainee-specific PIN or employee ID | Enterprise procurement requires SSO. |
| Recording Consent | Mandatory verbal disclosure + DTMF/voice acknowledgment before recording starts; consent event written to audit log | GDPR/CCPA compliance; ethical obligation for simulated high-stress scenarios. |
| Data Retention | Configurable per tenant: raw audio (e.g., 30 days), transcripts (e.g., 1 year), scores (e.g., 3 years); purge job with audit trail | Different industries have different retention mandates. |
| Scoring Integrity | Deterministic rubric engine (not LLM-judged) with versioned rubrics; scores are reproducible for audit | Training scores may be used for compliance certification; they cannot be non-deterministic. |
| Observability | Call lifecycle traces, latency percentiles per NPC, interruption rate, completion rate; alerting on dropped calls or scoring failures | Ops teams need to know if the simulation is degrading. |
| Content Governance | Scenario versioning, staging → production promotion, rollback capability; no live edits to production NPCs | Prevents a bad prompt change from ruining a cohort's training session. |
| Security | Webhook signature validation, encrypted transcript storage, PII redaction before persistence, secrets in vault | Same enterprise security baseline as Track 1. |
| Rate Limiting | Per-trainee concurrent call limits, per-tenant API rate limits, abuse detection | Prevents toll fraud and noisy-neighbor problems. |

## 7. Mapping to Hackathon Judging Criteria

| Criterion | How CrisisLine Satisfies It |
|---|---|
| Technological Implementation | Conversation Relay with tuned interruption sensitivity, multi-character handoff via `<Connect action>`, deterministic scoring engine + LLM hybrid, non-trivial state machine for scenario branching. |
| Design | NPCs feel like real characters: distinct voices, emotional reactions, natural turn-taking, graceful handling of silence and barge-in. The "call-back" factor is built into the training loop — trainees want to retry to improve their score. |
| Potential Impact | Solves a real enterprise L&D problem (scalable crisis rehearsal) with measurable outcomes; the demo can show a trainee completing a simulation and receiving a scorecard within minutes. |
| Innovation | Track 2 is often treated as a game jam; CrisisLine treats it as enterprise training infrastructure — character sheets, rubric scoring, SCORM export, consent capture. This stands apart from novelty NPC demos. |
| Presentation | Demo video opens with a live call in the first 10 seconds (trainee vs. ransomware NPC), then cuts to the scorecard and trainer dashboard — clear end-to-end narrative. |

## 8. Submission Checklist (Hackathon Requirements)

- ✅ Working voice agent with Conversation Relay + LLM backend
- ✅ Text description explaining the training use case, NPC mechanics, and Twilio integration
- ✅ Public open-source repo with license visible at top
- ✅ Demo video under 3 minutes, live call in first 10–15 seconds
- ✅ Phone number for judges to dial (scenario assignment can be triggered by a simple IVR or webhook)
- ✅ Architecture write-up (strongly recommended: shows the multi-character handoff and scoring pipeline)
- ✅ English-language materials
