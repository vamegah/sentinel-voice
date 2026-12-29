// Admin API client for the dashboard (T-052; contracts/openapi/admin.json). Uses fetch only, so the same code
// runs in the browser (same origin, the browser sends the sv_session cookie) and in Node tests (which pass the
// cookie as an extra header). Every request that changes state sends X-CSRF-Token from the session.
import type { AuditRecordData, ConfigView, NoticeData, Page, Role, SessionData, TicketDetail, TicketSummary, UserData, Verification } from "./render.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly detail: string | undefined,
  ) {
    super(`admin API answered ${String(status)}`);
    this.name = "ApiError";
  }
}

export interface ClientOptions {
  /** Base URL of the API; "/admin/api/v1" in the browser. */
  readonly base: string;
  readonly fetch?: typeof fetch;
  /** Extra headers on every request (tests pass the session cookie here). */
  readonly headers?: Readonly<Record<string, string>>;
}

type Query = Readonly<Record<string, string | undefined>>;

export class AdminClient {
  private csrf: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ClientOptions) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  private url(path: string, query: Query = {}): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") params.set(key, value);
    const search = params.toString();
    return `${this.options.base}${path}${search === "" ? "" : `?${search}`}`;
  }

  private async request<T>(method: string, path: string, options: { query?: Query; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ body: T; headers: Headers }> {
    const changes = method !== "GET";
    const response = await this.fetchImpl(this.url(path, options.query), {
      method,
      credentials: "same-origin",
      redirect: "error",
      headers: {
        accept: "application/json",
        ...this.options.headers,
        ...(changes && this.csrf !== undefined ? { "x-csrf-token": this.csrf } : {}),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    if (!response.ok) {
      let problem: { code?: unknown; detail?: unknown } = {};
      try {
        problem = JSON.parse(text) as { code?: unknown; detail?: unknown };
      } catch {
        // not a problem body
      }
      throw new ApiError(response.status, typeof problem.code === "string" ? problem.code : undefined, typeof problem.detail === "string" ? problem.detail : undefined);
    }
    return { body: (text === "" ? undefined : JSON.parse(text)) as T, headers: response.headers };
  }

  /** The current session; also keeps its CSRF token for later changes. */
  async session(): Promise<SessionData> {
    const session = (await this.request<SessionData>("GET", "/session")).body;
    this.csrf = session.csrf_token;
    return session;
  }

  async logout(): Promise<void> {
    await this.request("POST", "/session/logout");
    this.csrf = undefined;
  }

  async tickets(query: { status?: string; severity?: string; cursor?: string } = {}): Promise<Page<TicketSummary>> {
    return (await this.request<Page<TicketSummary>>("GET", "/tickets", { query })).body;
  }

  async ticket(reportId: string): Promise<TicketDetail> {
    return (await this.request<TicketDetail>("GET", `/tickets/${encodeURIComponent(reportId)}`)).body;
  }

  async audit(query: { reportId?: string; cursor?: string } = {}): Promise<Page<AuditRecordData>> {
    return (await this.request<Page<AuditRecordData>>("GET", "/audit", { query })).body;
  }

  async verify(): Promise<Verification> {
    return (await this.request<Verification>("GET", "/audit/verification")).body;
  }

  async notices(): Promise<Page<NoticeData>> {
    return (await this.request<Page<NoticeData>>("GET", "/notices")).body;
  }

  /** Settings with the ETag needed to change them. */
  async config(): Promise<{ view: ConfigView; etag: string }> {
    const result = await this.request<ConfigView>("GET", "/tenant/config");
    return { view: result.body, etag: result.headers.get("etag") ?? "" };
  }

  async saveConfig(changes: Readonly<Record<string, unknown>>, etag: string): Promise<{ view: ConfigView; etag: string }> {
    const result = await this.request<ConfigView>("PATCH", "/tenant/config", { body: changes, headers: { "if-match": etag } });
    return { view: result.body, etag: result.headers.get("etag") ?? "" };
  }

  /** An export file (T-056): its text, content type and the file name from Content-Disposition. */
  async exportFile(request: { kind: "tickets" | "audit"; format: "csv" | "json"; from?: string; to?: string }): Promise<{ text: string; type: string; fileName: string }> {
    const response = await this.fetchImpl(this.url("/exports"), {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      headers: {
        accept: request.format === "csv" ? "text/csv" : "application/json",
        ...this.options.headers,
        ...(this.csrf === undefined ? {} : { "x-csrf-token": this.csrf }),
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
    });
    const text = await response.text();
    if (!response.ok) {
      let problem: { code?: unknown; detail?: unknown } = {};
      try {
        problem = JSON.parse(text) as { code?: unknown; detail?: unknown };
      } catch {
        // not a problem body
      }
      throw new ApiError(response.status, typeof problem.code === "string" ? problem.code : undefined, typeof problem.detail === "string" ? problem.detail : undefined);
    }
    const disposition = response.headers.get("content-disposition") ?? "";
    const name = /filename="([A-Za-z0-9._-]{1,100})"/.exec(disposition)?.[1] ?? `sentinelvoice-${request.kind}.${request.format}`;
    return { text, type: response.headers.get("content-type") ?? "application/octet-stream", fileName: name };
  }

  async users(): Promise<Page<UserData>> {
    return (await this.request<Page<UserData>>("GET", "/users")).body;
  }

  async setRoles(userRef: string, roles: readonly Role[]): Promise<UserData> {
    return (await this.request<UserData>("PUT", `/users/${encodeURIComponent(userRef)}/roles`, { body: { roles } })).body;
  }

  async deletePersonalData(token: string): Promise<{ personal_values_deleted: number; employees_deleted: number; transcripts_deleted: number }> {
    return (await this.request<{ personal_values_deleted: number; employees_deleted: number; transcripts_deleted: number }>("POST", "/personal-data-deletions", { body: { token } })).body;
  }
}

/** Plain-language text for an API failure; never includes server details. */
export function failureText(error: unknown): string {
  if (!(error instanceof ApiError)) return "The dashboard could not reach the server. Try again.";
  if (error.status === 401) return "Your session ended. Sign in again.";
  if (error.status === 403) return "You are not allowed to do that.";
  if (error.status === 404) return "Not found.";
  if (error.status === 409) return error.detail ?? "That change conflicts with the current state.";
  if (error.status === 412) return "The settings changed since you opened them. Reload and try again.";
  if (error.status === 400) return "Some values are missing or invalid.";
  if (error.status === 422) return error.detail ?? "Too many rows. Narrow the time range.";
  return "Something went wrong on the server.";
}
