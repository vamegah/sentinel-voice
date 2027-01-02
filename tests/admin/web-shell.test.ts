// T-052 enterprise redesign, phase 2: app shell (sidebar, organization, account menu, sign-out), sign-in page
// (validation, busy state, security notes) and the local fake identity provider's role cards (SIMULATED).
import { describe, expect, it } from "vitest";
import { fakeIdpPage, fakeIdpPolicy, fakeIdpUsers } from "../../scripts/dev/fake-idp-page.js";
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS } from "../../src/admin/session.js";
import { navView, noRolesView, signInView, tenantCodeError, textOf, type SessionData, type VNode } from "../../src/admin/web/render.js";

const hostile = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
const userRef = "tok_DASHUSER00000000000001";
const tenantRef = "tok_TENANTA0000000000001";
const session = (roles: SessionData["roles"]): SessionData => ({ user_ref: userRef, tenant_ref: tenantRef, roles, csrf_token: "c".repeat(43), expires_at: "2027-01-02T18:00:00.000Z" });

function all(node: VNode | string, out: VNode[] = []): VNode[] {
  if (typeof node === "string") return out;
  out.push(node);
  for (const child of node.children) all(child, out);
  return out;
}
const byAction = (node: VNode, action: string) => all(node).find((n) => n.attrs["data-action"] === action);
const byClass = (node: VNode, cls: string) => all(node).filter((n) => (n.attrs["class"] ?? "").split(" ").includes(cls));

describe("sidebar", () => {
  it("lists only the pages the roles allow, each with an icon and a text label, and marks the current one", () => {
    const nav = navView(session(["compliance_officer"]), "audit");
    const links = all(nav).filter((n) => n.tag === "a");
    expect(links.map((a) => a.attrs["href"])).toEqual(["#dashboard", "#tickets", "#audit"]);
    expect(links.map((a) => textOf(a).trim())).toEqual(["Dashboard", "Tickets", "Audit trail"]);
    expect(links.map((a) => a.attrs["aria-current"])).toEqual([undefined, undefined, "page"]);
    for (const link of links) expect(byClass(link, "icon")).toHaveLength(1);
    const admin = all(navView(session(["tenant_admin"]), undefined)).filter((n) => n.tag === "a");
    expect(admin.map((a) => a.attrs["href"])).toEqual(["#audit", "#settings", "#users"]);
  });

  it("shows the organization and the user masked, never in full as text", () => {
    const nav = navView(session(["tenant_admin"]), "users");
    const text = textOf(nav);
    expect(text).toContain("Organization");
    expect(text).toContain("tok_TENA…0001");
    expect(text).toContain("tok_DASH…0001");
    expect(text).not.toContain(tenantRef);
    expect(text).not.toContain(userRef);
  });

  it("collapses to icons with an accessible toggle whose name and state follow the state", () => {
    const open = byAction(navView(session(["tenant_admin"]), "users"), "toggle-sidebar");
    expect(open?.attrs).toMatchObject({ "aria-label": "Collapse navigation", "aria-expanded": "true", "aria-controls": "sidebar" });
    const nav = navView(session(["tenant_admin"]), "users", { collapsed: true });
    expect(byClass(nav, "sidebar")[0]?.attrs["class"]).toBe("sidebar collapsed");
    expect(byAction(nav, "toggle-sidebar")?.attrs).toMatchObject({ "aria-label": "Expand navigation", "aria-expanded": "false" });
    // Labels stay in the tree (hidden visually by CSS), so collapsed links keep their names.
    expect(textOf(nav)).toContain("Users and roles");
  });

  it("opens as a drawer on small screens with a menu button, a close button and a dimmed backdrop", () => {
    const closed = navView(session(["tenant_admin"]), "users");
    expect(byAction(closed, "open-nav")?.attrs).toMatchObject({ "aria-label": "Open navigation", "aria-expanded": "false", "aria-controls": "sidebar" });
    expect(byClass(closed, "nav-backdrop")).toHaveLength(0);
    const open = navView(session(["tenant_admin"]), "users", { drawerOpen: true });
    expect(byAction(open, "open-nav")?.attrs["aria-expanded"]).toBe("true");
    expect(byClass(open, "sidebar")[0]?.attrs["class"]).toBe("sidebar open");
    expect(byClass(open, "nav-backdrop")[0]?.attrs).toHaveProperty("data-close-nav");
    expect(byAction(open, "close-nav")?.attrs["aria-label"]).toBe("Close navigation");
  });

  it("has an account menu with roles, session end and a copy button holding the full user token", () => {
    const closed = navView(session(["compliance_officer", "tenant_admin"]), "audit");
    // aria-controls only while the menu exists (phase 7: it must never point at a missing element).
    expect(byAction(closed, "toggle-account")?.attrs).toMatchObject({ "aria-expanded": "false" });
    expect(byAction(closed, "toggle-account")?.attrs).not.toHaveProperty("aria-controls");
    expect(all(closed).some((n) => n.attrs["id"] === "account-menu")).toBe(false);
    const open = navView(session(["compliance_officer", "tenant_admin"]), "audit", { accountOpen: true });
    expect(byAction(open, "toggle-account")?.attrs).toMatchObject({ "aria-expanded": "true", "aria-controls": "account-menu" });
    const menu = all(open).find((n) => n.attrs["id"] === "account-menu");
    expect(menu?.attrs).toMatchObject({ role: "group", "aria-label": "Account" });
    expect(textOf(menu ?? "")).toContain("Compliance Officer · Tenant Admin");
    expect(textOf(menu ?? "")).toContain("Ends by 2027-01-02 18:00:00 UTC");
    expect(textOf(menu ?? "")).not.toContain(userRef);
    expect(byAction(menu ?? open, "copy")?.attrs["data-copy"]).toBe(userRef);
  });

  it("keeps Sign out visible whether or not the account menu is open", () => {
    for (const state of [{}, { accountOpen: true }, { collapsed: true }]) expect(byAction(navView(session(["on_call_responder"]), "tickets", state), "logout")).toBeDefined();
  });

  it("explains a signed-in account without roles", () => {
    expect(textOf(noRolesView())).toContain("Ask a Tenant Admin of your organization to assign one");
  });
});

describe("sign-in", () => {
  it("accepts only the tok_ form the sign-in route accepts, with a specific reason otherwise", () => {
    expect(tenantCodeError("tok_DEMOTENANT0000000001")).toBeUndefined();
    expect(tenantCodeError(`tok_${"a".repeat(64)}`)).toBeUndefined();
    expect(tenantCodeError("")).toBe("Enter your organization code.");
    expect(tenantCodeError("DEMOTENANT0000000001")).toContain("starts with tok_");
    for (const value of ["tok_short", `tok_${"a".repeat(65)}`, "tok_DEMOTENANT000000000/", "tok_DEMO TENANT00000001", hostile]) expect(tenantCodeError(value), value).toBeDefined();
  });

  it("shows a field error linked to the input", () => {
    const view = signInView("tok_x", undefined, { fieldError: "Enter your organization code." });
    const input = all(view).find((n) => n.tag === "input");
    expect(input?.attrs).toMatchObject({ "aria-invalid": "true", "aria-describedby": "tenant-hint tenant-error", "aria-required": "true" });
    expect(textOf(all(view).find((n) => n.attrs["id"] === "tenant-error") ?? "")).toBe("Enter your organization code.");
    expect(all(signInView("")).find((n) => n.tag === "input")?.attrs["aria-invalid"]).toBeUndefined();
  });

  it("shows a busy, disabled button while redirecting", () => {
    const view = signInView("tok_DEMOTENANT0000000001", undefined, { busy: true });
    const submit = all(view).find((n) => n.tag === "button" && n.attrs["type"] === "submit");
    expect(submit?.attrs).toMatchObject({ disabled: "", "aria-busy": "true", class: "btn btn-primary is-busy btn-block" });
    expect(textOf(submit ?? "")).toContain("Redirecting to your identity provider…");
    expect(all(view).find((n) => n.tag === "input")?.attrs).toHaveProperty("readonly");
  });

  it("states the real session limits and the approved tagline, and claims no compliance", () => {
    expect(SESSION_IDLE_MS).toBe(30 * 60_000);
    expect(SESSION_ABSOLUTE_MS).toBe(8 * 3_600_000);
    const text = textOf(signInView(""));
    expect(text).toContain("Sessions end after 30 minutes without activity and after 8 hours at most.");
    expect(text).toContain("SentinelVoice never sees your password.");
    expect(text).toContain("Tamper-evident audit trail · Role-based access · Consent before recording");
    expect(text.toLowerCase()).not.toMatch(/complian(t|ce-ready)|certified|immutable/);
  });

  it("keeps a server message as text", () => {
    const view = signInView(hostile, "Your session ended. Sign in again.");
    expect(textOf(view)).toContain("Your session ended. Sign in again.");
    expect(all(view).find((n) => n.tag === "input")?.attrs["value"]).toBe(hostile);
  });
});

describe("fake identity provider page (SIMULATED, local only)", () => {
  it("shows one role card per synthetic user and says it is simulated", () => {
    const page = fakeIdpPage({ state: "s" });
    expect(page).toContain("SIMULATED, local only");
    expect(page.match(/<button class="role" name="sub"/g)).toHaveLength(3);
    for (const user of fakeIdpUsers) expect(page).toContain(`value="${user.sub}"`);
    expect(page).toContain("Roles are not sent by this provider.");
  });

  it("escapes the values it echoes and has no script", () => {
    const page = fakeIdpPage({ redirect_uri: hostile, state: hostile, nonce: "n", code_challenge: "c" });
    expect(page).not.toContain("<script");
    expect(page).not.toContain("<img");
    expect(page).toContain("&#60;script&#62;");
  });

  it("allows only its own stylesheet and form posts to itself and the admin origin", () => {
    const policy = fakeIdpPolicy("http://127.0.0.1:8001");
    expect(policy).toBe("default-src 'none'; style-src 'self'; form-action 'self' http://127.0.0.1:8001; base-uri 'none'; frame-ancestors 'none'");
    expect(policy).not.toContain("unsafe");
    expect(policy).not.toContain("script-src");
  });
});
