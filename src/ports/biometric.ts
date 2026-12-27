// Voice biometric verification port (T-048; requirements 4.2 "optional voice-biometric verification (via a
// third-party provider) for high-severity report categories"; design BiometricPort; D-12).
// PLANNED: no provider is chosen and none is integrated. The only adapter is a STUB
// (src/adapters/biometric/stub.ts) that always answers "unavailable" and says so in its result. The port is
// not called by the call flow; authentication stays employee ID plus DTMF (D-03).
// Biometric data is special-category personal data (OQ-16): a real adapter needs its own decision record,
// evidence row and retention rule before it is wired in.
import type { TenantContext } from "../tenancy/context.js";

export interface BiometricRequest {
  /** Token of the employee the caller claims to be. Never a name or ID. */
  readonly employeeToken: string;
  /** Opaque call reference (callRefFor), never the Twilio call SID. */
  readonly callRef: string;
}

/**
 * The stub's only answer: nothing was verified. implementation is "STUB" so a caller cannot mistake it for a
 * verification. Results from a real provider are not defined until a provider is chosen.
 */
export interface BiometricUnavailable {
  readonly outcome: "unavailable";
  readonly implementation: "STUB";
  readonly reason: "no_provider";
}

export type BiometricResult = BiometricUnavailable;

export interface BiometricPort {
  verify(context: TenantContext, request: BiometricRequest): Promise<BiometricResult>;
}
