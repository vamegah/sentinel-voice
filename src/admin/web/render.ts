// Dashboard views (T-052; decision 0014; redesign 2026-12-31). Pure functions from admin API data to a small virtual
// node tree; no DOM here, so the views are unit-tested in Node. The browser entry point (browser/main.ts) turns the
// tree into DOM with createElement and createTextNode only, so text from reports (caller words) is never parsed as
// HTML. Attributes are limited to an allowlist and links to in-app paths (vnode.ts). Severity, status and flags are
// shown as badges that always carry their text, so meaning never depends on colour alone.
import {
  badge,
  banner,
  button,
  card,
  dataTable,
  emptyState,
  field as formField,
  icon,
  maskToken,
  modal,
  pageHeader,
  searchBox,
  severity,
  statCard,
  status,
  statusLabel,
  tokenView,
  type IconName,
  type Tone,
} from "./ui.js";
import { h, type VNode } from "./vnode.js";

export { h, safeHref, textOf, type VNode } from "./vnode.js";

// ---- Data shapes from contracts/openapi/admin.json ----
export type Role = "field_worker" | "compliance_officer" | "on_call_responder" | "tenant_admin";
export interface SessionData {
  user_ref: string;
  tenant_ref: string;
  roles: Role[];
  csrf_token: string;
  expires_at: string;
}
export interface TicketSummary {
  report_id: string;
  reference?: string;
  status: string;
  severity_level?: string;
  escalated: boolean;
  review_flag: boolean;
  created_at: string;
}
export interface TicketDetail {
  ticket: TicketSummary;
  reporter_token?: string;
  matrix_version?: string;
  incident: Record<string, unknown>;
  attempts: { attempt: number; outcome: string; attempted_at: string }[];
}
export interface AuditRecordData {
  seq: number;
  event_type: string;
  actor: string;
  call_id?: string;
  correlation_id?: string;
  event_key?: string;
  created_at: string;
  prev_hash?: string;
  hash: string;
  payload: Record<string, string | number | boolean>;
}
export interface Verification {
  valid: boolean;
  records?: number;
  broken_at_seq?: number;
  reason?: string;
  unsealed_records?: number;
  sealed_segments: number;
  lock_verified_segments: number;
}
export interface EditableConfig {
  consent_text: string;
  on_call_numbers: string[];
  retention: { reports_days: number; transcripts_days: number };
  relay: { interrupt_sensitivity: "high" | "medium" | "low"; turn_min_silence_ms: number; ignore_backchannel: boolean };
  blocked_caller_hashes: string[];
  cross_region_opt_in: boolean;
}
export interface ConfigView {
  editable: EditableConfig;
  read_only: { tenant_ref: string; region: string; llm_provider: string; llm_model: string; ticketing_kind: string; severity_matrix_version: string };
}
export interface UserData {
  user_ref: string;
  roles: Role[];
  created_at: string;
  last_sign_in_at?: string;
}
export interface NoticeData {
  notice_id: string;
  report_id: string;
  reason_code: string;
  severity_level: string;
  delivery_status: string;
  created_at: string;
}
export interface Page<T> {
  items: T[];
  next_cursor?: string;
}

// ---- Navigation: the pages a role may open (the server still checks every request) ----
export const pages = ["dashboard", "tickets", "audit", "notices", "settings", "users"] as const;
export type PageName = (typeof pages)[number];
const pageRoles: Readonly<Record<PageName, readonly Role[]>> = {
  dashboard: ["compliance_officer", "on_call_responder"],
  tickets: ["compliance_officer", "on_call_responder"],
  audit: ["compliance_officer", "tenant_admin"],
  notices: ["on_call_responder"],
  settings: ["tenant_admin"],
  users: ["tenant_admin"],
};
const pageTitles: Readonly<Record<PageName, string>> = { dashboard: "Dashboard", tickets: "Tickets", audit: "Audit trail", notices: "Responder notices", settings: "Tenant settings", users: "Users and roles" };

const roleLabels: Readonly<Record<Role, string>> = {
  field_worker: "Field Worker",
  compliance_officer: "Compliance Officer",
  on_call_responder: "On-Call Responder",
  tenant_admin: "Tenant Admin",
};

export function visiblePages(roles: readonly Role[]): PageName[] {
  return pages.filter((page) => pageRoles[page].some((role) => roles.includes(role)));
}

// ---- Shared parts ----
const when = (iso: string) => iso.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC");
const words = (code: string) => code.replace(/_/g, " ");
const sentence = (code: string) => {
  const text = words(code);
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** Not a live region: the line is rebuilt every 5 seconds and would be read out each time. Toasts announce real events. */
const live = (updatedAt: string) => h("p", { class: "live" }, `Refreshes every 5 seconds. Last update ${when(updatedAt)}.`);
const flash = (message: { kind: "ok" | "bad"; text: string } | undefined) =>
  message === undefined ? undefined : h("p", { class: `banner banner-${message.kind}`, role: message.kind === "bad" ? "alert" : "status" }, message.text);
/** A table cell with its column name, so narrow screens can show rows as stacked cards. */
const cell = (label: string, ...children: (VNode | string | undefined)[]) => h("td", { "data-label": label }, ...children);

// ---- App shell (enterprise redesign): sidebar with the pages the roles allow, organization, account, sign-out ----
const pageIcons: Readonly<Record<PageName, IconName>> = { dashboard: "layout-dashboard", tickets: "ticket", audit: "scroll-text", notices: "bell", settings: "settings", users: "users" };

/** Shell state the browser keeps between renders: sidebar collapsed (desktop), drawer open (small screens), account menu open. */
export interface NavState {
  readonly collapsed?: boolean;
  readonly drawerOpen?: boolean;
  readonly accountOpen?: boolean;
}

const roleText = (roles: readonly Role[]) => (roles.length === 0 ? "No roles yet" : roles.map((role) => roleLabels[role]).join(" · "));
const brand = () =>
  h("div", { class: "brand" }, h("span", { class: "logo" }, icon("shield-check")), h("div", { class: "brand-text collapsible" }, h("strong", {}, "SentinelVoice"), h("small", {}, "Incident reporting")));

export function navView(session: SessionData, current: PageName | undefined, state: NavState = {}): VNode {
  const visible = visiblePages(session.roles);
  const collapsed = state.collapsed === true;
  const drawerOpen = state.drawerOpen === true;
  const accountOpen = state.accountOpen === true;
  const sidebarClass = ["sidebar", collapsed ? "collapsed" : "", drawerOpen ? "open" : ""].filter((c) => c !== "").join(" ");
  return h(
    "div",
    { class: "shell-nav" },
    h(
      "header",
      { class: "mobile-bar" },
      button("Open navigation", { variant: "ghost", icon: "menu", iconOnly: true, action: "open-nav", attrs: { "aria-controls": "sidebar", "aria-expanded": drawerOpen ? "true" : "false" } }),
      brand(),
    ),
    drawerOpen ? h("div", { class: "nav-backdrop", "data-close-nav": "" }) : undefined,
    h(
      "div",
      { class: sidebarClass, id: "sidebar" },
      h(
        "div",
        { class: "sidebar-head" },
        brand(),
        button(collapsed ? "Expand navigation" : "Collapse navigation", {
          variant: "ghost",
          icon: collapsed ? "panel-left-open" : "panel-left-close",
          iconOnly: true,
          action: "toggle-sidebar",
          class: "nav-collapse",
          attrs: { "aria-expanded": collapsed ? "false" : "true", "aria-controls": "sidebar" },
        }),
        button("Close navigation", { variant: "ghost", icon: "x", iconOnly: true, action: "close-nav", class: "nav-close" }),
      ),
      h(
        "div",
        { class: "org" },
        h("span", { class: "org-icon" }, icon("building-2")),
        h("div", { class: "collapsible" }, h("small", {}, "Organization"), tokenView(session.tenant_ref)),
      ),
      h(
        "nav",
        { "aria-label": "Main", class: "side-nav" },
        h(
          "ul",
          {},
          ...visible.map((page) =>
            h(
              "li",
              {},
              h(
                "a",
                { href: `#${page}`, class: page === current ? "current" : "", ...(page === current ? { "aria-current": "page" } : {}) },
                icon(pageIcons[page]),
                h("span", { class: "nav-label collapsible" }, pageTitles[page]),
              ),
            ),
          ),
        ),
      ),
      h(
        "div",
        { class: "account" },
        accountOpen
          ? h(
              "div",
              { class: "account-menu", id: "account-menu", role: "group", "aria-label": "Account" },
              h("p", { class: "account-label" }, "Signed in as"),
              tokenView(session.user_ref, true),
              h("p", { class: "account-label" }, "Roles"),
              h("p", {}, roleText(session.roles)),
              h("p", { class: "account-label" }, "Session"),
              h("p", {}, `Ends by ${when(session.expires_at)}, or after 30 minutes without activity.`),
            )
          : undefined,
        h(
          "button",
          // aria-controls only while the menu exists, so it never points at a missing element.
          { type: "button", class: "account-button", "data-action": "toggle-account", "aria-expanded": accountOpen ? "true" : "false", ...(accountOpen ? { "aria-controls": "account-menu" } : {}) },
          h("span", { class: "avatar" }, icon("user-round")),
          h("span", { class: "account-text collapsible" }, h("span", { class: "user-roles" }, roleText(session.roles)), h("code", { class: "user-ref" }, maskToken(session.user_ref))),
          icon(accountOpen ? "chevron-down" : "chevron-right"),
        ),
        button("Sign out", { variant: "secondary", icon: "log-out", action: "logout", class: "sign-out" }),
      ),
    ),
  );
}

export function noRolesView(): VNode {
  return h(
    "main",
    { class: "narrow" },
    h(
      "div",
      { class: "card empty" },
      h("div", { class: "empty-icon" }, icon("lock", { size: "lg" })),
      h("h1", { class: "empty-title" }, "Signed in, no roles yet"),
      h("p", { class: "muted" }, "Your account has no roles yet. Ask a Tenant Admin of your organization to assign one, then reload this page."),
    ),
  );
}

/** Why an organization code cannot be used, or undefined when it has the tok_ form the sign-in route accepts. */
export function tenantCodeError(value: string): string | undefined {
  if (value === "") return "Enter your organization code.";
  if (!value.startsWith("tok_")) return "The code starts with tok_. Check it with your administrator.";
  if (!/^tok_[A-Za-z0-9]{16,64}$/.test(value)) return "After tok_ the code has 16 to 64 letters or digits. Check it with your administrator.";
  return undefined;
}

/** Sign-in page. Validation and the busy state are decided by the browser; the server checks everything again. */
export function signInView(tenantRef: string, message?: string, state: { fieldError?: string; busy?: boolean } = {}): VNode {
  const invalid = state.fieldError !== undefined;
  return h(
    "main",
    { class: "auth" },
    h(
      "div",
      { class: "card auth-card" },
      h("div", { class: "auth-brand" }, h("span", { class: "logo logo-lg" }, icon("shield-check", { size: "lg" })), h("div", {}, h("strong", {}, "SentinelVoice"), h("small", {}, "Incident and compliance hotline"))),
      h("h1", {}, "Sign in"),
      h("p", { class: "muted" }, "Voice incident reports, escalations and the audit trail for your organization. Use the organization code your administrator gave you."),
      message === undefined ? undefined : banner("bad", message),
      h(
        "form",
        { "data-action": "sign-in", class: "auth-form" },
        formField({
          id: "tenant",
          label: "Organization code",
          hint: "Starts with tok_, then 16 to 64 letters or digits.",
          ...(invalid ? { error: state.fieldError } : {}),
          control: h("input", {
            id: "tenant",
            name: "tenant",
            class: "input",
            value: tenantRef,
            autocomplete: "organization",
            placeholder: "tok_…",
            "aria-required": "true",
            "aria-describedby": "tenant-hint tenant-error",
            ...(invalid ? { "aria-invalid": "true" } : {}),
            ...(state.busy === true ? { readonly: "" } : {}),
          }),
        }),
        button(state.busy === true ? "Redirecting to your identity provider…" : "Continue to your identity provider", { type: "submit", icon: "arrow-right", busy: state.busy === true, class: "btn-block" }),
      ),
      h(
        "ul",
        { class: "auth-notes" },
        h("li", {}, icon("lock"), h("span", {}, "You sign in at your organization's identity provider. SentinelVoice never sees your password.")),
        h("li", {}, icon("timer"), h("span", {}, "Sessions end after 30 minutes without activity and after 8 hours at most.")),
      ),
      h("p", { class: "tagline" }, "Tamper-evident audit trail · Role-based access · Consent before recording"),
    ),
  );
}

// ---- Paging: which page of the tickets and audit lists is shown; the 5-second refresh keeps it ----
export interface PagingState {
  readonly tickets?: string;
  readonly audit?: string;
}
/** Same shape the admin API accepts for a cursor; anything else is ignored. */
const cursorShape = /^[A-Za-z0-9_-]{1,200}$/;

/** The paging state after a paging button, or undefined when the action is not a paging action or the cursor is malformed. */
export function nextPaging(state: PagingState, action: string | undefined, cursor: string | undefined): PagingState | undefined {
  switch (action) {
    case "more-tickets":
      return cursor !== undefined && cursorShape.test(cursor) ? { ...state, tickets: cursor } : undefined;
    case "more-audit":
      return cursor !== undefined && cursorShape.test(cursor) ? { ...state, audit: cursor } : undefined;
    case "first-tickets":
      return state.audit === undefined ? {} : { audit: state.audit };
    case "first-audit":
      return state.tickets === undefined ? {} : { tickets: state.tickets };
    default:
      return undefined;
  }
}

function pager(first: VNode | undefined, more: VNode | undefined, info?: string): VNode | undefined {
  if (first === undefined && more === undefined && info === undefined) return undefined;
  return h("div", { class: "pager" }, info === undefined ? undefined : h("p", { class: "pager-info" }, info), first, more);
}

// ---- Dashboard, tickets and notices (redesign phase 3). Figures count only the page the API returned; the views say so ----
const ticketFlags = (ticket: TicketSummary) => [
  ticket.escalated ? badge("Escalated", "critical", "siren") : undefined,
  ticket.review_flag ? badge("Needs review", "warn", "eye") : undefined,
];

export interface TicketCounts {
  readonly total: number;
  readonly s1: number;
  readonly escalated: number;
  readonly review: number;
  readonly failed: number;
  readonly bySeverity: Readonly<Record<"S1" | "S2" | "S3" | "S4", number>>;
}
/** Counts over the tickets given (one API page), never over all time. */
export function ticketCounts(items: readonly TicketSummary[]): TicketCounts {
  const level = (value: string) => items.filter((t) => t.severity_level === value).length;
  return {
    total: items.length,
    s1: level("S1"),
    escalated: items.filter((t) => t.escalated).length,
    review: items.filter((t) => t.review_flag).length,
    failed: items.filter((t) => t.status === "dead").length,
    bySeverity: { S1: level("S1"), S2: level("S2"), S3: level("S3"), S4: level("S4") },
  };
}

/** On-Call Responders see only escalated tickets (grant "assigned" in src/domain/rbac.ts); Compliance Officers see all. */
export function seesAllTickets(roles: readonly Role[]): boolean {
  return roles.includes("compliance_officer");
}

const plural = (count: number, one: string, many: string) => `${String(count)} ${count === 1 ? one : many}`;
const linkButton = (href: string, label: string, iconName: IconName, variant: "primary" | "secondary" | "ghost" = "secondary") =>
  h("a", { href, class: `btn btn-${variant}` }, icon(iconName), h("span", {}, label));
const time = (iso: string) => h("span", { class: "time" }, when(iso));

export function dashboardView(tickets: Page<TicketSummary>, notices: Page<NoticeData> | undefined, updatedAt: string, allTickets = true): VNode {
  const counts = ticketCounts(tickets.items);
  const shown = plural(counts.total, allTickets ? "ticket" : "escalated ticket you can see", allTickets ? "tickets" : "escalated tickets you can see");
  const scope = tickets.next_cursor === undefined ? `All ${shown}.` : `From the latest ${shown}. Older tickets are not counted.`;
  const attention = tickets.items.filter((t) => t.severity_level === "S1" || t.status === "dead" || t.review_flag).slice(0, 6);
  const failedNotices = notices?.items.filter((n) => n.delivery_status === "failed").length ?? 0;
  return h(
    "main",
    {},
    pageHeader({ title: "Dashboard", icon: "layout-dashboard", subtitle: "Recent reports at a glance.", actions: [linkButton("#tickets", "View all tickets", "arrow-right")] }),
    live(updatedAt),
    h("p", { class: "scope" }, icon("info"), h("span", {}, scope)),
    h(
      "div",
      { class: "stats" },
      statCard("Tickets", String(counts.total), "ticket", "info"),
      statCard("S1 critical", String(counts.s1), "siren", counts.s1 > 0 ? "critical" : "neutral"),
      statCard("Escalated", String(counts.escalated), "phone", counts.escalated > 0 ? "warn" : "neutral"),
      statCard("Needs review", String(counts.review), "eye", counts.review > 0 ? "warn" : "neutral"),
      statCard("Delivery failed", String(counts.failed), "circle-x", counts.failed > 0 ? "bad" : "neutral"),
    ),
    notices === undefined
      ? undefined
      : failedNotices > 0
        ? banner("bad", `${plural(failedNotices, "responder notice", "responder notices")} could not be delivered to the notification webhook. They are listed under Responder notices.`, "bell-off", h("p", {}, h("a", { href: "#notices" }, "Open responder notices")))
        : undefined,
    h(
      "div",
      { class: "dash-grid" },
      card(
        { title: "Needs attention", icon: "triangle-alert", subtitle: "S1, failed delivery or flagged for review, newest first." },
        attention.length === 0
          ? emptyState("circle-check", "Nothing needs attention", "None of these tickets is S1, failed or flagged for review.")
          : h(
              "ul",
              { class: "attention" },
              ...attention.map((ticket) =>
                h(
                  "li",
                  {},
                  h("a", { href: `#ticket/${ticket.report_id}`, class: "row-link" }, ticket.reference ?? "Not yet delivered"),
                  h("span", { class: "badges" }, severity(ticket.severity_level), status(ticket.status), ...ticketFlags(ticket)),
                  time(ticket.created_at),
                ),
              ),
            ),
      ),
      card(
        { title: "By severity", icon: "list-checks", subtitle: "Levels come from the tenant's rules engine, not the language model." },
        h(
          "dl",
          { class: "sev-list" },
          ...(["S1", "S2", "S3", "S4"] as const).map((level) => h("div", {}, h("dt", {}, severity(level)), h("dd", {}, plural(counts.bySeverity[level], "ticket", "tickets")))),
        ),
      ),
    ),
  );
}

/** Export form (T-056): only for roles that may export; the server checks the role again. Dates are whole UTC days. */
export interface ExportChoice {
  readonly kind: "tickets" | "audit";
  readonly format: "csv" | "json";
  readonly from?: string;
  readonly to?: string;
}

export function exportForm(choice: ExportChoice = { kind: "tickets", format: "csv" }): VNode {
  const option = (value: string, label: string, current: string) => h("option", { value, ...(value === current ? { selected: "" } : {}) }, label);
  const labelled = (id: string, label: string, control: VNode) => h("div", { class: "field" }, h("label", { for: id }, label), control);
  return h(
    "form",
    { class: "export-form", "data-action": "export" },
    labelled("export_kind", "Records", h("select", { id: "export_kind", name: "kind", class: "input" }, option("tickets", "Tickets", choice.kind), option("audit", "Audit records", choice.kind))),
    labelled("export_format", "Format", h("select", { id: "export_format", name: "format", class: "input" }, option("csv", "CSV", choice.format), option("json", "JSON", choice.format))),
    labelled("export_from", "From (UTC)", h("input", { id: "export_from", name: "from", type: "date", class: "input", value: choice.from ?? "" })),
    labelled("export_to", "To (UTC)", h("input", { id: "export_to", name: "to", type: "date", class: "input", value: choice.to ?? "" })),
    button("Download", { type: "submit", variant: "secondary", icon: "download" }),
    h("small", { class: "muted" }, "Each export is recorded in the audit trail. Free-text report fields are not included. Leave the dates empty to export everything, up to 10,000 rows."),
  );
}

/** Roles whose grants include both export actions (src/domain/rbac.ts). */
export function canExport(roles: readonly Role[]): boolean {
  return roles.includes("compliance_officer");
}

const dayShape = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (value: string) => {
  if (!dayShape.test(value)) return false;
  const day = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value);
};

/** Reads the export form; undefined when a value is not one the form offers, a date is not a real day, or From is after To. */
export function exportChoiceFromForm(values: Readonly<Record<string, string | boolean>>): ExportChoice | undefined {
  const kind = values["kind"];
  const format = values["format"];
  if ((kind !== "tickets" && kind !== "audit") || (format !== "csv" && format !== "json")) return undefined;
  const from = values["from"] ?? "";
  const to = values["to"] ?? "";
  if (typeof from !== "string" || typeof to !== "string") return undefined;
  if ((from !== "" && !isDay(from)) || (to !== "" && !isDay(to))) return undefined;
  if (from !== "" && to !== "" && from > to) return undefined;
  return { kind, format, ...(from === "" ? {} : { from }), ...(to === "" ? {} : { to }) };
}

/** The POST /exports body: whole days in UTC, both ends included (the API compares with >= and <=). */
export function exportRequest(choice: ExportChoice): { kind: "tickets" | "audit"; format: "csv" | "json"; from?: string; to?: string } {
  return {
    kind: choice.kind,
    format: choice.format,
    ...(choice.from === undefined ? {} : { from: `${choice.from}T00:00:00.000Z` }),
    ...(choice.to === undefined ? {} : { to: `${choice.to}T23:59:59.999999Z` }),
  };
}

export function ticketsView(
  page: Page<TicketSummary>,
  filters: { status?: string; severity?: string },
  updatedAt: string,
  laterPage = false,
  exportChoice?: ExportChoice,
): VNode {
  const option = (value: string, label: string, current: string | undefined) => h("option", { value, ...(value === (current ?? "") ? { selected: "" } : {}) }, label);
  const filtered = (filters.status ?? "") !== "" || (filters.severity ?? "") !== "";
  const counts = ticketCounts(page.items);
  return h(
    "main",
    {},
    pageHeader({ title: "Tickets", icon: "ticket", subtitle: "Reports from calls, newest first. S1 reports are escalated to the on-call responder." }),
    live(updatedAt),
    page.items.length === 0
      ? undefined
      : h(
          "div",
          { class: "stats stats-compact", role: "group", "aria-label": "Figures for the tickets on this page" },
          statCard("Tickets on this page", String(counts.total), "ticket", "info"),
          statCard("S1 critical", String(counts.s1), "siren", counts.s1 > 0 ? "critical" : "neutral"),
          statCard("Escalated", String(counts.escalated), "phone", counts.escalated > 0 ? "warn" : "neutral"),
          statCard("Needs review", String(counts.review), "eye", counts.review > 0 ? "warn" : "neutral"),
          statCard("Delivery failed", String(counts.failed), "circle-x", counts.failed > 0 ? "bad" : "neutral"),
        ),
    card(
      { class: "toolbar-card" },
      h(
        "div",
        { class: "toolbar" },
        searchBox({ id: "ticket-search", label: "Search the tickets on this page", placeholder: "Search this page", target: "ticket-table" }),
        h(
          "form",
          { class: "filters", "data-action": "filter-tickets" },
          h("label", { for: "status" }, "Status"),
          h("select", { id: "status", name: "status", class: "input" }, option("", "Any", filters.status), ...["pending", "acked", "retrying", "dead"].map((s) => option(s, statusLabel(s), filters.status))),
          h("label", { for: "severity" }, "Severity"),
          h("select", { id: "severity", name: "severity", class: "input" }, option("", "Any", filters.severity), ...["S1", "S2", "S3", "S4"].map((s) => option(s, s, filters.severity))),
          button("Apply filters", { type: "submit", variant: "secondary", icon: "filter" }),
          filtered ? button("Clear filters", { variant: "ghost", icon: "x", action: "clear-ticket-filters" }) : undefined,
        ),
      ),
      h("p", { class: "hint" }, "Status and severity filter all tickets on the server. Search only looks at the tickets on this page."),
      h("p", { class: "search-count", "data-search-count": "ticket-table", "aria-live": "polite" }),
    ),
    exportChoice === undefined ? undefined : card({ title: "Export", icon: "download", subtitle: "Download tickets or audit records for a date range." }, exportForm(exportChoice)),
    page.items.length === 0
      ? h(
          "div",
          { class: "card" },
          filtered
            ? emptyState("filter", "No tickets match these filters.", "Set Status and Severity to Any to see every ticket.", button("Clear filters", { variant: "secondary", icon: "x", action: "clear-ticket-filters" }))
            : emptyState("inbox", "No tickets yet.", "Tickets appear here as soon as a call is reported."),
        )
      : h(
          "div",
          { class: "card table-card" },
          dataTable({
            caption: "Tickets",
            id: "ticket-table",
            columns: ["Reference", "Severity", "Status", "Flags", "Created"],
            rows: page.items.map((ticket) =>
              h(
                "tr",
                { class: ticket.severity_level === "S1" ? "critical" : "" },
                cell("Reference", h("a", { href: `#ticket/${ticket.report_id}`, class: "row-link" }, ticket.reference ?? "Not yet delivered")),
                cell("Severity", severity(ticket.severity_level)),
                cell("Status", status(ticket.status)),
                cell("Flags", ...ticketFlags(ticket)),
                cell("Created", time(ticket.created_at)),
              ),
            ),
          }),
        ),
    pager(
      laterPage ? button("Newest tickets", { variant: "secondary", icon: "chevron-left", action: "first-tickets" }) : undefined,
      page.next_cursor === undefined ? undefined : button("Older tickets", { variant: "secondary", icon: "chevron-right", action: "more-tickets", attrs: { "data-cursor": page.next_cursor } }),
      page.items.length === 0 ? undefined : `Showing ${plural(page.items.length, "ticket", "tickets")}${laterPage ? " (an older page)" : ""}.`,
    ),
  );
}

/** "2 people, 1 injured (first aid)" from the people_involved slot; other objects as "key: value" pairs. */
function peopleText(value: Record<string, unknown>): string | undefined {
  const count = value["count"];
  if (typeof count !== "number") return undefined;
  const injured = typeof value["injured_count"] === "number" ? value["injured_count"] : undefined;
  const type = typeof value["injury_type"] === "string" && value["injury_type"] !== "none" ? words(value["injury_type"]) : undefined;
  const people = `${String(count)} ${count === 1 ? "person" : "people"}`;
  if (injured === undefined) return people;
  if (injured === 0) return `${people}, nobody injured`;
  return `${people}, ${String(injured)} injured${type === undefined ? "" : ` (${type})`}`;
}

function incidentRows(incident: Record<string, unknown>): VNode[] {
  const label: Record<string, string> = {
    location: "Location",
    hazard_type: "Hazard",
    people_involved: "People involved",
    immediate_risk: "Immediate risk",
    corrective_action_taken: "Corrective action",
    regulatory_category: "Regulatory category",
    summary: "Summary",
  };
  return Object.entries(incident).map(([key, value]) => {
    let text: string;
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      text =
        (key === "people_involved" ? peopleText(record) : undefined) ??
        Object.entries(record)
          .map(([k, v]) => `${words(k)}: ${String(v)}`)
          .join(", ");
    } else if (key === "immediate_risk" && (value === "yes" || value === "no")) text = value === "yes" ? "Yes" : "No";
    else text = String(value);
    return h("div", { class: key === "summary" ? "wide" : "" }, h("dt", {}, label[key] ?? words(key)), h("dd", {}, text));
  });
}

export function ticketDetailView(detail: TicketDetail): VNode {
  const t = detail.ticket;
  const fact = (label: string, ...value: (VNode | string | undefined)[]) => h("div", {}, h("dt", {}, label), h("dd", {}, ...value));
  return h(
    "main",
    {},
    h("p", { class: "crumb" }, h("a", { href: "#tickets" }, icon("arrow-left"), h("span", {}, "Back to tickets"))),
    pageHeader({
      title: `Ticket ${t.reference ?? "(not yet acknowledged)"}`,
      icon: "file-text",
      subtitle: `Created ${when(t.created_at)}`,
      actions: [linkButton(`#audit/${t.report_id}`, "Audit trail for this report", "scroll-text")],
    }),
    h("p", { class: "badges" }, severity(t.severity_level), status(t.status), ...ticketFlags(t)),
    t.escalated ? banner("critical", "Escalated to the on-call responder (a call and a notice). The audit trail shows whether the call connected.") : undefined,
    t.review_flag
      ? banner("warn", "Needs review: the language model proposed a more severe level than the rules engine. The level shown is the rules engine's; a person should check the report.")
      : undefined,
    t.status === "dead" ? banner("bad", "This ticket could not be delivered to the ticketing system. The delivery attempts below show each try.") : undefined,
    h(
      "div",
      { class: "detail-grid" },
      h(
        "div",
        { class: "stack" },
        card({ title: "Report", icon: "file-text", subtitle: "Fields taken from the call. Caller words are shown as text only." }, h("dl", { class: "facts" }, ...incidentRows(detail.incident))),
        card(
          { title: "Delivery attempts", icon: "refresh-cw", subtitle: "Tries to send this ticket to the ticketing system." },
          detail.attempts.length === 0
            ? h("p", { class: "muted" }, "None yet.")
            : dataTable({
                caption: "Delivery attempts",
                class: "compact",
                columns: ["Attempt", "Outcome", "Time"],
                rows: detail.attempts.map((a) => h("tr", {}, cell("Attempt", String(a.attempt)), cell("Outcome", status(a.outcome)), cell("Time", time(a.attempted_at)))),
              }),
        ),
      ),
      card(
        { title: "Details", icon: "info", class: "meta" },
        h(
          "dl",
          { class: "facts single" },
          fact("Severity (rules engine)", `${t.severity_level ?? "-"}${detail.matrix_version === undefined ? "" : ` (matrix ${detail.matrix_version})`}`),
          fact("Status", statusLabel(t.status)),
          fact("Escalated", t.escalated ? "yes" : "no"),
          fact("Reporter", detail.reporter_token === undefined ? "-" : tokenView(detail.reporter_token, true)),
          fact("Created", when(t.created_at)),
          fact("Report ID", h("code", {}, t.report_id)),
        ),
      ),
    ),
  );
}

// ---- Audit trail (redesign phase 4). Filters and search act on the loaded page only; verification covers the whole chain ----
export const auditCategories = ["calls", "identity", "reports", "escalation", "tickets", "admin"] as const;
export type AuditCategory = (typeof auditCategories)[number];
const categoryLabels: Readonly<Record<AuditCategory, string>> = {
  calls: "Calls",
  identity: "Consent and identity",
  reports: "Reports and severity",
  escalation: "Escalation",
  tickets: "Tickets",
  admin: "Administration",
};
/** Every event type in contracts/schemas/audit-event.schema.json, with its group, icon and tone. */
const auditEvents: Readonly<Record<string, { category: AuditCategory; icon: IconName; tone: Tone }>> = {
  call_start: { category: "calls", icon: "phone", tone: "info" },
  call_ended: { category: "calls", icon: "phone", tone: "neutral" },
  call_rejected: { category: "calls", icon: "circle-x", tone: "warn" },
  call_abandoned: { category: "calls", icon: "phone", tone: "warn" },
  call_failed: { category: "calls", icon: "circle-x", tone: "bad" },
  consent: { category: "identity", icon: "mic", tone: "ok" },
  consent_declined: { category: "identity", icon: "mic", tone: "warn" },
  auth_ok: { category: "identity", icon: "key-round", tone: "ok" },
  auth_fail: { category: "identity", icon: "key-round", tone: "warn" },
  auth_locked: { category: "identity", icon: "lock", tone: "bad" },
  slots_updated: { category: "reports", icon: "file-text", tone: "neutral" },
  severity_decided: { category: "reports", icon: "list-checks", tone: "info" },
  report_finalized: { category: "reports", icon: "file-text", tone: "ok" },
  escalation_decided: { category: "escalation", icon: "siren", tone: "critical" },
  handoff_started: { category: "escalation", icon: "headset", tone: "warn" },
  handoff_failed: { category: "escalation", icon: "headset", tone: "bad" },
  ticket_created: { category: "tickets", icon: "ticket", tone: "ok" },
  ticket_failed: { category: "tickets", icon: "ticket", tone: "bad" },
  export: { category: "admin", icon: "download", tone: "info" },
  config_change: { category: "admin", icon: "settings", tone: "info" },
  retention_run: { category: "admin", icon: "database", tone: "neutral" },
  personal_data_deleted: { category: "admin", icon: "trash-2", tone: "warn" },
  spend_alert: { category: "admin", icon: "triangle-alert", tone: "bad" },
};
export function auditCategory(eventType: string): AuditCategory | undefined {
  return auditEvents[eventType]?.category;
}
function eventBadge(eventType: string): VNode {
  const info = auditEvents[eventType];
  return info === undefined ? badge(sentence(eventType), "neutral") : badge(sentence(eventType), info.tone, info.icon);
}

/** "0bfc63e8…ebce": enough to compare by eye. */
export function shortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 8)}…${hash.slice(-4)}` : hash;
}
/** The full hash in groups of 8, so a person can read it back. */
export function groupedHash(hash: string): string {
  return (hash.match(/.{1,8}/g) ?? []).join(" ");
}
const tokenShape = /^tok_[A-Za-z0-9]{16,64}$/;
const auditValue = (value: string | number | boolean, copyable: boolean) => {
  const text = String(value);
  return typeof value === "string" && tokenShape.test(text) ? tokenView(text, copyable) : h("code", {}, text);
};
const actorView = (actor: string, copyable: boolean) => (tokenShape.test(actor) ? tokenView(actor, copyable) : h("span", {}, actor));

function payloadSummary(payload: Record<string, string | number | boolean>): VNode {
  const entries = Object.entries(payload);
  const shown = entries.slice(0, 3);
  return h(
    "span",
    { class: "kv-list" },
    ...shown.map(([key, value]) => h("span", { class: "kv" }, h("span", { class: "kv-key" }, words(key)), " ", auditValue(value, false))),
    entries.length > shown.length ? h("span", { class: "kv-more" }, `+${String(entries.length - shown.length)} more`) : undefined,
  );
}

function auditDetails(record: AuditRecordData): VNode {
  const fact = (label: string, ...value: (VNode | string | undefined)[]) => h("div", {}, h("dt", {}, label), h("dd", {}, ...value));
  const hashFact = (label: string, value: string) =>
    fact(label, h("code", { class: "hash-full" }, groupedHash(value)), button(`Copy ${label.toLowerCase()}`, { variant: "ghost", icon: "copy", iconOnly: true, size: "sm", action: "copy", attrs: { "data-copy": value } }));
  return h(
    "div",
    { class: "audit-details", id: `audit-details-${String(record.seq)}` },
    h(
      "dl",
      { class: "facts" },
      fact("Record", `#${String(record.seq)}`),
      fact("Event", sentence(record.event_type), record.event_key === undefined ? undefined : h("small", { class: "muted" }, ` (key ${record.event_key})`)),
      fact("Actor", actorView(record.actor, true)),
      fact("Time", when(record.created_at)),
      record.call_id === undefined ? undefined : fact("Call ID", h("code", {}, record.call_id)),
      record.correlation_id === undefined ? undefined : fact("Correlation ID", h("code", {}, record.correlation_id)),
      h("div", { class: "wide" }, h("dt", {}, "Details"), h("dd", {}, Object.keys(record.payload).length === 0 ? "None" : h("dl", { class: "payload" }, ...Object.entries(record.payload).map(([key, value]) => h("div", {}, h("dt", {}, words(key)), h("dd", {}, auditValue(value, true))))))),
      h("div", { class: "wide" }, hashFact("Hash", record.hash)),
      record.prev_hash === undefined ? undefined : h("div", { class: "wide" }, hashFact("Previous hash", record.prev_hash)),
    ),
  );
}

export interface AuditViewOptions {
  /** Records whose details are open (by seq); kept by the browser across the 5-second refresh. */
  readonly expanded?: ReadonlySet<number>;
  /** Group shown; undefined or "" shows every record on the page. */
  readonly category?: string;
  /** When the verification shown was run, and whether one is running now. */
  readonly verifiedAt?: string;
  readonly verifying?: boolean;
}

/** What a break means, in words (contracts/openapi/admin.json AuditVerification.reason). */
const breakReasons: Readonly<Record<string, string>> = {
  gap_or_reorder: "A record is missing or out of order.",
  prev_hash_mismatch: "A record no longer links to the one before it.",
  hash_mismatch: "A record was changed after it was written.",
  wrong_tenant: "A record belongs to another organization.",
  sealed_record_missing: "Records that a sealed segment covers are gone: the newest records, or the whole chain, were removed.",
  sealed_hash_mismatch: "A sealed record no longer has the hash it had when it was sealed.",
};

/** How much of a valid chain the seals cover (threat-model F-06): removing unsealed newest records is not detected. */
function sealCoverage(verification: Verification): string {
  const unsealed = verification.unsealed_records;
  if (verification.sealed_segments === 0) return "No sealed segments yet, so removing the newest records would not be detected.";
  if (unsealed === undefined) return "Coverage by sealed segments was not reported.";
  if (unsealed === 0) return "Every record is in a sealed segment, so removing records would be detected.";
  return `The newest ${plural(unsealed, "record is", "records are")} not in a sealed segment yet; removing ${unsealed === 1 ? "it" : "them"} would not be detected.`;
}

function verifyPanel(verification: Verification | undefined, options: AuditViewOptions): VNode {
  const result =
    verification === undefined
      ? h("p", { class: "muted" }, "Not checked in this session. Verifying recomputes every hash in your organization's chain, not only this page.")
      : verification.valid
        ? banner(
            "ok",
            `Chain valid: ${String(verification.records ?? 0)} records. Sealed segments: ${String(verification.sealed_segments)}, lock-verified: ${String(verification.lock_verified_segments)}.`,
            "shield-check",
            h("p", { class: "banner-note" }, sealCoverage(verification)),
            options.verifiedAt === undefined ? undefined : h("p", { class: "banner-note" }, `Checked ${when(options.verifiedAt)}.`),
          )
        : banner(
            "bad",
            `Chain broken at record ${String(verification.broken_at_seq ?? "?")}. Records from there on cannot be trusted; report this to your administrator.`,
            "circle-x",
            breakReasons[verification.reason ?? ""] === undefined ? undefined : h("p", { class: "banner-note" }, breakReasons[verification.reason ?? ""]),
            options.verifiedAt === undefined ? undefined : h("p", { class: "banner-note" }, `Checked ${when(options.verifiedAt)}.`),
          );
  return card(
    {
      title: "Hash chain verification",
      icon: "shield-check",
      subtitle: "Tamper-evident hash chain, not immutable storage. Each record holds the hash of the one before it, so a changed or removed record breaks the chain from that point.",
      actions: [button(options.verifying === true ? "Verifying…" : verification === undefined ? "Verify the hash chain" : "Verify again", { icon: "shield-check", action: "verify", busy: options.verifying === true })],
      class: "verify-card",
    },
    result,
    h(
      "p",
      { class: "hint" },
      "Sealed segments are batches of records whose hashes were copied to separate storage. Only lock-verified segments, whose storage lock was read back and matched, count as immutable copies.",
    ),
  );
}

export function auditView(page: Page<AuditRecordData>, verification: Verification | undefined, updatedAt: string, reportId?: string, laterPage = false, options: AuditViewOptions = {}): VNode {
  const category = auditCategories.find((c) => c === options.category);
  const rows = category === undefined ? page.items : page.items.filter((record) => auditCategory(record.event_type) === category);
  const expanded = options.expanded ?? new Set<number>();
  const first = page.items[0];
  const last = page.items[page.items.length - 1];
  const range = first === undefined || last === undefined ? "" : ` (#${String(first.seq)} to #${String(last.seq)})`;
  const choice = (value: string, label: string) => h("option", { value, ...(value === (category ?? "") ? { selected: "" } : {}) }, label);
  return h(
    "main",
    {},
    reportId === undefined ? undefined : h("p", { class: "crumb" }, h("a", { href: `#ticket/${reportId}` }, icon("arrow-left"), h("span", {}, "Back to the ticket"))),
    pageHeader({
      title: reportId === undefined ? "Audit trail" : "Audit trail for one report",
      icon: "scroll-text",
      subtitle: "Every call, escalation, export and setting change, in chain order.",
    }),
    live(updatedAt),
    verifyPanel(verification, options),
    card(
      { class: "toolbar-card" },
      h(
        "div",
        { class: "toolbar" },
        searchBox({ id: "audit-search", label: "Search the records on this page", placeholder: "Search this page", target: "audit-table" }),
        h(
          "div",
          { class: "filters" },
          h("label", { for: "audit-category" }, "Event group"),
          h("select", { id: "audit-category", name: "category", class: "input" }, choice("", "All events"), ...auditCategories.map((c) => choice(c, categoryLabels[c]))),
        ),
      ),
      h(
        "p",
        { class: "hint" },
        `${plural(page.items.length, "record", "records")} on this page${range}${category === undefined ? "" : `, ${String(rows.length)} in ${categoryLabels[category]}`}. The group and search only look at this page.`,
      ),
      h("p", { class: "search-count", "data-search-count": "audit-table", "aria-live": "polite" }),
    ),
    page.items.length === 0
      ? h("div", { class: "card" }, emptyState("scroll-text", "No audit records yet.", "Records appear as calls, escalations, exports and setting changes happen."))
      : rows.length === 0
        ? h("div", { class: "card" }, emptyState("filter", "No records in this group on this page.", "Choose All events, or go to another page."))
        : h(
            "div",
            { class: "card table-card" },
            dataTable({
              caption: "Audit records",
              id: "audit-table",
              columns: ["#", "Time", "Event", "Actor", "Details", "Hash", "More"],
              rows: rows.flatMap((record) => {
                const open = expanded.has(record.seq);
                const row = h(
                  "tr",
                  { class: open ? "open" : "" },
                  cell("#", h("span", { class: "seq" }, String(record.seq))),
                  cell("Time", time(record.created_at)),
                  cell("Event", eventBadge(record.event_type)),
                  cell("Actor", actorView(record.actor, false)),
                  cell("Details", payloadSummary(record.payload)),
                  cell("Hash", h("code", { class: "hash" }, shortHash(record.hash))),
                  cell(
                    "More",
                    button(open ? `Hide details of record ${String(record.seq)}` : `Show details of record ${String(record.seq)}`, {
                      variant: "ghost",
                      size: "sm",
                      iconOnly: true,
                      icon: open ? "chevron-down" : "chevron-right",
                      action: "toggle-audit",
                      attrs: { "data-seq": String(record.seq), "aria-expanded": open ? "true" : "false", ...(open ? { "aria-controls": `audit-details-${String(record.seq)}` } : {}) },
                    }),
                  ),
                );
                return open ? [row, h("tr", { class: "details-row" }, h("td", { colspan: "7", "data-label": "Record details" }, auditDetails(record)))] : [row];
              }),
            }),
          ),
    pager(
      laterPage ? button("First records", { variant: "secondary", icon: "chevron-left", action: "first-audit" }) : undefined,
      page.next_cursor === undefined ? undefined : button("Later records", { variant: "secondary", icon: "chevron-right", action: "more-audit", attrs: { "data-cursor": page.next_cursor } }),
    ),
  );
}

/** Notice reasons and delivery states (migration 0002; src/adapters/notifier/responder.ts), in words with a tone. */
const noticeReasons: Readonly<Record<string, { label: string; tone: Tone; icon: IconName }>> = {
  critical_incident: { label: "Critical incident", tone: "critical", icon: "siren" },
  handoff_failed: { label: "Handoff to responder failed", tone: "bad", icon: "phone" },
  ticket_failed: { label: "Ticket delivery failed", tone: "bad", icon: "ticket" },
};
const noticeDelivery: Readonly<Record<string, { label: string; tone: Tone; icon: IconName }>> = {
  recorded: { label: "Recorded", tone: "info", icon: "clock" },
  delivered: { label: "Delivered", tone: "ok", icon: "circle-check" },
  failed: { label: "Delivery failed", tone: "bad", icon: "circle-x" },
  not_configured: { label: "Dashboard only", tone: "neutral", icon: "bell-off" },
};
const described = (table: Readonly<Record<string, { label: string; tone: Tone; icon: IconName }>>, code: string) => {
  const info = table[code];
  return info === undefined ? badge(sentence(code), "neutral") : badge(info.label, info.tone, info.icon);
};

export function noticesView(page: Page<NoticeData>, updatedAt: string): VNode {
  const items = page.items;
  const critical = items.filter((n) => n.reason_code === "critical_incident").length;
  const failures = items.filter((n) => n.reason_code === "handoff_failed" || n.reason_code === "ticket_failed").length;
  const undelivered = items.filter((n) => n.delivery_status === "failed").length;
  return h(
    "main",
    {},
    pageHeader({ title: "Responder notices", icon: "bell", subtitle: "Sent to the on-call responder for critical reports and failed deliveries." }),
    live(updatedAt),
    items.length === 0
      ? undefined
      : h(
          "div",
          { class: "stats stats-compact", role: "group", "aria-label": "Figures for the notices on this page" },
          statCard("Notices on this page", String(items.length), "bell", "info"),
          statCard("Critical incidents", String(critical), "siren", critical > 0 ? "critical" : "neutral"),
          statCard("Handoff or ticket failures", String(failures), "triangle-alert", failures > 0 ? "bad" : "neutral"),
          statCard("Not delivered", String(undelivered), "bell-off", undelivered > 0 ? "bad" : "neutral"),
        ),
    undelivered === 0
      ? undefined
      : banner("bad", `${plural(undelivered, "notice", "notices")} on this page could not be delivered to the notification webhook. They are still listed here.`, "bell-off"),
    items.length === 0
      ? h("div", { class: "card" }, emptyState("bell", "No notices.", "A notice appears here when a report is escalated or a ticket cannot be delivered."))
      : h(
          "div",
          { class: "card table-card" },
          dataTable({
            caption: "Responder notices",
            id: "notice-table",
            columns: ["Severity", "Reason", "Delivery", "Time", "Report"],
            rows: items.map((notice) =>
              h(
                "tr",
                { class: [notice.severity_level === "S1" ? "critical" : "", notice.delivery_status === "failed" ? "failed" : ""].filter((c) => c !== "").join(" ") },
                cell("Severity", severity(notice.severity_level)),
                cell("Reason", described(noticeReasons, notice.reason_code)),
                cell("Delivery", described(noticeDelivery, notice.delivery_status)),
                cell("Time", time(notice.created_at)),
                cell("Report", h("a", { href: `#ticket/${notice.report_id}`, class: "row-link" }, "Open ticket")),
              ),
            ),
          }),
        ),
    h(
      "dl",
      { class: "legend" },
      h("div", {}, h("dt", {}, "Recorded"), h("dd", {}, "Stored; sending to the notification webhook has not finished.")),
      h("div", {}, h("dt", {}, "Dashboard only"), h("dd", {}, "No notification webhook is configured, so the notice is shown here only.")),
      h("div", {}, h("dt", {}, "Delivery failed"), h("dd", {}, "The webhook did not accept the notice.")),
    ),
  );
}

// ---- Tenant settings (redesign phase 5). One form in sections; the browser shows unsaved changes, checks values with
// the same rules as the server (src/tenancy/config.ts, src/admin/views.ts) and asks before sensitive changes. The server
// validates everything again. ----
export const settingsSections = [
  ["set-general", "General and consent", "mic"],
  ["set-escalation", "Escalation", "siren"],
  ["set-retention", "Data retention", "database"],
  ["set-voice", "Voice tuning", "audio-lines"],
  ["set-residency", "Data residency and callers", "globe"],
  ["set-summary", "Configuration summary", "list-checks"],
] as const satisfies readonly (readonly [string, string, IconName])[];

/** Raw form values, as the browser reads them (strings, and booleans for checkboxes). */
export type FormValues = Readonly<Record<string, string | boolean>>;
export interface SettingsState {
  /** Values typed but not saved; shown instead of the stored ones. */
  readonly draft?: FormValues;
  /** Field id to message, from settingsErrors. */
  readonly errors?: Readonly<Record<string, string>>;
  readonly saving?: boolean;
}

const settingLabels: Readonly<Record<string, string>> = {
  consent_text: "Consent prompt",
  on_call_numbers: "On-call numbers",
  reports_days: "Report retention",
  transcripts_days: "Transcript retention",
  interrupt_sensitivity: "Interruption sensitivity",
  turn_min_silence_ms: "Minimum silence",
  ignore_backchannel: "Short acknowledgements",
  cross_region_opt_in: "Cross-region data flows",
};
const onCallShape = /^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/;
const wholeNumber = (value: string | boolean | undefined) => (typeof value === "string" && /^[0-9]{1,6}$/.test(value.trim()) ? Number(value.trim()) : undefined);

/** Problems the server would refuse, by field id; empty when the form can be sent. */
export function settingsErrors(values: FormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  const consent = typeof values["consent_text"] === "string" ? values["consent_text"].trim() : "";
  if (consent === "") errors["consent_text"] = "Enter the consent prompt.";
  else if (consent.length > 600) errors["consent_text"] = `Use at most 600 characters (now ${String(consent.length)}).`;
  const numbers = settingsFromForm(values).on_call_numbers;
  const wrong = numbers.filter((n) => !onCallShape.test(n));
  if (numbers.length === 0) errors["on_call_numbers"] = "Enter at least one on-call number.";
  else if (numbers.length > 10) errors["on_call_numbers"] = `Enter at most 10 numbers (now ${String(numbers.length)}).`;
  else if (wrong.length > 0) errors["on_call_numbers"] = `Not a +1 North American number in E.164 form: ${wrong.slice(0, 3).join(", ")}${wrong.length > 3 ? ", …" : ""}`;
  const range = (id: string, min: number, max: number, unit: string) => {
    const value = wholeNumber(values[id]);
    if (value === undefined || value < min || value > max) errors[id] = `Enter a whole number of ${unit} from ${String(min)} to ${String(max)}.`;
  };
  range("reports_days", 1, 3650, "days");
  range("transcripts_days", 0, 3650, "days");
  range("turn_min_silence_ms", 100, 2000, "milliseconds");
  if (!["high", "medium", "low"].includes(String(values["interrupt_sensitivity"]))) errors["interrupt_sensitivity"] = "Choose high, medium or low.";
  return errors;
}

/** Labels of the settings whose value differs from the stored one, in form order. */
export function settingsChanges(stored: EditableConfig, values: FormValues): string[] {
  const next = settingsFromForm(values);
  const changed: Record<string, boolean> = {
    consent_text: next.consent_text !== stored.consent_text,
    on_call_numbers: next.on_call_numbers.join(",") !== stored.on_call_numbers.join(","),
    reports_days: next.retention.reports_days !== stored.retention.reports_days,
    transcripts_days: next.retention.transcripts_days !== stored.retention.transcripts_days,
    interrupt_sensitivity: next.relay.interrupt_sensitivity !== stored.relay.interrupt_sensitivity,
    turn_min_silence_ms: next.relay.turn_min_silence_ms !== stored.relay.turn_min_silence_ms,
    ignore_backchannel: next.relay.ignore_backchannel !== stored.relay.ignore_backchannel,
    cross_region_opt_in: next.cross_region_opt_in !== stored.cross_region_opt_in,
  };
  return Object.entries(changed)
    .filter(([, value]) => value)
    .map(([key]) => settingLabels[key] ?? key);
}

/** Changes that need a confirmation first: who is called for S1 reports, and whether data may leave the region. */
export function sensitiveChanges(stored: EditableConfig, values: FormValues): { label: string; before: string; after: string }[] {
  const next = settingsFromForm(values);
  const out: { label: string; before: string; after: string }[] = [];
  if (next.on_call_numbers.join(",") !== stored.on_call_numbers.join(",")) {
    const added = next.on_call_numbers.filter((n) => !stored.on_call_numbers.includes(n));
    const removed = stored.on_call_numbers.filter((n) => !next.on_call_numbers.includes(n));
    const parts = [added.length > 0 ? `adds ${added.join(", ")}` : "", removed.length > 0 ? `removes ${removed.join(", ")}` : "", added.length === 0 && removed.length === 0 ? "changes the calling order" : ""].filter((p) => p !== "");
    out.push({ label: "On-call numbers", before: plural(stored.on_call_numbers.length, "number", "numbers"), after: `${plural(next.on_call_numbers.length, "number", "numbers")}; ${parts.join("; ")}` });
  }
  if (next.cross_region_opt_in !== stored.cross_region_opt_in) {
    const text = (on: boolean) => (on ? "Allowed outside the tenant region" : "Kept in the tenant region");
    out.push({ label: "Cross-region data flows", before: text(stored.cross_region_opt_in), after: text(next.cross_region_opt_in) });
  }
  return out;
}

/** The dialog shown before saving sensitive changes (decision 8 of the redesign). */
export function settingsConfirmation(changes: readonly { label: string; before: string; after: string }[]): VNode {
  return modal({
    id: "confirm-settings",
    title: "Confirm sensitive changes",
    icon: "triangle-alert",
    body: [
      h("p", {}, "These settings decide who is called about S1 reports and where call data may go. Check them before saving."),
      h("dl", { class: "changes" }, ...changes.map((c) => h("div", {}, h("dt", {}, c.label), h("dd", {}, h("span", { class: "muted" }, `Before: ${c.before}`), h("span", {}, `After: ${c.after}`))))),
      h("p", { class: "muted" }, "The change is recorded in the audit trail."),
    ],
    actions: [button("Cancel", { variant: "secondary", action: "close-modal" }), button("Save changes", { icon: "save", action: "confirm-save-settings" })],
  });
}

export function settingsView(config: ConfigView, message?: { kind: "ok" | "bad"; text: string }, state: SettingsState = {}): VNode {
  const e = config.editable;
  const r = config.read_only;
  const d = state.draft;
  const errors = state.errors ?? {};
  const text = (name: string, stored: string) => (d !== undefined && typeof d[name] === "string" ? d[name] : stored);
  const flag = (name: string, stored: boolean) => (d !== undefined && typeof d[name] === "boolean" ? d[name] : stored);
  const consent = text("consent_text", e.consent_text);
  const numbers = text("on_call_numbers", e.on_call_numbers.join("\n"));
  const sensitivityValue = text("interrupt_sensitivity", e.relay.interrupt_sensitivity);
  const sensitivity = (value: string, label: string) => h("option", { value, ...(sensitivityValue === value ? { selected: "" } : {}) }, label);
  const blocked = e.blocked_caller_hashes.length;
  const invalid = (id: string) => (errors[id] === undefined ? {} : { "aria-invalid": "true" });
  const described = (id: string) => ({ "aria-describedby": `${id}-hint ${id}-error` });
  const errorOf = (id: string) => (errors[id] === undefined ? {} : { error: errors[id] });
  const number = (id: string, label: string, hint: string, stored: number, min: string, max: string) =>
    formField({ id, label, hint, ...errorOf(id), control: h("input", { id, name: id, class: "input short", type: "number", min, max, value: text(id, String(stored)), ...described(id), ...invalid(id) }) });
  const check = (name: string, label: string, hint: string, stored: boolean) =>
    h("div", { class: "check-field" }, h("label", { class: "check" }, h("input", { type: "checkbox", name, id: name, "aria-describedby": `${name}-hint`, ...(flag(name, stored) ? { checked: "" } : {}) }), label), h("p", { class: "hint", id: `${name}-hint` }, hint));
  const section = (id: (typeof settingsSections)[number][0], subtitle: string, ...children: (VNode | undefined)[]) => {
    const info = settingsSections.find((s) => s[0] === id);
    return card({ id, title: info?.[1] ?? id, icon: info?.[2] ?? "settings", subtitle, class: "setting" }, h("div", { class: "setting-fields" }, ...children));
  };
  const errorCount = Object.keys(errors).length;
  const changes = d === undefined ? [] : settingsChanges(e, d);
  return h(
    "main",
    { class: "wide-page" },
    pageHeader({ title: "Tenant settings", icon: "settings", subtitle: "What callers hear, who is called for critical reports, and how long data is kept." }),
    flash(message),
    errorCount === 0 ? undefined : banner("bad", `Fix ${plural(errorCount, "field", "fields")} before saving. Nothing was saved.`),
    h(
      "div",
      { class: "settings-layout" },
      h(
        "nav",
        { class: "settings-nav", "aria-label": "Settings sections" },
        h("ul", {}, ...settingsSections.map(([id, label, iconName]) => h("li", {}, button(label, { variant: "ghost", icon: iconName, action: "settings-section", attrs: { "data-section": id } })))),
      ),
      h(
        "div",
        { class: "stack" },
        h(
          "form",
          { class: "settings", "data-action": "save-settings", novalidate: "" },
          section(
            "set-general",
            "Spoken at the start of every call. Nothing is collected until the caller agrees.",
            h("dl", { class: "facts" }, h("div", {}, h("dt", {}, "Organization code"), h("dd", {}, tokenView(r.tenant_ref, true)))),
            formField({
              id: "consent_text",
              label: "Consent prompt spoken at the start of a call",
              hint: "1 to 600 characters.",
              ...errorOf("consent_text"),
              control: h("textarea", { id: "consent_text", name: "consent_text", class: "input", maxlength: "600", ...described("consent_text"), ...invalid("consent_text") }, consent),
            }),
            h("p", { class: "counter", "data-live": "consent-count" }, `${String(consent.trim().length)} of 600 characters`),
          ),
          section(
            "set-escalation",
            "Called in order for S1 reports. Changes ask for confirmation before they are saved.",
            formField({
              id: "on_call_numbers",
              label: "On-call numbers",
              hint: "One per line, in calling order, up to 10. North American numbers in E.164 form, for example +12025550123.",
              ...errorOf("on_call_numbers"),
              control: h("textarea", { id: "on_call_numbers", name: "on_call_numbers", class: "input mono", ...described("on_call_numbers"), ...invalid("on_call_numbers") }, numbers),
            }),
            h("p", { class: "counter", "data-live": "numbers-count" }, `${plural(settingsFromForm({ on_call_numbers: numbers }).on_call_numbers.length, "number", "numbers")} of 10`),
            badge("Sensitive: asks for confirmation", "warn", "lock"),
          ),
          section(
            "set-retention",
            "After these periods the data is deleted automatically by the retention run.",
            number("reports_days", "Reports and tickets (days)", "1 to 3650 days. 2555 days is about 7 years.", e.retention.reports_days, "1", "3650"),
            number("transcripts_days", "Redacted transcripts (days)", "0 to 3650 days. 0 keeps no transcripts.", e.retention.transcripts_days, "0", "3650"),
          ),
          section(
            "set-voice",
            "How quickly the agent stops when a caller talks over it, and when it treats a pause as the end of a turn.",
            formField({
              id: "interrupt_sensitivity",
              label: "Interruption sensitivity",
              hint: "High stops the agent at the first sound from the caller.",
              ...errorOf("interrupt_sensitivity"),
              control: h("select", { id: "interrupt_sensitivity", name: "interrupt_sensitivity", class: "input short", ...described("interrupt_sensitivity"), ...invalid("interrupt_sensitivity") }, sensitivity("high", "High"), sensitivity("medium", "Medium"), sensitivity("low", "Low")),
            }),
            number("turn_min_silence_ms", "Minimum silence before the turn ends (ms)", "100 to 2000 milliseconds.", e.relay.turn_min_silence_ms, "100", "2000"),
            check("ignore_backchannel", "Ignore short acknowledgements", "Words like \"okay\" or \"mm-hm\" do not interrupt the agent.", e.relay.ignore_backchannel),
          ),
          section(
            "set-residency",
            "Calls and model requests stay in the tenant region unless you allow otherwise.",
            h("dl", { class: "facts" }, h("div", {}, h("dt", {}, "Tenant region"), h("dd", {}, r.region))),
            check("cross_region_opt_in", "Allow data flows outside the tenant region", "Sensitive: asks for confirmation before it is saved.", e.cross_region_opt_in),
            h("p", { class: "muted" }, `Caller blocklist: ${String(blocked)} ${blocked === 1 ? "entry" : "entries"} (kept as hashes).`),
          ),
          h(
            "div",
            { class: "save-bar" },
            h(
              "p",
              { class: `dirty${changes.length > 0 ? " is-dirty" : ""}`, "data-live": "changes", role: "status" },
              changes.length === 0 ? "No unsaved changes." : `Unsaved changes: ${changes.join(", ")}.`,
            ),
            button("Discard changes", { variant: "ghost", icon: "x", action: "discard-settings" }),
            button(state.saving === true ? "Saving…" : "Save settings", { type: "submit", icon: "save", busy: state.saving === true }),
          ),
        ),
        card(
          { id: "set-summary", title: "Configuration summary", icon: "list-checks", subtitle: "Set by the operator. These cannot be changed here.", class: "readonly" },
          h(
            "dl",
            { class: "facts" },
            h("div", {}, h("dt", {}, "Tenant region"), h("dd", {}, r.region)),
            h("div", {}, h("dt", {}, "LLM"), h("dd", {}, `${r.llm_provider} ${r.llm_model}`)),
            h("div", {}, h("dt", {}, "Ticketing"), h("dd", {}, r.ticketing_kind)),
            h("div", {}, h("dt", {}, "Severity matrix"), h("dd", {}, r.severity_matrix_version)),
            h("div", {}, h("dt", {}, "Retention"), h("dd", {}, `Reports ${String(e.retention.reports_days)} days, transcripts ${String(e.retention.transcripts_days)} days`)),
            h("div", {}, h("dt", {}, "On-call numbers"), h("dd", {}, plural(e.on_call_numbers.length, "number", "numbers"))),
          ),
        ),
      ),
    ),
  );
}

/** Texts the browser updates while the admin types: character and number counts, and the unsaved-changes line. */
export function settingsLiveText(stored: EditableConfig, values: FormValues): { consentCount: string; numbersCount: string; changes: string; dirty: boolean } {
  const changes = settingsChanges(stored, values);
  const consent = typeof values["consent_text"] === "string" ? values["consent_text"].trim().length : 0;
  return {
    consentCount: `${String(consent)} of 600 characters`,
    numbersCount: `${plural(settingsFromForm(values).on_call_numbers.length, "number", "numbers")} of 10`,
    changes: changes.length === 0 ? "No unsaved changes." : `Unsaved changes: ${changes.join(", ")}.`,
    dirty: changes.length > 0,
  };
}


/** Reads the settings form's values into the PATCH body (decision 0011 C). Pure, for tests. */
export function settingsFromForm(values: Readonly<Record<string, string | boolean>>): Omit<EditableConfig, "blocked_caller_hashes"> {
  const text = (name: string) => (typeof values[name] === "string" ? (values[name] as string) : "");
  return {
    consent_text: text("consent_text").trim(),
    on_call_numbers: text("on_call_numbers")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== ""),
    retention: { reports_days: Number(text("reports_days")), transcripts_days: Number(text("transcripts_days")) },
    relay: {
      interrupt_sensitivity: text("interrupt_sensitivity") as EditableConfig["relay"]["interrupt_sensitivity"],
      turn_min_silence_ms: Number(text("turn_min_silence_ms")),
      ignore_backchannel: values["ignore_backchannel"] === true,
    },
    cross_region_opt_in: values["cross_region_opt_in"] === true,
  };
}

/**
 * The person token to delete, when the two entries match and have the token shape; undefined otherwise. The second
 * entry is the confirmation step of the delete form (redesign 2026-12-31). The server checks the token again.
 */
export function deletionTokenFromForm(values: Readonly<Record<string, string | boolean>>): string | undefined {
  const token = typeof values["token"] === "string" ? values["token"].trim() : "";
  const again = typeof values["token_confirm"] === "string" ? values["token_confirm"].trim() : "";
  return token !== "" && token === again && /^tok_[A-Za-z0-9]{16,64}$/.test(token) ? token : undefined;
}

// ---- Users and roles (redesign phase 6). Role texts follow the grants in src/domain/rbac.ts; the server checks every change ----
export const roleDescriptions: Readonly<Record<Role, string>> = {
  field_worker: "Reports incidents by phone. Has no dashboard pages.",
  compliance_officer: "Views and exports tickets and the audit trail.",
  on_call_responder: "Receives escalated calls and responder notices, and sees only escalated tickets.",
  tenant_admin: "Manages settings, retention and users, and reads the audit trail. At least one must remain.",
};
const roleOrder = Object.keys(roleLabels) as Role[];

/** What saving the checked roles would change for one user, in words; undefined when nothing changes. */
export function roleChanges(current: readonly Role[], selected: readonly Role[], isSelf = false): { added: Role[]; removed: Role[]; text: string; warning?: string } | undefined {
  const added = roleOrder.filter((r) => selected.includes(r) && !current.includes(r));
  const removed = roleOrder.filter((r) => current.includes(r) && !selected.includes(r));
  if (added.length === 0 && removed.length === 0) return undefined;
  const parts = [added.length > 0 ? `adds ${added.map((r) => roleLabels[r]).join(", ")}` : "", removed.length > 0 ? `removes ${removed.map((r) => roleLabels[r]).join(", ")}` : ""].filter((p) => p !== "");
  const text = `Unsaved: ${parts.join("; ")}.`;
  if (isSelf && removed.includes("tenant_admin")) return { added, removed, text, warning: "This is your own account: you will lose access to this page and to Tenant settings." };
  if (selected.length === 0) return { added, removed, text, warning: "With no roles this person sees no dashboard pages." };
  return { added, removed, text };
}

export function rolesFromForm(values: Readonly<Record<string, string | boolean>>): Role[] {
  return roleOrder.filter((role) => values[role] === true);
}

export function usersView(page: Page<UserData>, message?: { kind: "ok" | "bad"; text: string }, currentUser?: string): VNode {
  const withoutRoles = page.items.filter((u) => u.roles.length === 0).length;
  const admins = page.items.filter((u) => u.roles.includes("tenant_admin")).length;
  return h(
    "main",
    {},
    pageHeader({ title: "Users and roles", icon: "users", subtitle: "Give each person only the roles they need. The server checks every change." }),
    flash(message),
    banner("info", "People are added on their first sign-in, with no roles. There is no invitation step here: ask the person to sign in once, then give them roles below.", "info"),
    h(
      "div",
      { class: "stats stats-compact", role: "group", "aria-label": "Figures for the users on this page" },
      statCard("Users on this page", String(page.items.length), "users", "info"),
      statCard("Without roles", String(withoutRoles), "user", withoutRoles > 0 ? "warn" : "neutral"),
      statCard("Tenant Admins", String(admins), "shield-user", admins === 1 ? "warn" : "neutral"),
    ),
    card(
      { title: "Roles", icon: "key-round", subtitle: "What each role can do." },
      h("dl", { class: "role-guide" }, ...roleOrder.map((role) => h("div", {}, h("dt", {}, roleLabels[role]), h("dd", {}, roleDescriptions[role])))),
    ),
    card(
      { class: "toolbar-card" },
      searchBox({ id: "user-search", label: "Search the users on this page", placeholder: "Search users by token or role", target: "users-table" }),
      h("p", { class: "search-count", "data-search-count": "users-table", "aria-live": "polite" }),
    ),
    page.items.length === 0
      ? h("div", { class: "card" }, emptyState("users", "No users yet.", "People appear here after their first sign-in."))
      : h(
          "div",
          { class: "card table-card" },
          dataTable({
            caption: "Users",
            id: "users-table",
            columns: ["User", "Roles", "Last sign-in"],
            rows: page.items.map((user) => {
              const self = user.user_ref === currentUser;
              const formId = `roles-${user.user_ref}`;
              return h(
                "tr",
                {},
                cell(
                  "User",
                  h(
                    "div",
                    { class: "user-cell" },
                    tokenView(user.user_ref, true),
                    self ? badge("You", "info", "user") : undefined,
                    user.roles.length === 0 ? badge("No roles yet", "warn") : undefined,
                  ),
                  h("p", { class: "current-roles" }, `Current: ${user.roles.length === 0 ? "none" : roleOrder.filter((r) => user.roles.includes(r)).map((r) => roleLabels[r]).join(", ")}`),
                ),
                cell(
                  "Roles",
                  h(
                    "form",
                    { "data-action": "save-roles", "data-user": user.user_ref, "data-current": user.roles.join(","), "data-self": self ? "true" : "false", class: "roles", id: formId },
                    h(
                      "fieldset",
                      { class: "chips" },
                      h("legend", { class: "sr-only" }, `Roles for ${maskToken(user.user_ref)}`),
                      ...roleOrder.map((role) => h("label", { class: "chip" }, h("input", { type: "checkbox", name: role, ...(user.roles.includes(role) ? { checked: "" } : {}) }), ` ${roleLabels[role]}`)),
                    ),
                    h("p", { class: "role-diff", "data-live": "role-diff", "aria-live": "polite" }),
                    button("Save roles", { type: "submit", variant: "secondary", size: "sm", icon: "save", attrs: { disabled: "", "data-save-roles": "" } }),
                  ),
                ),
                cell("Last sign-in", time(user.last_sign_in_at ?? "Never")),
              );
            }),
          }),
        ),
    card(
      { title: "Danger zone", icon: "triangle-alert", subtitle: "Delete one person's personal data. This cannot be undone.", class: "danger" },
      h(
        "ul",
        { class: "danger-list" },
        h("li", {}, "Deleted: the person's name and phone entries, their employee record and their redacted transcripts."),
        h("li", {}, "Kept: reports, tickets and the audit trail, which hold the person's token only."),
        h("li", {}, "Recorded: the deletion is written to the audit trail with the token and the counts."),
      ),
      button("Delete personal data…", { variant: "danger", icon: "trash-2", action: "open-deletion" }),
    ),
  );
}

/** The deletion dialog: the exact token twice; the Delete button stays off until both entries match (the server checks again). */
export function deletionDialog(state: { error?: string; busy?: boolean; token?: string; again?: string } = {}): VNode {
  const input = (id: string, name: string, value: string | undefined) =>
    h("input", { id, name, class: "input mono", placeholder: "tok_…", autocomplete: "off", value: value ?? "", "aria-describedby": `${id}-hint delete-error`, ...(state.error === undefined ? {} : { "aria-invalid": "true" }) });
  const ready = deletionTokenFromForm({ token: state.token ?? "", token_confirm: state.again ?? "" }) !== undefined;
  return modal({
    id: "confirm-deletion",
    title: "Delete personal data",
    icon: "trash-2",
    tone: "danger",
    form: { "data-action": "delete-personal-data", novalidate: "" },
    body: [
      h("p", {}, "This deletes the person's name and phone entries, employee record and redacted transcripts. Reports and the audit trail keep the token only. This cannot be undone."),
      formField({ id: "person", label: "Person token", hint: "The exact token, tok_ then 16 to 64 letters or digits.", control: input("person", "token", state.token) }),
      formField({ id: "person_confirm", label: "Type the same token again", hint: "Both entries must match exactly.", control: input("person_confirm", "token_confirm", state.again) }),
      h("p", { class: "field-error", id: "delete-error", role: "alert" }, state.error ?? ""),
      h("p", { class: "hint", "data-live": "token-match", "aria-live": "polite" }, ready ? "The two entries match." : "Delete stays off until both entries hold the same token."),
    ],
    actions: [
      button("Cancel", { variant: "secondary", action: "close-modal" }),
      button(state.busy === true ? "Deleting…" : "Delete personal data", { type: "submit", variant: "danger", icon: "trash-2", busy: state.busy === true, attrs: ready || state.busy === true ? { "data-delete": "" } : { disabled: "", "data-delete": "" } }),
    ],
  });
}

/** A page that could not load: the reason (already mapped to plain words by failureText, never server internals) and a retry. */
export function errorView(text: string): VNode {
  return h(
    "main",
    { class: "narrow" },
    h(
      "div",
      { class: "error-state", role: "alert" },
      h("div", { class: "empty-icon tone-bad" }, icon("circle-alert", { size: "lg" })),
      h("h1", { class: "empty-title" }, "Something went wrong"),
      h("p", { class: "muted" }, text),
      button("Try again", { variant: "secondary", icon: "refresh-cw", action: "retry" }),
    ),
  );
}
