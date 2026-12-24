// T-016: RBAC policy. The full role-by-action matrix is covered, deny by default, tenant isolation and
// per-resource assignment for responders. Tokens and IDs are synthetic.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { actions, authorize, grantFor, roles, type Action, type Role } from "../../src/domain/rbac.js";

const tenantA = "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10";
const tenantB = "7a2d3b0f-1c8e-4d4f-8b62-3e9f5a7b8c21";
const me = "tok_USER0000000000000001";
const someoneElse = "tok_USER0000000000000002";

// Expected grants: "any", "assigned" (responder, own handoffs only) or "none". Every cell is listed so a
// policy change shows up as a test diff.
const expected: Record<Role, Record<Action, "any" | "assigned" | "none">> = {
  field_worker: {
    "report.create": "any",
    "ticket.read": "none",
    "ticket.export": "none",
    "audit.read": "none",
    "audit.export": "none",
    "transfer.receive": "none",
    "config.read": "none",
    "config.manage": "none",
    "retention.manage": "none",
    "users.manage": "none",
  },
  compliance_officer: {
    "report.create": "none",
    "ticket.read": "any",
    "ticket.export": "any",
    "audit.read": "any",
    "audit.export": "any",
    "transfer.receive": "none",
    "config.read": "none",
    "config.manage": "none",
    "retention.manage": "none",
    "users.manage": "none",
  },
  on_call_responder: {
    "report.create": "none",
    "ticket.read": "assigned",
    "ticket.export": "none",
    "audit.read": "none",
    "audit.export": "none",
    "transfer.receive": "any",
    "config.read": "none",
    "config.manage": "none",
    "retention.manage": "none",
    "users.manage": "none",
  },
  tenant_admin: {
    "report.create": "none",
    "ticket.read": "none",
    "ticket.export": "none",
    "audit.read": "any",
    "audit.export": "none",
    "transfer.receive": "none",
    "config.read": "any",
    "config.manage": "any",
    "retention.manage": "any",
    "users.manage": "any",
  },
};

const matrixCases = roles.flatMap((role) => actions.map((action) => [role, action, expected[role][action]] as const));

describe("role by action matrix", () => {
  it("covers every role and every action", () => {
    expect(matrixCases).toHaveLength(roles.length * actions.length);
  });

  it.each(matrixCases)("%s / %s -> %s", (role, action, grant) => {
    expect(grantFor(role, action)).toBe(grant);
    const subject = { tenantId: tenantA, roles: [role], subjectRef: me };
    const own = authorize(subject, action, { tenantId: tenantA, assignedToRef: me });
    const notMine = authorize(subject, action, { tenantId: tenantA, assignedToRef: someoneElse });
    const unassigned = authorize(subject, action, { tenantId: tenantA });
    if (grant === "any") {
      expect([own.allowed, notMine.allowed, unassigned.allowed]).toEqual([true, true, true]);
    } else if (grant === "assigned") {
      expect(own.allowed).toBe(true);
      expect(notMine).toEqual({ allowed: false, reason: "not_assigned" });
      expect(unassigned).toEqual({ allowed: false, reason: "not_assigned" });
    } else {
      expect(own).toEqual({ allowed: false, reason: "no_role_grants_action" });
    }
  });
});

describe("deny by default", () => {
  it("denies a subject with no roles", () => {
    for (const action of actions) {
      expect(authorize({ tenantId: tenantA, roles: [], subjectRef: me }, action, { tenantId: tenantA }).allowed).toBe(false);
    }
  });

  it("ignores unknown roles", () => {
    expect(authorize({ tenantId: tenantA, roles: ["superuser", "admin"], subjectRef: me }, "config.manage", { tenantId: tenantA })).toEqual({
      allowed: false,
      reason: "no_role_grants_action",
    });
  });

  it("denies unknown actions", () => {
    expect(authorize({ tenantId: tenantA, roles: [...roles], subjectRef: me }, "ticket.delete", { tenantId: tenantA })).toEqual({
      allowed: false,
      reason: "unknown_action",
    });
  });

  it("combines grants of several roles", () => {
    const subject = { tenantId: tenantA, roles: ["field_worker", "compliance_officer"], subjectRef: me };
    expect(authorize(subject, "report.create", { tenantId: tenantA }).allowed).toBe(true);
    expect(authorize(subject, "ticket.export", { tenantId: tenantA }).allowed).toBe(true);
    expect(authorize(subject, "config.manage", { tenantId: tenantA }).allowed).toBe(false);
  });
});

describe("tenant isolation", () => {
  it("denies every action on another tenant's resource, for every role (property test)", async () => {
    await fc.assert(
      fc.property(fc.subarray([...roles]), fc.constantFrom(...actions), (subjectRoles, action) => {
        const result = authorize({ tenantId: tenantA, roles: subjectRoles, subjectRef: me }, action, { tenantId: tenantB, assignedToRef: me });
        return !result.allowed;
      }),
      { numRuns: 1000 },
    );
  });

  it("reports cross_tenant before role checks", () => {
    expect(authorize({ tenantId: tenantA, roles: ["compliance_officer"], subjectRef: me }, "ticket.read", { tenantId: tenantB })).toEqual({
      allowed: false,
      reason: "cross_tenant",
    });
  });
});
