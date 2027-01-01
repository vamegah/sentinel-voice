# Devpost description (DRAFT, T-072)

Draft written 2026-12-31. **Not ready to paste:** no live call has been made yet, so every result that needs one is a `[LIVE: ...]` gap. Before submitting, fill the gaps from real calls, delete any sentence a live test does not support, and check every claim against `README.md` (contest rule: everything shown must be implemented and tested; anything else is labeled). The phone number and judge access go in the Devpost testing instructions (`docs/judge-instructions.md`), never in this file.

---

## SentinelVoice: a voice-first incident reporting hotline

### Inspiration
On construction sites, in warehouses and on plant floors, the person who sees a near miss often has gloves on, a phone in a pocket and no time for a form. Reports that are late or never written are how small hazards become serious ones. SentinelVoice lets a field worker phone in an incident in about a minute and turns the call into a structured, auditable report.

### What it does
A caller dials the hotline and talks to a real-time voice agent:
1. The agent plays the organization's recording and consent notice. Nothing is collected until the caller says yes or presses 1.
2. The caller gives a 4-digit employee ID by keypad or speech, checked against the organization's directory. Three wrong IDs lock that ID for 15 minutes.
3. The caller describes what happened in their own words. The agent asks only for what is still missing: where, what hazard, who was involved and whether anyone was hurt, whether there is danger right now, and what was done about it. Callers can interrupt the agent, correct themselves or go off on a tangent.
4. The agent reads the report back and the caller confirms or corrects it.
5. A deterministic severity matrix, not the model, sets the level (S1 to S4). The report, a ticket and a tamper-evident audit trail are stored, and the caller hears a reference number.
6. As soon as what the caller says makes the report critical (S1), for example someone is still in danger, the agent stops collecting, says it is connecting them, and dials the on-call responder with a short spoken summary; an escalated ticket and a responder notice go out. If the responder does not answer, the caller hears that the report is recorded and the responder has been alerted.

Behind the call: a dashboard for compliance officers and admins (tickets, audit trail with chain verification, settings, users), audited exports, retention and personal-data deletion, and multi-tenant isolation with row-level security.

`[LIVE: one sentence on how a real call felt: time to finish a report, how barge-in behaved.]`

### How we built it
- **Twilio Agent Connect and Conversation Relay** carry the call. One multi-tenant Agent Connect server serves every organization; the tenant is found from the Twilio Account SID, and every Twilio request and WebSocket upgrade is signature-checked before anything runs. Barge-in, minimum silence and speech timeout are set per tenant in the TwiML.
- **An explicit call state machine** (consent, ID check, collecting, confirming, finalizing, escalation) rejects invalid transitions, so the model cannot skip consent or the ID check.
- **The LLM only proposes**: it fills report fields through tool calls that are validated against typed schemas before they change anything. It never decides severity, never sees employee IDs, and receives transcripts with names, phone numbers and emails redacted.
- **Reliability**: every ticket has an idempotency key and is stored before it is sent, so retries and duplicate events give one ticket per report; a retry worker continues with backoff and alerts a responder if delivery finally fails. A failure-injection pass covers dropped and duplicated events, timeouts and partial writes.
- **Abuse protection for a public number**: per-caller and per-tenant hourly limits, 3 concurrent calls, a 5-minute call cap, a per-address limit on refused requests, unbilled rejections, and a spend alarm on Twilio usage triggers that alerts but never blocks callers.
- **Stack**: TypeScript on Node.js 22, the Agent Connect SDK on Fastify, PostgreSQL 17, OpenTelemetry and Prometheus, Docker with Caddy, and AWS EC2 deployed by CloudFormation from gated GitHub Actions (hosting is built and tested offline; `[LIVE: confirm once deployed]`).

### Challenges we ran into
- Making the call feel natural while keeping every side effect deterministic: the model can phrase questions freely, but only validated tool calls and the rules engine change the report.
- Designing a public phone number that judges can use freely while it stays protected from toll fraud, ID guessing and floods.
- Conversation Relay is not available on trial accounts, so the whole system was built and tested against signed local requests and fakes before the first live call.

### Accomplishments we're proud of
- About 1,200 automated tests (unit, contract, PostgreSQL integration and failure injection) that need no paid service. `[LIVE: replace or add measured call results.]`
- A tamper-evident, hash-chained audit trail with a verifier, and a written threat model with each finding tracked to a fix or an open item.

### What we learned
`[OWNER: two or three sentences in your own words.]`

### What's next
- Live latency and ticket SLO measurements on real calls (PLANNED).
- Connecting ServiceNow and Jira Service Management to real instances (adapters are tested against mock servers only).
- More languages; today the agent is English only.

### Built during the hackathon period
The repository was created on 2026-12-23, after the submission period opened on 2026-12-01 (first commit `ac72948`). All requirements, design, code, tests and documents in it were written during the period; see the commit history.

### What is not live yet
Labeled as in the README:
- MOCKED: ServiceNow and Jira Service Management ticketing, sealed audit export to S3 with Object Lock, AWS Secrets Manager, Anthropic and Gemini adapters.
- SIMULATED: the local ticket receiver and the local identity provider used for dashboard sign-in.
- STUB: voice biometrics (not used in the call flow).
- PLANNED: SLO results from real calls.
- `[LIVE: remove items from this list only after they are tested live.]`

All people, employees, organizations and incidents in the demo are synthetic. Nothing in the project gives legal or safety advice, and no regulatory compliance is claimed.

### Built with
`typescript` `node.js` `twilio` `twilio-agent-connect` `conversation-relay` `fastify` `postgresql` `opentelemetry` `prometheus` `terraform` `docker` `caddy` `aws-ec2` `aws-cloudformation`
