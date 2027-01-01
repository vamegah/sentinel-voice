# Failure-injection pass (T-062)

Date: 2026-12-29. Scope: tasks.md 6.3 "drops, duplicates, timeouts, partial states" (AGENTS rule 40). All scenarios run offline on the deterministic fakes and the fake clock (SIMULATED calls). No live call has been made, so behavior on real Twilio, ticketing and database outages is UNVERIFIED.

Invariants checked: one ticket per report; every acked ticket has one `ticket_created` audit record; every dead ticket has one final `ticket_failed` record; the audit chain verifies; the caller gets a safe end.

## Scenarios

| Kind | Scenario | Test |
|---|---|---|
| Drop | A caller turn is lost; the agent asks again and the call ends with at most one ticket | `tests/failure/failure-injection.test.ts` "a lost caller turn" |
| Drop | WebSocket drop and reconnect to another instance keeps the call state | `tests/orchestrator/call-flow.test.ts` "continues a call on another instance", `tests/adapters/session-store.test.ts` |
| Reorder | Events out of order never skip consent or the ID check | `tests/failure/failure-injection.test.ts` "events out of order" |
| Duplicate | One duplicate delivery, and a duplicate of every event | `tests/orchestrator/call-flow.test.ts` "handles a duplicate delivery once", `tests/failure/failure-injection.test.ts` "a duplicate of every event" |
| Duplicate | Retried relay callback, retried spend alert, duplicate audit append | `tests/ingress/relay-callback.test.ts`, `tests/ingress/usage-trigger.test.ts`, `tests/integration/audit.test.ts` |
| Timeout | Identity check, model, ticketing on every attempt until dead | `tests/failure/failure-injection.test.ts` "timeouts" |
| Timeout | Lost acknowledgement gives one ticket | `tests/orchestrator/ticket-retry.test.ts`, `tests/adapters/vendor-ticketing.test.ts` |
| Partial | Event handling threw after some writes; redelivery processed again | `tests/orchestrator/call-flow.test.ts` "processes a redelivered event again" (F-1) |
| Partial | In a call: ticket acked, then the `ticket_created` audit write fails | `tests/failure/failure-injection.test.ts` (F-01) |
| Partial | Retry worker: ticket acked, then the audit write fails | `tests/failure/failure-injection.test.ts` (F-02) |
| Partial | Retry worker: last attempt fails, then the final `ticket_failed` audit write fails | `tests/failure/failure-injection.test.ts` (F-03) |
| Partial | Retry worker: last attempt fails, then the responder alert fails | `tests/failure/failure-injection.test.ts` |
| Partial | Two workers claim the same ticket | `tests/orchestrator/ticket-retry.test.ts` "does not hand a claimed ticket to a second worker" |
| Partial | Crash after the ticket is stored as `pending`, before its first send (F-21) | `tests/orchestrator/ticket-retry.test.ts` "sends a ticket left pending ... once it is stale" and "does not claim a stale pending ticket twice", `tests/integration/orchestrator-postgres.test.ts` "claims a pending ticket that was never sent once it is stale" |

## Defects found and fixed
The pass found F-01, F-02 and F-03 (listed in `docs/threat-model.md` section 8): a delivered or dead ticket could be left with no audit record. Fix approved by the owner 2026-12-29: the audit record (and, for a dead ticket, the responder alert) is written before the ticket ledger records the outcome.
- In a call (`src/orchestrator/call-orchestrator.ts`): if the `ticket_created` write fails after an ack, the attempt is recorded as `error` with a next attempt time, so the retry worker sends the ticket again with the same idempotency key (the receiver returns the same ticket) and writes the record. The call ends safely as before. The attempt row says `error` although the receiver had acked; the ticket's final status is `acked`.
- In the retry worker (`src/orchestrator/ticket-retry.ts`): if the audit write or the alert fails, the ticket stays `retrying` under its claim lease and a later run repeats the attempt. A final attempt can therefore be sent one more time; if it succeeds the ticket ends `acked`.
- Each of the four partial-state tests fails on the code before the fix and passes after it.
- F-21 (found while fixing F-01, fixed 2026-12-31): a crash between storing the ticket as `pending` and its first send left the ticket unsent, because the retry worker claimed only `retrying` tickets. The worker now also claims a `pending` ticket 120 s (`TICKET_PENDING_STALE_SECONDS`) after it was stored, under the usual lease. If the call's first send was only slow, both sends reach the receiver with the same idempotency key and it returns the same ticket. The 2 offline tests fail on the old code.

## Not covered
- Real database, Twilio or ticketing outages; process kills.
