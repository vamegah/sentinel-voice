// Dashboard views (T-052; decision 0014). Pure functions from admin API data to a small virtual node tree; no
// DOM here, so the views are unit-tested in Node. The browser entry point (browser/main.ts) turns the tree into
// DOM with createElement and createTextNode only, so text from reports (caller words) is never parsed as HTML.
// Attributes are limited to an allowlist and links to in-app paths.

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

export function visiblePages(roles: readonly Role[]): PageName[] {
  return pages.filter((page) => pageRoles[page].some((role) => roles.includes(role)));
}

export function navView(session: SessionData, current: PageName | undefined): VNode {
  const visible = visiblePages(session.roles);
  return h(
    "header",
    { class: "top" },
    h("strong", {}, "SentinelVoice"),
    h("nav", { "aria-label": "Main" }, ...visible.map((page) => h("a", { href: `#${page}`, class: page === current ? "current" : "" }, pageTitles[page]))),
    h("span", { class: "who" }, `${session.user_ref} (${session.roles.length === 0 ? "no roles yet" : session.roles.join(", ")})`),
    h("button", { type: "button", "data-action": "logout" }, "Sign out"),
  );
}

export function noRolesView(): VNode {
  return h("main", {}, h("h1", {}, "Signed in"), h("p", {}, "Your account has no roles yet. Ask a Tenant Admin of your organization to assign one."));
}

export function signInView(tenantRef: string, message?: string): VNode {
  return h(
    "main",
    { class: "narrow" },
    h("h1", {}, "Sign in"),
    message === undefined ? undefined : h("p", { class: "notice", role: "status" }, message),
    h(
      "form",
      { "data-action": "sign-in" },
      h("label", { for: "tenant" }, "Organization code"),
      h("input", { id: "tenant", name: "tenant", value: tenantRef, required: "", autocomplete: "organization", placeholder: "tok_..." }),
      h("button", { type: "submit" }, "Continue to your identity provider"),
    ),
  );
}

const when = (iso: string) => iso.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC");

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

/** Export form (T-056): only for roles that may export; the server checks the role again. */
export interface ExportChoice {
  readonly kind: "tickets" | "audit";
  readonly format: "csv" | "json";
}

export function exportForm(choice: ExportChoice = { kind: "tickets", format: "csv" }): VNode {
  const option = (value: string, label: string, current: string) => h("option", { value, ...(value === current ? { selected: "" } : {}) }, label);
  return h(
    "form",
    { class: "filters", "data-action": "export" },
    h("label", { for: "export_kind" }, "Export"),
    h("select", { id: "export_kind", name: "kind" }, option("tickets", "tickets", choice.kind), option("audit", "audit records", choice.kind)),
    h("label", { for: "export_format" }, "as"),
    h("select", { id: "export_format", name: "format" }, option("csv", "CSV", choice.format), option("json", "JSON", choice.format)),
    h("button", { type: "submit" }, "Download"),
    h("small", { class: "muted" }, " Each export is recorded in the audit trail. Free-text report fields are not included."),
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
  return h(
    "main",
    {},
    h("h1", {}, "Tickets"),
    h(
      "form",
      { class: "filters", "data-action": "filter-tickets" },
      h("label", { for: "status" }, "Status"),
      h("select", { id: "status", name: "status" }, option("", "Any", filters.status), ...["pending", "acked", "retrying", "dead"].map((s) => option(s, s, filters.status))),
      h("label", { for: "severity" }, "Severity"),
      h("select", { id: "severity", name: "severity" }, option("", "Any", filters.severity), ...["S1", "S2", "S3", "S4"].map((s) => option(s, s, filters.severity))),
      h("button", { type: "submit" }, "Apply"),
    ),
    h("p", { class: "muted", role: "status" }, `Refreshes every 5 seconds. Last update ${when(updatedAt)}.`),
    page.items.length === 0
      ? h("p", {}, "No tickets yet.")
      : h(
          "table",
          {},
          h("thead", {}, h("tr", {}, ...["Created", "Severity", "Status", "Reference", "Escalated", "Review"].map((label) => h("th", {}, label)))),
          h(
            "tbody",
            {},
            ...page.items.map((ticket) =>
              h(
                "tr",
                { class: ticket.severity_level === "S1" ? "critical" : "" },
                h("td", {}, h("a", { href: `#ticket/${ticket.report_id}` }, when(ticket.created_at))),
                h("td", {}, ticket.severity_level ?? "-"),
                h("td", {}, ticket.status),
                h("td", {}, ticket.reference ?? "-"),
                h("td", {}, ticket.escalated ? "yes" : "no"),
                h("td", {}, ticket.review_flag ? "needs review" : ""),
              ),
            ),
          ),
        ),
    laterPage ? h("button", { type: "button", "data-action": "first-tickets" }, "Newest tickets") : undefined,
    page.next_cursor === undefined ? undefined : h("button", { type: "button", "data-action": "more-tickets", "data-cursor": page.next_cursor }, "Older tickets"),
    exportChoice === undefined ? undefined : exportForm(exportChoice),
  );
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
    const text =
      typeof value === "object" && value !== null
        ? Object.entries(value as Record<string, unknown>)
            .map(([k, v]) => `${k.replace(/_/g, " ")}: ${String(v)}`)
            .join(", ")
        : String(value);
    return h("div", {}, h("dt", {}, label[key] ?? key), h("dd", {}, text));
  });
}

export function ticketDetailView(detail: TicketDetail): VNode {
  const t = detail.ticket;
  return h(
    "main",
    {},
    h("p", {}, h("a", { href: "#tickets" }, "Back to tickets")),
    h("h1", {}, `Ticket ${t.reference ?? "(not yet acknowledged)"}`),
    h(
      "dl",
      { class: "facts" },
      h("div", {}, h("dt", {}, "Severity (rules engine)"), h("dd", {}, `${t.severity_level ?? "-"}${detail.matrix_version === undefined ? "" : ` (matrix ${detail.matrix_version})`}`)),
      h("div", {}, h("dt", {}, "Status"), h("dd", {}, t.status)),
      h("div", {}, h("dt", {}, "Escalated"), h("dd", {}, t.escalated ? "yes" : "no")),
      h("div", {}, h("dt", {}, "Reporter"), h("dd", {}, detail.reporter_token ?? "-")),
      h("div", {}, h("dt", {}, "Created"), h("dd", {}, when(t.created_at))),
    ),
    h("h2", {}, "Report"),
    h("dl", { class: "facts" }, ...incidentRows(detail.incident)),
    h("h2", {}, "Delivery attempts"),
    detail.attempts.length === 0
      ? h("p", {}, "None yet.")
      : h("ul", {}, ...detail.attempts.map((a) => h("li", {}, `Attempt ${String(a.attempt)}: ${a.outcome} at ${when(a.attempted_at)}`))),
    h("p", {}, h("a", { href: `#audit/${t.report_id}` }, "Audit trail for this report")),
  );
}

function payloadText(payload: Record<string, string | number | boolean>): string {
  return Object.entries(payload)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ");
}

export function auditView(page: Page<AuditRecordData>, verification: Verification | undefined, updatedAt: string, reportId?: string, laterPage = false): VNode {
  return h(
    "main",
    {},
    h("h1", {}, reportId === undefined ? "Audit trail" : "Audit trail for one report"),
    h(
      "p",
      {},
      h("button", { type: "button", "data-action": "verify" }, "Verify the hash chain"),
      verification === undefined
        ? undefined
        : h(
            "span",
            { class: verification.valid ? "ok" : "bad", role: "status" },
            verification.valid
              ? ` Chain valid: ${String(verification.records ?? 0)} records. Sealed segments: ${String(verification.sealed_segments)}, lock-verified: ${String(verification.lock_verified_segments)}.`
              : ` Chain broken at record ${String(verification.broken_at_seq ?? "?")}.`,
          ),
    ),
    h("p", { class: "muted" }, `Tamper-evident hash chain, not immutable storage. Refreshes every 5 seconds. Last update ${when(updatedAt)}.`),
    page.items.length === 0
      ? h("p", {}, "No audit records yet.")
      : h(
          "table",
          {},
          h("thead", {}, h("tr", {}, ...["#", "Time", "Event", "Actor", "Details", "Hash"].map((label) => h("th", {}, label)))),
          h(
            "tbody",
            {},
            ...page.items.map((record) =>
              h(
                "tr",
                {},
                h("td", {}, String(record.seq)),
                h("td", {}, when(record.created_at)),
                h("td", {}, record.event_type),
                h("td", {}, record.actor),
                h("td", {}, h("code", {}, payloadText(record.payload))),
                h("td", {}, h("code", {}, record.hash.slice(0, 12))),
              ),
            ),
          ),
        ),
    laterPage ? h("button", { type: "button", "data-action": "first-audit" }, "First records") : undefined,
    page.next_cursor === undefined ? undefined : h("button", { type: "button", "data-action": "more-audit", "data-cursor": page.next_cursor }, "Later records"),
  );
}

export function noticesView(page: Page<NoticeData>, updatedAt: string): VNode {
  return h(
    "main",
    {},
    h("h1", {}, "Responder notices"),
    h("p", { class: "muted", role: "status" }, `Refreshes every 5 seconds. Last update ${when(updatedAt)}.`),
    page.items.length === 0
      ? h("p", {}, "No notices.")
      : h(
          "table",
          {},
          h("thead", {}, h("tr", {}, ...["Time", "Severity", "Reason", "Delivery", "Report"].map((label) => h("th", {}, label)))),
          h(
            "tbody",
            {},
            ...page.items.map((notice) =>
              h(
                "tr",
                { class: notice.severity_level === "S1" ? "critical" : "" },
                h("td", {}, when(notice.created_at)),
                h("td", {}, notice.severity_level),
                h("td", {}, notice.reason_code.replace(/_/g, " ")),
                h("td", {}, notice.delivery_status.replace(/_/g, " ")),
                h("td", {}, h("a", { href: `#ticket/${notice.report_id}` }, "Open ticket")),
              ),
            ),
          ),
        ),
  );
}

export function settingsView(config: ConfigView, message?: { kind: "ok" | "bad"; text: string }): VNode {
  const e = config.editable;
  const r = config.read_only;
  const sensitivity = (value: string) => h("option", { value, ...(e.relay.interrupt_sensitivity === value ? { selected: "" } : {}) }, value);
  return h(
    "main",
    {},
    h("h1", {}, "Tenant settings"),
    message === undefined ? undefined : h("p", { class: message.kind, role: "status" }, message.text),
    h(
      "form",
      { "data-action": "save-settings" },
      h("fieldset", {}, h("legend", {}, "Consent"), h("label", { for: "consent_text" }, "Consent prompt spoken at the start of a call"), h("textarea", { id: "consent_text", name: "consent_text", maxlength: "600", required: "" }, e.consent_text)),
      h(
        "fieldset",
        {},
        h("legend", {}, "Escalation"),
        h("label", { for: "on_call_numbers" }, "On-call numbers (E.164, one per line, up to 10)"),
        h("textarea", { id: "on_call_numbers", name: "on_call_numbers", required: "" }, e.on_call_numbers.join("\n")),
      ),
      h(
        "fieldset",
        {},
        h("legend", {}, "Retention"),
        h("label", { for: "reports_days" }, "Reports and tickets (days)"),
        h("input", { id: "reports_days", name: "reports_days", type: "number", min: "1", max: "3650", value: String(e.retention.reports_days), required: "" }),
        h("label", { for: "transcripts_days" }, "Redacted transcripts (days)"),
        h("input", { id: "transcripts_days", name: "transcripts_days", type: "number", min: "0", max: "3650", value: String(e.retention.transcripts_days), required: "" }),
      ),
      h(
        "fieldset",
        {},
        h("legend", {}, "Voice tuning"),
        h("label", { for: "interrupt_sensitivity" }, "Interruption sensitivity"),
        h("select", { id: "interrupt_sensitivity", name: "interrupt_sensitivity" }, sensitivity("high"), sensitivity("medium"), sensitivity("low")),
        h("label", { for: "turn_min_silence_ms" }, "Minimum silence before the turn ends (ms)"),
        h("input", { id: "turn_min_silence_ms", name: "turn_min_silence_ms", type: "number", min: "100", max: "2000", value: String(e.relay.turn_min_silence_ms), required: "" }),
        h("label", {}, h("input", { type: "checkbox", name: "ignore_backchannel", ...(e.relay.ignore_backchannel ? { checked: "" } : {}) }), " Ignore short acknowledgements"),
      ),
      h(
        "fieldset",
        {},
        h("legend", {}, "Data residency"),
        h("label", {}, h("input", { type: "checkbox", name: "cross_region_opt_in", ...(e.cross_region_opt_in ? { checked: "" } : {}) }), " Allow data flows outside the tenant region"),
        h("p", { class: "muted" }, `Tenant region: ${r.region}. LLM: ${r.llm_provider} ${r.llm_model}. Ticketing: ${r.ticketing_kind}. Severity matrix ${r.severity_matrix_version}. These are set by the operator.`),
      ),
      h("p", { class: "muted" }, `Caller blocklist: ${String(e.blocked_caller_hashes.length)} entries (kept as hashes).`),
      h("button", { type: "submit" }, "Save settings"),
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

const roleLabels: Readonly<Record<Role, string>> = {
  field_worker: "Field Worker",
  compliance_officer: "Compliance Officer",
  on_call_responder: "On-Call Responder",
  tenant_admin: "Tenant Admin",
};

export function usersView(page: Page<UserData>, message?: { kind: "ok" | "bad"; text: string }): VNode {
  return h(
    "main",
    {},
    h("h1", {}, "Users and roles"),
    message === undefined ? undefined : h("p", { class: message.kind, role: "status" }, message.text),
    h(
      "table",
      {},
      h("thead", {}, h("tr", {}, h("th", {}, "User"), h("th", {}, "Roles"), h("th", {}, "Last sign-in"), h("th", {}, ""))),
      h(
        "tbody",
        {},
        ...page.items.map((user) =>
          h(
            "tr",
            {},
            h("td", {}, h("code", {}, user.user_ref)),
            h(
              "td",
              {},
              h(
                "form",
                { "data-action": "save-roles", "data-user": user.user_ref, class: "inline" },
                ...(Object.keys(roleLabels) as Role[]).map((role) =>
                  h("label", {}, h("input", { type: "checkbox", name: role, ...(user.roles.includes(role) ? { checked: "" } : {}) }), ` ${roleLabels[role]} `),
                ),
                h("button", { type: "submit" }, "Save"),
              ),
            ),
            h("td", {}, user.last_sign_in_at === undefined ? "-" : when(user.last_sign_in_at)),
            h("td", {}, ""),
          ),
        ),
      ),
    ),
    h("h2", {}, "Delete a person's personal data"),
    h(
      "form",
      { "data-action": "delete-personal-data" },
      h("label", { for: "person" }, "Person token (tok_...)"),
      h("input", { id: "person", name: "token", required: "", placeholder: "tok_..." }),
      h("button", { type: "submit" }, "Delete personal data"),
      h("p", { class: "muted" }, "Deletes the name and phone entries, employee record and redacted transcripts of that person. Reports and the audit trail keep the token only."),
    ),
  );
}

export function errorView(text: string): VNode {
  return h("main", {}, h("p", { class: "bad", role: "alert" }, text));
}
