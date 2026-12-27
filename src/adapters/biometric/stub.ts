// STUB voice biometric adapter (T-048, D-12). It verifies nothing: every request gets
// { outcome: "unavailable", implementation: "STUB", reason: "no_provider" }. It reads no audio, calls no
// provider and stores nothing. Do not describe voice biometrics as implemented anywhere (rule 50).
import type { BiometricPort, BiometricRequest, BiometricResult } from "../../ports/biometric.js";
import type { TenantContext } from "../../tenancy/context.js";

export const BIOMETRIC_STUB_RESULT: BiometricResult = Object.freeze({ outcome: "unavailable", implementation: "STUB", reason: "no_provider" });

export class StubBiometric implements BiometricPort {
  /** Calls received, for tests: token and call reference only. */
  readonly calls: { tenantId: string; request: BiometricRequest }[] = [];

  verify(context: TenantContext, request: BiometricRequest): Promise<BiometricResult> {
    this.calls.push({ tenantId: context.tenantId, request });
    return Promise.resolve(BIOMETRIC_STUB_RESULT);
  }
}
