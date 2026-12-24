---
inclusion: always
---
# Testing, privacy, and security
- Default tests must not require real calls, paid services, or production credentials.
- Test webhook signature rejection, tenant isolation, RBAC denial, idempotency, retries, and audit integrity.
- Test interruption, silence, low-confidence transcription, consent and DTMF paths where applicable.
- Redact sensitive data before persistence where required.
- Keep raw audio, transcripts, and scores under explicit retention/access controls.
- Call an audit store immutable only if the selected storage service and configuration actually establish immutability.
- No real personal data or production credentials in fixtures.
