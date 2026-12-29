// Problem details (RFC 9457) for the admin API (contracts/openapi/admin.json, Problem). detail is fixed text and
// fields names request fields only; neither ever contains input values, secrets or internal errors.
import { ErrorCode } from "../errors/index.js";

/** Admin API codes in addition to the service's ErrorCode values. */
export const AdminCode = {
  Unauthenticated: "SV-AUTHN-001",
  NotFound: "SV-NOTFOUND-001",
  Conflict: "SV-CONFLICT-001",
  PreconditionFailed: "SV-CONFLICT-002",
  ExportTooLarge: "SV-EXPORT-001",
  Internal: "SV-INTERNAL-001",
} as const;

export interface Problem {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly detail?: string;
  readonly fields?: readonly string[];
}

export class HttpProblem extends Error {
  constructor(readonly problem: Problem) {
    super(problem.title);
    this.name = "HttpProblem";
  }
}

function make(status: number, title: string, code: string, detail?: string, fields?: readonly string[]): HttpProblem {
  return new HttpProblem({
    type: "about:blank",
    title,
    status,
    code,
    ...(detail === undefined ? {} : { detail }),
    ...(fields === undefined || fields.length === 0 ? {} : { fields: fields.slice(0, 50).map((field) => field.slice(0, 100)) }),
  });
}

export const problems = {
  badRequest: (fields: readonly string[]) => make(400, "Bad request", ErrorCode.ValidationFailed, "Some fields are missing or invalid.", fields),
  unauthenticated: () => make(401, "Not signed in", AdminCode.Unauthenticated, "Sign in again."),
  forbidden: () => make(403, "Forbidden", ErrorCode.Forbidden, "You are not allowed to do that."),
  csrf: () => make(403, "Forbidden", ErrorCode.Forbidden, "The request is missing a valid CSRF token."),
  notFound: () => make(404, "Not found", AdminCode.NotFound),
  conflict: (detail: string) => make(409, "Conflict", AdminCode.Conflict, detail),
  precondition: () => make(412, "Precondition failed", AdminCode.PreconditionFailed, "The settings changed since they were read. Load them again."),
  exportTooLarge: (limit: number) =>
    make(422, "Export too large", AdminCode.ExportTooLarge, `More than ${String(limit)} rows match. Narrow the time range.`, ["from", "to"]),
  internal: () => make(500, "Internal error", AdminCode.Internal),
};
