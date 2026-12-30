# Hackathon readiness

Date: 2026-12-27, feature-freeze update 2026-12-29 (T-064). Entry: Twilio Voice AI Hackathon, Track 1. Deadline 2027-01-25 17:00 PT; judge number must work until 2027-02-16 17:00 PT. Rules source: `docs/contest-requirements.md`.

Overall: **not ready to submit.** The code is tested offline, but no real call has run. Every submission item that depends on a live call is open.

## Submission checklist

| Item | Status | Evidence or gap |
|---|---|---|
| Real-time voice agent on Agent Connect and/or Conversation Relay | PARTIAL | Built on TAC SDK 2.8.0 with Conversation Relay; tested offline only. Live call BLOCKED on the account upgrade (R-01). |
| Live phone number for judges, free and unrestricted until 2027-02-16 | MISSING | No number (OQ-21); no lasting host (R-02); spend alarm receiver built and tested offline, trigger not created (R-04). |
| Public repo, detectable license, all source, run instructions | COMPLETE | https://github.com/vamegah/sentinel-voice, Apache-2.0 detected (OQ-27); `docs/operations.md`, README. |
| No secrets, Twilio identifiers or real personal data | COMPLETE for the repo | Scan 2026-12-27 found none; log redaction tests. Recheck the video and screenshots before upload. |
| Synthetic tenant and employees only | COMPLETE | `src/server/demo-tenant.ts`, `npm run seed:demo`. |
| Text description | MISSING | T-072. |
| Demo video under 3 min, public on YouTube, live call in first 10 to 15 s, no third-party marks | MISSING | T-074; needs R-03. |
| Architecture write-up | PARTIAL | `design.md` and decision records exist; no diagram for the submission (T-073). |
| English materials | COMPLETE | |
| Everything shown is implemented and tested; the rest labeled | COMPLETE in README | Capability table labels MOCKED, STUB, SIMULATED, PLANNED. Keep it current. |

## What the demo can honestly show today

Only after R-03 succeeds:

- A caller reaches the agent, hears consent, gives a 4-digit ID by voice or keypad, reports a near-miss, hears a read-back and a reference.
- The dashboard shows the new ticket within one poll (5 s) and the audit trail with chain verification.
- A critical report escalates by rule and dials the on-call number. Say "handoff", not "warm transfer", until R-10 passes.

Must not be shown as working: ServiceNow, JSM, S3 Object Lock, Secrets Manager, Anthropic, Gemini, real SSO providers, voice biometrics, trace export to a collector, Prometheus scraping, Terraform plan or apply, Vercel hosting, SLO numbers. Exports may be shown once a download has been tried in a browser on the demo tenant (R-12); label the sign-in as SIMULATED.

## Judging criteria

| Criterion | Strength now | Most valuable next step |
|---|---|---|
| Technological Implementation | Multi-tenant TAC server, signed routes, rules-over-LLM triage, RLS, about 1000 offline tests. | R-03 live call; R-14 latency number. |
| Design | Consent, barge-in tuning, keypad fallback, read-back, silence handling. | Tune prompts and timing by ear on real calls. |
| Potential Impact | Structured ticket and audit per call. | Video shows a report in about 60 s and the ticket appearing. |
| Innovation | Deterministic triage, tamper-evident audit, residency guard. | State the "LLM proposes, rules decide" point clearly in video and text. |
| Presentation | Nothing produced. | R-06, script first, live call in the opening seconds. |

## Risks

- **Account upgrade timing.** Conversation Relay needs a paid account. The $25 promo code is not fulfilled before 2027-01-04 (OQ-28). Every live item waits on this.
- **Host uptime.** A Quick Tunnel on the owner's machine cannot keep the number live for three weeks of judging.
- **Untested live behavior.** TAC relay-only mode, `end` with `handoffData`, and `<Dial>` from the `<Connect action>` callback have only offline evidence.
- **Single instance.** Call state is in memory by default; more than one instance needs `SENTINEL_SESSION_STORE=postgres` (built and tested offline, decision 0016).
