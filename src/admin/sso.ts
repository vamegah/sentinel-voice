// Dashboard sign-in with OIDC and SAML (T-051; contracts/openapi/admin.json; decision 0013). The routes carry the
// tenant's public token because no session exists yet (decision 0013 B); everything else comes from that
// tenant's stored `sso` config. On success the user is found or created by a hash of issuer and subject, with
// no roles at first (decision 0011 D), a session is created with the T-050 rules and the browser is sent to the
// fixed path /admin/. Any failure answers 401 or 404 without saying why; the reason is only logged as a code.
//
// OIDC (openid-client 6.9.1): authorization code flow with PKCE (S256), state and nonce. The state is a
//   single-use database entry holding the verifier and nonce; openid-client checks the ID token's signature,
//   issuer, audience, expiry and nonce.
// SAML (@node-saml/node-saml 5.2.0): the response and the assertion must be signed by the tenant's IdP key; the
//   issuer, audience, recipient, time window and InResponseTo (single use, from the database) are checked, and
//   an assertion ID is accepted once. node-saml 5.1.0 and later read the profile from the verified XML only
//   (CVE-2025-54369, CVE-2025-54419).
// Neither flow has been tried against a real identity provider (INT-25 UNVERIFIED); tests use a fake issuer and
// synthetic signed assertions.
import { createHash } from "node:crypto";
import { SAML, ValidateInResponseTo } from "@node-saml/node-saml";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as oidc from "openid-client";
import { errorFields, type Logger } from "../observability/log.js";
import type { PostgresAdminStore } from "../persistence/admin.js";
import { SSO_STATE_TTL_MS, type PostgresSsoStates } from "../persistence/sso.js";
import type { ClockPort } from "../ports/clock.js";
import type { IdPort } from "../ports/id.js";
import type { SecretsPort } from "../ports/secrets.js";
import type { TenantConfig } from "../tenancy/config.js";
import type { TenantContext } from "../tenancy/context.js";
import { problems } from "./problem.js";
import { hashSessionId, newSessionSecrets, SESSION_ABSOLUTE_MS, sessionCookie } from "./session.js";

export interface SsoDependencies {
  readonly states: PostgresSsoStates;
  readonly store: Pick<PostgresAdminStore, "signIn" | "createSession">;
  readonly secrets: SecretsPort;
  /** Public origin of the admin API (SENTINEL_ADMIN_PUBLIC_URL); callback URLs are built from it only. */
  readonly publicUrl: URL;
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly logger: Logger;
}

/** Where the browser goes after signing in. Fixed, so there is no open redirect. */
export const AFTER_SIGN_IN_PATH = "/admin/";
const tokenPattern = /^tok_[A-Za-z0-9]{16,64}$/;
const DISCOVERY_TTL_MS = 10 * 60_000;
const FORM_BODY_LIMIT_BYTES = 256 * 1024;

type OidcSso = Extract<NonNullable<TenantConfig["sso"]>, { kind: "oidc" }>;
type SamlSso = Extract<NonNullable<TenantConfig["sso"]>, { kind: "saml" }>;

function subjectHash(kind: "oidc" | "saml", issuer: string, subject: string): string {
  return createHash("sha256").update(`${kind}|${issuer}|${subject}`).digest("hex");
}

export function registerSso(app: FastifyInstance, prefix: string, deps: SsoDependencies): void {
  const log = deps.logger.child({ fields: { route: "admin.sso" } });
  const discovered = new Map<string, { config: oidc.Configuration; at: number }>();
  const base = (tenantRef: string) => `${deps.publicUrl.origin}${prefix}/sso/${tenantRef}`;

  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: FORM_BODY_LIMIT_BYTES }, (_request, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(typeof body === "string" ? body : body.toString("utf8"))));
  });

  async function tenantFor(request: FastifyRequest, kind?: "oidc" | "saml") {
    const tenantRef = (request.params as { tenantRef?: string }).tenantRef ?? "";
    if (!tokenPattern.test(tenantRef)) throw problems.notFound();
    const tenant = await deps.states.resolveTenantByRef(tenantRef, deps.ids.newId());
    const sso = tenant?.config.sso;
    if (tenant === undefined || sso === undefined || (kind !== undefined && sso.kind !== kind)) throw problems.notFound();
    return { context: tenant.context, sso, tenantRef };
  }

  async function oidcConfig(context: TenantContext, sso: OidcSso): Promise<oidc.Configuration> {
    const key = `${context.tenantId}|${sso.issuer}|${sso.client_id}`;
    const cached = discovered.get(key);
    const now = deps.clock.now().getTime();
    if (cached !== undefined && now - cached.at < DISCOVERY_TTL_MS) return cached.config;
    const secret = await deps.secrets.resolve(context, sso.client_secret_ref);
    // http is possible only for 127.0.0.1 and localhost (isSsoUrl in the tenant config).
    const insecure = new URL(sso.issuer).protocol === "http:";
    // enableNonRepudiationChecks: openid-client does not check ID token signatures from the token endpoint by
    // default (TLS authenticates the issuer); this turns the check on against the issuer's jwks_uri.
    const execute = insecure ? [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks] : [oidc.enableNonRepudiationChecks];
    const config = await oidc.discovery(new URL(sso.issuer), sso.client_id, undefined, oidc.ClientSecretPost(secret), { execute });
    discovered.set(key, { config, at: now });
    return config;
  }

  function saml(context: TenantContext, tenantRef: string, sso: SamlSso): SAML {
    const entityId = `${base(tenantRef)}/saml`;
    return new SAML({
      callbackUrl: `${base(tenantRef)}/saml/acs`,
      entryPoint: sso.idp_sso_url,
      issuer: entityId,
      audience: entityId,
      idpCert: sso.idp_cert,
      idpIssuer: sso.idp_entity_id,
      wantAssertionsSigned: true,
      wantAuthnResponseSigned: true,
      validateInResponseTo: ValidateInResponseTo.always,
      requestIdExpirationPeriodMs: SSO_STATE_TTL_MS,
      rejectReplayedAssertions: true,
      acceptedClockSkewMs: 60_000,
      disableRequestedAuthnContext: true,
      cacheProvider: deps.states.samlCache(context),
    });
  }

  async function startSession(context: TenantContext, hash: string, reply: FastifyReply): Promise<FastifyReply> {
    const now = deps.clock.now();
    const userRef = await deps.store.signIn(context, { subjectHash: hash, newUserRef: `tok_${deps.ids.newId().replace(/-/g, "")}`, at: now });
    const { sessionId, csrfToken } = newSessionSecrets();
    await deps.store.createSession(context, { sessionHash: hashSessionId(sessionId), userRef, csrfToken, createdAt: now, expiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_MS) });
    log.info("admin.sso.signed_in", { tenant_ref: context.tenantRef });
    return await reply.code(302).header("set-cookie", sessionCookie(sessionId, SESSION_ABSOLUTE_MS / 1000)).header("location", AFTER_SIGN_IN_PATH).send();
  }

  function failed(context: TenantContext, reason: string, error?: unknown): never {
    log.warn("admin.sso.failed", { tenant_ref: context.tenantRef, reason_code: reason, ...(error === undefined ? {} : errorFields(error)) });
    throw problems.unauthenticated();
  }

  app.get(`${prefix}/sso/:tenantRef/login`, async (request, reply) => {
    const { context, sso, tenantRef } = await tenantFor(request);
    if (sso.kind === "oidc") {
      let config: oidc.Configuration;
      try {
        config = await oidcConfig(context, sso);
      } catch (error) {
        log.error("admin.sso.discovery_failed", { tenant_ref: context.tenantRef, ...errorFields(error) });
        throw problems.internal();
      }
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      await deps.states.save(context, "oidc", state, JSON.stringify({ verifier, nonce }));
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: `${base(tenantRef)}/oidc/callback`,
        scope: "openid",
        response_type: "code",
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
      });
      return await reply.code(302).header("location", url.href).send();
    }
    const url = await saml(context, tenantRef, sso).getAuthorizeUrlAsync("", {});
    return await reply.code(302).header("location", url).send();
  });

  app.get(`${prefix}/sso/:tenantRef/oidc/callback`, async (request, reply) => {
    const { context, sso } = await tenantFor(request, "oidc");
    if (sso.kind !== "oidc") throw problems.notFound();
    const state = (request.query as { state?: unknown }).state;
    if (typeof state !== "string" || state.length === 0 || state.length > 200) failed(context, "state_missing");
    const stored = await deps.states.consume(context, "oidc", state);
    if (stored === undefined) failed(context, "state_unknown");
    const { verifier, nonce } = JSON.parse(stored) as { verifier: string; nonce: string };
    let claims: { iss?: unknown; sub?: unknown } | undefined;
    try {
      const config = await oidcConfig(context, sso);
      const currentUrl = new URL(request.url, deps.publicUrl.origin);
      const tokens = await oidc.authorizationCodeGrant(config, currentUrl, { pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce, idTokenExpected: true });
      claims = tokens.claims();
    } catch (error) {
      failed(context, "oidc_rejected", error);
    }
    if (typeof claims?.iss !== "string" || typeof claims.sub !== "string" || claims.sub.length === 0) failed(context, "claims_missing");
    return await startSession(context, subjectHash("oidc", claims.iss, claims.sub), reply);
  });

  app.post(`${prefix}/sso/:tenantRef/saml/acs`, async (request, reply) => {
    const { context, sso, tenantRef } = await tenantFor(request, "saml");
    if (sso.kind !== "saml") throw problems.notFound();
    const response = (request.body as { SAMLResponse?: unknown } | undefined)?.SAMLResponse;
    if (typeof response !== "string" || response.length === 0) failed(context, "response_missing");
    let profile: { nameID?: unknown; issuer?: unknown; getAssertionXml?: unknown } | null = null;
    try {
      profile = (await saml(context, tenantRef, sso).validatePostResponseAsync({ SAMLResponse: response })).profile;
    } catch (error) {
      failed(context, "saml_rejected", error);
    }
    if (profile === null || typeof profile.nameID !== "string" || profile.nameID.length === 0) failed(context, "profile_missing");
    if (profile.issuer !== sso.idp_entity_id) failed(context, "issuer_mismatch");
    // node-saml 5.2.0 only logs a wrong Recipient (its next major version rejects it), so it is checked here on
    // the verified assertion: a bearer confirmation must name this endpoint (SAML 2.0 profiles, 4.1.4.3).
    const assertionXml = typeof profile.getAssertionXml === "function" ? (profile.getAssertionXml as () => string)() : undefined;
    const recipients = [...(assertionXml ?? "").matchAll(/<(?:[A-Za-z_][\w.-]*:)?SubjectConfirmationData\b[^>]*?\sRecipient\s*=\s*(["'])(.*?)\1/g)].map((match) => match[2]);
    if (!recipients.includes(`${base(tenantRef)}/saml/acs`)) failed(context, "recipient_mismatch");
    return await startSession(context, subjectHash("saml", sso.idp_entity_id, profile.nameID), reply);
  });
}
