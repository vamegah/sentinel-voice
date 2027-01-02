// T-052 enterprise redesign, phase 3: dashboard, tickets, ticket detail and responder notices. Figures say which
// tickets they cover, search is page-only, the export date range matches the API's validator, and notices show
// critical and failed-delivery states in words.
import { describe, expect, it } from "vitest";
import { exportRequestSchema } from "../../src/admin/export.js";
import {
  dashboardView,
  exportChoiceFromForm,
  exportForm,
  exportRequest,
  noticesView,
  seesAllTickets,
  textOf,
  ticketCounts,
  ticketDetailView,
  ticketsView,
  type NoticeData,
  type TicketSummary,
  type VNode,
} from "../../src/admin/web/render.js";
import { grantFor, roles } from "../../src/domain/rbac.js";

const hostile = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
const at = "2027-01-02T10:00:00.000Z";
let n = 0;
const ticket = (over: Partial<TicketSummary> = {}): TicketSummary => {
  n += 1;
  return { report_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, reference: `SV-${String(n).padStart(4, "0")}`, status: "acked", severity_level: "S3", escalated: false, review_flag: false, created_at: at, ...over };
};
/** A ticket the rules engine has not given a level yet (severity_level absent). */
const noLevel: TicketSummary = { report_id: "33333333-3333-4333-8333-333333333333", status: "pending", escalated: false, review_flag: false, created_at: at };
const notice = (over: Partial<NoticeData> = {}): NoticeData => ({
  notice_id: "11111111-1111-4111-8111-111111111111",
  report_id: "22222222-2222-4222-8222-222222222222",
  reason_code: "critical_incident",
  severity_level: "S1",
  delivery_status: "delivered",
  created_at: at,
  ...over,
});

function all(node: VNode | string, out: VNode[] = []): VNode[] {
  if (typeof node === "string") return out;
  out.push(node);
  for (const child of node.children) all(child, out);
  return out;
}
const stat = (view: VNode, label: string) => {
  const found = all(view).find((node) => (node.attrs["class"] ?? "").startsWith("stat ") && textOf(node).includes(label));
  return textOf(found ?? "").trim().split(/\s+/)[0];
};
const actions = (view: VNode) => all(view).flatMap((node) => (node.attrs["data-action"] === undefined ? [] : [node.attrs["data-action"]]));

describe("ticket figures", () => {
  it("count only the tickets given", () => {
    const items = [ticket({ severity_level: "S1", escalated: true }), ticket({ status: "dead", review_flag: true }), ticket({ severity_level: "S2" }), noLevel];
    expect(ticketCounts(items)).toEqual({ total: 4, s1: 1, escalated: 1, review: 1, failed: 1, bySeverity: { S1: 1, S2: 1, S3: 1, S4: 0 } });
    expect(ticketCounts([])).toEqual({ total: 0, s1: 0, escalated: 0, review: 0, failed: 0, bySeverity: { S1: 0, S2: 0, S3: 0, S4: 0 } });
  });

  it("know which roles see every ticket, from the real grants", () => {
    for (const role of roles) expect(seesAllTickets([role]), role).toBe(grantFor(role, "ticket.read") === "any");
  });
});

describe("dashboard", () => {
  it("says the figures come from the latest page when there are older tickets", () => {
    const view = dashboardView({ items: [ticket(), ticket()], next_cursor: "abc" }, undefined, at);
    expect(textOf(view)).toContain("From the latest 2 tickets. Older tickets are not counted.");
  });

  it("says when the figures cover every ticket, and whose tickets a responder sees", () => {
    expect(textOf(dashboardView({ items: [ticket()] }, undefined, at))).toContain("All 1 ticket.");
    expect(textOf(dashboardView({ items: [ticket(), ticket()] }, undefined, at, false))).toContain("All 2 escalated tickets you can see.");
    expect(textOf(dashboardView({ items: [ticket()], next_cursor: "x" }, undefined, at, false))).toContain("From the latest 1 escalated ticket you can see.");
  });

  it("shows the counts and lists what needs attention, newest first, linked to the ticket", () => {
    const s1 = ticket({ severity_level: "S1", escalated: true });
    const dead = ticket({ status: "dead" });
    const flagged = ticket({ review_flag: true });
    const view = dashboardView({ items: [s1, ticket(), dead, flagged] }, undefined, at);
    expect(stat(view, "S1 critical")).toBe("1");
    expect(stat(view, "Delivery failed")).toBe("1");
    expect(stat(view, "Needs review")).toBe("1");
    const list = all(view).find((node) => node.attrs["class"] === "attention");
    const links = all(list ?? "").filter((node) => node.tag === "a").map((a) => a.attrs["href"]);
    expect(links).toEqual([`#ticket/${s1.report_id}`, `#ticket/${dead.report_id}`, `#ticket/${flagged.report_id}`]);
    expect(textOf(dashboardView({ items: [ticket()] }, undefined, at))).toContain("Nothing needs attention");
  });

  it("warns about undelivered responder notices only when there are some", () => {
    expect(textOf(dashboardView({ items: [] }, { items: [notice({ delivery_status: "failed" }), notice({ delivery_status: "failed" })] }, at))).toContain("2 responder notices could not be delivered");
    expect(textOf(dashboardView({ items: [] }, { items: [notice()] }, at))).not.toContain("could not be delivered");
    expect(textOf(dashboardView({ items: [] }, undefined, at))).not.toContain("could not be delivered");
  });

  it("keeps the 5-second refresh and the rules-engine note", () => {
    const text = textOf(dashboardView({ items: [] }, undefined, at));
    expect(text).toContain("Refreshes every 5 seconds");
    expect(text).toContain("Levels come from the tenant's rules engine, not the language model.");
  });
});

describe("tickets list", () => {
  it("has a page-only search linked to the table, and says search is page-only", () => {
    const view = ticketsView({ items: [ticket()] }, {}, at);
    const search = all(view).find((node) => node.tag === "input" && node.attrs["type"] === "search");
    const table = all(view).find((node) => node.tag === "table");
    expect(search?.attrs["data-search"]).toBe("ticket-table");
    expect(table?.attrs["id"]).toBe("ticket-table");
    expect(all(view).some((node) => node.attrs["data-search-count"] === "ticket-table")).toBe(true);
    expect(textOf(view)).toContain("Search only looks at the tickets on this page.");
    expect(stat(view, "Tickets on this page")).toBe("1");
  });

  it("offers Clear filters only when a server filter is set", () => {
    expect(actions(ticketsView({ items: [ticket()] }, {}, at))).not.toContain("clear-ticket-filters");
    expect(actions(ticketsView({ items: [ticket()] }, { status: "dead" }, at))).toContain("clear-ticket-filters");
    const empty = ticketsView({ items: [] }, { severity: "S1" }, at);
    expect(textOf(empty)).toContain("No tickets match these filters.");
    expect(actions(empty).filter((a) => a === "clear-ticket-filters")).toHaveLength(2);
  });

  it("says how many tickets are shown", () => {
    expect(textOf(ticketsView({ items: [ticket(), ticket()] }, {}, at))).toContain("Showing 2 tickets.");
    expect(textOf(ticketsView({ items: [ticket()] }, {}, at, true))).toContain("Showing 1 ticket (an older page).");
  });
});

describe("export date range", () => {
  it("reads whole days and keeps them empty when not set", () => {
    expect(exportChoiceFromForm({ kind: "audit", format: "json", from: "2027-01-01", to: "2027-01-31" })).toEqual({ kind: "audit", format: "json", from: "2027-01-01", to: "2027-01-31" });
    expect(exportChoiceFromForm({ kind: "tickets", format: "csv", from: "", to: "" })).toEqual({ kind: "tickets", format: "csv" });
    expect(exportChoiceFromForm({ kind: "tickets", format: "csv", from: "2027-01-05", to: "2027-01-05" })).toEqual({ kind: "tickets", format: "csv", from: "2027-01-05", to: "2027-01-05" });
  });

  it("refuses days that do not exist, other shapes, and From after To", () => {
    for (const range of [{ from: "2027-02-30" }, { to: "2027-13-01" }, { from: "01/02/2027" }, { from: "2027-01-02T00:00:00Z" }, { from: hostile }, { from: "2027-01-10", to: "2027-01-09" }, { from: true }]) {
      expect(exportChoiceFromForm({ kind: "tickets", format: "csv", ...range }), JSON.stringify(range)).toBeUndefined();
    }
  });

  it("sends both ends of the day range in the form the API validator accepts", () => {
    const body = exportRequest({ kind: "tickets", format: "csv", from: "2027-01-01", to: "2027-01-31" });
    expect(body).toEqual({ kind: "tickets", format: "csv", from: "2027-01-01T00:00:00.000Z", to: "2027-01-31T23:59:59.999999Z" });
    expect(exportRequestSchema.parse(body)).toEqual(body);
    expect(exportRequestSchema.parse(exportRequest({ kind: "audit", format: "json", from: "2027-01-05", to: "2027-01-05" }))).toBeDefined();
    expect(exportRequest({ kind: "audit", format: "json" })).toEqual({ kind: "audit", format: "json" });
  });

  it("keeps the chosen dates in the form across the refresh", () => {
    const inputs = all(exportForm({ kind: "tickets", format: "csv", from: "2027-01-01", to: "2027-01-31" })).filter((node) => node.tag === "input");
    expect(inputs.map((i) => [i.attrs["name"], i.attrs["type"], i.attrs["value"]])).toEqual([
      ["from", "date", "2027-01-01"],
      ["to", "date", "2027-01-31"],
    ]);
  });
});

describe("ticket detail", () => {
  const detail = (over: Partial<TicketSummary>) => ({ ticket: ticket(over), reporter_token: "tok_SYNTHREPORTER00000001", matrix_version: "1.0.0", incident: { location: hostile }, attempts: [] });

  it("explains the review flag and a failed delivery", () => {
    expect(textOf(ticketDetailView(detail({ review_flag: true })))).toContain("the language model proposed a more severe level than the rules engine");
    expect(textOf(ticketDetailView(detail({ status: "dead" })))).toContain("could not be delivered to the ticketing system");
    const plain = textOf(ticketDetailView(detail({})));
    expect(plain).not.toContain("language model proposed");
    expect(plain).not.toContain("could not be delivered");
  });

  it("masks the reporter token and offers it only through the copy button", () => {
    const view = ticketDetailView(detail({}));
    expect(textOf(view)).toContain("tok_SYNT…0001");
    expect(textOf(view)).not.toContain("tok_SYNTHREPORTER00000001");
    expect(all(view).find((node) => node.attrs["data-action"] === "copy")?.attrs["data-copy"]).toBe("tok_SYNTHREPORTER00000001");
  });

  it("links back to the list and to the report's audit trail", () => {
    const t = detail({});
    const hrefs = all(ticketDetailView(t)).filter((node) => node.tag === "a").map((a) => a.attrs["href"]);
    expect(hrefs).toEqual(["#tickets", `#audit/${t.ticket.report_id}`]);
  });
});

describe("responder notices", () => {
  it("names reasons and delivery states in words, with a tone", () => {
    const view = noticesView(
      {
        items: [
          notice({ reason_code: "critical_incident", delivery_status: "delivered" }),
          notice({ reason_code: "handoff_failed", severity_level: "S2", delivery_status: "failed" }),
          notice({ reason_code: "ticket_failed", severity_level: "S3", delivery_status: "not_configured" }),
          notice({ reason_code: "critical_incident", delivery_status: "recorded" }),
        ],
      },
      at,
    );
    const badges = all(view)
      .filter((node) => (node.attrs["class"] ?? "").startsWith("badge"))
      .map((node) => [node.attrs["class"], textOf(node).trim()]);
    expect(badges).toEqual([
      ["badge tone-critical", "Critical incident"],
      ["badge tone-ok", "Delivered"],
      ["badge tone-bad", "Handoff to responder failed"],
      ["badge tone-bad", "Delivery failed"],
      ["badge tone-bad", "Ticket delivery failed"],
      ["badge tone-neutral", "Dashboard only"],
      ["badge tone-critical", "Critical incident"],
      ["badge tone-info", "Recorded"],
    ]);
    expect(stat(view, "Critical incidents")).toBe("2");
    expect(stat(view, "Handoff or ticket failures")).toBe("2");
    expect(stat(view, "Not delivered")).toBe("1");
  });

  it("marks critical and undelivered rows, and warns about undelivered notices", () => {
    const view = noticesView({ items: [notice({ delivery_status: "failed" }), notice({ severity_level: "S3", reason_code: "ticket_failed" })] }, at);
    const rows = all(view).filter((node) => node.tag === "tr" && node.attrs["class"] !== undefined);
    expect(rows.map((r) => r.attrs["class"])).toEqual(["critical failed", ""]);
    expect(textOf(view)).toContain("1 notice on this page could not be delivered to the notification webhook.");
    expect(textOf(noticesView({ items: [notice()] }, at))).not.toContain("could not be delivered");
  });

  it("explains every delivery state and keeps unknown codes readable and neutral", () => {
    const view = noticesView({ items: [notice({ reason_code: hostile, delivery_status: "new_state" })] }, at);
    expect(textOf(view)).toContain("Dashboard only");
    expect(textOf(view)).toContain("Stored; sending to the notification webhook has not finished.");
    const classes = all(view).map((node) => node.attrs["class"] ?? "");
    expect(classes.filter((c) => c.startsWith("badge"))).toEqual(["badge tone-neutral", "badge tone-neutral"]);
    expect(textOf(view)).toContain("New state");
    expect(classes.join(" ")).not.toContain("script");
  });

  it("shows an empty state", () => {
    expect(textOf(noticesView({ items: [] }, at))).toContain("No notices.");
  });
});
