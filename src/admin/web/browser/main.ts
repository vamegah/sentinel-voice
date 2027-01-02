// Dashboard entry point in the browser (T-052; decision 0014). Turns the views in ../render.ts into DOM with
// createElement, setAttribute and createTextNode only (never innerHTML), routes on the URL hash, refreshes the
// tickets, audit and notices pages every 5 seconds, and talks to the admin API through ../api.ts. The server
// checks the session, CSRF token and roles on every request; hiding pages here is convenience only.
import { AdminClient, ApiError, failureText } from "../api.js";
import {
  auditView,
  canExport,
  dashboardView,
  deletionDialog,
  deletionTokenFromForm,
  errorView,
  exportChoiceFromForm,
  exportRequest,
  navView,
  nextPaging,
  noRolesView,
  noticesView,
  pages,
  roleChanges,
  rolesFromForm,
  seesAllTickets,
  sensitiveChanges,
  settingsChanges,
  settingsConfirmation,
  settingsErrors,
  settingsFromForm,
  settingsLiveText,
  settingsView,
  signInView,
  tenantCodeError,
  ticketDetailView,
  ticketsView,
  usersView,
  visiblePages,
  type ConfigView,
  type ExportChoice,
  type NavState,
  type PageName,
  type PagingState,
  type Role,
  type SessionData,
  type Verification,
  type VNode,
} from "../render.js";
import { maskToken, toast } from "../ui.js";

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
/** Sidebar state. Only the collapsed choice is kept (localStorage, a display preference with no personal data). */
let navState: NavState = { collapsed: localStorage.getItem("nav-collapsed") === "1" };
let navCurrent: PageName | undefined;
/** Audit trail: records with open details (by seq), and the running or last chain verification. */
const auditExpanded = new Set<number>();
let verifying = false;
let verifiedAt: string | undefined;

function shellNav(current: SessionData, page: PageName | undefined): VNode {
  navCurrent = page;
  return navView(current, page, navState);
}

/** Redraws only the sidebar with new state, then puts focus on the named control so keyboard users keep their place. */
function setNav(next: NavState, focusAction?: string): void {
  navState = next;
  localStorage.setItem("nav-collapsed", navState.collapsed === true ? "1" : "0");
  const existing = root?.querySelector(".shell-nav");
  if (session === undefined || existing === null || existing === undefined) return;
  existing.replaceWith(toDom(navView(session, navCurrent, navState)));
  if (focusAction !== undefined) root?.querySelector<HTMLElement>(`[data-action="${focusAction}"]`)?.focus();
}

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
  // The 5-second refresh rebuilds the page; put focus (and the caret in a text box) back where it was.
  const active = document.activeElement;
  const activeId = active instanceof HTMLElement && root.contains(active) ? active.id : "";
  const caret = active instanceof HTMLInputElement && (active.type === "search" || active.type === "text") ? [active.selectionStart, active.selectionEnd] : undefined;
  root.replaceChildren(...nodes.map(toDom));
  applySearches();
  if (activeId === "") return;
  const again = document.getElementById(activeId);
  if (again === null) return;
  again.focus();
  if (caret !== undefined && again instanceof HTMLInputElement) again.setSelectionRange(caret[0] ?? null, caret[1] ?? null);
}

// ---- Design-system behaviour (enterprise redesign): toasts, copy and on-page search ----

/** Shows a short notice in the #toasts live region. Text only; never error internals (failureText already maps them). */
function notify(kind: "ok" | "bad" | "info", text: string): void {
  const region = document.getElementById("toasts");
  if (region === null) return;
  const element = toDom(toast(kind, text));
  region.appendChild(element);
  window.setTimeout(() => (element as Element).remove(), 5000);
}

/** On-page search: hides rows of the target table that do not contain the query. Queries survive the 5-second refresh. */
const searches = new Map<string, string>();
function applySearch(target: string): void {
  const query = (searches.get(target) ?? "").trim().toLowerCase();
  // A details row (audit trail) belongs to the row above it: it is shown or hidden with that row and not counted.
  const all = Array.from(document.querySelectorAll<HTMLElement>(`#${CSS.escape(target)} tbody tr`));
  const rows = all.filter((row) => !row.classList.contains("details-row"));
  let shown = 0;
  let ownerHidden = false;
  for (const row of all) {
    if (row.classList.contains("details-row")) {
      row.hidden = ownerHidden;
      continue;
    }
    const match = query === "" || (row.textContent ?? "").toLowerCase().includes(query);
    row.hidden = !match;
    ownerHidden = !match;
    if (match) shown += 1;
  }
  for (const count of Array.from(document.querySelectorAll<HTMLElement>(`[data-search-count="${CSS.escape(target)}"]`))) {
    count.textContent = query === "" ? "" : `${String(shown)} of ${String(rows.length)} on this page match`;
  }
}
function applySearches(): void {
  for (const input of Array.from(document.querySelectorAll<HTMLInputElement>("input[data-search]"))) {
    const target = input.dataset["search"] ?? "";
    input.value = searches.get(target) ?? "";
    applySearch(target);
  }
}
document.addEventListener("input", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.dataset["search"] === undefined) return;
  searches.set(input.dataset["search"], input.value);
  applySearch(input.dataset["search"]);
});

// ---- Dialogs built with ui.modal(): focus moves inside and stays there, Escape or Close shuts it, focus returns ----
const focusable = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])';
let openDialog: { backdrop: HTMLElement; returnTo: Element | null } | undefined;

/** Focus goes to the first field when the dialog asks for input, otherwise to its main button. */
function openModal(node: VNode, returnTo: Element | null = document.activeElement): void {
  closeModal();
  const backdrop = toDom(node) as HTMLElement;
  openDialog = { backdrop, returnTo };
  document.body.appendChild(backdrop);
  const actions = backdrop.querySelectorAll<HTMLElement>(`.modal-actions ${focusable}`);
  (backdrop.querySelector<HTMLElement>(".modal-body input") ?? actions[actions.length - 1] ?? backdrop.querySelector<HTMLElement>(focusable))?.focus();
}

/** Redraws the open deletion dialog with new state, keeping what was typed and where focus should go. */
function reopenDeletion(state: { token: string; again: string; error?: string; busy?: boolean }): void {
  if (openDialog === undefined) return;
  const returnTo = openDialog.returnTo;
  const fresh = toDom(deletionDialog(state)) as HTMLElement;
  openDialog.backdrop.replaceWith(fresh);
  openDialog = { backdrop: fresh, returnTo };
  if (state.error !== undefined) fresh.querySelector<HTMLElement>("#person")?.focus();
}

// Deletion dialog: Delete turns on only when both entries hold the same, well-formed token.
document.addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  const form = target.closest<HTMLFormElement>('form[data-action="delete-personal-data"]');
  if (form === null) return;
  const ready = deletionTokenFromForm(formValues(form)) !== undefined;
  form.querySelector<HTMLButtonElement>("button[data-delete]")?.toggleAttribute("disabled", !ready);
  const status = form.querySelector('[data-live="token-match"]');
  if (status !== null) status.textContent = ready ? "The two entries match." : "Delete stays off until both entries hold the same token.";
});

// Roles: say what saving would change, warn about removing your own admin role, and enable Save only for a change.
document.addEventListener("change", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || target.type !== "checkbox") return;
  const form = target.closest<HTMLFormElement>('form[data-action="save-roles"]');
  if (form === null) return;
  const current = (form.dataset["current"] ?? "").split(",").filter((r): r is Role => r !== "") as Role[];
  const change = roleChanges(current, rolesFromForm(formValues(form)), form.dataset["self"] === "true");
  const diff = form.querySelector('[data-live="role-diff"]');
  if (diff !== null) diff.textContent = change === undefined ? "" : `${change.text}${change.warning === undefined ? "" : ` ${change.warning}`}`;
  diff?.classList.toggle("is-warning", change?.warning !== undefined);
  form.querySelector<HTMLButtonElement>("button[data-save-roles]")?.toggleAttribute("disabled", change === undefined);
});

function closeModal(): void {
  if (openDialog === undefined) return;
  const { backdrop, returnTo } = openDialog;
  openDialog = undefined;
  backdrop.remove();
  if (returnTo instanceof HTMLElement && returnTo.isConnected) returnTo.focus();
}

document.addEventListener("keydown", (event) => {
  if (openDialog === undefined) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopImmediatePropagation();
    pendingSettings = undefined;
    closeModal();
    return;
  }
  if (event.key !== "Tab") return;
  const items = Array.from(openDialog.backdrop.querySelectorAll<HTMLElement>(focusable));
  const first = items[0];
  const last = items[items.length - 1];
  if (first === undefined || last === undefined) return;
  const inside = openDialog.backdrop.contains(document.activeElement);
  if (event.shiftKey && (document.activeElement === first || !inside)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (document.activeElement === last || !inside)) {
    event.preventDefault();
    first.focus();
  }
});
// A press on the dimmed area outside the dialog closes it.
document.addEventListener("mousedown", (event) => {
  if (openDialog !== undefined && event.target === openDialog.backdrop) {
    pendingSettings = undefined;
    closeModal();
  }
});

// ---- Settings: stored values, live counters, unsaved changes, validation and the save itself ----
let settingsConfig: ConfigView | undefined;
let settingsDirty = false;
/** Values waiting for the confirmation dialog (on-call numbers or cross-region changes). */
let pendingSettings: Record<string, string | boolean> | undefined;

function updateSettingsLive(form: HTMLFormElement, changed?: Element): void {
  if (settingsConfig === undefined) return;
  const values = formValues(form);
  const live = settingsLiveText(settingsConfig.editable, values);
  const set = (name: string, text: string) => {
    const element = form.querySelector(`[data-live="${name}"]`);
    if (element !== null) element.textContent = text;
  };
  set("consent-count", live.consentCount);
  set("numbers-count", live.numbersCount);
  set("changes", live.changes);
  form.querySelector('[data-live="changes"]')?.classList.toggle("is-dirty", live.dirty);
  settingsDirty = live.dirty;
  // A field shown as invalid is checked again as the admin types, so the message goes away once it is fixed.
  if (changed instanceof HTMLElement && changed.getAttribute("aria-invalid") === "true") {
    const message = settingsErrors(values)[changed.id];
    const slot = form.querySelector(`[data-error-for="${changed.id}"]`);
    if (slot !== null) slot.textContent = message ?? "";
    if (message === undefined) changed.removeAttribute("aria-invalid");
  }
}

document.addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const form = target.closest<HTMLFormElement>('form[data-action="save-settings"]');
  if (form !== null) updateSettingsLive(form, target);
});
document.addEventListener("change", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || target.type !== "checkbox") return;
  const form = target.closest<HTMLFormElement>('form[data-action="save-settings"]');
  if (form !== null) updateSettingsLive(form, target);
});
window.addEventListener("beforeunload", (event) => {
  if (settingsDirty) event.preventDefault();
});

async function saveSettings(values: Record<string, string | boolean>): Promise<void> {
  if (session === undefined || settingsConfig === undefined) return;
  const nav = shellNav(session, "settings");
  show(nav, settingsView(settingsConfig, undefined, { draft: values, saving: true }));
  try {
    const saved = await client.saveConfig(settingsFromForm(values), configEtag);
    configEtag = saved.etag;
    settingsConfig = saved.view;
    settingsDirty = false;
    show(nav, settingsView(saved.view, { kind: "ok", text: "Settings saved." }));
    notify("ok", "Settings saved.");
  } catch (error) {
    if (error instanceof ApiError && error.status === 412) {
      // Someone else saved first: show their values; the admin's own changes are not applied.
      const config = await client.config().catch(() => undefined);
      if (config !== undefined) {
        configEtag = config.etag;
        settingsConfig = config.view;
        settingsDirty = false;
        show(nav, settingsView(config.view, { kind: "bad", text: failureText(error) }));
        return;
      }
    }
    show(nav, settingsView(settingsConfig, { kind: "bad", text: failureText(error) }, { draft: values }));
  }
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    notify("ok", "Copied to the clipboard.");
  } catch {
    notify("bad", "The browser did not allow copying.");
  }
}

function route(): { page: PageName | "ticket" | undefined; id?: string } {
  const [page, id] = window.location.hash.replace(/^#/, "").split("/");
  if (page === "ticket" && id !== undefined) return { page: "ticket", id };
  if (page === "audit" && id !== undefined) return { page: "audit", id };
  return { page: pages.find((name) => name === page) };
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
    show(shellNav(session, undefined), noRolesView());
    return;
  }
  const { page, id } = route();
  const current = page === "ticket" ? "tickets" : page;
  if (current === undefined || !visible.includes(current)) {
    window.location.hash = `#${visible[0] ?? "tickets"}`;
    return;
  }
  const nav = shellNav(session, current);
  const now = new Date().toISOString();
  if (current !== "settings") settingsDirty = false;
  try {
    if (page === "ticket" && id !== undefined) show(nav, ticketDetailView(await client.ticket(id)));
    else if (current === "dashboard") {
      // The first page of tickets (and of notices for responders); the view says the figures cover only these.
      const [list, notices] = await Promise.all([client.tickets(), visible.includes("notices") ? client.notices() : Promise.resolve(undefined)]);
      show(nav, dashboardView(list, notices, now, seesAllTickets(session.roles)));
      timer = window.setTimeout(() => void render(), REFRESH_MS);
    } else if (current === "tickets") {
      const filters = Object.fromEntries(new URLSearchParams(sessionStorage.getItem("ticket-filters") ?? "")) as { status?: string; severity?: string };
      const list = await client.tickets({ ...filters, ...(paging.tickets === undefined ? {} : { cursor: paging.tickets }) });
      show(nav, ticketsView(list, filters, now, paging.tickets !== undefined, canExport(session.roles) ? exportChoice : undefined));
      timer = window.setTimeout(() => void render(), REFRESH_MS);
    } else if (current === "audit") {
      const trail = await client.audit({ ...(id === undefined ? {} : { reportId: id }), ...(paging.audit === undefined ? {} : { cursor: paging.audit }) });
      show(nav, auditView(trail, verification, now, id, paging.audit !== undefined, { expanded: auditExpanded, category: sessionStorage.getItem("audit-category") ?? "", verifying, ...(verifiedAt === undefined ? {} : { verifiedAt }) }));
      timer = window.setTimeout(() => void render(), REFRESH_MS);
    } else if (current === "notices") {
      show(nav, noticesView(await client.notices(), now));
      timer = window.setTimeout(() => void render(), REFRESH_MS);
    } else if (current === "settings") {
      const config = await client.config();
      configEtag = config.etag;
      settingsConfig = config.view;
      settingsDirty = false;
      show(nav, settingsView(config.view));
    } else {
      show(nav, usersView(await client.users(), undefined, session.user_ref));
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
    const fieldError = tenantCodeError(tenant);
    if (fieldError !== undefined) {
      show(signInView(tenant, undefined, { fieldError }));
      document.getElementById("tenant")?.focus();
      return;
    }
    show(signInView(tenant, undefined, { busy: true }));
    window.location.assign(`/admin/api/v1/sso/${tenant}/login`);
    return;
  }
  if (session === undefined) return;
  const shown = route().page;
  const nav = shellNav(session, shown === "users" ? "users" : shown === "tickets" ? "tickets" : "settings");
  try {
    if (action === "export") {
      const choice = exportChoiceFromForm(values);
      if (choice === undefined) {
        notify("bad", "Check the dates: each must be a real day, and From must be on or before To.");
        return;
      }
      exportChoice = choice;
      try {
        download(await client.exportFile(exportRequest(choice)));
        notify("ok", "Export downloaded. It is recorded in the audit trail.");
      } catch (error) {
        notify("bad", failureText(error));
      }
    } else if (action === "filter-tickets") {
      const params = new URLSearchParams();
      for (const key of ["status", "severity"]) if (typeof values[key] === "string" && values[key] !== "") params.set(key, values[key]);
      sessionStorage.setItem("ticket-filters", params.toString());
      paging = nextPaging(paging, "first-tickets", undefined) ?? paging;
      await render();
    } else if (action === "save-settings") {
      if (settingsConfig === undefined) return;
      const errors = settingsErrors(values);
      const firstInvalid = Object.keys(errors)[0];
      if (firstInvalid !== undefined) {
        show(nav, settingsView(settingsConfig, undefined, { draft: values, errors }));
        document.getElementById(firstInvalid)?.focus();
        return;
      }
      if (settingsChanges(settingsConfig.editable, values).length === 0) {
        notify("info", "No changes to save.");
        return;
      }
      const sensitive = sensitiveChanges(settingsConfig.editable, values);
      if (sensitive.length > 0) {
        pendingSettings = values;
        openModal(settingsConfirmation(sensitive), form.querySelector('button[type="submit"]'));
        return;
      }
      await saveSettings(values);
    } else if (action === "save-roles") {
      const userRef = form.dataset["user"] ?? "";
      await client.setRoles(userRef, rolesFromForm(values));
      show(nav, usersView(await client.users(), { kind: "ok", text: `Roles saved for ${maskToken(userRef)}.` }, session.user_ref));
      notify("ok", "Roles saved.");
      document.querySelector<HTMLElement>(`form[data-user="${CSS.escape(userRef)}"] input`)?.focus();
    } else if (action === "delete-personal-data") {
      // Nothing is sent unless both entries hold the same, well-formed token. The dialog stays open on any problem.
      const token = deletionTokenFromForm(values);
      const typed = { token: String(values["token"] ?? ""), again: String(values["token_confirm"] ?? "") };
      if (token === undefined) {
        reopenDeletion({ ...typed, error: "The two entries do not match, or the token is not in the tok_ form. Nothing was deleted." });
        return;
      }
      reopenDeletion({ ...typed, busy: true });
      let result: Awaited<ReturnType<AdminClient["deletePersonalData"]>>;
      try {
        result = await client.deletePersonalData(token);
      } catch (error) {
        reopenDeletion({ ...typed, error: `${failureText(error)} Nothing was deleted.` });
        return;
      }
      closeModal();
      const text = `Deleted ${String(result.personal_values_deleted)} personal values, ${String(result.employees_deleted)} employee records and ${String(result.transcripts_deleted)} transcript segments.`;
      show(nav, usersView(await client.users(), { kind: "ok", text }, session.user_ref));
      notify("ok", "Personal data deleted. The deletion is in the audit trail.");
      document.querySelector<HTMLElement>('[data-action="open-deletion"]')?.focus();
    }
  } catch (error) {
    if (action === "save-roles") {
      show(nav, usersView(await client.users(), { kind: "bad", text: failureText(error) }, session.user_ref));
      notify("bad", failureText(error));
      return;
    }
    show(nav, errorView(failureText(error)));
  }
}

async function onClick(target: HTMLElement): Promise<void> {
  const action = target.dataset["action"];
  if (action === "close-modal") {
    pendingSettings = undefined;
    closeModal();
  } else if (action === "confirm-save-settings") {
    const values = pendingSettings;
    pendingSettings = undefined;
    closeModal();
    if (values !== undefined) await saveSettings(values);
    document.querySelector<HTMLElement>('form[data-action="save-settings"] button[type="submit"]')?.focus();
  } else if (action === "open-deletion") {
    openModal(deletionDialog(), target);
  } else if (action === "discard-settings") {
    if (session === undefined || settingsConfig === undefined) return;
    settingsDirty = false;
    show(shellNav(session, "settings"), settingsView(settingsConfig));
    notify("info", "Changes discarded.");
  } else if (action === "settings-section") {
    const section = document.getElementById(target.dataset["section"] ?? "");
    const heading = section?.querySelector<HTMLElement>("h2");
    if (section === null || heading === null || heading === undefined) return;
    for (const other of Array.from(document.querySelectorAll('[data-action="settings-section"]'))) other.removeAttribute("aria-current");
    target.setAttribute("aria-current", "true");
    section.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    // Headings are not focusable by default; -1 lets the section receive focus without joining the Tab order.
    heading.setAttribute("tabindex", "-1");
    heading.focus({ preventScroll: true });
  } else if (action === "copy") await copyText(target.dataset["copy"] ?? "");
  else if (action === "retry") await render();
  else if (action === "clear-ticket-filters") {
    sessionStorage.removeItem("ticket-filters");
    paging = nextPaging(paging, "first-tickets", undefined) ?? paging;
    await render();
    document.getElementById("status")?.focus();
  }
  else if (action === "toggle-sidebar") setNav({ ...navState, collapsed: navState.collapsed !== true, accountOpen: false }, "toggle-sidebar");
  else if (action === "open-nav") setNav({ ...navState, drawerOpen: true }, "close-nav");
  else if (action === "close-nav") setNav({ ...navState, drawerOpen: false, accountOpen: false }, "open-nav");
  else if (action === "toggle-account") setNav({ ...navState, accountOpen: navState.accountOpen !== true }, "toggle-account");
  else if (action === "logout") {
    await client.logout().catch(() => undefined);
    session = undefined;
    paging = {};
    verification = undefined;
    verifiedAt = undefined;
    auditExpanded.clear();
    navState = { ...navState, drawerOpen: false, accountOpen: false };
    window.location.hash = "";
    await render();
    notify("info", "You are signed out.");
  } else if (action === "verify") {
    if (verifying) return;
    verifying = true;
    await render();
    try {
      verification = await client.verify();
      verifiedAt = new Date().toISOString();
      notify(verification.valid ? "ok" : "bad", verification.valid ? "Hash chain verified." : "The hash chain is broken. See the audit trail.");
    } catch (error) {
      notify("bad", failureText(error));
    } finally {
      verifying = false;
    }
    await render();
    document.querySelector<HTMLElement>('[data-action="verify"]')?.focus();
  } else if (action === "toggle-audit") {
    const seq = Number(target.dataset["seq"]);
    if (!Number.isInteger(seq)) return;
    if (auditExpanded.has(seq)) auditExpanded.delete(seq);
    else auditExpanded.add(seq);
    await render();
    document.querySelector<HTMLElement>(`[data-action="toggle-audit"][data-seq="${String(seq)}"]`)?.focus();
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
  // The audit event group is a filter on the loaded page: apply it at once and keep it for the session.
  if (event.target instanceof HTMLSelectElement && event.target.id === "audit-category") {
    sessionStorage.setItem("audit-category", event.target.value);
    void render();
    return;
  }
  const form = event.target instanceof HTMLSelectElement || event.target instanceof HTMLInputElement ? event.target.form : null;
  if (form === null || form.dataset["action"] !== "export") return;
  exportChoice = exportChoiceFromForm(formValues(form)) ?? exportChoice;
});
// Shell: the dimmed area closes the drawer, a click elsewhere closes the account menu, Escape closes either.
document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (target === null) return;
  if (target.closest("[data-close-nav]") !== null) setNav({ ...navState, drawerOpen: false, accountOpen: false }, "open-nav");
  else if (navState.accountOpen === true && target.closest(".account") === null) setNav({ ...navState, accountOpen: false });
});
document.addEventListener("keydown", (event) => {
  if (openDialog !== undefined) return;
  if (event.key === "Tab" && navState.drawerOpen === true && window.matchMedia("(max-width: 900px)").matches) {
    // The open drawer covers the page on small screens, so Tab stays inside it until it is closed.
    const drawer = document.getElementById("sidebar");
    const items = drawer === null ? [] : Array.from(drawer.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'));
    const first = items[0];
    const last = items[items.length - 1];
    if (drawer === null || first === undefined || last === undefined) return;
    const inside = drawer.contains(document.activeElement);
    if (event.shiftKey && (document.activeElement === first || !inside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !inside)) {
      event.preventDefault();
      first.focus();
    }
    return;
  }
  if (event.key !== "Escape") return;
  if (navState.accountOpen === true) setNav({ ...navState, accountOpen: false }, "toggle-account");
  else if (navState.drawerOpen === true) setNav({ ...navState, drawerOpen: false }, "open-nav");
});
window.addEventListener("hashchange", () => {
  paging = {};
  auditExpanded.clear();
  navState = { ...navState, drawerOpen: false, accountOpen: false };
  void render();
});
void render();
