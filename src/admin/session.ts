// Admin sessions (T-050; decisions 0011 B and 0012 B). The browser holds only an opaque random session ID in the
// sv_session cookie; the database holds its SHA-256. A session lasts at most 8 hours and ends after 30 minutes
// without a request. Every request that changes state must send X-CSRF-Token equal to the session's token.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "sv_session";
export const CSRF_HEADER = "x-csrf-token";
export const SESSION_ABSOLUTE_MS = 8 * 3_600_000;
export const SESSION_IDLE_MS = 30 * 60_000;

const sessionIdPattern = /^[A-Za-z0-9_-]{43}$/;

/** A new session ID (32 random bytes, base64url) and CSRF token. */
export function newSessionSecrets(): { sessionId: string; csrfToken: string } {
  return { sessionId: randomBytes(32).toString("base64url"), csrfToken: randomBytes(32).toString("base64url") };
}

export function hashSessionId(sessionId: string): string {
  return createHash("sha256").update(`admin-session:${sessionId}`).digest("hex");
}

/** The session ID from a Cookie header, or undefined when absent or malformed. */
export function sessionIdFromCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) {
      const value = rest.join("=");
      return sessionIdPattern.test(value) ? value : undefined;
    }
  }
  return undefined;
}

/** Set-Cookie value for a new session (used by the SSO sign-in, T-051). */
export function sessionCookie(sessionId: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${sessionId}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${String(maxAgeSeconds)}`;
}

/** Set-Cookie value that clears the session cookie. */
export const CLEARED_SESSION_COOKIE = `${SESSION_COOKIE}=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

/** Constant-time comparison of the CSRF header with the session's token. */
export function csrfMatches(header: unknown, expected: string): boolean {
  if (typeof header !== "string") return false;
  const given = Buffer.from(header, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** Whether a session is still usable at `now`. */
export function sessionLive(session: { expiresAt: Date; lastSeenAt: Date }, now: Date): boolean {
  return session.expiresAt.getTime() > now.getTime() && session.lastSeenAt.getTime() + SESSION_IDLE_MS > now.getTime();
}
