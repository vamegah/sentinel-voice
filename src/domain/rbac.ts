// RBAC policy (T-016; requirements 3, 4.5 and 6 RBAC; design Data Models "RBAC policy (deny by default)").
// Pure and deny by default: an action is allowed only if one of the subject's roles grants it, the
// resource belongs to the subject's tenant, and any per-resource condition holds.
//
// Grants, from the requirements and the design:
// - Field Worker: create reports (by phone) only.
// - Compliance Officer: view and export tickets and audit records of their own tenant.
// - On-Call Responder: receive transfers, and read only the tickets of escalated reports (decision 0011 E).
// - Tenant Admin: manage configuration, retention and users, and read audit records.

export const roles = ["field_worker", "compliance_officer", "on_call_responder", "tenant_admin"] as const;
export type Role = (typeof roles)[number];

export const actions = [
  "report.create",
  "ticket.read",
  "ticket.export",
  "audit.read",
  "audit.export",
  "transfer.receive",
  "config.read",
  "config.manage",
  "retention.manage",
  "users.manage",
] as const;
export type Action = (typeof actions)[number];

/**
 * "assigned" means the grant is restricted: it applies only to resources handed to this subject. In `authorize`
 * that is a resource whose assignedToRef is the subject. The admin API applies the On-Call Responder's
 * "ticket.read": "assigned" more widely, as every ticket of an escalated report, meaning a report with a responder
 * notice (decision 0011 E; src/persistence/admin.ts `escalatedOnly`). Tickets are not handed to one responder.
 */
type Grant = "any" | "assigned";

const policy: Readonly<Record<Role, Partial<Readonly<Record<Action, Grant>>>>> = {
  field_worker: { "report.create": "any" },
  compliance_officer: { "ticket.read": "any", "ticket.export": "any", "audit.read": "any", "audit.export": "any" },
  on_call_responder: { "transfer.receive": "any", "ticket.read": "assigned" },
  tenant_admin: {
    "config.read": "any",
    "config.manage": "any",
    "retention.manage": "any",
    "users.manage": "any",
    "audit.read": "any",
  },
};

export interface Subject {
  /** Tenant of the authenticated subject, from the verified session, never from the request body. */
  readonly tenantId: string;
  readonly roles: readonly string[];
  /** Opaque token of the subject, used for per-resource assignment checks. */
  readonly subjectRef: string;
}

export interface Resource {
  readonly tenantId: string;
  /** Token of the responder a ticket or transfer was handed to, if any. */
  readonly assignedToRef?: string;
}

export type AuthorizationResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: "unknown_action" | "no_role_grants_action" | "cross_tenant" | "not_assigned" };

function isRole(value: string): value is Role {
  return (roles as readonly string[]).includes(value);
}

function isAction(value: string): value is Action {
  return (actions as readonly string[]).includes(value);
}

/** Decides whether the subject may perform the action on the resource. Deny by default. */
export function authorize(subject: Subject, action: string, resource: Resource): AuthorizationResult {
  if (!isAction(action)) return { allowed: false, reason: "unknown_action" };
  if (subject.tenantId !== resource.tenantId) return { allowed: false, reason: "cross_tenant" };
  const grants = subject.roles.filter(isRole).map((role) => policy[role][action]).filter((grant) => grant !== undefined);
  if (grants.length === 0) return { allowed: false, reason: "no_role_grants_action" };
  if (grants.includes("any")) return { allowed: true };
  return resource.assignedToRef !== undefined && resource.assignedToRef === subject.subjectRef
    ? { allowed: true }
    : { allowed: false, reason: "not_assigned" };
}

/** The static grant table, for documentation and tests. */
export function grantFor(role: Role, action: Action): Grant | "none" {
  return policy[role][action] ?? "none";
}
