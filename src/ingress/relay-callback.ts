// <Connect action> callback when a Conversation Relay session ends (T-031; contracts/openapi/ingress.json
// operation relaySessionEnded, INT-28). SentinelVoice serves this route itself instead of the TAC SDK's
// action route, because the SDK's handler answers "OK" and the handoff (D-01, T-040) needs our own TwiML.
//
// Order of checks: Account SID shape, tenant lookup, signature with that tenant's auth token over the
// configured public URL, then payload validation. Every authentication failure answers 403 with the same
// body, so an unknown tenant cannot be told apart from a bad signature. Nothing is handled before the
// signature is verified.
import { z } from "zod";
import { TenantUnresolvedError } from "../errors/index.js";
import { errorFields, type Logger } from "../observability/log.js";
import type { IdPort } from "../ports/id.js";
import type { SecretsPort } from "../ports/secrets.js";
import type { ResolvedTenant, TenantResolverPort } from "../ports/tenant-resolver.js";
import type { CallEventDispatcher } from "./dispatch.js";
import { isUsableCallSid, sessionEndedEvent } from "./relay-events.js";
import { isValidTwilioSignature, type SignedBody } from "./signature.js";

export const RELAY_CALLBACK_PATH = "/conversation-relay-callback";

const accountSidPattern = /^AC[0-9a-fA-F]{32}$/;
const optionalText = z.string().max(4096).optional();

/** Contract fields (RelayCallback schema). Twilio may add parameters, so unknown ones are kept. */
const callbackSchema = z.looseObject({
  AccountSid: z.string().regex(accountSidPattern),
  CallSid: z.string().refine(isUsableCallSid),
  SessionStatus: z.enum(["ended", "failed", "completed"]),
  SessionId: z.string().max(64).optional(),
  SessionDuration: optionalText,
  HandoffData: optionalText,
  ErrorCode: optionalText,
  ErrorMessage: optionalText,
});

export interface RelayCallbackRequest {
  /** Path and query exactly as received, for example "/conversation-relay-callback?x=1". */
  readonly url: string;
  readonly signature: string | undefined;
  readonly body: SignedBody;
}

export interface HttpResult {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export interface RelayCallbackDependencies {
  readonly publicBaseUrl: URL;
  readonly tenants: TenantResolverPort;
  readonly secrets: SecretsPort;
  readonly dispatcher: CallEventDispatcher;
  readonly ids: IdPort;
  readonly logger: Logger;
  /** Called once a verified callback reports the session over, for example to give back a concurrency slot (T-037). */
  readonly onSessionEnded?: (tenant: ResolvedTenant, callSid: string) => Promise<void>;
}

const forbidden: HttpResult = { status: 403, contentType: "text/plain", body: "Forbidden" };
const unavailable: HttpResult = { status: 503, contentType: "text/plain", body: "Service unavailable" };
const badRequest: HttpResult = { status: 400, contentType: "text/plain", body: "Bad request" };
/** Ends the call. The handoff <Dial> for SessionStatus ended with HandoffData is T-040 (D-01). */
export const hangupTwiml = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

function bodyFields(body: SignedBody): Record<string, unknown> | undefined {
  if (body.kind === "form") return body.params;
  try {
    const parsed: unknown = JSON.parse(body.raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function createRelayCallbackHandler(deps: RelayCallbackDependencies): (request: RelayCallbackRequest) => Promise<HttpResult> {
  return async (request) => {
    const log = deps.logger.child({ fields: { route: RELAY_CALLBACK_PATH } });
    const fields = bodyFields(request.body);
    const accountSid = fields?.["AccountSid"];
    if (typeof accountSid !== "string" || !accountSidPattern.test(accountSid) || request.signature === undefined) {
      log.warn("ingress.callback_rejected", { http_status: 403 });
      return forbidden;
    }

    let tenant: ResolvedTenant;
    let authToken: string;
    try {
      tenant = await deps.tenants.resolveByAccountSid(accountSid, deps.ids.newId());
      authToken = await deps.secrets.resolve(tenant.context, tenant.config.twilio_credentials.auth_token_ref);
    } catch (error) {
      if (error instanceof TenantUnresolvedError) {
        log.warn("ingress.callback_rejected", { http_status: 403 });
        return forbidden;
      }
      log.error("ingress.callback_unavailable", { http_status: 503, ...errorFields(error) });
      return unavailable;
    }

    const url = `${deps.publicBaseUrl.origin}${request.url}`;
    if (!isValidTwilioSignature(authToken, request.signature, url, request.body)) {
      log.warn("ingress.callback_rejected", { http_status: 403, tenant_ref: tenant.context.tenantRef });
      return forbidden;
    }

    const parsed = callbackSchema.safeParse(fields);
    if (!parsed.success) {
      log.warn("ingress.callback_invalid", { http_status: 400, tenant_ref: tenant.context.tenantRef });
      return badRequest;
    }
    const payload = parsed.data;
    // Every SessionStatus means the Conversation Relay session is over (INT-28).
    await deps.onSessionEnded?.(tenant, payload.CallSid);
    if (payload.SessionStatus === "ended" && payload.HandoffData !== undefined) {
      // The responder <Dial> is T-040 (D-01). Until then the session stays in its handoff state and the call ends.
      log.warn("ingress.handoff_dial_not_built", { tenant_ref: tenant.context.tenantRef, status: payload.SessionStatus });
      return { status: 200, contentType: "text/xml", body: hangupTwiml };
    }
    await deps.dispatcher.dispatch(
      tenant,
      payload.CallSid,
      sessionEndedEvent({ callSid: payload.CallSid, sessionStatus: payload.SessionStatus, ...(payload.SessionId === undefined ? {} : { sessionId: payload.SessionId }) }),
    );
    return { status: 200, contentType: "text/xml", body: hangupTwiml };
  };
}
