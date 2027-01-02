// T-052 enterprise redesign, phase 5: tenant settings. The browser-side checks agree with the server's schema,
// unsaved changes are named, sensitive changes (on-call numbers, cross-region) need a confirmation dialog, and the
// form keeps what the admin typed when it shows errors.
import { describe, expect, it } from "vitest";
import { configUpdateSchema } from "../../src/admin/views.js";
import {
  sensitiveChanges,
  settingsChanges,
  settingsConfirmation,
  settingsErrors,
  settingsFromForm,
  settingsLiveText,
  settingsSections,
  settingsView,
  textOf,
  type ConfigView,
  type VNode,
} from "../../src/admin/web/render.js";

const hostile = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
const config: ConfigView = {
  editable: {
    consent_text: "This call is recorded to create a safety report. Say yes to continue.",
    on_call_numbers: ["+12025550101", "+12025550102"],
    retention: { reports_days: 2555, transcripts_days: 90 },
    relay: { interrupt_sensitivity: "medium", turn_min_silence_ms: 600, ignore_backchannel: true },
    blocked_caller_hashes: ["a".repeat(64)],
    cross_region_opt_in: false,
  },
  read_only: { tenant_ref: "tok_TENANTA0000000000001", region: "US", llm_provider: "openai", llm_model: "demo-model", ticketing_kind: "webhook", severity_matrix_version: "1.0.0" },
};
/** The form as the browser reads it when nothing was changed. */
const form = (over: Record<string, string | boolean> = {}): Record<string, string | boolean> => ({
  consent_text: config.editable.consent_text,
  on_call_numbers: config.editable.on_call_numbers.join("\n"),
  reports_days: "2555",
  transcripts_days: "90",
  interrupt_sensitivity: "medium",
  turn_min_silence_ms: "600",
  ignore_backchannel: true,
  cross_region_opt_in: false,
  ...over,
});

function all(node: VNode | string, out: VNode[] = []): VNode[] {
  if (typeof node === "string") return out;
  out.push(node);
  for (const child of node.children) all(child, out);
  return out;
}
const byId = (node: VNode, id: string) => all(node).find((n) => n.attrs["id"] === id);

describe("validation", () => {
  const cases: Record<string, string | boolean>[] = [
    {},
    { consent_text: "" },
    { consent_text: "   " },
    { consent_text: "x".repeat(600) },
    { consent_text: "x".repeat(601) },
    { on_call_numbers: "" },
    { on_call_numbers: "+12025550101\n\n  +12025550103  \n" },
    { on_call_numbers: "+442071234567" },
    { on_call_numbers: "2025550101" },
    { on_call_numbers: "+11025550101" },
    { on_call_numbers: Array.from({ length: 10 }, (_, i) => `+1202555${String(1000 + i)}`).join("\n") },
    { on_call_numbers: Array.from({ length: 11 }, (_, i) => `+1202555${String(1000 + i)}`).join("\n") },
    { reports_days: "0" },
    { reports_days: "1" },
    { reports_days: "3650" },
    { reports_days: "3651" },
    { reports_days: "12.5" },
    { reports_days: "" },
    { transcripts_days: "0" },
    { transcripts_days: "-1" },
    { turn_min_silence_ms: "99" },
    { turn_min_silence_ms: "100" },
    { turn_min_silence_ms: "2000" },
    { turn_min_silence_ms: "2001" },
    { interrupt_sensitivity: "extreme" },
    { interrupt_sensitivity: "low" },
  ];

  it("accepts exactly what the server's update schema accepts", () => {
    for (const over of cases) {
      const values = form(over);
      const browserOk = Object.keys(settingsErrors(values)).length === 0;
      const serverOk = configUpdateSchema.safeParse(settingsFromForm(values)).success;
      expect(browserOk, JSON.stringify(over)).toBe(serverOk);
    }
  });

  it("names the field and the rule", () => {
    expect(settingsErrors(form({ consent_text: "" }))).toEqual({ consent_text: "Enter the consent prompt." });
    expect(settingsErrors(form({ on_call_numbers: "+12025550101\n+442071234567" }))).toEqual({ on_call_numbers: "Not a +1 North American number in E.164 form: +442071234567" });
    expect(settingsErrors(form({ reports_days: "0", turn_min_silence_ms: "50" }))).toEqual({
      reports_days: "Enter a whole number of days from 1 to 3650.",
      turn_min_silence_ms: "Enter a whole number of milliseconds from 100 to 2000.",
    });
  });
});

describe("unsaved changes", () => {
  it("are named in form order, and blank lines or spaces in the numbers are not changes", () => {
    expect(settingsChanges(config.editable, form())).toEqual([]);
    expect(settingsChanges(config.editable, form({ on_call_numbers: " +12025550101 \n\n+12025550102\n" }))).toEqual([]);
    expect(settingsChanges(config.editable, form({ cross_region_opt_in: true, consent_text: "New text.", reports_days: "400" }))).toEqual(["Consent prompt", "Report retention", "Cross-region data flows"]);
  });

  it("drive the live texts", () => {
    expect(settingsLiveText(config.editable, form())).toEqual({ consentCount: `${String(config.editable.consent_text.length)} of 600 characters`, numbersCount: "2 numbers of 10", changes: "No unsaved changes.", dirty: false });
    const live = settingsLiveText(config.editable, form({ ignore_backchannel: false, on_call_numbers: "+12025550101" }));
    expect(live).toMatchObject({ numbersCount: "1 number of 10", changes: "Unsaved changes: On-call numbers, Short acknowledgements.", dirty: true });
  });
});

describe("sensitive changes", () => {
  it("are only the on-call numbers and the cross-region opt-in", () => {
    expect(sensitiveChanges(config.editable, form({ consent_text: "Other.", reports_days: "30", interrupt_sensitivity: "low" }))).toEqual([]);
    expect(sensitiveChanges(config.editable, form({ cross_region_opt_in: true }))).toEqual([{ label: "Cross-region data flows", before: "Kept in the tenant region", after: "Allowed outside the tenant region" }]);
  });

  it("say which numbers are added or removed, or that only the order changed", () => {
    expect(sensitiveChanges(config.editable, form({ on_call_numbers: "+12025550101\n+12025550103" }))).toEqual([
      { label: "On-call numbers", before: "2 numbers", after: "2 numbers; adds +12025550103; removes +12025550102" },
    ]);
    expect(sensitiveChanges(config.editable, form({ on_call_numbers: "+12025550102\n+12025550101" }))[0]?.after).toBe("2 numbers; changes the calling order");
  });

  it("are confirmed in a labelled dialog with Cancel and Save changes", () => {
    const dialog = settingsConfirmation(sensitiveChanges(config.editable, form({ cross_region_opt_in: true })));
    expect(all(dialog).find((n) => n.attrs["role"] === "dialog")?.attrs).toMatchObject({ "aria-modal": "true", "aria-labelledby": "confirm-settings-title" });
    expect(textOf(dialog)).toContain("Before: Kept in the tenant region");
    expect(textOf(dialog)).toContain("After: Allowed outside the tenant region");
    expect(textOf(dialog)).toContain("The change is recorded in the audit trail.");
    expect(all(dialog).flatMap((n) => (n.attrs["data-action"] === undefined ? [] : [n.attrs["data-action"]]))).toEqual(["close-modal", "close-modal", "confirm-save-settings"]);
  });
});

describe("settings page", () => {
  it("has a section for every navigation entry", () => {
    const view = settingsView(config);
    for (const [id, label] of settingsSections) {
      expect(byId(view, id), id).toBeDefined();
      expect(all(view).some((n) => n.attrs["data-section"] === id && textOf(n).includes(label))).toBe(true);
    }
  });

  it("shows the stored values, the counts and no unsaved changes", () => {
    const view = settingsView(config);
    expect(byId(view, "consent_text")?.children).toEqual([config.editable.consent_text]);
    expect(textOf(view)).toContain("2 numbers of 10");
    expect(textOf(view)).toContain("No unsaved changes.");
    expect(textOf(view)).toContain("Caller blocklist: 1 entry (kept as hashes).");
    expect(textOf(view)).toContain("tok_TENA…0001");
    expect(textOf(view)).not.toContain("tok_TENANTA0000000000001");
  });

  it("keeps what the admin typed, marks invalid fields and says nothing was saved", () => {
    const draft = form({ consent_text: hostile, reports_days: "0" });
    const view = settingsView(config, undefined, { draft, errors: settingsErrors(draft) });
    expect(byId(view, "consent_text")?.children).toEqual([hostile]);
    expect(byId(view, "reports_days")?.attrs).toMatchObject({ value: "0", "aria-invalid": "true", "aria-describedby": "reports_days-hint reports_days-error" });
    expect(textOf(byId(view, "reports_days-error") ?? "")).toBe("Enter a whole number of days from 1 to 3650.");
    expect(byId(view, "consent_text")?.attrs["aria-invalid"]).toBeUndefined();
    expect(textOf(view)).toContain("Fix 1 field before saving. Nothing was saved.");
    expect(textOf(view)).toContain("Unsaved changes: Consent prompt, Report retention.");
    expect(all(view).map((n) => n.tag)).not.toContain("script");
  });

  it("turns off the browser's own validation so the field messages above are shown instead", () => {
    expect(all(settingsView(config)).find((n) => n.tag === "form")?.attrs).toHaveProperty("novalidate", "");
  });

  it("shows a busy Save button while saving", () => {
    const submit = all(settingsView(config, undefined, { draft: form(), saving: true })).find((n) => n.tag === "button" && n.attrs["type"] === "submit");
    expect(submit?.attrs).toMatchObject({ disabled: "", "aria-busy": "true" });
    expect(textOf(submit ?? "")).toContain("Saving…");
  });

  it("marks the on-call numbers and the cross-region opt-in as sensitive", () => {
    const text = textOf(settingsView(config));
    expect(text).toContain("Sensitive: asks for confirmation");
    expect(text).toContain("Sensitive: asks for confirmation before it is saved.");
  });
});
