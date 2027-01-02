// T-052: dashboard views (src/admin/web/render.ts). Caller words and other stored text stay text nodes, views can
// emit only allowlisted tags and attributes, links stay in the app, and navigation follows the roles.
import { describe, expect, it } from "vitest";
import { grantFor, roles } from "../../src/domain/rbac.js";
import {
  auditView,
  canExport,
  deletionDialog,
  deletionTokenFromForm,
  exportChoiceFromForm,
  h,
  navView,
  nextPaging,
  safeHref,
  settingsFromForm,
  settingsView,
  signInView,
  textOf,
  ticketDetailView,
  ticketsView,
  usersView,
  visiblePages,
  type ConfigView,
  type SessionData,
  type VNode,
} from "../../src/admin/web/render.js";

const hostile = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;

function walk(node: VNode | string, visit: (node: VNode) => void): void {
  if (typeof node === "string") return;
  visit(node);
  for (const child of node.children) walk(child, visit);
}
function allTags(node: VNode): string[] {
  const tags: string[] = [];
  walk(node, (n) => tags.push(n.tag));
  return tags;
}

const session = (roles: SessionData["roles"]): SessionData => ({ user_ref: "tok_DASHUSER0000000001", tenant_ref: "tok_TENANTA000000000001", roles, csrf_token: "c".repeat(43), expires_at: "2027-01-02T18:00:00.000Z" });
const config: ConfigView = {
  editable: {
    consent_text: hostile,
    on_call_numbers: ["+15005550101", "+15005550102"],
    retention: { reports_days: 2555, transcripts_days: 90 },
    relay: { interrupt_sensitivity: "medium", turn_min_silence_ms: 600, ignore_backchannel: true },
    blocked_caller_hashes: ["a".repeat(64)],
    cross_region_opt_in: false,
  },
  read_only: { tenant_ref: "tok_TENANTA000000000001", region: "US", llm_provider: "openai", llm_model: "demo-model", ticketing_kind: "webhook", severity_matrix_version: "1.0.0" },
};

describe("node builder", () => {
  it("refuses tags and attributes that could run code or load content", () => {
    for (const tag of ["script", "style", "iframe", "img", "object", "svg", "link"]) expect(() => h(tag)).toThrow(RangeError);
    for (const name of ["onclick", "onerror", "style", "srcdoc", "src", "formaction"]) expect(() => h("button", { [name]: "x" })).toThrow(RangeError);
  });

  it("keeps links inside the app", () => {
    for (const href of ["javascript:alert(1)", "https://evil.example.invalid", "//evil.example.invalid", "data:text/html,x", "#a\" onclick=\"x"]) expect(safeHref(href)).toBe("#");
    expect(safeHref("#ticket/abc-123")).toBe("#ticket/abc-123");
    expect(safeHref("/admin/api/v1/sso/tok_X/login")).toBe("/admin/api/v1/sso/tok_X/login");
    expect(h("a", { href: "javascript:alert(1)" }).attrs["href"]).toBe("#");
  });
});

describe("views", () => {
  it("shows stored text from a report as text only", () => {
    const view = ticketDetailView({
      ticket: { report_id: "9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b", reference: "SV-0001", status: "acked", severity_level: "S1", escalated: true, review_flag: false, created_at: "2027-01-02T10:00:00.000Z" },
      reporter_token: "tok_SYNTHREPORTER000001",
      matrix_version: "1.0.0",
      incident: { location: hostile, hazard_type: "spill", people_involved: { count: 2, injured_count: 1, injury_type: "first_aid" }, immediate_risk: "yes" },
      attempts: [{ attempt: 1, outcome: "acked", attempted_at: "2027-01-02T10:00:01.000Z" }],
    });
    expect(allTags(view)).not.toContain("script");
    expect(allTags(view)).not.toContain("img");
    expect(textOf(view)).toContain(hostile);
    expect(textOf(view)).toContain("Severity (rules engine)");
    // Redesign 2026-12-31: the people_involved slot in plain words instead of key: value pairs.
    expect(textOf(view)).toContain("2 people, 1 injured (first aid)");
    walk(view, (node) => {
      for (const value of Object.values(node.attrs)) expect(value).not.toContain("<script>");
    });
  });

  it("puts settings values in attributes and textarea text, never markup", () => {
    const view = settingsView(config);
    expect(allTags(view)).not.toContain("script");
    let consent: VNode | undefined;
    walk(view, (node) => {
      if (node.attrs["id"] === "consent_text") consent = node;
    });
    expect(consent?.tag).toBe("textarea");
    expect(consent?.children).toEqual([hostile]);
    expect(textOf(view)).toContain("Caller blocklist: 1 entry (kept as hashes).");
  });

  it("lists tickets with severity, escalation and review flags, and offers the next page", () => {
    const view = ticketsView(
      {
        items: [
          { report_id: "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d", reference: "SV-0002", status: "acked", severity_level: "S1", escalated: true, review_flag: true, created_at: "2027-01-02T10:05:00.000Z" },
          { report_id: "2b3c4d5e-6f70-4b2c-9d3e-4f5a6b7c8d9e", status: "retrying", severity_level: "S3", escalated: false, review_flag: false, created_at: "2027-01-02T10:00:00.000Z" },
        ],
        next_cursor: "abc",
      },
      { severity: "S1" },
      "2027-01-02T10:06:00.000Z",
    );
    const rows: VNode[] = [];
    walk(view, (node) => {
      if (node.tag === "tr" && node.attrs["class"] === "critical") rows.push(node);
    });
    expect(rows).toHaveLength(1);
    expect(textOf(view)).toContain("Needs review");
    expect(textOf(view)).toContain("Refreshes every 5 seconds");
    const buttons: string[] = [];
    walk(view, (node) => {
      if (node.tag === "button") buttons.push(node.attrs["data-action"] ?? (node.attrs["disabled"] !== undefined ? "disabled" : ""));
    });
    expect(buttons).toContain("more-tickets");
    // T-056: no export form unless the page is given an export choice (roles that may export).
    const forms: string[] = [];
    walk(view, (node) => {
      if (node.tag === "form") forms.push(node.attrs["data-action"] ?? "");
    });
    expect(forms).not.toContain("export");
    expect(textOf(view)).not.toContain("Not available yet");
  });

  it("offers the export form only to roles that hold both export grants, and keeps the last choice", () => {
    for (const role of roles) {
      expect(canExport([role])).toBe(grantFor(role, "ticket.export") === "any" && grantFor(role, "audit.export") === "any");
    }
    expect(canExport([])).toBe(false);
    const view = ticketsView({ items: [] }, {}, "2027-01-02T10:00:00.000Z", false, { kind: "audit", format: "json" });
    const selected: string[] = [];
    let form: VNode | undefined;
    walk(view, (node) => {
      if (node.tag === "form" && node.attrs["data-action"] === "export") form = node;
      if (node.tag === "option" && node.attrs["selected"] !== undefined) selected.push(node.attrs["value"] ?? "");
    });
    expect(form).toBeDefined();
    expect(selected).toEqual(expect.arrayContaining(["audit", "json"]));
    expect(exportChoiceFromForm({ kind: "tickets", format: "csv" })).toEqual({ kind: "tickets", format: "csv" });
    for (const values of [{}, { kind: "users", format: "csv" }, { kind: "tickets", format: "xlsx" }, { kind: true, format: "csv" }]) {
      expect(exportChoiceFromForm(values)).toBeUndefined();
    }
  });

  it("pages through tickets and audit records and back to the first page", () => {
    // Found in the R-11 browser check: the paging buttons had no handler. nextPaging is what the browser calls.
    expect(nextPaging({}, "more-tickets", "abc_-9")).toEqual({ tickets: "abc_-9" });
    expect(nextPaging({ tickets: "t1" }, "more-audit", "a1")).toEqual({ tickets: "t1", audit: "a1" });
    expect(nextPaging({ tickets: "t1", audit: "a1" }, "first-tickets", undefined)).toEqual({ audit: "a1" });
    expect(nextPaging({ tickets: "t1", audit: "a1" }, "first-audit", undefined)).toEqual({ tickets: "t1" });
    expect(nextPaging({ tickets: "t1" }, "first-tickets", undefined)).toEqual({});
    // Not a paging action, or a cursor the admin API would refuse: no change.
    for (const action of [undefined, "logout", "verify", "more-notices"]) expect(nextPaging({}, action, "abc")).toBeUndefined();
    for (const cursor of [undefined, "", "a b", "a/b", "x".repeat(201), hostile]) expect(nextPaging({}, "more-tickets", cursor)).toBeUndefined();

    const actions = (node: VNode) => {
      const found: string[] = [];
      walk(node, (n) => {
        if (n.tag === "button" && n.attrs["data-action"] !== undefined) found.push(n.attrs["data-action"]);
      });
      return found;
    };
    const ticketPage = { items: [], next_cursor: "abc" };
    expect(actions(ticketsView(ticketPage, {}, "2027-01-02T10:00:00.000Z"))).not.toContain("first-tickets");
    expect(actions(ticketsView(ticketPage, {}, "2027-01-02T10:00:00.000Z", true))).toEqual(expect.arrayContaining(["first-tickets", "more-tickets"]));
    expect(actions(ticketsView({ items: [] }, {}, "2027-01-02T10:00:00.000Z", true))).not.toContain("more-tickets");
    expect(actions(auditView({ items: [], next_cursor: "abc" }, undefined, "2027-01-02T10:00:00.000Z"))).not.toContain("first-audit");
    expect(actions(auditView({ items: [], next_cursor: "abc" }, undefined, "2027-01-02T10:00:00.000Z", undefined, true))).toEqual(expect.arrayContaining(["first-audit", "more-audit"]));
  });

  it("reports the chain verification honestly", () => {
    const page = { items: [] };
    expect(textOf(auditView(page, { valid: true, records: 12, sealed_segments: 1, lock_verified_segments: 0 }, "2027-01-02T10:00:00.000Z"))).toContain(
      "Chain valid: 12 records. Sealed segments: 1, lock-verified: 0.",
    );
    expect(textOf(auditView(page, { valid: false, broken_at_seq: 7, sealed_segments: 0, lock_verified_segments: 0 }, "2027-01-02T10:00:00.000Z"))).toContain("Chain broken at record 7.");
    expect(textOf(auditView(page, undefined, "2027-01-02T10:00:00.000Z"))).toContain("not immutable");
  });

  it("shows each role only its pages", () => {
    expect(visiblePages(["compliance_officer"])).toEqual(["dashboard", "tickets", "audit"]);
    expect(visiblePages(["on_call_responder"])).toEqual(["dashboard", "tickets", "notices"]);
    expect(visiblePages(["tenant_admin"])).toEqual(["audit", "settings", "users"]);
    expect(visiblePages(["field_worker"])).toEqual([]);
    expect(visiblePages([])).toEqual([]);
    const nav = navView(session(["on_call_responder"]), "notices");
    const links: string[] = [];
    walk(nav, (node) => {
      if (node.tag === "a") links.push(node.attrs["href"] ?? "");
    });
    expect(links).toEqual(["#dashboard", "#tickets", "#notices"]);
  });

  it("reads the settings form into the editable fields only", () => {
    expect(
      settingsFromForm({
        consent_text: "  New consent.  ",
        on_call_numbers: "+15005550101\r\n\r\n +15005550102 \n",
        reports_days: "400",
        transcripts_days: "30",
        interrupt_sensitivity: "low",
        turn_min_silence_ms: "800",
        ignore_backchannel: false,
        cross_region_opt_in: true,
        llm: "openai",
      }),
    ).toEqual({
      consent_text: "New consent.",
      on_call_numbers: ["+15005550101", "+15005550102"],
      retention: { reports_days: 400, transcripts_days: 30 },
      relay: { interrupt_sensitivity: "low", turn_min_silence_ms: 800, ignore_backchannel: false },
      cross_region_opt_in: true,
    });
  });

  it("labels severity, status and flags with text, not colour alone (redesign)", () => {
    const view = ticketsView(
      {
        items: [
          { report_id: "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d", reference: "SV-0002", status: "acked", severity_level: "S1", escalated: true, review_flag: false, created_at: "2027-01-02T10:05:00.000Z" },
          { report_id: "2b3c4d5e-6f70-4b2c-9d3e-4f5a6b7c8d9e", status: "dead", severity_level: "S9", escalated: false, review_flag: true, created_at: "2027-01-02T10:00:00.000Z" },
        ],
      },
      {},
      "2027-01-02T10:06:00.000Z",
    );
    const badges: { cls: string; text: string }[] = [];
    walk(view, (node) => {
      if (node.tag === "span" && /^(badge|sev)\b/.test(node.attrs["class"] ?? "")) badges.push({ cls: node.attrs["class"] ?? "", text: textOf(node).trim() });
    });
    expect(badges).toEqual([
      { cls: "sev sev-s1", text: "S1" },
      { cls: "badge tone-ok", text: "Delivered" },
      { cls: "badge tone-critical", text: "Escalated" },
      // An unknown level or status gets a neutral class, never one built from the value.
      { cls: "sev sev-none", text: "S9" },
      { cls: "badge tone-bad", text: "Failed" },
      { cls: "badge tone-warn", text: "Needs review" },
    ]);
    // The reference is the row link; a ticket not yet delivered still has one.
    const links: string[] = [];
    walk(view, (node) => {
      if (node.tag === "a") links.push(textOf(node));
    });
    expect(links).toEqual(["SV-0002", "Not yet delivered"]);
    // Every cell names its column, for the stacked layout on narrow screens.
    walk(view, (node) => {
      if (node.tag === "td") expect(node.attrs["data-label"]).toMatch(/^[A-Z#]/);
    });
  });

  it("tells an empty list from a filter that matches nothing", () => {
    expect(textOf(ticketsView({ items: [] }, {}, "2027-01-02T10:00:00.000Z"))).toContain("No tickets yet.");
    expect(textOf(ticketsView({ items: [] }, { status: "dead" }, "2027-01-02T10:00:00.000Z"))).toContain("No tickets match these filters.");
  });

  it("shows readable role names in the top bar and keeps Sign out a secondary button", () => {
    const nav = navView(session(["compliance_officer", "tenant_admin"]), "tickets");
    expect(textOf(nav)).toContain("Compliance Officer · Tenant Admin");
    expect(textOf(nav)).not.toContain("compliance_officer");
    let signOut: VNode | undefined;
    walk(nav, (node) => {
      if (node.attrs["data-action"] === "logout") signOut = node;
    });
    expect(signOut?.attrs["class"]).toBe("btn btn-secondary sign-out");
    expect(signOut?.attrs["type"]).toBe("button");
    expect(textOf(signOut ?? "")).toContain("Sign out");
    expect(textOf(navView(session([]), undefined))).toContain("No roles yet");
  });

  it("asks for the token twice before personal data can be deleted (redesign)", () => {
    const token = "tok_SYNTHPERSON00000001";
    expect(deletionTokenFromForm({ token, token_confirm: token })).toBe(token);
    expect(deletionTokenFromForm({ token: ` ${token} `, token_confirm: token })).toBe(token);
    for (const values of [{ token }, { token, token_confirm: "tok_SYNTHPERSON00000002" }, { token: "", token_confirm: "" }, { token: "tok_short", token_confirm: "tok_short" }, { token: hostile, token_confirm: hostile }, { token: true, token_confirm: true }]) {
      expect(deletionTokenFromForm(values)).toBeUndefined();
    }
    const users = usersView({ items: [{ user_ref: "tok_DASHUSER0000000002", roles: [], created_at: "2027-01-02T10:00:00.000Z" }] });
    expect(textOf(users)).toContain("No roles yet");
    expect(textOf(users)).toContain("This cannot be undone.");
    // Phase 6: the page offers a danger button that opens the dialog; the two token entries are in the dialog.
    let opener: VNode | undefined;
    walk(users, (node) => {
      if (node.attrs["data-action"] === "open-deletion") opener = node;
    });
    expect(opener?.attrs["class"]).toBe("btn btn-danger");
    const dialog = deletionDialog();
    const names: string[] = [];
    let danger: VNode | undefined;
    walk(dialog, (node) => {
      if (node.tag === "input" && node.attrs["name"] !== undefined) names.push(node.attrs["name"]);
      if (node.tag === "button" && node.attrs["type"] === "submit") danger = node;
    });
    expect(names).toEqual(["token", "token_confirm"]);
    expect(danger?.attrs["class"]).toBe("btn btn-danger");
    expect(textOf(danger ?? "").trim()).toBe("Delete personal data");
    expect(danger?.attrs).toHaveProperty("disabled");
    expect(textOf(dialog)).toContain("This cannot be undone.");
  });

  it("builds the sign-in and users pages from allowlisted parts", () => {
    expect(textOf(signInView(hostile, "Your session ended."))).toContain("Your session ended.");
    const users = usersView({ items: [{ user_ref: "tok_DASHUSER0000000001", roles: ["tenant_admin"], created_at: "2027-01-02T10:00:00.000Z" }] });
    const checked: string[] = [];
    walk(users, (node) => {
      if (node.tag === "input" && node.attrs["checked"] !== undefined) checked.push(node.attrs["name"] ?? "");
    });
    expect(checked).toEqual(["tenant_admin"]);
  });
});
