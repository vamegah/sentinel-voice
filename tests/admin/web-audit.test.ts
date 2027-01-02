// T-052 enterprise redesign, phase 4: audit trail. Every contract event type has a group and an indicator, hashes
// are readable, identifiers are masked (full value only through a copy button), details expand accessibly, the
// group filter says it covers this page only, and the verification panel never claims more than the chain proves.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auditCategories, auditCategory, auditView, groupedHash, shortHash, textOf, type AuditRecordData, type VNode } from "../../src/admin/web/render.js";

const at = "2027-01-02T10:00:00.000Z";
const hash = (n: number) => n.toString(16).padStart(8, "0").repeat(8);
const officer = "tok_USERCOMPLY0000000001";
const record = (seq: number, over: Partial<AuditRecordData> = {}): AuditRecordData => ({
  seq,
  event_type: "call_start",
  actor: "system",
  created_at: at,
  hash: hash(seq),
  prev_hash: hash(seq - 1),
  correlation_id: "44444444-4444-4444-8444-444444444444",
  call_id: "55555555-5555-4555-8555-555555555555",
  event_key: "start",
  payload: {},
  ...over,
});

function all(node: VNode | string, out: VNode[] = []): VNode[] {
  if (typeof node === "string") return out;
  out.push(node);
  for (const child of node.children) all(child, out);
  return out;
}
const byAction = (node: VNode, action: string) => all(node).filter((n) => n.attrs["data-action"] === action);
const bodyRows = (node: VNode) => all(all(node).find((n) => n.tag === "tbody") ?? "").filter((n) => n.tag === "tr");

describe("event types", () => {
  it("gives every event type in the contract a group", () => {
    const schema = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "contracts", "schemas", "audit-event.schema.json"), "utf8")) as { properties: { event_type: { enum: string[] } } };
    for (const type of schema.properties.event_type.enum) expect(auditCategories, type).toContain(auditCategory(type));
  });

  it("shows each event as a labelled badge with an icon; unknown types stay readable and neutral", () => {
    const view = auditView({ items: [record(1, { event_type: "escalation_decided" }), record(2, { event_type: "brand_new_event" })] }, undefined, at);
    const badges = all(view).filter((n) => (n.attrs["class"] ?? "").startsWith("badge"));
    expect(badges.map((b) => [b.attrs["class"], textOf(b).trim()])).toEqual([
      ["badge tone-critical", "Escalation decided"],
      ["badge tone-neutral", "Brand new event"],
    ]);
    expect(all(badges[0] ?? "").some((n) => n.attrs["class"] === "icon icon-siren icon-sm")).toBe(true);
  });
});

describe("hashes", () => {
  it("are shortened for the table and grouped in eights for reading back", () => {
    const value = "0bfc63e8" + "a".repeat(52) + "ebce";
    expect(shortHash(value)).toBe("0bfc63e8…ebce");
    expect(groupedHash(value).split(" ")).toHaveLength(8);
    expect(groupedHash(value).replaceAll(" ", "")).toBe(value);
    expect(shortHash("abc")).toBe("abc");
  });

  it("appear in full only in the open details, with copy buttons for the hash and the previous hash", () => {
    const closed = auditView({ items: [record(7)] }, undefined, at);
    expect(textOf(closed)).toContain(shortHash(hash(7)));
    expect(textOf(closed)).not.toContain(groupedHash(hash(7)));
    const open = auditView({ items: [record(7)] }, undefined, at, undefined, false, { expanded: new Set([7]) });
    expect(textOf(open)).toContain(groupedHash(hash(7)));
    expect(textOf(open)).toContain(groupedHash(hash(6)));
    expect(byAction(open, "copy").map((b) => b.attrs["data-copy"])).toEqual(expect.arrayContaining([hash(7), hash(6)]));
  });
});

describe("identifiers", () => {
  it("are masked in rows and details; the full token is only in a copy button", () => {
    const items = [record(3, { event_type: "config_change", actor: officer, payload: { change: "user_roles", user_ref: "tok_USERNEW000000000001" } })];
    for (const expanded of [new Set<number>(), new Set([3])]) {
      const view = auditView({ items }, undefined, at, undefined, false, { expanded });
      const text = textOf(view);
      expect(text).toContain("tok_USER…0001");
      expect(text).not.toContain(officer);
      expect(text).not.toContain("tok_USERNEW000000000001");
    }
    const open = auditView({ items }, undefined, at, undefined, false, { expanded: new Set([3]) });
    expect(byAction(open, "copy").map((b) => b.attrs["data-copy"])).toEqual(expect.arrayContaining([officer, "tok_USERNEW000000000001"]));
    expect(byAction(auditView({ items }, undefined, at), "copy")).toEqual([]);
  });

  it("keeps a non-token actor as plain text", () => {
    expect(textOf(auditView({ items: [record(1, { actor: "system" })] }, undefined, at))).toContain("system");
  });
});

describe("details", () => {
  it("summarise up to three payload values in the row and show all when open", () => {
    const payload = { calls_deleted: 0, notices_deleted: 1, reports_deleted: 2, tickets_deleted: 3, transcripts_deleted: 4 };
    const closed = auditView({ items: [record(5, { event_type: "retention_run", payload })] }, undefined, at);
    expect(textOf(closed)).toContain("+2 more");
    expect(textOf(closed)).not.toContain("transcripts deleted");
    const open = auditView({ items: [record(5, { event_type: "retention_run", payload })] }, undefined, at, undefined, false, { expanded: new Set([5]) });
    expect(textOf(open)).toContain("transcripts deleted");
    expect(textOf(open)).toContain("Correlation ID");
    expect(textOf(open)).toContain("(key start)");
  });

  it("open and close with a button that says which record and whether it is open", () => {
    const closed = auditView({ items: [record(9)] }, undefined, at);
    expect(byAction(closed, "toggle-audit")[0]?.attrs).toMatchObject({ "data-seq": "9", "aria-expanded": "false", "aria-label": "Show details of record 9" });
    // aria-controls only while the details exist, so it never points at a missing element.
    expect(byAction(closed, "toggle-audit")[0]?.attrs).not.toHaveProperty("aria-controls");
    expect(bodyRows(closed)).toHaveLength(1);
    const open = auditView({ items: [record(9)] }, undefined, at, undefined, false, { expanded: new Set([9]) });
    expect(byAction(open, "toggle-audit")[0]?.attrs).toMatchObject({ "aria-expanded": "true", "aria-label": "Hide details of record 9", "aria-controls": "audit-details-9" });
    const rows = bodyRows(open);
    expect(rows.map((r) => r.attrs["class"])).toEqual(["open", "details-row"]);
    expect(all(rows[1] ?? "").find((n) => n.tag === "td")?.attrs["colspan"]).toBe("7");
    expect(all(rows[1] ?? "").some((n) => n.attrs["id"] === "audit-details-9")).toBe(true);
  });
});

describe("filtering and counts", () => {
  const items = [record(41, { event_type: "call_start" }), record(42, { event_type: "auth_ok" }), record(43, { event_type: "export", actor: officer }), record(44, { event_type: "call_ended" })];

  it("counts the records on this page and their range", () => {
    expect(textOf(auditView({ items }, undefined, at))).toContain("4 records on this page (#41 to #44). The group and search only look at this page.");
  });

  it("shows one group when chosen, says how many, and ignores unknown groups", () => {
    const calls = auditView({ items }, undefined, at, undefined, false, { category: "calls" });
    expect(bodyRows(calls).map((r) => textOf(r).trim().split(" ")[0])).toEqual(["41", "44"]);
    expect(textOf(calls)).toContain("4 records on this page (#41 to #44), 2 in Calls.");
    expect(all(calls).find((n) => n.tag === "option" && n.attrs["selected"] !== undefined)?.attrs["value"]).toBe("calls");
    expect(bodyRows(auditView({ items }, undefined, at, undefined, false, { category: "<script>" }))).toHaveLength(4);
    const none = auditView({ items: [record(1)] }, undefined, at, undefined, false, { category: "tickets" });
    expect(textOf(none)).toContain("No records in this group on this page.");
  });

  it("has a page-only search linked to the table", () => {
    const view = auditView({ items }, undefined, at);
    expect(all(view).find((n) => n.tag === "input" && n.attrs["type"] === "search")?.attrs["data-search"]).toBe("audit-table");
    expect(all(view).find((n) => n.tag === "table")?.attrs["id"]).toBe("audit-table");
    // Every column, including the one holding the expand buttons, has a header for screen readers.
    expect(all(view).filter((n) => n.tag === "th").map((th) => textOf(th))).toEqual(["#", "Time", "Event", "Actor", "Details", "Hash", "More"]);
  });
});

describe("verification panel", () => {
  it("before a check: says what verifying does and offers the button", () => {
    const view = auditView({ items: [] }, undefined, at);
    expect(textOf(view)).toContain("Not checked in this session.");
    expect(byAction(view, "verify")[0]?.attrs).not.toHaveProperty("disabled");
    expect(textOf(byAction(view, "verify")[0] ?? "")).toContain("Verify the hash chain");
  });

  it("while checking: the button is busy and disabled", () => {
    const button = byAction(auditView({ items: [] }, undefined, at, undefined, false, { verifying: true }), "verify")[0];
    expect(button?.attrs).toMatchObject({ disabled: "", "aria-busy": "true" });
    expect(textOf(button ?? "")).toContain("Verifying…");
  });

  it("after a check: the result, when it ran, and Verify again", () => {
    const valid = auditView({ items: [] }, { valid: true, records: 48, sealed_segments: 2, lock_verified_segments: 0 }, at, undefined, false, { verifiedAt: "2027-01-02T10:01:00.000Z" });
    expect(textOf(valid)).toContain("Chain valid: 48 records. Sealed segments: 2, lock-verified: 0.");
    expect(textOf(valid)).toContain("Checked 2027-01-02 10:01:00 UTC.");
    expect(textOf(byAction(valid, "verify")[0] ?? "")).toContain("Verify again");
    const broken = auditView({ items: [] }, { valid: false, broken_at_seq: 44, sealed_segments: 2, lock_verified_segments: 0 }, at);
    expect(textOf(broken)).toContain("Chain broken at record 44.");
    expect(all(broken).some((n) => n.attrs["role"] === "alert")).toBe(true);
  });

  it("says tamper-evident, not immutable, and limits 'immutable' to lock-verified segments", () => {
    const text = textOf(auditView({ items: [] }, { valid: true, records: 1, sealed_segments: 0, lock_verified_segments: 0 }, at));
    expect(text).toContain("Tamper-evident hash chain, not immutable storage.");
    expect(text).toContain("Only lock-verified segments, whose storage lock was read back and matched, count as immutable copies.");
    const uses = text.match(/immutable/g) ?? [];
    expect(uses).toHaveLength(2);
  });

  // Threat-model F-06: a valid result says how much of the chain the seals cover; a seal break is explained.
  it("says how much of a valid chain the sealed segments cover", () => {
    const panel = (v: Parameters<typeof auditView>[1]) => textOf(auditView({ items: [] }, v, at));
    expect(panel({ valid: true, records: 5, unsealed_records: 5, sealed_segments: 0, lock_verified_segments: 0 })).toContain("No sealed segments yet, so removing the newest records would not be detected.");
    expect(panel({ valid: true, records: 5, unsealed_records: 0, sealed_segments: 1, lock_verified_segments: 0 })).toContain("Every record is in a sealed segment, so removing records would be detected.");
    expect(panel({ valid: true, records: 5, unsealed_records: 1, sealed_segments: 1, lock_verified_segments: 0 })).toContain("The newest 1 record is not in a sealed segment yet; removing it would not be detected.");
    expect(panel({ valid: true, records: 9, unsealed_records: 4, sealed_segments: 1, lock_verified_segments: 1 })).toContain("The newest 4 records are not in a sealed segment yet; removing them would not be detected.");
    expect(panel({ valid: true, records: 9, sealed_segments: 1, lock_verified_segments: 0 })).toContain("Coverage by sealed segments was not reported.");
  });

  it("explains why a chain is broken, including removed sealed records", () => {
    const panel = (reason: string | undefined) => textOf(auditView({ items: [] }, { valid: false, broken_at_seq: 4, ...(reason === undefined ? {} : { reason }), sealed_segments: 1, lock_verified_segments: 0 }, at));
    expect(panel("sealed_record_missing")).toContain("Records that a sealed segment covers are gone: the newest records, or the whole chain, were removed.");
    expect(panel("sealed_hash_mismatch")).toContain("A sealed record no longer has the hash it had when it was sealed.");
    expect(panel("hash_mismatch")).toContain("A record was changed after it was written.");
    const unknown = panel("something_new");
    expect(unknown).toContain("Chain broken at record 4.");
    expect(unknown).not.toContain("something_new");
    expect(panel(undefined)).toContain("Chain broken at record 4.");
  });
});
