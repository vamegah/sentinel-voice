// Error taxonomy (T-010). Every error the service raises on purpose carries a stable code and a
// safe public message. Internal details (causes, stack traces, values) are never shown to callers
// or written to startup output.

export const ErrorCode = {
  ConfigInvalid: "SV-CONFIG-001",
  InvalidTransition: "SV-STATE-001",
  ValidationFailed: "SV-VALIDATION-001",
  TenantUnresolved: "SV-TENANT-001",
  ExternalTimeout: "SV-EXTERNAL-001",
  ExternalFailure: "SV-EXTERNAL-002",
  Forbidden: "SV-AUTHZ-001",
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export abstract class AppError extends Error {
  abstract readonly code: ErrorCode;
  /** Plain-language text that is safe to show or speak. Never contains input values. */
  abstract readonly publicMessage: string;
}

export interface ConfigIssue {
  /** Name of the configuration field (environment variable). */
  readonly path: string;
  /** What is wrong. Never contains the configured value, which may be secret. */
  readonly message: string;
}

export class ConfigError extends AppError {
  readonly code = ErrorCode.ConfigInvalid;
  readonly publicMessage = "Configuration is invalid.";
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(`Configuration is invalid: ${issues.map((issue) => issue.path).join(", ")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

export class InvalidTransitionError extends AppError {
  readonly code = ErrorCode.InvalidTransition;
  readonly publicMessage = "Sorry, something went wrong with this call.";
  readonly state: string;
  readonly event: string;

  constructor(state: string, event: string) {
    super(`No transition from state ${state} on event ${event}`);
    this.name = "InvalidTransitionError";
    this.state = state;
    this.event = event;
  }
}

export class ValidationError extends AppError {
  readonly code = ErrorCode.ValidationFailed;
  readonly publicMessage = "Sorry, I did not get that.";
  /** Field paths that failed validation. Values are never included. */
  readonly paths: readonly string[];

  constructor(subject: string, paths: readonly string[]) {
    super(`${subject} failed validation at: ${paths.join(", ") || "(root)"}`);
    this.name = "ValidationError";
    this.paths = paths;
  }
}

export class TenantUnresolvedError extends AppError {
  readonly code = ErrorCode.TenantUnresolved;
  readonly publicMessage = "This number is not in service.";

  constructor() {
    super("No tenant matches the verified request");
    this.name = "TenantUnresolvedError";
  }
}

export class ExternalTimeoutError extends AppError {
  readonly code = ErrorCode.ExternalTimeout;
  readonly publicMessage = "Sorry, that is taking longer than expected.";
  readonly dependency: string;
  readonly timeoutMs: number;

  constructor(dependency: string, timeoutMs: number) {
    super(`${dependency} did not respond within ${String(timeoutMs)} ms`);
    this.name = "ExternalTimeoutError";
    this.dependency = dependency;
    this.timeoutMs = timeoutMs;
  }
}

export class ExternalFailureError extends AppError {
  readonly code = ErrorCode.ExternalFailure;
  readonly publicMessage = "Sorry, a connected service is not available right now.";
  readonly dependency: string;

  constructor(dependency: string, options?: { cause?: unknown }) {
    super(`${dependency} failed`, options);
    this.name = "ExternalFailureError";
    this.dependency = dependency;
  }
}
export class ForbiddenError extends AppError {
  readonly code = ErrorCode.Forbidden;
  readonly publicMessage = "You are not allowed to do that.";
  /** The RBAC action that was denied and why (src/domain/rbac.ts). No subject or resource values. */
  readonly action: string;
  readonly reason: string;
  constructor(action: string, reason: string) {
    super(`Denied ${action}: ${reason}`);
    this.name = "ForbiddenError";
    this.action = action;
    this.reason = reason;
  }
}
