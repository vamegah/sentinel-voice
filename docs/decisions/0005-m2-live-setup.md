# 0005 Setup for the M2 live work (T-030, T-033, T-036)

Date: 2026-12-26. Status: ACCEPTED. Approver: product owner, 2026-12-26 (answers 1 to 8; items 7 and 8 "use your recommendation").

## Context
M2 ends with live calls: a number that answers (T-030), an Agent Connect spike (T-033) and a full call that creates a ticket (T-036). The owner answered the open setup questions on 2026-12-26.

## Decision
1. **Twilio account:** the owner's own account, currently a free trial, until the organizers' $25 credit arrives. Conversation Relay is not available on trial accounts (`docs/contest-requirements.md`, OQ-28), so live calls wait for the upgrade. Offline work goes ahead.
2. **Demo tenant on the main account**, not a subaccount. Revisits INT-04 for the demo only; the tenant model still keys each tenant by its own Account SID.
3. **Spend approved** by the owner for the number, call minutes, Conversation Relay and model usage. Prices are read from Twilio's and OpenRouter's own pages and recorded before the first purchase.
4. **Credentials** live in a local `.env.local` that the owner creates; it is git-ignored and the repository policy blocks the agent from writing it. Variable names are in `.env.example`. No value is ever committed, logged or pasted into chat.
5. **LLM through OpenRouter.** The owner has an OpenRouter key. OpenRouter offers an OpenAI-compatible Responses API at `https://openrouter.ai/api/v1/responses` (stateless, rejects `store: true`; tool calls returned as `function_call` items; INT-32). The existing adapter (`src/adapters/llm/openai.ts`) is reused with that base URL. The tenant config gains the provider value `openrouter`. The demo tenant uses the model `openai/gpt-4o-mini` (owner, 2026-12-26). Changes D-08 ("OpenAI first") for the demo: models are reached through OpenRouter. Caveat: OpenRouter forwards requests to the model's provider; their retention and residency terms are UNVERIFIED (see INT-20, D-07).
6. **Public URL:** a Cloudflare Tunnel to the service on the owner's machine, with the local Docker PostgreSQL and the in-memory session store (one instance). Vercel (D-16, spike T-004a) comes later.
7. **Ticket destination:** a small ticket receiver in the repository (`scripts/dev/ticket-receiver.ts`), run locally behind the same tunnel or on localhost. It checks the webhook signature and the ticket contract, answers with a reference, and stores nothing outside the local machine. This is a real webhook delivery over HTTP, not a mock; it is not a customer system of record, and the demo says so.
8. **Milestone exceptions for M2:** a minimal webhook ticket adapter (`src/adapters/ticketing/webhook.ts`) and an environment-variable secrets adapter (`src/adapters/secrets/env.ts`) are built in M2. Durable ticket retry (T-042), ServiceNow and JSM (D-09) and the vault adapter (T-047) stay in their milestones.
9. **OQ-35, escalated calls create a ticket:** option A. When a handoff starts, the partial report is sent as a ticket marked `escalated: true`, after the responder is alerted. Implemented with T-040 (M3); until then the existing behavior is unchanged.

## Alternatives considered
- Subaccount for the demo tenant: closer to the design, more setup, no benefit for one tenant.
- Vercel now: needs the database and Redis choice (OQ-34) and the T-004a spike first.
- A third-party request catcher for tickets: sends report data to a service we do not control.
- A separate OpenRouter adapter: not needed while its Responses API matches.

## Consequences
- Live calls are blocked until the Twilio account is upgraded with the credit.
- A quick Cloudflare tunnel gets a new hostname on every start, so `SENTINEL_PUBLIC_BASE_URL` and the number's webhook URL must be updated each time; a named tunnel avoids this. Steps go in `docs/operations.md`.
- `.kiro/policies/phase-scope.json` lists the two adapter files as M2 exceptions.

## Amendments
- 2026-12-26: the owner approved the ingress contract change from T-037: a call refused by the abuse controls gets `<Reject reason="busy"/>` (HTTP 200) in place of HTTP 429 (`contracts/openapi/ingress.json`). The owner confirmed the demo model `openai/gpt-4o-mini`.
