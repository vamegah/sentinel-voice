# 0004 Telephony ingress on the TAC SDK multi-tenant server

Date: 2026-12-25. Task: T-031. Status: PROPOSED, not accepted (OQ-36). T-031 is implemented this way under the owner's standing instruction to use the agent's recommendations (2026-12-23); the tenant config change below needs owner review. Approver: product owner, pending. On acceptance this file moves to `docs/decisions/`.

## Context
T-031 connects Twilio to the call orchestrator: signature validation, tenant resolution by Account SID, and the mapping from Conversation Relay input to orchestrator events. The design (D-01, INT-03, INT-05) names the TAC TypeScript SDK. Its API was read from the installed package `twilio-agent-connect` 2.8.0 (`dist/index.d.ts` and `dist/index.js`), and its behavior was exercised offline on 127.0.0.1 (`tests/ingress/tac-ingress.test.ts`).

Facts from the SDK that shape the design:
- `new TACServer({ getTAC })` with `createTACInstanceCache` serves every tenant from one set of URLs. It reads the Account SID from the request, looks the tenant up, and checks `X-Twilio-Signature` with that tenant's auth token before any handler runs. Unknown accounts and bad signatures get 403. Unknown accounts are remembered for 60 seconds by default, so they do not each hit the database.
- Every tenant needs `authToken`, `apiKey` and `apiSecret` (`TACConfigSchema`: all required, non-empty).
- In Conversation Relay-only mode the call's socket is registered for sending on the first prompt or keypress, not at setup.
- The SDK's own `<Connect action>` handler answers `OK` and only releases the session. It cannot return handoff TwiML.
- The SDK's pino logs include Account SIDs.

## Decision
- **Server:** one multi-tenant `TACServer` (Fastify) with `createTACInstanceCache`. Routes: `POST /twiml` and `GET /ws` from the SDK; `POST /conversation-relay-callback` is ours (`src/ingress/relay-callback.ts`). The SDK's action route is moved to `/tac/relay-action` and is not used, because our TwiML sets `actionUrl` to our route.
- **Our callback route** checks the Account SID shape, resolves the tenant, resolves the tenant's auth token through `SecretsPort`, and validates the signature with the Twilio SDK validator (`twilio.validateRequest`, or `validateRequestWithBody` with `bodySHA256` for JSON) against `SENTINEL_PUBLIC_BASE_URL`, never a Host header. Unknown tenant and bad signature give the same 403.
- **Tenant config:** a new required block `twilio_credentials` with `auth_token_ref`, `api_key_ref` and `api_secret_ref`, all `secret:` references (design Data Models: secrets are stored as vault references). Values are resolved through the new `SecretsPort`; the vault adapter is T-047, tests use `InMemorySecrets`.
- **Consent prompt:** spoken by Conversation Relay as the TwiML `welcomeGreeting` (the tenant's consent text). The orchestrator's first "say" of that same text is not sent again. Other text produced before the socket is registered is queued (`src/ingress/relay-output.ts`).
- **Correlation:** one correlation ID per call, derived from tenant and call SID (UUID version 8 layout), so WebSocket events and the callback share it on any instance.
- **Logging:** the SDK logger is set to `silent` by default and Fastify logging is off; our structured logger covers ingress. Analytics stay off (D-10): the ingress refuses to start unless `TAC_ANALYTICS_DISABLED=true`.

## Alternatives considered
- Own Fastify routes with hand-made tenant lookup and signature checks for all routes: more code on a security boundary, and diverges from the SDK the contest requires.
- The SDK's `/conversation-relay-callback`: cannot return the `<Dial>` that D-01 needs (T-040).
- Sending the consent prompt over the socket at setup: not possible with the SDK in relay-only mode (no socket registered yet).

## Consequences
- Every tenant row needs the three credential references before its calls work. The demo tenant needs an API key created in its Twilio account (owner step, with T-003).
- A call is served by the process that holds its socket (SDK design). Hosting must keep that process alive for the call (INT-27, spike T-004a).
- Until T-035, Conversation Relay gives no confidence value, so live speech is treated as confident (`UNREPORTED_SPEECH_CONFIDENCE`), and keypad digits arrive one per message.
- Until T-040, a handoff callback ends the call with `<Hangup/>`.
- Until T-037, admission limits are not applied before TwiML.
