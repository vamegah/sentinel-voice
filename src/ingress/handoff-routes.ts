// Twilio requests during a responder handoff (T-040; contracts/openapi/ingress.json): the <Number url>
// whisper for the responder's leg and the <Dial action> result for the caller's call. Both are verified like
// every Twilio request (verify.ts) before the handoff executor (src/orchestrator/handoff.ts) runs.
import { z } from "zod";
import type { Logger } from "../observability/log.js";
import type { ResolvedTenant } from "../ports/tenant-resolver.js";
import { isUsableCallSid } from "./relay-events.js";
import { badRequest, verifyTwilioRequest, type HttpResult, type TwilioRequest, type VerifyDependencies } from "./verify.js";

export const HANDOFF_WHISPER_PATH = "/handoff/whisper";
export const HANDOFF_DIAL_RESULT_PATH = "/handoff/dial-result";

const whisperSchema = z.looseObject({ CallSid: z.string().refine(isUsableCallSid), ParentCallSid: z.string().refine(isUsableCallSid).optional() });
const dialResultSchema = z.looseObject({ CallSid: z.string().refine(isUsableCallSid), DialCallStatus: z.string().max(32) });

export interface HandoffRouteDependencies extends VerifyDependencies {
  readonly logger: Logger;
  readonly whisper: (tenant: ResolvedTenant, parentCallSid: string | undefined) => Promise<string>;
  readonly dialResult: (tenant: ResolvedTenant, call: { callSid: string; dialCallStatus: string }) => Promise<string>;
}

const xml = (body: string): HttpResult => ({ status: 200, contentType: "text/xml", body });

export function createHandoffRoutes(deps: HandoffRouteDependencies): {
  whisper: (request: TwilioRequest) => Promise<HttpResult>;
  dialResult: (request: TwilioRequest) => Promise<HttpResult>;
} {
  return {
    async whisper(request) {
      const log = deps.logger.child({ fields: { route: HANDOFF_WHISPER_PATH } });
      const verified = await verifyTwilioRequest(deps, request, log);
      if (!verified.ok) return verified.result;
      const parsed = whisperSchema.safeParse(verified.fields);
      if (!parsed.success) return badRequest;
      return xml(await deps.whisper(verified.tenant, parsed.data.ParentCallSid));
    },
    async dialResult(request) {
      const log = deps.logger.child({ fields: { route: HANDOFF_DIAL_RESULT_PATH } });
      const verified = await verifyTwilioRequest(deps, request, log);
      if (!verified.ok) return verified.result;
      const parsed = dialResultSchema.safeParse(verified.fields);
      if (!parsed.success) return badRequest;
      return xml(await deps.dialResult(verified.tenant, { callSid: parsed.data.CallSid, dialCallStatus: parsed.data.DialCallStatus }));
    },
  };
}
