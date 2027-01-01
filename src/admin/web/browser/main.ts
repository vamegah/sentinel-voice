// Dashboard entry point in the browser (T-052; decision 0014). Turns the views in ../render.ts into DOM with
// createElement, setAttribute and createTextNode only (never innerHTML), routes on the URL hash, refreshes the
// tickets, audit and notices pages every 5 seconds, and talks to the admin API through ../api.ts. The server
// checks the session, CSRF token and roles on every request; hiding pages here is convenience only.
import { AdminClient, ApiError, failureText } from "../api.js";
import {
  auditView,
  canExport,
  deletionTokenFromForm,
  errorView,
  exportChoiceFromForm,
  navView,
  nextPaging,
  noRolesView,
  noticesView,
  settingsFromForm,
  settingsView,
  signInView,
  ticketDetailView,
  ticketsView,
  usersView,
  visiblePages,
  type ExportChoice,
  type PageName,
  type PagingState,
  type Role,
  type SessionData,
  type Verification,
  type VNode,
} from "../render.js";

const REFRESH_MS = 5000;
const client = new AdminClient({ base: "/admin/api/v1" });
const root = document.getElementById("app");
let session: SessionData | undefined;
let timer: number | undefined;
let configEtag = "";
let verification: Verification | undefined;
/** Cursor of the tickets and audit page being shown; reset on navigation, filtering and sign-out. */
let paging: PagingState = {};
/** Last export kind and format chosen, kept across the 5-second refresh. */
let exportChoice: ExportChoice = { kind: "tickets", format: "csv" };

/** Saves a file the browser received as text, through a temporary object URL (T-056). */
function download(file: { text: string; type: string; fileName: string }): void {
  const url = URL.createObjectURL(new Blob([file.text], { type: file.type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function toDom(node: VNode | string): Node {
  if (typeof node === "string") return document.createTextNode(node);
  const element = document.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs)) element.setAttribute(name, value);
  if (node.tag === "textarea") {
    (element as HTMLTextAreaElement).value = node.children.filter((child): child is string => typeof child === "string").join("");
    return element;
  }
  for (const child of node.children) element.appendChild(toDom(child));
  return element;
}

function show(...nodes: VNode[]): void {
  if (root === null) return;
  root.replaceChildren(...nodes.map(toDom));
}

function route(): { page: PageName | "ticket" | undefined; id?: string } {
  const [page, id] = window.location.hash.replace(/^#/, "").split("/");
  if (page === "ticket" && id !== undefined) return { page: "ticket", id };
  if (page === "audit" && id !== undefined) return { page: "audit", id };
  return { page: (["tickets", "audit", "notices", "settings", "users"] as const).find((name) => name === page) };
}

async function render(): Promise<void> {
  if (timer !== undefined) window.clearTimeout(timer);
  timer = undefined;
  if (session === undefined) {
    try {
      session = await client.session();
    } catch (error) {
      const tenant = new URLSearchParams(window.location.search).get("tenant") ?? "";
      show(signInView(tenant, error instanceof ApiError && error.status === 401 ? undefined : failureText(error)));
      return;
    }
  }
  const visible = visiblePages(session.roles);
  if (visible.length === 0) {
    show(navView(session, undefined), noRolesView());
    return;
  }
  const { page, id } = route();
  const current = page === "ticket" ? "tickets" : page;
  if (current === undefined || !visible.includes(current)) {
    window.location.hash = `#${visible[0] ?? "tickets"}`;
    return;
  }
  const nav = navView(session, current);
  const now = new Date().toISOString();
  try {
    if (page === "ticket" && id !== undefined) show(nav, ticketDetailView(await client.ticket(id)));
    else if (current === "tickets") {
      const filters = Object.fromEntries(new URLSearchParams(sessionStorage.getItem("ticket-filters") ?? "")) as { status?: string; severity?: string };
      const list = await client.tickets({ ...filters, ...(paging.tickets === undefined ? {} : { cursor: paging.tickets }) });
      show(nav, ticketsView(list, filters, now, paging.tickets !== undefined, canExport(session.roles) ? exportChoice : undefined));
      timer = window.setTimeout(() => void render(), REFRESH_MS);
    } else if (current === "audit") {
      const trail = await client.audit({ ...(id === undefined ? {} : { reportId: id }), ...(paging.audit === undefined ? {} : { cursor: paging.audit }) });
      show(nav, auditView(trail, verification, now, id, paging.audit !== undefined));
      timer = window.setTimeout(() => void render(), REFRESH_MS);
    } else if (current === "notices") {
      show(nav, noticesView(await client.notices(), now));
      timer = window.setTimeout(() => void render(), REFRESH_MS);
    } else if (current === "settings") {
      const config = await client.config();
      configEtag = config.etag;
      show(nav, settingsView(config.view));
    } else {
      show(nav, usersView(await client.users()));
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      session = undefined;
      void render();
      return;
    }
    show(nav, errorView(failureText(error)));
  }
}

function formValues(form: HTMLFormElement): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const element of Array.from(form.elements)) {
    if (element instanceof HTMLInputElement && element.type === "checkbox") values[element.name] = element.checked;
    else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) values[element.name] = element.value;
  }
  return values;
}

async function onSubmit(form: HTMLFormElement): Promise<void> {
  const action = form.dataset["action"];
  const values = formValues(form);
  if (action === "sign-in") {
    const tenant = String(values["tenant"] ?? "").trim();
    if (/^tok_[A-Za-z0-9]{16,64}$/.test(tenant)) window.location.assign(`/admin/api/v1/sso/${tenant}/login`);
    else show(signInView(tenant, "That organization code is not valid."));
    return;
  }
  if (session === undefined) return;
  const shown = route().page;
  const nav = navView(session, shown === "users" ? "users" : shown === "tickets" ? "tickets" : "settings");
  try {
    if (action === "export") {
      const choice = exportChoiceFromForm(values);
      if (choice === undefined) return;
      exportChoice = choice;
      download(await client.exportFile(choice));
    } else if (action === "filter-tickets") {
      const params = new URLSearchParams();
      for (const key of ["status", "severity"]) if (typeof values[key] === "string" && values[key] !== "") params.set(key, values[key]);
      sessionStorage.setItem("ticket-filters", params.toString());
      paging = nextPaging(paging, "first-tickets", undefined) ?? paging;
      await render();
    } else if (action === "save-settings") {
      const saved = await client.saveConfig(settingsFromForm(values), configEtag);
      configEtag = saved.etag;
      show(nav, settingsView(saved.view, { kind: "ok", text: "Settings saved." }));
    } else if (action === "save-roles") {
      const roles = (["field_worker", "compliance_officer", "on_call_responder", "tenant_admin"] as Role[]).filter((role) => values[role] === true);
      await client.setRoles(form.dataset["user"] ?? "", roles);
      show(nav, usersView(await client.users(), { kind: "ok", text: "Roles saved." }));
    } else if (action === "delete-personal-data") {
      // Confirmation step: nothing is sent unless both entries hold the same, well-formed token.
      const token = deletionTokenFromForm(values);
      if (token === undefined) {
        show(nav, usersView(await client.users(), { kind: "bad", text: "The two tokens do not match, or the token is not in the tok_... form. Nothing was deleted." }));
        return;
      }
      const result = await client.deletePersonalData(token);
      show(
        nav,
        usersView(await client.users(), {
          kind: "ok",
          text: `Deleted ${String(result.personal_values_deleted)} personal values, ${String(result.employees_deleted)} employee records and ${String(result.transcripts_deleted)} transcript segments.`,
        }),
      );
    }
  } catch (error) {
    if (action === "save-settings") {
      const config = await client.config().catch(() => undefined);
      if (config !== undefined) {
        configEtag = config.etag;
        show(nav, settingsView(config.view, { kind: "bad", text: failureText(error) }));
        return;
      }
    }
    if (action === "save-roles" || action === "delete-personal-data") {
      show(nav, usersView(await client.users(), { kind: "bad", text: failureText(error) }));
      return;
    }
    show(nav, errorView(failureText(error)));
  }
}

async function onClick(target: HTMLElement): Promise<void> {
  const action = target.dataset["action"];
  if (action === "logout") {
    await client.logout().catch(() => undefined);
    session = undefined;
    paging = {};
    window.location.hash = "";
    await render();
  } else if (action === "verify") {
    try {
      verification = await client.verify();
    } catch (error) {
      if (session !== undefined) show(navView(session, "audit"), errorView(failureText(error)));
      return;
    }
    await render();
  } else {
    const next = nextPaging(paging, action, target.dataset["cursor"]);
    if (next === undefined) return;
    paging = next;
    await render();
  }
}

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (form instanceof HTMLFormElement && form.dataset["action"] !== undefined) {
    event.preventDefault();
    void onSubmit(form);
  }
});
document.addEventListener("click", (event) => {
  const target = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("button[data-action]") : null;
  if (target !== null && target.getAttribute("type") === "button") void onClick(target);
});
// Keep the export choice as soon as it changes, so the 5-second refresh does not undo it.
document.addEventListener("change", (event) => {
  const form = event.target instanceof HTMLSelectElement ? event.target.form : null;
  if (form === null || form.dataset["action"] !== "export") return;
  exportChoice = exportChoiceFromForm(formValues(form)) ?? exportChoice;
});
window.addEventListener("hashchange", () => {
  paging = {};
  void render();
});
void render();
