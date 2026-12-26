// Ticket retry schedule (T-042; design Error Handling "Ticket delivery": exponential backoff with a cap,
// then Dead plus an alert). Pure: no I/O, clock or randomness, so the schedule is the same in every test.
// Attempt 1 is the one during the call. After a failed attempt n, the next try waits
// BASE * 4^(n-1) seconds, capped: 30 s, 2 min, 8 min, 32 min, 1 h. The ticket is dead after MAX attempts.

export const TICKET_RETRY_BASE_SECONDS = 30;
export const TICKET_RETRY_CAP_SECONDS = 3600;
export const TICKET_MAX_ATTEMPTS = 6;

export type RetryDecision = { readonly kind: "retry"; readonly afterSeconds: number } | { readonly kind: "dead" };

/** What to do after failed attempt number `attempt` (1-based). */
export function afterFailedAttempt(attempt: number): RetryDecision {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError("attempt must be a positive whole number");
  if (attempt >= TICKET_MAX_ATTEMPTS) return { kind: "dead" };
  return { kind: "retry", afterSeconds: Math.min(TICKET_RETRY_CAP_SECONDS, TICKET_RETRY_BASE_SECONDS * 4 ** (attempt - 1)) };
}
