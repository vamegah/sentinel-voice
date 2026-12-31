// Verification of Twilio requests to SentinelVoice's own routes (T-031, shared since T-040): the
// <Connect action> callback, the handoff whisper and the <Dial action> result. Order: Account SID shape,
// the cache of Account SIDs that matched no tenant (F-08, unknown-accounts.ts), tenant lookup, the tenant's auth token through SecretsPort, the X-Twilio-Signature check with the Twilio SDK
// over the configured public URL (INT-09). Nothing runs before the signature is verified, and an unknown
// tenant gets the same 403 as a bad signature.
import { TenantUnresolvedError } from "../errors/index.js";
import { errorFields, type Logger } from "../observability/log.js";
import type { IdPort } from "../ports/id.js";
import type { SecretsPort } from "../ports/secrets.js";
import type { ResolvedTenant, TenantResolverPort } from "../ports/tenant-resolver.js";
import { isValidTwilioSignature, type SignedBody } from "./signature.js";
import type { UnknownAccountCache } from "./unknown-accounts.js";

export interface HttpResult {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export interface TwilioRequest {
  /** Path and query exactly as received. */
  readonly url: string;
  readonly signature: string | undefined;
  readonly body: SignedBody;
}

export interface VerifyDependencies {
  readonly publicBaseUrl: URL;
  readonly tenants: TenantResolverPort;
  readonly secrets: SecretsPort;
  readonly ids: IdPort;
  /** F-08: Account SIDs that matched no tenant, answered 403 without a lookup for a while. */
  readonly unknownAccounts?: UnknownAccountCache;
}

export const forbidden: HttpResult = { status: 403, contentType: "text/plain", body: "Forbidden" };
export const unavailable: HttpResult = { status: 503, contentType: "text/plain", body: "Service unavailable" };
export const badRequest: HttpResult = { status: 400, contentType: "text/plain", body: "Bad request" };

const accountSidPattern = /^AC[0-9a-fA-F]{32}$/;

/** The request's fields: form parameters, or the top-level object of a JSON body. */
export function bodyFields(body: SignedBody): Record<string, unknown> | undefined {
  if (body.kind === "form") return body.params;
  try {
    const parsed: unknown = JSON.parse(body.raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export type Verified = { readonly ok: true; readonly tenant: ResolvedTenant; readonly fields: Record<string, unknown> } | { readonly ok: false; readonly result: HttpResult };

export async function verifyTwilioRequest(deps: VerifyDependencies, request: TwilioRequest, log: Logger): Promise<Verified> {
  const fields = bodyFields(request.body);
  const accountSid = fields?.["AccountSid"];
  if (fields === undefined || typeof accountSid !== "string" || !accountSidPattern.test(accountSid) || request.signature === undefined) {
    log.warn("ingress.request_rejected", { http_status: 403 });
    return { ok: false, result: forbidden };
  }
  if (deps.unknownAccounts?.has(accountSid) === true) {
    log.warn("ingress.request_rejected", { http_status: 403 });
    return { ok: false, result: forbidden };
  }
  let tenant: ResolvedTenant;
  let authToken: string;
  try {
    tenant = await deps.tenants.resolveByAccountSid(accountSid, deps.ids.newId());
    authToken = await deps.secrets.resolve(tenant.context, tenant.config.twilio_credentials.auth_token_ref);
  } catch (error) {
    if (error instanceof TenantUnresolvedError) {
      deps.unknownAccounts?.remember(accountSid);
      log.warn("ingress.request_rejected", { http_status: 403 });
      return { ok: false, result: forbidden };
    }
    log.error("ingress.request_unavailable", { http_status: 503, ...errorFields(error) });
    return { ok: false, result: unavailable };
  }
  if (!isValidTwilioSignature(authToken, request.signature, `${deps.publicBaseUrl.origin}${request.url}`, request.body)) {
    log.warn("ingress.request_rejected", { http_status: 403, tenant_ref: tenant.context.tenantRef });
    return { ok: false, result: forbidden };
  }
  return { ok: true, tenant, fields };
}
