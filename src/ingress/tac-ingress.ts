// Telephony ingress on the Twilio Agent Connect SDK (T-031; requirements 4.5 and 6 Security; INT-03,
// INT-05, INT-09; contracts/openapi/ingress.json and contracts/asyncapi/conversation-relay.json).
//
// One multi-tenant TACServer serves every tenant from one set of URLs. For each request the SDK reads the
// Account SID, asks createTACInstanceCache for that tenant, and checks the request's X-Twilio-Signature
// with the tenant's auth token before any handler runs; an unknown Account SID or a bad or missing
// signature gets 403 (twilio-agent-connect 2.8.0, TACServer and TACInstanceCache). This module supplies:
// - the tenant lookup: TenantResolverPort, then the tenant's Twilio credentials through SecretsPort;
// - one VoiceChannel per tenant, whose TwiML speaks the tenant's consent text as the welcome greeting and
//   points <Connect action> at our own callback route (relay-callback.ts);
// - the mapping from voice channel callbacks to orchestrator events (relay-events.ts, dispatch.ts);
// - the orchestrator's telephony output for live calls (relay-output.ts).
// Relay tuning, reconnect and the call cap come from relay-config.ts and call-timer.ts (T-032).
// Keypad entries are assembled in the orchestrator; input.ts submits a partial entry after a pause (T-035).
// Admission limits run before any TwiML (T-037, abuse/admission.ts); the responder <Dial>, whisper and dial
// result are our own signed routes (T-040, handoff-routes.ts). The no-input timer (no-input.ts, decision
// 0015) raises a "silence" event when the caller says nothing after the agent's estimated end of speech.
import { TACServer, VoiceChannel, createLogger as createSdkLogger, createTACInstanceCache, type ConversationId, type TACInstanceCache } from "twilio-agent-connect";
import type { FastifyReply, FastifyRequest } from "fastify";
import { REJECT_TWIML, type AdmissionControl, type AdmissionResult } from "../abuse/admission.js";
import { IpFailureGuard } from "../abuse/ip-guard.js";
import { ExternalFailureError, TenantUnresolvedError } from "../errors/index.js";
import { errorFields, type Logger } from "../observability/log.js";
import { callRefFor, type HandleOutcome } from "../orchestrator/call-orchestrator.js";
import { promptText } from "../orchestrator/prompts.js";
import type { ClockPort } from "../ports/clock.js";
import type { IdPort } from "../ports/id.js";
import type { SecretsPort } from "../ports/secrets.js";
import type { SessionStorePort } from "../ports/session-store.js";
import type { ResolvedTenant, TenantResolverPort } from "../ports/tenant-resolver.js";
import { CallTimers, remainingMs, systemScheduler, type Scheduler } from "./call-timer.js";
import { CallEventDispatcher, type EventHandler } from "./dispatch.js";
import { KeypadPauseTimers } from "./input.js";
import { NoInputTimers } from "./no-input.js";
import { RELAY_CALLBACK_PATH, createRelayCallbackHandler } from "./relay-callback.js";
import { HANDOFF_DIAL_RESULT_PATH, HANDOFF_WHISPER_PATH, createHandoffRoutes } from "./handoff-routes.js";
import { badRequest, type HttpResult, type TwilioRequest } from "./verify.js";
import type { HandoffExecutor } from "../orchestrator/handoff.js";
import { CALL_TIME_LIMIT_TEXT, MAX_CALL_SECONDS, relaySettingsFor, relayTwimlOptions } from "./relay-config.js";
import { connectedEvent, dtmfEvent, interruptEvent, isPartialPromptMessage, isUsableCallSid, silenceEvent, speechEvent } from "./relay-events.js";
import type { LiveCallRegistry, RelaySink } from "./relay-output.js";
import type { OutboundAction } from "../ports/telephony.js";
import type { SignedBody } from "./signature.js";
import { USAGE_TRIGGER_PATH, createUsageTriggerRoute, type UsageTriggerDependencies } from "./usage-trigger.js";
import { UnknownAccountCache } from "./unknown-accounts.js";

/** The SDK's own action route. Unused: TwiML points Twilio at RELAY_CALLBACK_PATH instead. */
export const SDK_ACTION_PATH = "/tac/relay-action";
export const TWIML_PATH = "/twiml";
export const WEBSOCKET_PATH = "/ws";
/** Twilio webhooks are small; anything larger is refused before parsing. */
const BODY_LIMIT_BYTES = 64 * 1024;

export interface TacIngressDependencies {
  /** Public https origin Twilio calls (SENTINEL_PUBLIC_BASE_URL). Signatures are checked against it. */
  readonly publicBaseUrl: URL;
  readonly tenants: TenantResolverPort;
  readonly secrets: SecretsPort;
  readonly orchestrator: EventHandler;
  /** Must be the same instance the orchestrator uses as its telephony output. */
  readonly liveCalls: LiveCallRegistry;
  readonly ids: IdPort;
  readonly logger: Logger;
  /** Responder handoff (T-040): dial TwiML, whisper and dial result. */
  readonly handoff: HandoffExecutor;
  /** Abuse controls (T-037), checked on every incoming call after its signature check, before any TwiML. */
  readonly admission: AdmissionControl;
  /** Twilio UsageTrigger callback at /twilio/usage-trigger (T-071); the route is absent without it. */
  readonly usageTrigger?: Pick<UsageTriggerDependencies, "audit" | "idempotency" | "metrics" | "confirm">;
  /** The orchestrator's shared session store; read for the call start time behind the call cap. */
  readonly sessions: SessionStorePort;
  readonly clock: ClockPort;
  /** Per-call cap in seconds (SENTINEL_MAX_CALL_SECONDS; D-14 default 300). */
  readonly maxCallSeconds: number;
  /** Timer source for the call cap and the keypad pause. Default: real timers. */
  readonly scheduler?: Scheduler;
  /** Timer source for the no-input timer. Default: the scheduler above. Separate so tests can run each alone. */
  readonly noInputScheduler?: Scheduler;
  readonly host?: string;
  readonly port?: number;
  /**
   * Level of the SDK's own pino logger. Default "silent", because its records carry Account SIDs and the
   * contest rules keep Twilio identifiers out of logs (steering rule 50). Our structured logger covers ingress.
   */
  readonly sdkLogLevel?: "silent" | "error" | "warn";
  /**
   * Called after a verified callback reports a Conversation Relay session over, without waiting for it.
   * Used on hosts without a frequent scheduler for a best-effort ticket retry pass (decision 0016 D).
   */
  readonly onCallEnded?: () => void;
  /** Test hook: called after each event the orchestrator handled or failed to handle. */
  readonly onEventHandled?: (callSid: string, kind: string, outcome: HandleOutcome | undefined) => void;
  /** F-08 per-address failure limit on the Twilio routes. Default: a new guard on the clock above. */
  readonly ipGuard?: IpFailureGuard;
  /** F-08 unknown Account SIDs on our own routes. Default: a new cache on the clock above. */
  readonly unknownAccounts?: UnknownAccountCache;
}

export interface TacIngress {
  readonly server: TACServer;
  readonly cache: TACInstanceCache;
  /** Starts listening. Returns the bound port. */
  start(): Promise<number>;
  stop(): Promise<void>;
}

/** The SDK sink for one live call. In Conversation Relay-only mode the SDK's conversation ID is the call SID. */
function voiceSink(channel: VoiceChannel, callSid: string): RelaySink {
  const conversationId = callSid as ConversationId;
  return {
    sendText: (text) => channel.sendResponse(conversationId, text),
    sendEnd: async (handoffData) => {
      const socket = channel.getWebsocket(conversationId);
      if (socket !== null && socket.readyState === socket.OPEN) {
        // Shape per contracts/asyncapi/conversation-relay.json "end": no other fields (error 64107 otherwise).
        socket.send(JSON.stringify(handoffData === undefined ? { type: "end" } : { type: "end", handoffData }));
        return;
      }
      // No socket registered yet (no caller input so far): hang up through the Calls API instead.
      if (!(await channel.endCall(callSid))) throw new ExternalFailureError("telephony");
    },
  };
}

function signedBodyOf(request: { body: unknown; rawBody?: unknown }): SignedBody | undefined {
  if (typeof request.rawBody === "string") return { kind: "json", raw: request.rawBody };
  const body = request.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const params: Record<string, string> = {};
  for (const [name, value] of Object.entries(body)) {
    if (typeof value !== "string") return undefined;
    params[name] = value;
  }
  return { kind: "form", params };
}

export function createTacIngress(deps: TacIngressDependencies): TacIngress {
  if (process.env["TAC_ANALYTICS_DISABLED"] !== "true") throw new RangeError("TAC_ANALYTICS_DISABLED must be true (decision D-10)");
  const base = deps.publicBaseUrl;
  if (base.protocol !== "https:" || (base.pathname !== "/" && base.pathname !== "") || base.search !== "" || base.username !== "" || base.password !== "") {
    throw new RangeError("publicBaseUrl must be an https origin without path, query or credentials");
  }
  if (!Number.isInteger(deps.maxCallSeconds) || deps.maxCallSeconds < MAX_CALL_SECONDS.min || deps.maxCallSeconds > MAX_CALL_SECONDS.max) {
    throw new RangeError(`maxCallSeconds must be a whole number from ${String(MAX_CALL_SECONDS.min)} to ${String(MAX_CALL_SECONDS.max)}`);
  }
  const log = deps.logger.child({ fields: { route: "ingress" } });
  const dispatcher = new CallEventDispatcher(deps.orchestrator, deps.logger);
  const timers = new CallTimers(deps.scheduler ?? systemScheduler);
  const keypadPauses = new KeypadPauseTimers(deps.scheduler ?? systemScheduler);
  const noInput = new NoInputTimers(deps.noInputScheduler ?? deps.scheduler ?? systemScheduler);
  /** Sockets whose raw messages are already watched for partial prompts (a reconnect brings a new socket). */
  const watchedSockets = new WeakSet<object>();
  const actionUrl = `${base.origin}${RELAY_CALLBACK_PATH}`;

  const dispatch = (tenant: ResolvedTenant, callSid: string, event: Parameters<CallEventDispatcher["dispatch"]>[2]): void => {
    void dispatcher.dispatch(tenant, callSid, event).then((outcome) => deps.onEventHandled?.(callSid, event.kind, outcome));
  };

  const cache = createTACInstanceCache<ResolvedTenant>({
    logger: createSdkLogger({ level: deps.sdkLogLevel ?? "silent", name: "tac" }),
    getTACConfigurationForAccountSid: async (accountSid) => {
      let tenant: ResolvedTenant;
      try {
        tenant = await deps.tenants.resolveByAccountSid(accountSid, deps.ids.newId());
      } catch (error) {
        if (error instanceof TenantUnresolvedError) return undefined;
        throw error;
      }
      const credentials = tenant.config.twilio_credentials;
      const [authToken, apiKey, apiSecret] = await Promise.all([
        deps.secrets.resolve(tenant.context, credentials.auth_token_ref),
        deps.secrets.resolve(tenant.context, credentials.api_key_ref),
        deps.secrets.resolve(tenant.context, credentials.api_secret_ref),
      ]);
      return {
        config: {
          authToken,
          apiKey,
          apiSecret,
          phoneNumbers: [...tenant.config.phone_numbers],
          voicePublicDomain: base.host,
          voiceWebsocketPath: WEBSOCKET_PATH,
          voiceActionPath: SDK_ACTION_PATH,
        },
        context: tenant,
      };
    },
    configureTACInstance: (tac, _accountSid, tenant) => {
      // Throws ValidationError for out-of-range settings, which fails this tenant's build (the SDK answers 503).
      const settings = relaySettingsFor(tenant.config.relay, deps.maxCallSeconds);
      const greeting = promptText("consent", { consentText: tenant.config.consent_text, missing: [], slots: {} });
      const channel = new VoiceChannel(tac, { defaultTwimlOptions: relayTwimlOptions(settings, { welcomeGreeting: greeting, actionUrl }) });
      tac.registerChannel(channel);
      const tenantId = tenant.context.tenantId;

      const startCallCap = async (callSid: string): Promise<void> => {
        const callRef = callRefFor(tenantId, callSid);
        if (timers.has(callRef)) return;
        const stored = await deps.sessions.getCall(dispatcher.contextFor(tenant, callSid), callSid);
        if (stored === undefined) return;
        timers.start(callRef, remainingMs(stored.session.startedAt, deps.clock.now(), settings.maxCallSeconds), () => {
          void dispatcher.after(tenant, callSid, async () => {
            if (!deps.liveCalls.has(callRef)) return;
            log.info("ingress.call_time_limit", { tenant_ref: tenant.context.tenantRef });
            await deps.liveCalls.send(callRef, { kind: "say", text: CALL_TIME_LIMIT_TEXT });
            await deps.liveCalls.send(callRef, { kind: "end" });
          });
        });
      };

      const onSilence = (callSid: string): void => {
        if (!deps.liveCalls.has(callRefFor(tenantId, callSid))) return;
        dispatch(tenant, callSid, silenceEvent(deps.ids));
      };
      const watchOutput = (callSid: string) => (action: OutboundAction): void => {
        const callRef = callRefFor(tenantId, callSid);
        if (action.kind === "say") noInput.spoke(callRef, action.text, deps.clock.now().getTime(), () => onSilence(callSid));
        else if (action.kind === "end") noInput.cancel(callRef);
      };

      channel.on("setup", ({ callSid }: { callSid: string }) => {
        if (!isUsableCallSid(callSid)) return;
        deps.liveCalls.open(callRefFor(tenantId, callSid), voiceSink(channel, callSid), { welcomeGreeting: greeting, onOutput: watchOutput(callSid) });
        const event = connectedEvent(deps.ids);
        void dispatcher
          .dispatch(tenant, callSid, event)
          .then((outcome) => {
            deps.onEventHandled?.(callSid, event.kind, outcome);
            return startCallCap(callSid);
          })
          .catch((error: unknown) => {
            log.error("ingress.call_cap_failed", errorFields(error));
          });
      });
      channel.on("webSocketConnected", ({ conversationId }: { conversationId: string }) => {
        if (!isUsableCallSid(conversationId)) return;
        // Partial prompts (caller still speaking) stop the no-input timer. The SDK drops them without a
        // callback, so they are read from the call's socket, which the SDK registers at this point.
        const socket = channel.getWebsocket(conversationId as ConversationId);
        if (socket !== null && !watchedSockets.has(socket)) {
          watchedSockets.add(socket);
          const callRef = callRefFor(tenantId, conversationId);
          socket.on("message", (data: unknown) => {
            if (isPartialPromptMessage(data)) noInput.cancel(callRef);
          });
        }
        void dispatcher.after(tenant, conversationId, () => {
          deps.liveCalls.markConnected(callRefFor(tenantId, conversationId)).catch((error: unknown) => {
            log.warn("ingress.queued_text_failed", errorFields(error));
          });
        });
      });
      channel.on("prompt", ({ conversationId, transcript }: { conversationId: string; transcript: string }) => {
        if (!isUsableCallSid(conversationId)) return;
        const callRef = callRefFor(tenantId, conversationId);
        const event = speechEvent(deps.ids, transcript);
        if (event === undefined) {
          // An empty turn gets no answer, so the caller's silence is measured again from now.
          noInput.spoke(callRef, "", deps.clock.now().getTime(), () => onSilence(conversationId));
          return;
        }
        noInput.cancel(callRef);
        keypadPauses.cancel(callRef);
        dispatch(tenant, conversationId, event);
      });
      channel.onDtmf(({ callSid, digit }) => {
        if (!isUsableCallSid(callSid)) return;
        const event = dtmfEvent(deps.ids, digit);
        if (event === undefined) return;
        noInput.cancel(callRefFor(tenantId, callSid));
        dispatch(tenant, callSid, event);
        keypadPauses.keyPressed(callRefFor(tenantId, callSid), digit, () => {
          // The pause submits a partial entry; with nothing typed, the orchestrator ignores it.
          const submit = dtmfEvent(deps.ids, "#");
          if (submit !== undefined) dispatch(tenant, callSid, submit);
        });
      });
      channel.on("interrupt", ({ conversationId }: { conversationId: string }) => {
        if (!isUsableCallSid(conversationId)) return;
        noInput.cancel(callRefFor(tenantId, conversationId));
        dispatch(tenant, conversationId, interruptEvent(deps.ids));
      });
      channel.on("webSocketDisconnected", ({ conversationId }: { conversationId: string }) => {
        if (!isUsableCallSid(conversationId)) return;
        // The call's outcome arrives with the <Connect action> callback; here the socket is only released.
        void dispatcher.after(tenant, conversationId, () => {
          const callRef = callRefFor(tenantId, conversationId);
          deps.liveCalls.close(callRef);
          // A reconnect on any instance starts the cap again from the stored call start.
          timers.cancel(callRef);
          keypadPauses.cancel(callRef);
          noInput.cancel(callRef);
        });
      });
    },
  });

  const server = new TACServer({
    getTAC: cache.getTAC,
    host: deps.host ?? "0.0.0.0",
    port: deps.port ?? 8000,
    // F-08 (INT-52): request.ip is the client address from X-Forwarded-For only when the peer is loopback, which is
    // where Caddy runs (deploy/aws); Caddy ignores a client's own X-Forwarded-For. Any other peer is used as is.
    fastify: { logger: false, bodyLimit: BODY_LIMIT_BYTES, trustProxy: "loopback" },
    voiceWebsocketPath: WEBSOCKET_PATH,
    voiceActionPath: SDK_ACTION_PATH,
    webhookPaths: { twiml: TWIML_PATH },
  });

  // Admission (T-037) runs on POST /twiml after the SDK's own preHandler, which checks the signature with the
  // tenant's auth token and answers 403 on failure. Fastify stops at the first hook that replies, so only
  // verified requests reach this check and can count against a caller's limit.
  const admissionCheck = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const body = (typeof request.body === "object" && request.body !== null ? request.body : {}) as Record<string, unknown>;
    const accountSid = body["AccountSid"];
    const callSid = body["CallSid"];
    const from = body["From"];
    let result: AdmissionResult;
    try {
      if (typeof accountSid !== "string" || !isUsableCallSid(callSid) || typeof from !== "string") throw new RangeError("incomplete voice request");
      const tenant = await deps.tenants.resolveByAccountSid(accountSid, deps.ids.newId());
      result = await deps.admission.admit(dispatcher.contextFor(tenant, callSid), tenant.config, { callSid, from });
    } catch (error) {
      // Fails closed: without the shared store no call could run anyway, and an unbilled rejection is safest.
      log.error("abuse.admission_failed", errorFields(error));
      result = { admitted: false, reason: "tenant_at_capacity" };
    }
    if (!result.admitted) await reply.code(200).type("text/xml").send(REJECT_TWIML);
  };
  // The SDK checks signatures against a URL built from X-Forwarded-Proto and X-Forwarded-Host (or Host).
  // Pin both to the configured public URL on every request, so the checked URL is the one Twilio was given
  // (INT-09) whatever a tunnel or proxy forwards, and a request cannot choose it.
  server.fastify.addHook("onRequest", (request, _reply, done) => {
    request.headers["x-forwarded-host"] = base.host;
    request.headers["x-forwarded-proto"] = "https";
    done();
  });
  // F-08: refused requests (400 or 403) on the Twilio routes count against their address; an address at the limit
  // gets 429 before body parsing, tenant lookup or signature check. Signed requests that pass never count.
  const ipGuard = deps.ipGuard ?? new IpFailureGuard(deps.clock);
  const twilioPaths = new Set([TWIML_PATH, WEBSOCKET_PATH, RELAY_CALLBACK_PATH, HANDOFF_WHISPER_PATH, HANDOFF_DIAL_RESULT_PATH, USAGE_TRIGGER_PATH]);
  const isTwilioPath = (url: string): boolean => twilioPaths.has(url.split("?")[0] ?? url);
  const ipLimit = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!ipGuard.isLimited(request.ip)) return;
    log.warn("ingress.ip_limited", { http_status: 429 });
    await reply.code(429).type("text/plain").send("Too many requests");
  };
  // HTTP routes: before body parsing. The WebSocket upgrade: first in preValidation (onRoute below), where the
  // SDK refuses upgrades too; a reply from onRequest leaves the upgrade socket open.
  server.fastify.addHook("onRequest", async (request, reply) => {
    if (isTwilioPath(request.url) && (request.url.split("?")[0] ?? "") !== WEBSOCKET_PATH) await ipLimit(request, reply);
  });
  server.fastify.addHook("onResponse", (request, reply, done) => {
    if (isTwilioPath(request.url) && (reply.statusCode === 400 || reply.statusCode === 403)) ipGuard.recordFailure(request.ip);
    done();
  });
  server.fastify.addHook("onRoute", (route) => {
    if (route.url !== WEBSOCKET_PATH) return;
    const existing = route.preValidation === undefined ? [] : Array.isArray(route.preValidation) ? route.preValidation : [route.preValidation];
    route.preValidation = [ipLimit, ...existing];
  });
  server.fastify.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (route.url !== TWIML_PATH || !methods.includes("POST")) return;
    const existing = route.preHandler === undefined ? [] : Array.isArray(route.preHandler) ? route.preHandler : [route.preHandler];
    route.preHandler = [...existing, admissionCheck];
  });

  const handoffUrls = { whisperUrl: `${base.origin}${HANDOFF_WHISPER_PATH}`, dialResultUrl: `${base.origin}${HANDOFF_DIAL_RESULT_PATH}` };
  const verifyDeps = { publicBaseUrl: base, tenants: deps.tenants, secrets: deps.secrets, ids: deps.ids, unknownAccounts: deps.unknownAccounts ?? new UnknownAccountCache(deps.clock) };
  const handleCallback = createRelayCallbackHandler({
    ...verifyDeps,
    onSessionEnded: async (tenant, callSid) => {
      await deps.admission.release(dispatcher.contextFor(tenant, callSid), callSid);
      deps.onCallEnded?.();
    },
    // In the call's queue, so the dial sees the session the escalation wrote.
    onHandoff: (tenant, call) => dispatcher.run(tenant, call.callSid, (context) => deps.handoff.dialTwiml(context, tenant.config, call, handoffUrls)),
    dispatcher,
    logger: deps.logger,
  });
  const handoffRoutes = createHandoffRoutes({
    ...verifyDeps,
    logger: deps.logger,
    whisper: (tenant, parentCallSid) =>
      parentCallSid === undefined
        ? deps.handoff.whisperTwiml(tenant.context, tenant.config, undefined)
        : dispatcher.run(tenant, parentCallSid, (context) => deps.handoff.whisperTwiml(context, tenant.config, parentCallSid)),
    dialResult: (tenant, call) => dispatcher.run(tenant, call.callSid, (context) => deps.handoff.dialResult(context, tenant.config, call)),
  });
  const twilioRoute = (path: string, handle: (request: TwilioRequest) => Promise<HttpResult>): void => {
    server.fastify.post(path, { bodyLimit: BODY_LIMIT_BYTES }, async (request, reply) => {
      const body = signedBodyOf(request as { body: unknown; rawBody?: unknown });
      const signature = request.headers["x-twilio-signature"];
      const result = body === undefined ? badRequest : await handle({ url: request.url, signature: typeof signature === "string" ? signature : undefined, body });
      return reply.code(result.status).type(result.contentType).send(result.body);
    });
  };
  twilioRoute(RELAY_CALLBACK_PATH, handleCallback);
  twilioRoute(HANDOFF_WHISPER_PATH, handoffRoutes.whisper);
  twilioRoute(HANDOFF_DIAL_RESULT_PATH, handoffRoutes.dialResult);
  // Spend alarm receiver (T-071): alert only, never blocks calls.
  if (deps.usageTrigger !== undefined) twilioRoute(USAGE_TRIGGER_PATH, createUsageTriggerRoute({ ...verifyDeps, ...deps.usageTrigger, logger: deps.logger }));

  return {
    server,
    cache,
    async start() {
      await server.start();
      const address = server.fastify.server.address();
      return typeof address === "object" && address !== null ? address.port : (deps.port ?? 8000);
    },
    async stop() {
      await server.stop();
      await cache.shutdown();
    },
  };
}
