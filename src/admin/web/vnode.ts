// Safe virtual nodes for the dashboard (T-052; decision 0014). Moved from render.ts in the enterprise redesign; the
// only changes are two inert attributes: "scope" on table headers, and "novalidate" so a form shows the dashboard's
// own field messages instead of the browser's. Views build a tree with h(); browser/main.ts turns it into DOM with createElement and createTextNode only,
// so stored text is never parsed as HTML. Unknown tags and attributes throw, so a view cannot emit script, style,
// SVG or event handlers; links stay in the app.

export interface VNode {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly (VNode | string)[];
}

const tags = new Set([
  "div", "section", "header", "nav", "main", "h1", "h2", "h3", "p", "span", "strong", "em", "a", "button", "form", "label", "input", "select", "option",
  "textarea", "table", "thead", "tbody", "tr", "th", "td", "ul", "li", "dl", "dt", "dd", "small", "code", "fieldset", "legend",
]);
const plainAttributes = new Set(["class", "id", "type", "name", "value", "for", "min", "max", "maxlength", "colspan", "role", "placeholder", "autocomplete", "scope"]);
const flagAttributes = new Set(["disabled", "required", "checked", "selected", "readonly", "novalidate"]);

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
