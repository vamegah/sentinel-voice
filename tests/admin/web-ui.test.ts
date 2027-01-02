// T-052 enterprise redesign: design-system components (src/admin/web/ui.ts). Icons are empty spans drawn by CSS,
// every icon name has a vendored file and a CSS rule, tokens are masked, dialogs carry their ARIA wiring, and status
// and severity always carry text.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  badge,
  button,
  dataTable,
  cell,
  errorState,
  field,
  icon,
  iconNames,
  maskToken,
  modal,
  searchBox,
  severity,
  status,
  statusLabel,
  toast,
  tokenView,
  type IconName,
} from "../../src/admin/web/ui.js";
import { h, textOf, type VNode } from "../../src/admin/web/vnode.js";

const staticDir = join(import.meta.dirname, "..", "..", "src", "admin", "web", "static");

function all(node: VNode | string, out: VNode[] = []): VNode[] {
  if (typeof node === "string") return out;
  out.push(node);
  for (const child of node.children) all(child, out);
  return out;
}

describe("icons", () => {
  it("are empty, decorative spans unless labelled", () => {
    const plain = icon("ticket");
    expect(plain).toEqual({ tag: "span", attrs: { class: "icon icon-ticket", "aria-hidden": "true" }, children: [] });
    const labelled = icon("siren", { label: "Critical", size: "sm" });
    expect(labelled.attrs).toEqual({ class: "icon icon-siren icon-sm", role: "img", "aria-label": "Critical" });
  });

  it("rejects names that are not vendored", () => {
    expect(() => icon("skull" as IconName)).toThrow(RangeError);
  });

  it("has a vendored file and a CSS mask rule for every name, and the ISC licence", () => {
    const css = readFileSync(join(staticDir, "styles.css"), "utf8");
    for (const name of iconNames) {
      expect(existsSync(join(staticDir, "icons", `${name}.svg`)), name).toBe(true);
      expect(css, name).toContain(`.icon-${name} { --icon: url(/admin/assets/icons/${name}.svg); }`);
    }
    expect(readFileSync(join(staticDir, "icons", "LICENSE"), "utf8")).toContain("ISC");
  });

  it("files are plain drawings: no script, event handlers, links or external references", () => {
    for (const name of iconNames) {
      const svg = readFileSync(join(staticDir, "icons", `${name}.svg`), "utf8");
      expect(svg, name).not.toMatch(/<script|\son[a-z]+=|href=|<foreignObject|url\(/i);
    }
  });
});

describe("buttons", () => {
  it("default to a primary type=button with a visible label", () => {
    const node = button("Save");
    expect(node.attrs).toEqual({ type: "button", class: "btn btn-primary" });
    expect(textOf(node)).toBe("Save");
  });

  it("carry variant, size, icon and action", () => {
    const node = button("Delete", { variant: "danger", size: "sm", icon: "trash-2", action: "delete", type: "submit" });
    expect(node.attrs).toEqual({ type: "submit", class: "btn btn-danger btn-sm", "data-action": "delete" });
    expect(node.children[0]).toEqual(icon("trash-2"));
  });

  it("icon-only buttons are named for screen readers and show no text", () => {
    const node = button("Close", { variant: "ghost", icon: "x", iconOnly: true });
    expect(node.attrs["aria-label"]).toBe("Close");
    expect(node.attrs["class"]).toBe("btn btn-ghost btn-icon");
    expect(textOf(node).trim()).toBe("");
  });

  it("busy buttons are disabled, announced as busy and show a spinner", () => {
    const node = button("Saving…", { busy: true, icon: "save", class: "btn-block" });
    expect(node.attrs).toEqual({ type: "button", class: "btn btn-primary is-busy btn-block", disabled: "", "aria-busy": "true" });
    expect(node.children[0]).toEqual(icon("loader-circle"));
  });

  it("cannot smuggle attributes outside the allowlist", () => {
    expect(() => button("x", { attrs: { onclick: "alert(1)" } })).toThrow(RangeError);
    expect(() => button("x", { attrs: { style: "color:red" } })).toThrow(RangeError);
  });
});

describe("status and severity", () => {
  it("severity shows the level as text and names S1 critical for screen readers", () => {
    expect(severity("S1")).toEqual({ tag: "span", attrs: { class: "sev sev-s1", "aria-label": "S1, critical" }, children: ["S1"] });
    expect(severity("S3")).toEqual({ tag: "span", attrs: { class: "sev sev-s3" }, children: ["S3"] });
    expect(severity(undefined)).toEqual({ tag: "span", attrs: { class: "sev sev-none" }, children: ["-"] });
    expect(severity("S9").attrs["class"]).toBe("sev sev-none");
    expect(severity("s1 x").attrs["class"]).toBe("sev sev-none");
  });

  it("status badges carry a word and a tone, and unknown codes stay readable", () => {
    expect(textOf(status("acked")).trim()).toBe("Delivered");
    expect(status("acked").attrs["class"]).toBe("badge tone-ok");
    expect(status("dead").attrs["class"]).toBe("badge tone-bad");
    expect(textOf(status("retry_scheduled")).trim()).toBe("Retry scheduled");
    expect(statusLabel("some_new_state")).toBe("Some new state");
    expect(status("some_new_state").attrs["class"]).toBe("badge tone-neutral");
  });

  it("badges default to neutral", () => {
    expect(badge("Draft").attrs["class"]).toBe("badge tone-neutral");
  });
});

describe("tokens", () => {
  it("masks tok_ identifiers to the first and last four characters", () => {
    expect(maskToken("tok_81e6a2b3c4d5e6f7a8b9f357")).toBe("tok_81e6…f357");
    expect(maskToken("tok_DEMOTENANT0000000001")).toBe("tok_DEMO…0001");
  });

  it("leaves short values alone and shortens other long values", () => {
    expect(maskToken("tok_abcd1234")).toBe("tok_abcd1234");
    expect(maskToken("short")).toBe("short");
    expect(maskToken("abcdefghijklmnop")).toBe("abcdef…mnop");
  });

  it("shows only the masked value; the full token is only in the copy button's data", () => {
    const token = "tok_81e6a2b3c4d5e6f7a8b9f357";
    expect(textOf(tokenView(token))).toBe("tok_81e6…f357");
    const copyable = tokenView(token, true);
    expect(textOf(copyable)).not.toContain(token);
    const copy = all(copyable).find((node) => node.tag === "button");
    expect(copy?.attrs).toMatchObject({ "data-action": "copy", "data-copy": token, "aria-label": "Copy full token tok_81e6…f357" });
  });
});

describe("modal dialogs", () => {
  it("are labelled dialogs with a close button", () => {
    const node = modal({ id: "confirm-save", title: "Save changes?", icon: "triangle-alert", tone: "danger", body: [h("p", {}, "Body")], actions: [button("Save")] });
    expect(node.attrs).toEqual({ class: "modal-backdrop", "data-modal": "confirm-save" });
    const dialog = all(node).find((n) => n.attrs["role"] === "dialog");
    expect(dialog?.attrs).toEqual({ class: "modal modal-danger", role: "dialog", "aria-modal": "true", "aria-labelledby": "confirm-save-title", id: "confirm-save" });
    const title = all(node).find((n) => n.attrs["id"] === "confirm-save-title");
    expect(title?.tag).toBe("h2");
    expect(textOf(title ?? "")).toBe("Save changes?");
    expect(all(node).some((n) => n.attrs["data-action"] === "close-modal" && n.attrs["aria-label"] === "Close")).toBe(true);
  });
});

describe("forms, tables and states", () => {
  it("fields link their label and error slot", () => {
    const node = field({ id: "tenant", label: "Organization code", hint: "Starts with tok_", control: h("input", { id: "tenant", name: "tenant" }) });
    const nodes = all(node);
    expect(nodes.find((n) => n.tag === "label")?.attrs["for"]).toBe("tenant");
    expect(nodes.find((n) => n.attrs["id"] === "tenant-error")?.attrs).toMatchObject({ role: "alert", "data-error-for": "tenant" });
  });

  it("search boxes have a label and name the table they filter", () => {
    const nodes = all(searchBox({ id: "q", label: "Search tickets", placeholder: "Search", target: "ticket-table" }));
    expect(nodes.find((n) => n.tag === "label")?.attrs).toEqual({ for: "q", class: "sr-only" });
    expect(nodes.find((n) => n.tag === "input")?.attrs["data-search"]).toBe("ticket-table");
  });

  it("tables have column headers and cells that name their column", () => {
    const node = dataTable({ caption: "Tickets", columns: ["Ticket", "Severity"], id: "t", rows: [h("tr", {}, cell("Ticket", "SV-1"), cell("Severity", severity("S2")))] });
    const nodes = all(node);
    expect(nodes.filter((n) => n.tag === "th").map((n) => n.attrs["scope"])).toEqual(["col", "col"]);
    expect(nodes.find((n) => n.tag === "table")?.attrs).toMatchObject({ "aria-label": "Tickets", id: "t" });
    expect(nodes.filter((n) => n.tag === "td").map((n) => n.attrs["data-label"])).toEqual(["Ticket", "Severity"]);
  });

  it("error states are alerts with a retry, and show only the text they are given", () => {
    const node = errorState("The server could not be reached.");
    expect(node.attrs["role"]).toBe("alert");
    expect(textOf(node)).toContain("The server could not be reached.");
    expect(all(node).some((n) => n.attrs["data-action"] === "retry")).toBe(true);
    expect(all(errorState("x", false)).some((n) => n.attrs["data-action"] === "retry")).toBe(false);
  });

  it("toasts carry their text and kind", () => {
    const node = toast("ok", "Copied to the clipboard.");
    expect(node.attrs["class"]).toBe("toast toast-ok");
    expect(textOf(node)).toContain("Copied to the clipboard.");
  });
});
