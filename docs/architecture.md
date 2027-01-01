# SentinelVoice architecture (T-073)

Status as of 2026-12-31. Everything below is built and tested offline unless labeled. **No live phone call has been made yet** (Conversation Relay needs an upgraded Twilio account). Labels follow the README: Tested offline, MOCKED, SIMULATED, STUB, PLANNED.

## Components

```mermaid
flowchart LR
  caller(["Field worker on a phone"])
  subgraph twilio["Twilio"]
    number["Phone number"]
    relay["Conversation Relay<br/>speech to text, text to speech, barge-in"]
    rest["REST API<br/>end call, usage trigger lookup"]
    trigger["Usage trigger<br/>(spend alarm)"]
  end
  subgraph host["SentinelVoice service (one Node.js process; AWS Lightsail behind Caddy, PLANNED)"]
    subgraph ingress["Telephony ingress (Agent Connect SDK server)"]
      verify["Twilio signature check<br/>tenant from Account SID"]
      guard["Abuse controls<br/>per-address limit, blocklist,<br/>per-caller and per-tenant caps"]
      ws["WebSocket session<br/>call cap, no-input timer"]
    end
    orch["Call orchestrator<br/>state machine: consent, ID check,<br/>collect, confirm, finalize"]
    rules["Severity rules<br/>(deterministic matrix)"]
    tools["Tool-call validation<br/>(typed schemas)"]
    handoff["Responder handoff<br/>Dial with whisper"]
    retry["Ticket retry worker"]
    admin["Admin API and dashboard<br/>sessions, CSRF, roles, OIDC/SAML"]
    spend["Spend alarm receiver<br/>alert only"]
  end
  llm["LLM, OpenAI-compatible API<br/>(OpenAI or OpenRouter)"]
  db[("PostgreSQL<br/>row-level security per tenant<br/>reports, tickets, audit hash chain")]
  tickets["Ticket receiver<br/>webhook (SIMULATED locally);<br/>ServiceNow, Jira SM (MOCKED)"]
  s3[("S3 Object Lock<br/>sealed audit export (MOCKED)")]
  responder(["On-call responder phone"])
  officer(["Compliance officer, admin"])
  metrics["Prometheus metrics,<br/>OpenTelemetry spans"]

  caller -- call --> number --> relay
  relay -- "TwiML request, WebSocket" --> verify --> guard --> ws --> orch
  orch -- "text to speak" --> relay
  orch -- "propose fields" --> llm
  llm -- "tool calls" --> tools --> orch
  orch --> rules
  orch -- "S1: escalate" --> handoff -- "Dial" --> relay
  relay -. "bridged call" .-> responder
  orch -- "report, audit" --> db
  orch -- "ticket, idempotency key" --> tickets
  retry --> tickets
  retry --> db
  trigger -- callback --> spend
  spend -- "confirm unsigned firing" --> rest
  spend --> db
  orch -- "hang up" --> rest
  officer --> admin --> db
  db -. "sealed segments" .-> s3
  host -.-> metrics
```

## How one call flows
1. Twilio asks `POST /twiml` for the call. The service checks the Twilio signature, finds the tenant from the Account SID, and runs admission (blocklist, per-caller and per-tenant limits, 3 concurrent calls). A refused call gets an unbilled `<Reject>`.
2. The TwiML speaks the tenant's consent notice and connects Conversation Relay to the service's WebSocket. Nothing is collected until the caller says yes or presses 1.
3. The caller gives a 4-digit employee ID by keypad or speech. Three wrong IDs lock that ID for 15 minutes; a tenant-wide hourly cap stops ID checks during a guessing attack.
4. The caller describes the incident. The LLM proposes report fields only through tool calls; every call is checked against a typed schema before it changes anything. Unclear speech falls back to the keypad.
5. The agent reads the report back. On "yes", the severity matrix (not the model) sets the level. The report, a ticket with an idempotency key, and audit records are stored; the caller hears a reference number.
6. As soon as a caller turn makes the report S1 (for example immediate risk, or two or more injured), collection stops: the service ends the Conversation Relay session with handoff data, dials the on-call responder with a spoken whisper, and sends an escalated ticket and a responder notice. If nobody answers, the caller hears that the report is recorded and the responder has been alerted.
7. A ticket that could not be delivered is retried with backoff by the retry worker; after the last attempt a responder is alerted.

## Where things live
| Concern | Code |
|---|---|
| Telephony ingress, signature checks, WebSocket | `src/ingress/` (`tac-ingress.ts`, `verify.ts`, `relay-*.ts`) |
| Abuse controls | `src/abuse/` |
| Call state machine and prompts | `src/orchestrator/` (`fsm.ts`, `call-orchestrator.ts`, `prompts.ts`, `tools.ts`) |
| Deterministic rules, audit chain, redaction | `src/domain/` (no network imports) |
| Tenancy and region guard | `src/tenancy/` |
| PostgreSQL stores, retention, sealing | `src/persistence/`, `db/migrations/` |
| Provider adapters (LLM, ticketing, Twilio, secrets) | `src/adapters/`, interfaces in `src/ports/` |
| Admin API and dashboard | `src/admin/` |
| Metrics, traces, logs | `src/observability/` |
| Contracts | `contracts/` (OpenAPI, AsyncAPI, JSON Schemas) |

## Limits of this picture
- Hosting on AWS Lightsail is built and tested on a developer machine only (decision 0023); it is not created in AWS.
- One process holds the per-address limit and the unknown-account cache; call state can be in PostgreSQL for more than one instance (decision 0016), but more than one instance is not tested live.
- The LLM, the ticket receiver, Twilio's REST API and Conversation Relay have not been called live.
- Sealed export to S3 with Object Lock, AWS Secrets Manager, ServiceNow, Jira Service Management, Anthropic and Gemini adapters are MOCKED. Voice biometrics is a STUB and not in the call flow.
