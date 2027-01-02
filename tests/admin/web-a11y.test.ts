// T-052 enterprise redesign, phase 7: accessibility regression over every view and state. The same rules the
// phase 7 browser check used, run on the node trees: every field is labelled, every button and link has a name,
// ids are unique, ARIA references point at elements that exist, and each page has exactly one h1.
import { describe, expect, it } from "vitest";
import {
  auditView,
  dashboardView,
  deletionDialog,
  errorView,
  navView,
  noRolesView,
  noticesView,
  sensitiveChanges,
  settingsConfirmation,
  settingsErrors,
  settingsView,
  signInView,
  tenantCodeError,
  textOf,
  ticketDetailView,
  ticketsView,
  usersView,
  type ConfigView,
  type SessionData,
  type VNode,
} from "../../src/admin/web/render.js";

const at = "2027-01-02T10:00:00.000Z";
const session = (roles: SessionData["roles"]): SessionData => ({ user_ref: "tok_USERADMIN0000000001", tenant_ref: "tok_TENANTA0000000000001", roles, csrf_token: "c".repeat(43), expires_at: at });
const ticket = (n: number, over: Record<string, unknown> = {}) => ({ report_id: `00000000-0000-4000-8000-00000000000${String(n)}`, reference: `SV-000${String(n)}`, status: "acked", severity_level: "S1", escalated: true, review_flag: true, created_at: at, ...over });
const record = (seq: number) => ({ seq, event_type: "config_change", actor: "tok_USERADMIN0000000001", created_at: at, hash: "a".repeat(64), prev_hash: "b".repeat(64), correlation_id: "44444444-4444-4444-8444-444444444444", event_key: "k", payload: { user_ref: "tok_USERNEW000000000C3" } });
const config: ConfigView = {
  editable: { consent_text: "Consent.", on_call_numbers: ["+12025550101"], retention: { reports_days: 30, transcripts_days: 0 }, relay: { interrupt_sensitivity: "low", turn_min_silence_ms: 600, ignore_backchannel: false }, blocked_caller_hashes: [], cross_region_opt_in: false },
  read_only: { tenant_ref: "tok_TENANTA0000000000001", region: "US", llm_provider: "openai", llm_model: "m", ticketing_kind: "webhook", severity_matrix_version: "1.0.0" },
};
const draft = { consent_text: "", on_call_numbers: "+442071234567", reports_days: "0", transcripts_days: "0", interrupt_sensitivity: "low", turn_min_silence_ms: "50", ignore_backchannel: false, cross_region_opt_in: true };
const users = { items: [{ user_ref: "tok_USERADMIN0000000001", roles: ["tenant_admin" as const], created_at: at }, { user_ref: "tok_USERNEW000000000C3", roles: [], created_at: at }] };
const officer = session(["compliance_officer"]);
const admin = session(["tenant_admin"]);

/** Each entry is one screen as the browser shows it: the shell (when signed in), the page and any open dialog. */
const screens: Record<string, VNode[]> = {
  "sign-in": [signInView("")],
  "sign-in with error": [signInView("DEMO", "Your session ended.", { fieldError: tenantCodeError("DEMO") ?? "" })],
  "sign-in busy": [signInView("tok_DEMOTENANT0000000001", undefined, { busy: true })],
  "no roles": [navView(session([]), undefined), noRolesView()],
  error: [navView(officer, "tickets"), errorView("The dashboard could not reach the server. Try again.")],
  dashboard: [navView(officer, "dashboard", { accountOpen: true }), dashboardView({ items: [ticket(1), ticket(2, { status: "dead" })], next_cursor: "x" }, { items: [] }, at)],
  "dashboard, drawer open": [navView(officer, "dashboard", { drawerOpen: true }), dashboardView({ items: [] }, undefined, at)],
  tickets: [navView(officer, "tickets", { collapsed: true }), ticketsView({ items: [ticket(1), ticket(2)], next_cursor: "x" }, { status: "acked" }, at, true, { kind: "tickets", format: "csv", from: "2027-01-01" })],
  "tickets, none match": [navView(officer, "tickets"), ticketsView({ items: [] }, { severity: "S1" }, at)],
  "ticket detail": [navView(officer, "tickets"), ticketDetailView({ ticket: ticket(1), reporter_token: "tok_SYNTHREPORTER00000001", matrix_version: "1.0.0", incident: { location: "Bay 4" }, attempts: [{ attempt: 1, outcome: "acked", attempted_at: at }] })],
  audit: [navView(officer, "audit"), auditView({ items: [record(1), record(2), record(3)], next_cursor: "x" }, { valid: true, records: 3, sealed_segments: 0, lock_verified_segments: 0 }, at, undefined, true, { expanded: new Set([2]), verifiedAt: at })],
  "audit, verifying": [navView(officer, "audit"), auditView({ items: [record(1)] }, undefined, at, "00000000-0000-4000-8000-000000000001", false, { verifying: true, category: "admin" })],
  notices: [navView(session(["on_call_responder"]), "notices"), noticesView({ items: [{ notice_id: "n", report_id: "r", reason_code: "ticket_failed", severity_level: "S2", delivery_status: "failed", created_at: at }] }, at)],
  settings: [navView(admin, "settings"), settingsView(config)],
  "settings with errors": [navView(admin, "settings"), settingsView(config, { kind: "bad", text: "Some values are missing or invalid." }, { draft, errors: settingsErrors(draft) })],
  "settings confirmation": [navView(admin, "settings"), settingsView(config), settingsConfirmation(sensitiveChanges(config.editable, { ...draft, consent_text: "Consent.", reports_days: "30", turn_min_silence_ms: "600", on_call_numbers: "+12025550102" }))],
  users: [navView(admin, "users"), usersView(users, { kind: "ok", text: "Roles saved." }, admin.user_ref)],
  "users, deletion dialog": [navView(admin, "users"), usersView(users, undefined, admin.user_ref), deletionDialog({ token: "tok_x", again: "tok_y", error: "Nothing was deleted." })],
};

function all(nodes: readonly (VNode | string)[], out: VNode[] = []): VNode[] {
  for (const node of nodes) {
    if (typeof node === "string") continue;
    out.push(node);
    all(node.children, out);
  }
  return out;
}
/** Inputs inside a <label> are labelled by it. */
function wrappedInputs(nodes: readonly (VNode | string)[]): Set<VNode> {
  const inside = new Set<VNode>();
  for (const label of all(nodes).filter((n) => n.tag === "label")) for (const n of all(label.children)) if (n.tag === "input") inside.add(n);
  return inside;
}

describe.each(Object.entries(screens))("%s", (_name, nodes) => {
  const elements = all(nodes);
  const ids = elements.flatMap((n) => (n.attrs["id"] === undefined ? [] : [n.attrs["id"]]));

  it("labels every field", () => {
    const labelFor = new Set(elements.filter((n) => n.tag === "label").map((n) => n.attrs["for"]));
    const wrapped = wrappedInputs(nodes);
    for (const field of elements.filter((n) => ["input", "select", "textarea"].includes(n.tag) && n.attrs["type"] !== "hidden")) {
      const labelled = (field.attrs["id"] !== undefined && labelFor.has(field.attrs["id"])) || wrapped.has(field) || field.attrs["aria-label"] !== undefined;
      expect(labelled, `${field.tag} ${field.attrs["name"] ?? ""}`).toBe(true);
    }
  });

  it("names every button and link", () => {
    for (const control of elements.filter((n) => n.tag === "button" || n.tag === "a")) {
      expect((control.attrs["aria-label"] ?? textOf(control)).trim(), `${control.tag} ${control.attrs["class"] ?? ""}`).not.toBe("");
    }
  });

  it("uses each id once, and ARIA references point at elements that exist", () => {
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    for (const node of elements) {
      for (const attr of ["aria-controls", "aria-labelledby", "aria-describedby"]) {
        for (const ref of (node.attrs[attr] ?? "").split(/\s+/).filter((r) => r !== "")) expect(ids, `${attr} -> ${ref}`).toContain(ref);
      }
    }
  });

  it("has exactly one h1", () => {
    expect(elements.filter((n) => n.tag === "h1")).toHaveLength(1);
  });
});
