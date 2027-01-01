// Dashboard views (T-052; decision 0014; redesign 2026-12-31). Pure functions from admin API data to a small virtual
// node tree; no DOM here, so the views are unit-tested in Node. The browser entry point (browser/main.ts) turns the
// tree into DOM with createElement and createTextNode only, so text from reports (caller words) is never parsed as
// HTML. Attributes are limited to an allowlist and links to in-app paths. Severity, status and flags are shown as
// badges that always carry their text, so meaning never depends on colour alone.

export interface VNode {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly (VNode | string)[];
}

const tags = new Set([
  "div", "section", "header", "nav", "main", "h1", "h2", "h3", "p", "span", "strong", "em", "a", "button", "form", "label", "input", "select", "option",
  "textarea", "table", "thead", "tbody", "tr", "th", "td", "ul", "li", "dl", "dt", "dd", "small", "code", "fieldset", "legend",
]);
const plainAttributes = new Set(["class", "id", "type", "name", "value", "for", "min", "max", "maxlength", "colspan", "role", "placeholder", "autocomplete"]);
const flagAttributes = new Set(["disabled", "required", "checked", "selected", "readonly"]);

/** In-app links only: a hash route or a path under /admin/. */
export function safeHref(href: string): string {
  return /^#[A-Za-z0-9/_-]*$/.test(href) || /^\/admin\/[A-Za-z0-9/_?=&.%-]*$/.test(href) ? href : "#";
}

function checkAttributes(tag: string, attrs: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(attrs)) {
    if (name === "href" && tag === "a") out[name] = safeHref(value);
    else if (plainAttributes.has(name) || flagAttributes.has(name) || /^data-[a-z][a-z-]{0,30}$/.test(name) || /^aria-[a-z]{1,20}$/.test(name)) out[name] = value;
    else throw new RangeError(`attribute not allowed: ${name}`);
  }
  return out;
}

/** Builds a node. Unknown tags and attributes throw, so a view cannot emit script, style or event handlers. */
export function h(tag: string, attrs: Readonly<Record<string, string>> = {}, ...children: readonly (VNode | string | false | undefined)[]): VNode {
  if (!tags.has(tag)) throw new RangeError(`tag not allowed: ${tag}`);
  return { tag, attrs: checkAttributes(tag, attrs), children: children.filter((child): child is VNode | string => child !== false && child !== undefined) };
}

/** Every text in a tree, in order (for tests). */
export function textOf(node: VNode | string): string {
  return typeof node === "string" ? node : node.children.map(textOf).join(" ");
}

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
  created_at: string;
  hash: string;
  payload: Record<string, string | number | boolean>;
}
export interface Verification {
  valid: boolean;
  records?: number;
  broken_at_seq?: number;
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
export const pages = ["tickets", "audit", "notices", "settings", "users"] as const;
export type PageName = (typeof pages)[number];
const pageRoles: Readonly<Record<PageName, readonly Role[]>> = {
  tickets: ["compliance_officer", "on_call_responder"],
  audit: ["compliance_officer", "tenant_admin"],
  notices: ["on_call_responder"],
  settings: ["tenant_admin"],
  users: ["tenant_admin"],
};
const pageTitles: Readonly<Record<PageName, string>> = { tickets: "Tickets", audit: "Audit trail", notices: "Responder notices", settings: "Tenant settings", users: "Users and roles" };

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

/** Ticket delivery status as shown to people; the API values stay the filter values. */
const statusLabels: Readonly<Record<string, string>> = { pending: "Pending", acked: "Delivered", retrying: "Retrying", dead: "Failed" };
const statusLabel = (status: string) => statusLabels[status] ?? sentence(status);

function severityBadge(level: string | undefined): VNode {
  const known = level !== undefined && /^S[1-4]$/.test(level);
  return h("span", { class: `badge sev ${known ? `sev-${level.toLowerCase()}` : "sev-none"}` }, level ?? "-");
}
function statusBadge(status: string): VNode {
  return h("span", { class: `badge status st-${/^[a-z]+$/.test(status) ? status : "other"}` }, statusLabel(status));
}
const tag = (kind: string, text: string) => h("span", { class: `tag tag-${kind}` }, text);

function pageHead(title: string, subtitle?: string, ...extra: (VNode | undefined)[]): VNode {
  return h("div", { class: "page-head" }, h("div", {}, h("h1", {}, title), subtitle === undefined ? undefined : h("p", { class: "muted" }, subtitle)), ...extra);
}
const live = (updatedAt: string) => h("p", { class: "live", role: "status" }, `Refreshes every 5 seconds. Last update ${when(updatedAt)}.`);
function empty(title: string, hint: string): VNode {
  return h("div", { class: "empty" }, h("p", { class: "empty-title" }, title), h("p", { class: "muted" }, hint));
}
const flash = (message: { kind: "ok" | "bad"; text: string } | undefined) =>
  message === undefined ? undefined : h("p", { class: `banner banner-${message.kind}`, role: message.kind === "bad" ? "alert" : "status" }, message.text);
/** A table cell with its column name, so narrow screens can show rows as stacked cards. */
const cell = (label: string, ...children: (VNode | string | undefined)[]) => h("td", { "data-label": label }, ...children);

export function navView(session: SessionData, current: PageName | undefined): VNode {
  const visible = visiblePages(session.roles);
  return h(
    "header",
    { class: "top" },
    h("div", { class: "brand" }, h("strong", {}, "SentinelVoice"), h("small", {}, "Incident reporting")),
    h("nav", { "aria-label": "Main" }, ...visible.map((page) => h("a", { href: `#${page}`, class: page === current ? "current" : "", ...(page === current ? { "aria-current": "page" } : {}) }, pageTitles[page]))),
    h(
      "div",
      { class: "user" },
      h("span", { class: "user-roles" }, session.roles.length === 0 ? "No roles yet" : session.roles.map((role) => roleLabels[role]).join(" · ")),
      h("code", { class: "user-ref" }, session.user_ref),
    ),
    h("button", { type: "button", class: "secondary", "data-action": "logout" }, "Sign out"),
  );
}

export function noRolesView(): VNode {
  return h(
    "main",
    { class: "narrow" },
    h("div", { class: "card" }, h("h1", {}, "Signed in"), h("p", {}, "Your account has no roles yet. Ask a Tenant Admin of your organization to assign one, then reload this page.")),
  );
}

export function signInView(tenantRef: string, message?: string): VNode {
  return h(
    "main",
    { class: "auth" },
    h(
      "div",
      { class: "card auth-card" },
      h("p", { class: "brand-line" }, h("strong", {}, "SentinelVoice")),
      h("h1", {}, "Sign in"),
      h("p", { class: "muted" }, "Voice incident reports, escalations and the audit trail for your organization. Use the organization code your administrator gave you."),
      message === undefined ? undefined : h("p", { class: "banner banner-bad", role: "status" }, message),
      h(
        "form",
        { "data-action": "sign-in" },
        h("label", { for: "tenant" }, "Organization code"),
        h("input", { id: "tenant", name: "tenant", value: tenantRef, required: "", autocomplete: "organization", placeholder: "tok_..." }),
        h("button", { type: "submit" }, "Continue to your identity provider"),
      ),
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

function pager(first: VNode | undefined, more: VNode | undefined): VNode | undefined {
  return first === undefined && more === undefined ? undefined : h("div", { class: "pager" }, first, more);
}

/** Export form (T-056): only for roles that may export; the server checks the role again. */
export interface ExportChoice {
  readonly kind: "tickets" | "audit";
  readonly format: "csv" | "json";
}

export function exportForm(choice: ExportChoice = { kind: "tickets", format: "csv" }): VNode {
  const option = (value: string, label: string, current: string) => h("option", { value, ...(value === current ? { selected: "" } : {}) }, label);
  return h(
    "form",
    { class: "filters export", "data-action": "export" },
    h("label", { for: "export_kind" }, "Export"),
    h("select", { id: "export_kind", name: "kind" }, option("tickets", "tickets", choice.kind), option("audit", "audit records", choice.kind)),
    h("label", { for: "export_format" }, "as"),
    h("select", { id: "export_format", name: "format" }, option("csv", "CSV", choice.format), option("json", "JSON", choice.format)),
    h("button", { type: "submit", class: "secondary" }, "Download"),
    h("small", { class: "muted" }, "Each export is recorded in the audit trail. Free-text report fields are not included."),
  );
}

/** Roles whose grants include both export actions (src/domain/rbac.ts). */
export function canExport(roles: readonly Role[]): boolean {
  return roles.includes("compliance_officer");
}

/** Reads the export form; undefined when a value is not one the form offers. */
export function exportChoiceFromForm(values: Readonly<Record<string, string | boolean>>): ExportChoice | undefined {
  const kind = values["kind"];
  const format = values["format"];
  if ((kind !== "tickets" && kind !== "audit") || (format !== "csv" && format !== "json")) return undefined;
  return { kind, format };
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
  return h(
    "main",
    {},
    pageHead("Tickets", "Reports from calls, newest first. S1 reports are escalated to the on-call responder."),
    h(
      "div",
      { class: "card toolbar" },
      h(
        "form",
        { class: "filters", "data-action": "filter-tickets" },
        h("label", { for: "status" }, "Status"),
        h("select", { id: "status", name: "status" }, option("", "Any", filters.status), ...["pending", "acked", "retrying", "dead"].map((s) => option(s, statusLabel(s), filters.status))),
        h("label", { for: "severity" }, "Severity"),
        h("select", { id: "severity", name: "severity" }, option("", "Any", filters.severity), ...["S1", "S2", "S3", "S4"].map((s) => option(s, s, filters.severity))),
        h("button", { type: "submit" }, "Apply"),
      ),
      exportChoice === undefined ? undefined : exportForm(exportChoice),
    ),
    live(updatedAt),
    page.items.length === 0
      ? empty(filtered ? "No tickets match these filters." : "No tickets yet.", filtered ? "Set Status and Severity to Any to see every ticket." : "Tickets appear here as soon as a call is reported.")
      : h(
          "div",
          { class: "card table-card" },
          h(
            "table",
            { class: "data" },
            h("thead", {}, h("tr", {}, ...["Reference", "Severity", "Status", "Flags", "Created"].map((label) => h("th", {}, label)))),
            h(
              "tbody",
              {},
              ...page.items.map((ticket) =>
                h(
                  "tr",
                  { class: ticket.severity_level === "S1" ? "critical" : "" },
                  cell("Reference", h("a", { href: `#ticket/${ticket.report_id}`, class: "row-link" }, ticket.reference ?? "Not yet delivered")),
                  cell("Severity", severityBadge(ticket.severity_level)),
                  cell("Status", statusBadge(ticket.status)),
                  cell("Flags", ticket.escalated ? tag("escalated", "Escalated") : undefined, ticket.review_flag ? tag("review", "needs review") : undefined),
                  cell("Created", h("span", { class: "time" }, when(ticket.created_at))),
                ),
              ),
            ),
          ),
        ),
    pager(
      laterPage ? h("button", { type: "button", class: "secondary", "data-action": "first-tickets" }, "Newest tickets") : undefined,
      page.next_cursor === undefined ? undefined : h("button", { type: "button", class: "secondary", "data-action": "more-tickets", "data-cursor": page.next_cursor }, "Older tickets"),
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
  return h(
    "main",
    {},
    h("p", { class: "crumb" }, h("a", { href: "#tickets" }, "Back to tickets")),
    h(
      "div",
      { class: "page-head" },
      h("div", {}, h("h1", {}, `Ticket ${t.reference ?? "(not yet acknowledged)"}`), h("p", { class: "badges" }, severityBadge(t.severity_level), statusBadge(t.status), t.escalated ? tag("escalated", "Escalated") : undefined, t.review_flag ? tag("review", "needs review") : undefined)),
    ),
    t.escalated
      ? h("p", { class: "banner banner-critical", role: "status" }, "Escalated to the on-call responder (a call and a notice). The audit trail shows whether the call connected.")
      : undefined,
    h(
      "div",
      { class: "detail-grid" },
      h(
        "div",
        { class: "stack" },
        h("section", { class: "card" }, h("h2", {}, "Report"), h("dl", { class: "facts" }, ...incidentRows(detail.incident))),
        h(
          "section",
          { class: "card" },
          h("h2", {}, "Delivery attempts"),
          detail.attempts.length === 0
            ? h("p", { class: "muted" }, "None yet.")
            : h(
                "table",
                { class: "data compact" },
                h("thead", {}, h("tr", {}, h("th", {}, "Attempt"), h("th", {}, "Outcome"), h("th", {}, "Time"))),
                h("tbody", {}, ...detail.attempts.map((a) => h("tr", {}, cell("Attempt", String(a.attempt)), cell("Outcome", statusBadge(a.outcome)), cell("Time", h("span", { class: "time" }, when(a.attempted_at)))))),
              ),
        ),
      ),
      h(
        "section",
        { class: "card meta" },
        h("h2", {}, "Details"),
        h(
          "dl",
          { class: "facts single" },
          h("div", {}, h("dt", {}, "Severity (rules engine)"), h("dd", {}, `${t.severity_level ?? "-"}${detail.matrix_version === undefined ? "" : ` (matrix ${detail.matrix_version})`}`)),
          h("div", {}, h("dt", {}, "Status"), h("dd", {}, statusLabel(t.status))),
          h("div", {}, h("dt", {}, "Escalated"), h("dd", {}, t.escalated ? "yes" : "no")),
          h("div", {}, h("dt", {}, "Reporter"), h("dd", {}, h("code", {}, detail.reporter_token ?? "-"))),
          h("div", {}, h("dt", {}, "Created"), h("dd", {}, when(t.created_at))),
        ),
        h("p", {}, h("a", { href: `#audit/${t.report_id}` }, "Audit trail for this report")),
      ),
    ),
  );
}

function payloadParts(payload: Record<string, string | number | boolean>): VNode {
  return h(
    "span",
    { class: "kv-list" },
    ...Object.entries(payload).map(([key, value]) => h("span", { class: "kv" }, h("span", { class: "kv-key" }, words(key)), " ", h("code", {}, String(value)))),
  );
}

export function auditView(page: Page<AuditRecordData>, verification: Verification | undefined, updatedAt: string, reportId?: string, laterPage = false): VNode {
  return h(
    "main",
    {},
    reportId === undefined ? undefined : h("p", { class: "crumb" }, h("a", { href: `#ticket/${reportId}` }, "Back to the ticket")),
    pageHead(
      reportId === undefined ? "Audit trail" : "Audit trail for one report",
      "Tamper-evident hash chain, not immutable storage. Each record holds the hash of the one before it.",
      h("button", { type: "button", "data-action": "verify" }, "Verify the hash chain"),
    ),
    verification === undefined
      ? undefined
      : h(
          "p",
          { class: `banner ${verification.valid ? "banner-ok" : "banner-bad"}`, role: "status" },
          verification.valid
            ? `Chain valid: ${String(verification.records ?? 0)} records. Sealed segments: ${String(verification.sealed_segments)}, lock-verified: ${String(verification.lock_verified_segments)}.`
            : `Chain broken at record ${String(verification.broken_at_seq ?? "?")}. Records from there on cannot be trusted; report this to your administrator.`,
        ),
    live(updatedAt),
    page.items.length === 0
      ? empty("No audit records yet.", "Records appear as calls, escalations, exports and setting changes happen.")
      : h(
          "div",
          { class: "card table-card" },
          h(
            "table",
            { class: "data" },
            h("thead", {}, h("tr", {}, ...["#", "Time", "Event", "Actor", "Details", "Hash"].map((label) => h("th", {}, label)))),
            h(
              "tbody",
              {},
              ...page.items.map((record) =>
                h(
                  "tr",
                  {},
                  cell("#", h("span", { class: "seq" }, String(record.seq))),
                  cell("Time", h("span", { class: "time" }, when(record.created_at))),
                  cell("Event", h("strong", {}, sentence(record.event_type))),
                  cell("Actor", record.actor.startsWith("tok_") ? h("code", {}, record.actor) : record.actor),
                  cell("Details", payloadParts(record.payload)),
                  cell("Hash", h("code", { class: "hash" }, record.hash.slice(0, 12))),
                ),
              ),
            ),
          ),
        ),
    pager(
      laterPage ? h("button", { type: "button", class: "secondary", "data-action": "first-audit" }, "First records") : undefined,
      page.next_cursor === undefined ? undefined : h("button", { type: "button", class: "secondary", "data-action": "more-audit", "data-cursor": page.next_cursor }, "Later records"),
    ),
  );
}

export function noticesView(page: Page<NoticeData>, updatedAt: string): VNode {
  return h(
    "main",
    {},
    pageHead("Responder notices", "Sent to the on-call responder for critical reports and failed deliveries."),
    live(updatedAt),
    page.items.length === 0
      ? empty("No notices.", "A notice appears here when a report is escalated or a ticket cannot be delivered.")
      : h(
          "div",
          { class: "card table-card" },
          h(
            "table",
            { class: "data" },
            h("thead", {}, h("tr", {}, ...["Severity", "Reason", "Delivery", "Time", "Report"].map((label) => h("th", {}, label)))),
            h(
              "tbody",
              {},
              ...page.items.map((notice) =>
                h(
                  "tr",
                  { class: notice.severity_level === "S1" ? "critical" : "" },
                  cell("Severity", severityBadge(notice.severity_level)),
                  cell("Reason", sentence(notice.reason_code)),
                  cell("Delivery", h("span", { class: `badge status dl-${/^[a-z_]+$/.test(notice.delivery_status) ? notice.delivery_status : "other"}` }, sentence(notice.delivery_status))),
                  cell("Time", h("span", { class: "time" }, when(notice.created_at))),
                  cell("Report", h("a", { href: `#ticket/${notice.report_id}` }, "Open ticket")),
                ),
              ),
            ),
          ),
        ),
  );
}

function settingsCard(title: string, hint: string, ...fields: (VNode | undefined)[]): VNode {
  return h("section", { class: "card setting" }, h("div", { class: "setting-head" }, h("h2", {}, title), h("p", { class: "muted" }, hint)), h("div", { class: "setting-fields" }, ...fields));
}
const field = (...children: (VNode | string | undefined)[]) => h("div", { class: "field" }, ...children);

export function settingsView(config: ConfigView, message?: { kind: "ok" | "bad"; text: string }): VNode {
  const e = config.editable;
  const r = config.read_only;
  const sensitivity = (value: string) => h("option", { value, ...(e.relay.interrupt_sensitivity === value ? { selected: "" } : {}) }, value);
  const blocked = e.blocked_caller_hashes.length;
  return h(
    "main",
    {},
    pageHead("Tenant settings", "What callers hear, who is called for critical reports, and how long data is kept."),
    flash(message),
    h(
      "form",
      { class: "settings", "data-action": "save-settings" },
      settingsCard(
        "Consent",
        "Spoken at the start of every call. Nothing is collected until the caller agrees.",
        field(h("label", { for: "consent_text" }, "Consent prompt spoken at the start of a call"), h("textarea", { id: "consent_text", name: "consent_text", maxlength: "600", required: "" }, e.consent_text)),
      ),
      settingsCard(
        "Escalation",
        "Called in order for S1 reports. North American numbers only (+1).",
        field(h("label", { for: "on_call_numbers" }, "On-call numbers (E.164, one per line, up to 10)"), h("textarea", { id: "on_call_numbers", name: "on_call_numbers", class: "mono", required: "" }, e.on_call_numbers.join("\n"))),
      ),
      settingsCard(
        "Retention",
        "After these periods the data is deleted automatically.",
        field(h("label", { for: "reports_days" }, "Reports and tickets (days)"), h("input", { id: "reports_days", name: "reports_days", class: "short", type: "number", min: "1", max: "3650", value: String(e.retention.reports_days), required: "" })),
        field(h("label", { for: "transcripts_days" }, "Redacted transcripts (days)"), h("input", { id: "transcripts_days", name: "transcripts_days", class: "short", type: "number", min: "0", max: "3650", value: String(e.retention.transcripts_days), required: "" })),
      ),
      settingsCard(
        "Voice tuning",
        "How quickly the agent stops when a caller talks over it, and when it treats a pause as the end of a turn.",
        field(h("label", { for: "interrupt_sensitivity" }, "Interruption sensitivity"), h("select", { id: "interrupt_sensitivity", name: "interrupt_sensitivity", class: "short" }, sensitivity("high"), sensitivity("medium"), sensitivity("low"))),
        field(h("label", { for: "turn_min_silence_ms" }, "Minimum silence before the turn ends (ms)"), h("input", { id: "turn_min_silence_ms", name: "turn_min_silence_ms", class: "short", type: "number", min: "100", max: "2000", value: String(e.relay.turn_min_silence_ms), required: "" })),
        h("label", { class: "check" }, h("input", { type: "checkbox", name: "ignore_backchannel", ...(e.relay.ignore_backchannel ? { checked: "" } : {}) }), " Ignore short acknowledgements"),
      ),
      settingsCard(
        "Data residency and callers",
        "Calls and model requests stay in the tenant region unless you allow otherwise.",
        h("label", { class: "check" }, h("input", { type: "checkbox", name: "cross_region_opt_in", ...(e.cross_region_opt_in ? { checked: "" } : {}) }), " Allow data flows outside the tenant region"),
        h("p", { class: "muted" }, `Caller blocklist: ${String(blocked)} ${blocked === 1 ? "entry" : "entries"} (kept as hashes).`),
      ),
      h("div", { class: "save-bar" }, h("button", { type: "submit" }, "Save settings")),
    ),
    h(
      "section",
      { class: "card readonly" },
      h("h2", {}, "Set by the operator"),
      h(
        "dl",
        { class: "facts" },
        h("div", {}, h("dt", {}, "Tenant region"), h("dd", {}, r.region)),
        h("div", {}, h("dt", {}, "LLM"), h("dd", {}, `${r.llm_provider} ${r.llm_model}`)),
        h("div", {}, h("dt", {}, "Ticketing"), h("dd", {}, r.ticketing_kind)),
        h("div", {}, h("dt", {}, "Severity matrix"), h("dd", {}, r.severity_matrix_version)),
      ),
    ),
  );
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

export function usersView(page: Page<UserData>, message?: { kind: "ok" | "bad"; text: string }): VNode {
  return h(
    "main",
    {},
    pageHead("Users and roles", "People are added on their first sign-in with no roles. Give each one only the roles they need."),
    flash(message),
    h(
      "div",
      { class: "card table-card" },
      h(
        "table",
        { class: "data" },
        h("thead", {}, h("tr", {}, h("th", {}, "User"), h("th", {}, "Roles"), h("th", {}, "Last sign-in"))),
        h(
          "tbody",
          {},
          ...page.items.map((user) =>
            h(
              "tr",
              {},
              cell("User", h("code", {}, user.user_ref), user.roles.length === 0 ? h("span", { class: "tag tag-review" }, "No roles yet") : undefined),
              cell(
                "Roles",
                h(
                  "form",
                  { "data-action": "save-roles", "data-user": user.user_ref, class: "inline roles" },
                  ...(Object.keys(roleLabels) as Role[]).map((role) =>
                    h("label", { class: "chip" }, h("input", { type: "checkbox", name: role, ...(user.roles.includes(role) ? { checked: "" } : {}) }), ` ${roleLabels[role]}`),
                  ),
                  h("button", { type: "submit", class: "secondary small" }, "Save roles"),
                ),
              ),
              cell("Last sign-in", h("span", { class: "time" }, user.last_sign_in_at === undefined ? "Never" : when(user.last_sign_in_at))),
            ),
          ),
        ),
      ),
    ),
    h(
      "section",
      { class: "card danger" },
      h("h2", {}, "Danger zone: delete a person's personal data"),
      h("p", { class: "muted" }, "Deletes the name and phone entries, employee record and redacted transcripts of that person. Reports and the audit trail keep the token only. This cannot be undone."),
      h(
        "form",
        { class: "danger-form", "data-action": "delete-personal-data" },
        field(h("label", { for: "person" }, "Person token (tok_...)"), h("input", { id: "person", name: "token", class: "mono", required: "", placeholder: "tok_...", autocomplete: "off" })),
        field(h("label", { for: "person_confirm" }, "Type the same token again to confirm"), h("input", { id: "person_confirm", name: "token_confirm", class: "mono", required: "", placeholder: "tok_...", autocomplete: "off" })),
        h("button", { type: "submit", class: "danger" }, "Delete personal data"),
      ),
    ),
  );
}

export function errorView(text: string): VNode {
  return h("main", { class: "narrow" }, h("p", { class: "banner banner-bad", role: "alert" }, text));
}
