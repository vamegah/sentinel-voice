---
inclusion: always
---
# Mandatory AI governance
The authoritative requirements are in `.kiro/specs/<project>/requirements.md`.
- Implement only explicit requirements in that document. Respect all non-goals.
- Never invent APIs, SDK methods, event names, payload fields, auth flows, provider capabilities, metrics, or test results.
- Verify external integration details against current official docs. Record URL, access date, SDK/API version, exact contract, and caveats in `docs/integration-evidence.md`.
- If unverified, isolate behind an interface and leave a clearly labeled stub.
- Distinguish implemented, tested, mocked, simulated, and planned behavior.
- Do not claim legal/regulatory compliance from feature presence alone.
- No secrets in source, logs, prompts, fixtures, or screenshots.
- Enforce tenant isolation and authorization server-side; never trust client-supplied tenant IDs.
- Validate Twilio signatures on applicable webhooks; use idempotency for side-effecting writes.
- Keep deterministic rules/scoring separate from LLM output. Validate LLM outputs against schemas and policy before side effects.
- Do not change public contracts, schemas, security boundaries, retention, or tenant isolation without approval.
- If ambiguous, contradictory, unsafe, or unverifiable: stop and ask; do not guess.
## Workflow
1. Read all `.kiro/steering/` files and the active Kiro spec.
2. Inspect the actual repository.
3. Present a plan with exact files, interfaces, data changes, risks, and tests.
4. Wait for approval before broad or security-sensitive changes.
5. Implement the smallest approved slice.
6. Run tests and report exact commands and actual outcomes.
7. Review the complete diff.
8. Update documentation/status only from verified work.
## Tests
Use deterministic fixtures and provider fakes; no paid/live calls in default tests. Test failures, timeouts, retries, duplicate events, interruption, and partial states. Never weaken/delete tests to get a green build.
