// <Connect action> callback when a Conversation Relay session ends (T-031; contracts/openapi/ingress.json
// operation relaySessionEnded, INT-28). SentinelVoice serves this route itself instead of the TAC SDK's
// action route, because the SDK's handler answers "OK" and the handoff (D-01, T-040) needs our own TwiML.
//
// The request is verified first (verify.ts: Account SID, tenant, signature over the configured public URL;
// an unknown tenant gets the same 403 as a bad signature), then the payload is validated. A session that
// ended with HandoffData is answered with the responder <Dial> from the handoff executor
// (src/orchestrator/handoff.ts); every other end is an "ended" event for the orchestrator and a hang-up.
import { z } from "zod";
import type { Logger } from "../observability/log.js";
import type { IdPort } from "../ports/id.js";
import type { SecretsPort } from "../ports/secrets.js";
import type { ResolvedTenant, TenantResolverPort } from "../ports/tenant-resolver.js";
import type { CallEventDispatcher } from "./dispatch.js";
import { isUsableCallSid, sessionEndedEvent } from "./relay-events.js";
import { badRequest, verifyTwilioRequest, type HttpResult, type TwilioRequest } from "./verify.js";

export type { HttpResult } from "./verify.js";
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
  To: optionalText,
  ErrorCode: optionalText,
  ErrorMessage: optionalText,
});

export type RelayCallbackRequest = TwilioRequest;

export interface RelayCallbackDependencies {
  readonly publicBaseUrl: URL;
  readonly tenants: TenantResolverPort;
  readonly secrets: SecretsPort;
  readonly dispatcher: CallEventDispatcher;
  readonly ids: IdPort;
  readonly logger: Logger;
  /** Called once a verified callback reports the session over, for example to give back a concurrency slot (T-037). */
  readonly onSessionEnded?: (tenant: ResolvedTenant, callSid: string) => Promise<void>;
  /** TwiML for a session that ended with handoff data (the responder <Dial>, T-040). Without it the call ends. */
  readonly onHandoff?: (tenant: ResolvedTenant, call: { callSid: string; to: string | undefined; handoffData: string }) => Promise<string>;
}

/** Ends the call. */
export const hangupTwiml = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

export function createRelayCallbackHandler(deps: RelayCallbackDependencies): (request: RelayCallbackRequest) => Promise<HttpResult> {
  return async (request) => {
    const log = deps.logger.child({ fields: { route: RELAY_CALLBACK_PATH } });
    const verified = await verifyTwilioRequest(deps, request, log);
    if (!verified.ok) return verified.result;
    const { tenant } = verified;
    const parsed = callbackSchema.safeParse(verified.fields);
    if (!parsed.success) {
      log.warn("ingress.callback_invalid", { http_status: 400, tenant_ref: tenant.context.tenantRef });
      return badRequest;
    }
    const payload = parsed.data;
    // Every SessionStatus means the Conversation Relay session is over (INT-28).
    await deps.onSessionEnded?.(tenant, payload.CallSid);
    if (payload.SessionStatus === "ended" && payload.HandoffData !== undefined) {
      if (deps.onHandoff === undefined) return { status: 200, contentType: "text/xml", body: hangupTwiml };
      const twiml = await deps.onHandoff(tenant, { callSid: payload.CallSid, to: payload.To, handoffData: payload.HandoffData });
      return { status: 200, contentType: "text/xml", body: twiml };
    }
    await deps.dispatcher.dispatch(
      tenant,
      payload.CallSid,
      sessionEndedEvent({ callSid: payload.CallSid, sessionStatus: payload.SessionStatus, ...(payload.SessionId === undefined ? {} : { sessionId: payload.SessionId }) }),
    );
    return { status: 200, contentType: "text/xml", body: hangupTwiml };
  };
}
