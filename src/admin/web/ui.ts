// SentinelVoice dashboard design system (T-052 enterprise redesign, owner approved 2026-12-31). Pure components built
// with h() from vnode.ts, so the tag and attribute allowlist applies to all of them. Icons are vendored Lucide files
// (static/icons, ISC) drawn by CSS as masks on an empty <span>; no SVG ever enters the tree. Status and severity
// components always carry their text, so meaning never depends on colour alone.
import { h, type VNode } from "./vnode.js";

export const iconNames = [
  "layout-dashboard", "ticket", "bell", "scroll-text", "settings", "users", "log-out", "panel-left-close", "panel-left-open", "menu", "shield-check", "search",
  "download", "triangle-alert", "circle-check", "circle-x", "info", "copy", "x", "trash-2", "user", "building-2", "clock", "phone", "refresh-cw", "inbox",
  "headset", "lock", "mic", "file-text", "chevron-down", "chevron-right", "chevron-left", "external-link", "save", "globe", "timer", "siren", "loader-circle",
  "user-round", "arrow-left", "arrow-right", "hash", "link-2", "calendar", "audio-lines", "shield-user", "sliders-horizontal", "database", "key-round",
  "circle-alert", "list-checks", "eye", "filter", "mail", "bell-off", "check",
] as const;
export type IconName = (typeof iconNames)[number];
const known = new Set<string>(iconNames);

type Child = VNode | string | false | undefined;

/** An icon. Decorative unless a label is given, in which case it is announced as an image with that label. */
export function icon(name: IconName, options: { label?: string; size?: "sm" | "md" | "lg" | "xl" } = {}): VNode {
  if (!known.has(name)) throw new RangeError(`unknown icon: ${name}`);
  const cls = `icon icon-${name}${options.size === undefined ? "" : ` icon-${options.size}`}`;
  return options.label === undefined ? h("span", { class: cls, "aria-hidden": "true" }) : h("span", { class: cls, role: "img", "aria-label": options.label });
}

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export interface ButtonOptions {
  readonly variant?: ButtonVariant;
  /** Work in progress: disabled, marked busy for screen readers, and the icon becomes a spinner. */
  readonly busy?: boolean;
  /** Extra classes for layout (for example "btn-block"). */
  readonly class?: string;
  readonly icon?: IconName;
  readonly type?: "button" | "submit";
  readonly action?: string;
  readonly size?: "sm" | "md";
  readonly attrs?: Readonly<Record<string, string>>;
  /** Icon-only button: the label is for screen readers. */
  readonly iconOnly?: boolean;
}
export function button(label: string, options: ButtonOptions = {}): VNode {
  const variant = options.variant ?? "primary";
  const busy = options.busy === true;
  const classes = ["btn", `btn-${variant}`, options.size === "sm" ? "btn-sm" : "", options.iconOnly === true ? "btn-icon" : "", busy ? "is-busy" : "", options.class ?? ""].filter((c) => c !== "").join(" ");
  const iconName = busy ? "loader-circle" : options.icon;
  return h(
    "button",
    {
      type: options.type ?? "button",
      class: classes,
      ...(options.action === undefined ? {} : { "data-action": options.action }),
      ...(options.iconOnly === true ? { "aria-label": label } : {}),
      ...(busy ? { disabled: "", "aria-busy": "true" } : {}),
      ...(options.attrs ?? {}),
    },
    iconName === undefined ? undefined : icon(iconName),
    options.iconOnly === true ? undefined : h("span", {}, label),
  );
}

export type Tone = "neutral" | "info" | "ok" | "warn" | "bad" | "critical";
export function badge(text: string, tone: Tone = "neutral", iconName?: IconName): VNode {
  return h("span", { class: `badge tone-${tone}` }, iconName === undefined ? undefined : icon(iconName, { size: "sm" }), text);
}

/** Severity from the tenant's matrix: the level code, with "Critical" marked for S1 (the level that escalates). */
export function severity(level: string | undefined): VNode {
  const valid = level !== undefined && /^S[1-4]$/.test(level);
  return h("span", { class: `sev ${valid ? `sev-${level.toLowerCase()}` : "sev-none"}`, ...(level === "S1" ? { "aria-label": "S1, critical" } : {}) }, level ?? "-");
}

const statusInfo: Readonly<Record<string, { label: string; tone: Tone; icon: IconName }>> = {
  pending: { label: "Pending", tone: "neutral", icon: "clock" },
  acked: { label: "Delivered", tone: "ok", icon: "circle-check" },
  retrying: { label: "Retrying", tone: "warn", icon: "refresh-cw" },
  dead: { label: "Failed", tone: "bad", icon: "circle-x" },
  timeout: { label: "Timeout", tone: "warn", icon: "timer" },
  error: { label: "Error", tone: "bad", icon: "circle-x" },
  delivered: { label: "Delivered", tone: "ok", icon: "circle-check" },
  retry_scheduled: { label: "Retry scheduled", tone: "warn", icon: "refresh-cw" },
  failed: { label: "Failed", tone: "bad", icon: "circle-x" },
};
export const words = (code: string) => code.replace(/_/g, " ");
export const sentence = (code: string) => {
  const text = words(code);
  return text.charAt(0).toUpperCase() + text.slice(1);
};
export function statusLabel(status: string): string {
  return statusInfo[status]?.label ?? sentence(status);
}
export function status(value: string): VNode {
  const info = statusInfo[value];
  return badge(info?.label ?? sentence(value), info?.tone ?? "neutral", info?.icon);
}

export function card(options: { title?: string; icon?: IconName; subtitle?: string; actions?: Child[]; class?: string; id?: string }, ...children: Child[]): VNode {
  const head =
    options.title === undefined
      ? undefined
      : h(
          "div",
          { class: "card-head" },
          h("div", { class: "card-title" }, options.icon === undefined ? undefined : icon(options.icon), h("div", {}, h("h2", {}, options.title), options.subtitle === undefined ? undefined : h("p", { class: "muted" }, options.subtitle))),
          options.actions === undefined ? undefined : h("div", { class: "card-actions" }, ...options.actions),
        );
  return h("section", { class: `card${options.class === undefined ? "" : ` ${options.class}`}`, ...(options.id === undefined ? {} : { id: options.id }) }, head, ...children);
}

/** A labelled form field with an optional hint and an error slot the browser fills on validation. */
export function field(options: { id: string; label: string; hint?: string; control: VNode; error?: string }): VNode {
  return h(
    "div",
    { class: "field" },
    h("label", { for: options.id }, options.label),
    options.hint === undefined ? undefined : h("p", { class: "hint", id: `${options.id}-hint` }, options.hint),
    options.control,
    h("p", { class: "field-error", id: `${options.id}-error`, role: "alert", "data-error-for": options.id }, options.error ?? ""),
  );
}

export function selectInput(options: { id: string; name: string; choices: readonly (readonly [string, string])[]; value?: string; class?: string }): VNode {
  return h(
    "select",
    { id: options.id, name: options.name, class: `input${options.class === undefined ? "" : ` ${options.class}`}` },
    ...options.choices.map(([value, label]) => h("option", { value, ...(value === (options.value ?? "") ? { selected: "" } : {}) }, label)),
  );
}

export function searchBox(options: { id: string; label: string; placeholder: string; target: string }): VNode {
  return h(
    "div",
    { class: "search" },
    icon("search"),
    h("label", { for: options.id, class: "sr-only" }, options.label),
    h("input", { id: options.id, type: "search", class: "input", placeholder: options.placeholder, autocomplete: "off", "data-search": options.target }),
  );
}

/** A table whose cells name their column, so narrow screens can show each row as a stacked card. */
export function dataTable(options: { caption: string; columns: readonly string[]; rows: readonly VNode[]; id?: string; class?: string }): VNode {
  return h(
    "div",
    { class: "table-wrap" },
    h(
      "table",
      { class: `data${options.class === undefined ? "" : ` ${options.class}`}`, "aria-label": options.caption, ...(options.id === undefined ? {} : { id: options.id }) },
      h("thead", {}, h("tr", {}, ...options.columns.map((label) => h("th", { scope: "col" }, label)))),
      h("tbody", {}, ...options.rows),
    ),
  );
}
export const cell = (label: string, ...children: Child[]) => h("td", { "data-label": label }, ...children);

export function emptyState(iconName: IconName, title: string, text: string, ...actions: Child[]): VNode {
  return h("div", { class: "empty" }, h("div", { class: "empty-icon" }, icon(iconName, { size: "lg" })), h("p", { class: "empty-title" }, title), h("p", { class: "muted" }, text), ...actions);
}

export function loadingState(label: string): VNode {
  return h(
    "div",
    { class: "loading", role: "status", "aria-live": "polite" },
    icon("loader-circle", { size: "lg" }),
    h("span", {}, label),
    h("div", { class: "skeleton" }, h("span", {}), h("span", {}), h("span", {})),
  );
}

export function errorState(text: string, retry = true): VNode {
  return h(
    "div",
    { class: "error-state", role: "alert" },
    h("div", { class: "empty-icon tone-bad" }, icon("circle-alert", { size: "lg" })),
    h("p", { class: "empty-title" }, "Something went wrong"),
    h("p", { class: "muted" }, text),
    retry ? button("Try again", { variant: "secondary", icon: "refresh-cw", action: "retry" }) : undefined,
  );
}

export function banner(kind: "ok" | "bad" | "info" | "warn" | "critical", text: string, iconName?: IconName, ...extra: Child[]): VNode {
  const defaults: Record<string, IconName> = { ok: "circle-check", bad: "circle-x", info: "info", warn: "triangle-alert", critical: "siren" };
  return h("div", { class: `banner banner-${kind}`, role: kind === "bad" || kind === "critical" ? "alert" : "status" }, icon(iconName ?? defaults[kind] ?? "info"), h("div", { class: "banner-body" }, h("p", {}, text), ...extra));
}

/** A modal dialog. The browser traps focus inside it, closes it on Escape, and returns focus when it closes. */
export function modal(options: { id: string; title: string; icon?: IconName; tone?: "danger" | "default"; body: Child[]; actions: Child[]; form?: Readonly<Record<string, string>> }): VNode {
  const body = h("div", { class: "modal-body" }, ...options.body);
  const actions = h("div", { class: "modal-actions" }, ...options.actions);
  return h(
    "div",
    { class: "modal-backdrop", "data-modal": options.id },
    h(
      "div",
      { class: `modal${options.tone === "danger" ? " modal-danger" : ""}`, role: "dialog", "aria-modal": "true", "aria-labelledby": `${options.id}-title`, id: options.id },
      h(
        "div",
        { class: "modal-head" },
        options.icon === undefined ? undefined : h("div", { class: "modal-icon" }, icon(options.icon)),
        h("h2", { id: `${options.id}-title` }, options.title),
        button("Close", { variant: "ghost", icon: "x", iconOnly: true, action: "close-modal" }),
      ),
      // With a form, the fields and the buttons submit together (for dialogs that ask for input).
      ...(options.form === undefined ? [body, actions] : [h("form", options.form, body, actions)]),
    ),
  );
}

/** "tok_SYNT…0042": enough to tell tokens apart without showing the whole identifier. */
export function maskToken(token: string): string {
  const match = /^tok_([A-Za-z0-9]+)$/.exec(token);
  if (match === null) return token.length > 12 ? `${token.slice(0, 6)}…${token.slice(-4)}` : token;
  const body = match[1] ?? "";
  return body.length <= 8 ? token : `tok_${body.slice(0, 4)}…${body.slice(-4)}`;
}

/** A masked token with a copy button; the full value is only copied on request. */
export function tokenView(token: string, copyable = false): VNode {
  return h(
    "span",
    { class: "token" },
    h("code", {}, maskToken(token)),
    copyable ? button(`Copy full token ${maskToken(token)}`, { variant: "ghost", icon: "copy", iconOnly: true, size: "sm", action: "copy", attrs: { "data-copy": token } }) : undefined,
  );
}

export function pageHeader(options: { title: string; icon: IconName; subtitle?: string; actions?: Child[] }): VNode {
  return h(
    "div",
    { class: "page-head" },
    h("div", { class: "page-title" }, h("div", { class: "page-icon" }, icon(options.icon, { size: "lg" })), h("div", {}, h("h1", {}, options.title), options.subtitle === undefined ? undefined : h("p", { class: "muted" }, options.subtitle))),
    options.actions === undefined ? undefined : h("div", { class: "page-actions" }, ...options.actions),
  );
}

export function statCard(label: string, value: string, iconName: IconName, tone: Tone = "neutral"): VNode {
  return h("div", { class: `stat tone-${tone}` }, h("div", { class: "stat-icon" }, icon(iconName)), h("div", {}, h("p", { class: "stat-value" }, value), h("p", { class: "stat-label" }, label)));
}

/** A short-lived notice. The browser puts it in the #toasts live region of index.html and removes it after a while. */
export function toast(kind: "ok" | "bad" | "info", text: string): VNode {
  const icons: Record<string, IconName> = { ok: "circle-check", bad: "circle-x", info: "info" };
  return h("div", { class: `toast toast-${kind}` }, icon(icons[kind] ?? "info"), h("span", {}, text));
}
