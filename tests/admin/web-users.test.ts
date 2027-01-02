// T-052 enterprise redesign, phase 6: users and roles. Role texts match the grants, role changes are described
// before saving (with a warning before removing your own admin role), tokens are masked, and personal-data deletion
// happens in a dialog that needs the exact token twice.
import { describe, expect, it } from "vitest";
import { deletionDialog, roleChanges, roleDescriptions, rolesFromForm, textOf, usersView, type UserData, type VNode } from "../../src/admin/web/render.js";
import { grantFor, roles } from "../../src/domain/rbac.js";

const hostile = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
const me = "tok_USERADMIN0000000001";
const users: UserData[] = [
  { user_ref: me, roles: ["tenant_admin"], created_at: "2027-01-01T10:00:00.000Z", last_sign_in_at: "2027-01-02T10:00:00.000Z" },
  { user_ref: "tok_USERCOMPLY0000000B2", roles: ["compliance_officer"], created_at: "2027-01-01T10:00:00.000Z" },
  { user_ref: "tok_USERNEW000000000C3", roles: [], created_at: "2027-01-02T09:00:00.000Z" },
];

function all(node: VNode | string, out: VNode[] = []): VNode[] {
  if (typeof node === "string") return out;
  out.push(node);
  for (const child of node.children) all(child, out);
  return out;
}

describe("role descriptions", () => {
  it("cover every role and match what the grants allow", () => {
    expect(Object.keys(roleDescriptions).sort()).toEqual([...roles].sort());
    // Sentences that claim a grant are checked against the grant table.
    expect(grantFor("compliance_officer", "ticket.export")).toBe("any");
    expect(grantFor("compliance_officer", "audit.export")).toBe("any");
    expect(grantFor("on_call_responder", "ticket.read")).toBe("assigned");
    expect(grantFor("on_call_responder", "transfer.receive")).toBe("any");
    for (const action of ["config.manage", "retention.manage", "users.manage", "audit.read"] as const) expect(grantFor("tenant_admin", action)).toBe("any");
    expect(grantFor("field_worker", "report.create")).toBe("any");
    expect(roleDescriptions.field_worker).toContain("no dashboard pages");
  });

  it("are shown on the page", () => {
    const text = textOf(usersView({ items: users }));
    for (const description of Object.values(roleDescriptions)) expect(text).toContain(description);
  });
});

describe("role changes", () => {
  it("say what is added and removed, or nothing when unchanged", () => {
    expect(roleChanges(["compliance_officer"], ["compliance_officer"])).toBeUndefined();
    expect(roleChanges(["compliance_officer"], ["tenant_admin", "compliance_officer"])?.text).toBe("Unsaved: adds Tenant Admin.");
    expect(roleChanges(["compliance_officer", "on_call_responder"], ["tenant_admin"])?.text).toBe("Unsaved: adds Tenant Admin; removes Compliance Officer, On-Call Responder.");
  });

  it("warn before removing your own admin role, and before leaving someone with no roles", () => {
    expect(roleChanges(["tenant_admin"], ["compliance_officer"], true)?.warning).toContain("you will lose access to this page");
    expect(roleChanges(["tenant_admin"], ["compliance_officer"], false)?.warning).toBeUndefined();
    expect(roleChanges(["compliance_officer"], [], false)?.warning).toBe("With no roles this person sees no dashboard pages.");
  });

  it("read only known roles that are ticked", () => {
    expect(rolesFromForm({ tenant_admin: true, compliance_officer: false, field_worker: "true", superuser: true })).toEqual(["tenant_admin"]);
  });
});

describe("users page", () => {
  const view = usersView({ items: users }, undefined, me);

  it("masks every token in text and keeps the full value only for the copy buttons and the form", () => {
    const text = textOf(view);
    for (const user of users) expect(text).not.toContain(user.user_ref);
    expect(text).toContain("tok_USER…0001");
    const copies = all(view).filter((n) => n.attrs["data-action"] === "copy").map((n) => n.attrs["data-copy"]);
    expect(copies).toEqual(users.map((u) => u.user_ref));
  });

  it("marks your own account, users without roles, and shows the current roles", () => {
    const rows = all(all(view).find((n) => n.tag === "tbody") ?? "").filter((n) => n.tag === "tr");
    expect(textOf(rows[0] ?? "")).toContain("You");
    expect(textOf(rows[1] ?? "")).not.toContain("You");
    expect(textOf(rows[2] ?? "")).toContain("No roles yet");
    expect(textOf(rows[0] ?? "")).toContain("Current: Tenant Admin");
    expect(textOf(rows[2] ?? "")).toContain("Current: none");
    const forms = all(view).filter((n) => n.attrs["data-action"] === "save-roles");
    expect(forms.map((f) => [f.attrs["data-current"], f.attrs["data-self"]])).toEqual([
      ["tenant_admin", "true"],
      ["compliance_officer", "false"],
      ["", "false"],
    ]);
  });

  it("keeps Save roles off until something changes, and labels each group of checkboxes", () => {
    for (const save of all(view).filter((n) => n.attrs["data-save-roles"] !== undefined)) expect(save.attrs).toHaveProperty("disabled");
    const legends = all(view).filter((n) => n.tag === "legend").map((n) => textOf(n));
    expect(legends).toEqual(["Roles for tok_USER…0001", "Roles for tok_USER…00B2", "Roles for tok_USER…00C3"]);
  });

  it("explains that people are added on first sign-in, and offers no invitation", () => {
    expect(textOf(view)).toContain("People are added on their first sign-in, with no roles.");
    expect(textOf(view)).not.toMatch(/add user|invite user/i);
  });

  it("counts users on this page and warns when only one Tenant Admin is left", () => {
    const stat = (label: string) => all(view).find((n) => (n.attrs["class"] ?? "").startsWith("stat ") && textOf(n).includes(label));
    expect(textOf(stat("Users on this page") ?? "").trim().split(" ")[0]).toBe("3");
    expect(stat("Tenant Admins")?.attrs["class"]).toBe("stat tone-warn");
    expect(textOf(stat("Without roles") ?? "").trim().split(" ")[0]).toBe("1");
  });

  it("has a page-only search linked to the table", () => {
    expect(all(view).find((n) => n.tag === "input" && n.attrs["type"] === "search")?.attrs["data-search"]).toBe("users-table");
    expect(all(view).find((n) => n.tag === "table")?.attrs["id"]).toBe("users-table");
  });
});

describe("deletion dialog", () => {
  it("is a labelled danger dialog whose fields and buttons submit together", () => {
    const dialog = deletionDialog();
    expect(all(dialog).find((n) => n.attrs["role"] === "dialog")?.attrs).toMatchObject({ class: "modal modal-danger", "aria-modal": "true", "aria-labelledby": "confirm-deletion-title" });
    const form = all(dialog).find((n) => n.tag === "form");
    expect(form?.attrs).toEqual({ "data-action": "delete-personal-data", novalidate: "" });
    expect(all(form ?? "").filter((n) => n.tag === "button").map((b) => b.attrs["data-action"] ?? b.attrs["type"])).toEqual(["close-modal", "submit"]);
  });

  it("turns Delete on only when both entries hold the same well-formed token", () => {
    const submit = (state: Parameters<typeof deletionDialog>[0]) => all(deletionDialog(state)).find((n) => n.tag === "button" && n.attrs["type"] === "submit");
    expect(submit({})?.attrs).toHaveProperty("disabled");
    expect(submit({ token: "tok_SYNTHPERSON00000001", again: "tok_SYNTHPERSON00000002" })?.attrs).toHaveProperty("disabled");
    expect(submit({ token: "tok_short", again: "tok_short" })?.attrs).toHaveProperty("disabled");
    expect(submit({ token: "tok_SYNTHPERSON00000001", again: "tok_SYNTHPERSON00000001" })?.attrs).not.toHaveProperty("disabled");
    expect(textOf(deletionDialog({ token: "tok_SYNTHPERSON00000001", again: "tok_SYNTHPERSON00000001" }))).toContain("The two entries match.");
  });

  it("keeps what was typed and shows the error, as text only", () => {
    const dialog = deletionDialog({ token: hostile, again: "x", error: "The two entries do not match, or the token is not in the tok_ form. Nothing was deleted." });
    const inputs = all(dialog).filter((n) => n.tag === "input");
    expect(inputs.map((i) => [i.attrs["name"], i.attrs["value"], i.attrs["aria-invalid"]])).toEqual([
      ["token", hostile, "true"],
      ["token_confirm", "x", "true"],
    ]);
    expect(textOf(all(dialog).find((n) => n.attrs["id"] === "delete-error") ?? "")).toContain("Nothing was deleted.");
    expect(all(dialog).map((n) => n.tag)).not.toContain("script");
  });

  it("shows a busy Delete button while deleting", () => {
    const submit = all(deletionDialog({ token: "tok_SYNTHPERSON00000001", again: "tok_SYNTHPERSON00000001", busy: true })).find((n) => n.tag === "button" && n.attrs["type"] === "submit");
    expect(submit?.attrs).toMatchObject({ disabled: "", "aria-busy": "true" });
    expect(textOf(submit ?? "")).toContain("Deleting…");
  });
});
