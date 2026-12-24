---
inclusion: always
---
# Architecture rules
- Separate telephony ingress, conversation/session orchestration, domain logic, persistence, provider adapters, and presentation.
- Keep deterministic rules and scoring separate from LLM output.
- Treat LLM output as untrusted; validate typed schemas and policy before side effects.
- Use explicit call/session state machines and reject invalid transitions.
- Propagate correlation IDs through the lifecycle.
- Enforce tenant context at every data-access boundary.
- Use idempotency for externally visible writes and event processing.
- Avoid premature microservices; justify deployable boundaries in an approved decision record.
- Record accepted decisions in `docs/decisions/`.
