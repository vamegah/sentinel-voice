// T-051 acceptance on a real local PostgreSQL: "fake IdP and synthetic assertions pass; invalid assertions fail".
// OIDC: a fake issuer on 127.0.0.1 (discovery, JWKS, token endpoint) signs ID tokens with a test key (jose).
// SAML: synthetic responses signed with a test key (xml-crypto 6.4.0, the version node-saml uses).
// No real identity provider is involved (INT-25 UNVERIFIED for real providers). Runs only when
// SENTINEL_TEST_DATABASE_URL points at the local owner connection; default `npm test` skips it.
import { createHash, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { exportJWK, SignJWT } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SignedXml } from "xml-crypto";
import { InMemorySecrets } from "../../src/adapters/fakes/secrets.js";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import { systemClock } from "../../src/adapters/system/clock.js";
import { ADMIN_PREFIX, createAdminApp } from "../../src/admin/server.js";
import { createLogger } from "../../src/observability/log.js";
import { PostgresAdminStore } from "../../src/persistence/admin.js";
import { PostgresAuditStore } from "../../src/persistence/audit.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { PostgresRetention, RetentionService } from "../../src/persistence/retention.js";
import { PostgresSegmentLedger } from "../../src/persistence/seal.js";
import { PostgresSsoStates } from "../../src/persistence/sso.js";
import { parseTenantConfig, type TenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig } from "../fixtures/tenants.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_sso";
const migrations = join(process.cwd(), "db", "migrations");
function withDatabase(url: string, database: string, user?: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  if (user !== undefined) {
    parsed.username = user;
    parsed.password = "";
  }
  return parsed.toString();
}
const publicUrl = new URL("http://127.0.0.1:9");
const clientSecret = "synthetic-oidc-client-secret";

// ---- Fake OIDC issuer ----
interface Grant {
  challenge: string;
  nonce: string;
  redirectUri: string;
  sub: string;
}
class FakeIssuer {
  readonly codes = new Map<string, Grant>();
  private server: Server | undefined;
  issuer = "";
  readonly key = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  /** Changes to the next ID token, for the invalid cases. */
  tamper: { key?: KeyObject; aud?: string; iss?: string; expired?: boolean; nonce?: string } = {};
  async start(): Promise<void> {
    const jwk = { ...(await exportJWK(this.key.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void (async () => {
          const url = new URL(request.url ?? "/", this.issuer);
          const send = (status: number, body: unknown) => {
            response.writeHead(status, { "content-type": "application/json" });
            response.end(JSON.stringify(body));
          };
          if (url.pathname === "/.well-known/openid-configuration") {
            send(200, {
              issuer: this.issuer,
              authorization_endpoint: `${this.issuer}/authorize`,
              token_endpoint: `${this.issuer}/token`,
              jwks_uri: `${this.issuer}/jwks`,
              response_types_supported: ["code"],
              subject_types_supported: ["public"],
              id_token_signing_alg_values_supported: ["RS256"],
              code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: ["client_secret_post"],
            });
            return;
          }
          if (url.pathname === "/jwks") return send(200, { keys: [jwk] });
          if (url.pathname === "/token" && request.method === "POST") {
            const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
            const grant = this.codes.get(form.get("code") ?? "");
            const verifier = form.get("code_verifier") ?? "";
            const challenge = createHash("sha256").update(verifier).digest("base64url");
            if (grant === undefined || grant.challenge !== challenge || grant.redirectUri !== form.get("redirect_uri") || form.get("client_secret") !== clientSecret) {
              return send(400, { error: "invalid_grant" });
            }
            this.codes.delete(form.get("code") ?? "");
            const now = Math.floor(Date.now() / 1000);
            const t = this.tamper;
            const idToken = await new SignJWT({ nonce: t.nonce ?? grant.nonce })
              .setProtectedHeader({ alg: "RS256", kid: "test-key" })
              .setIssuer(t.iss ?? this.issuer)
              .setAudience(t.aud ?? (form.get("client_id") ?? ""))
              .setSubject(grant.sub)
              .setIssuedAt(t.expired === true ? now - 7200 : now)
              .setExpirationTime(t.expired === true ? now - 3600 : now + 300)
              .sign(t.key ?? this.key.privateKey);
            return send(200, { access_token: "synthetic-access-token", token_type: "Bearer", expires_in: 300, id_token: idToken });
          }
          send(404, { error: "not_found" });
        })();
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    this.issuer = `http://127.0.0.1:${String((this.server?.address() as AddressInfo).port)}`;
  }
  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
  /** What the browser would do at the authorization endpoint: the user approves and a code is issued. */
  approve(location: string, sub: string): { code: string; state: string } {
    const url = new URL(location);
    expect(url.origin).toBe(this.issuer);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const code = randomUUID();
    this.codes.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", nonce: url.searchParams.get("nonce") ?? "", redirectUri: url.searchParams.get("redirect_uri") ?? "", sub });
    return { code, state: url.searchParams.get("state") ?? "" };
  }
}

// ---- Synthetic SAML IdP ----
const idpKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const attackerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const idpEntityId = "https://idp.example.invalid/saml";
const pem = (key: KeyObject) => key.export({ type: "spki", format: "pem" }).toString();
const privatePem = (key: KeyObject) => key.export({ type: "pkcs8", format: "pem" }).toString();

function signXml(xml: string, privateKey: string, target: "Assertion" | "Response"): string {
  const signer = new SignedXml({
    privateKey,
    canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
    signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
  });
  const xpath = target === "Assertion" ? "//*[local-name(.)='Assertion']" : "/*[local-name(.)='Response']";
  signer.addReference({
    xpath,
    digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
    transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
  });
  signer.computeSignature(xml, { location: { reference: `${xpath}/*[local-name(.)='Issuer']`, action: "after" } });
  return signer.getSignedXml();
}

interface SamlOptions {
  requestId: string;
  acsUrl: string;
  audience: string;
  nameId?: string;
  issuer?: string;
  notOnOrAfter?: Date;
  assertionId?: string;
}
function samlResponse(o: SamlOptions): string {
  const now = new Date();
  const later = (o.notOnOrAfter ?? new Date(now.getTime() + 5 * 60_000)).toISOString();
  const issuer = o.issuer ?? idpEntityId;
  return (
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID().replace(/-/g, "")}" Version="2.0" IssueInstant="${now.toISOString()}" Destination="${o.acsUrl}" InResponseTo="${o.requestId}">` +
    `<saml:Issuer>${issuer}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    `<saml:Assertion ID="${o.assertionId ?? `_a${randomUUID().replace(/-/g, "")}`}" Version="2.0" IssueInstant="${now.toISOString()}">` +
    `<saml:Issuer>${issuer}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified">${o.nameId ?? "officer.synthetic@example.invalid"}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${later}" Recipient="${o.acsUrl}" InResponseTo="${o.requestId}"/></saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${new Date(now.getTime() - 60_000).toISOString()}" NotOnOrAfter="${later}"><saml:AudienceRestriction><saml:Audience>${o.audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${now.toISOString()}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    `</saml:Assertion></samlp:Response>`
  );
}
const signedResponse = (o: SamlOptions, key = idpKey.privateKey) => signXml(signXml(samlResponse(o), privatePem(key), "Assertion"), privatePem(key), "Response");

// ---- Tenants ----
const oidcTenantRaw = (issuer: string) => demoTenantConfig({ sso: { kind: "oidc", issuer, client_id: "sentinel-test-client", client_secret_ref: "secret:tenants/a/sso" } });
const samlTenant = parseTenantConfig(
  demoTenantConfig({
    tenant_id: "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a",
    tenant_ref: "tok_SAMLTENANT00000001",
    twilio_account_sid: `AC${"0".repeat(31)}5`,
    phone_numbers: ["+15005550155"],
    sso: { kind: "saml", idp_entity_id: idpEntityId, idp_sso_url: "https://idp.example.invalid/sso", idp_cert: pem(idpKey.publicKey) },
  }),
);
const plainTenant = parseTenantConfig(
  demoTenantConfig({ tenant_id: "6b6b6b6b-6b6b-4b6b-8b6b-6b6b6b6b6b6b", tenant_ref: "tok_NOSSOTENANT0000001", twilio_account_sid: `AC${"0".repeat(31)}6`, phone_numbers: ["+15005550166"] }),
);

describe.skipIf(adminUrl === undefined)("dashboard SSO on PostgreSQL (integration)", () => {
  const issuer = new FakeIssuer();
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let database: TenantDatabase;
  let store: PostgresAdminStore;
  let app: FastifyInstance;
  let oidcTenant: TenantConfig;
  const logLines: string[] = [];

  async function inject(method: "GET" | "POST", path: string, options: { cookie?: string; form?: Record<string, string> } = {}) {
    const response = await app.inject({
      method,
      url: `${ADMIN_PREFIX}${path}`,
      headers: { ...(options.cookie === undefined ? {} : { cookie: options.cookie }), ...(options.form === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }) },
      ...(options.form === undefined ? {} : { payload: new URLSearchParams(options.form).toString() }),
    });
    return { status: response.statusCode, headers: response.headers, body: response.body };
  }
  const cookieOf = (setCookie: unknown) => String(setCookie).split(";")[0] ?? "";

  async function oidcSignIn(sub: string) {
    const login = await inject("GET", `/sso/${oidcTenant.tenant_ref}/login`);
    expect(login.status).toBe(302);
    const { code, state } = issuer.approve(String(login.headers["location"]), sub);
    return await inject("GET", `/sso/${oidcTenant.tenant_ref}/oidc/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
  }
  async function samlRequestId(): Promise<string> {
    const login = await inject("GET", `/sso/${samlTenant.tenant_ref}/login`);
    expect(login.status).toBe(302);
    const location = new URL(String(login.headers["location"]));
    expect(location.origin + location.pathname).toBe("https://idp.example.invalid/sso");
    const request = inflateRawSync(Buffer.from(location.searchParams.get("SAMLRequest") ?? "", "base64")).toString("utf8");
    const id = /\sID="([^"]+)"/.exec(request)?.[1];
    expect(id).toBeDefined();
    return id ?? "";
  }
  const acsUrl = `${publicUrl.origin}${ADMIN_PREFIX}/sso/${samlTenant.tenant_ref}/saml/acs`;
  const spEntityId = `${publicUrl.origin}${ADMIN_PREFIX}/sso/${samlTenant.tenant_ref}/saml`;
  const postSaml = (xml: string) => inject("POST", `/sso/${samlTenant.tenant_ref}/saml/acs`, { form: { SAMLResponse: Buffer.from(xml, "utf8").toString("base64") } });

  beforeAll(async () => {
    await issuer.start();
    oidcTenant = parseTenantConfig(oidcTenantRaw(issuer.issuer));
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase), max: 2 });
    await runMigrations(ownerPool, migrations);
    for (const config of [oidcTenant, samlTenant, plainTenant]) {
      await ownerPool.query("INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)", [
        config.tenant_id,
        config.tenant_ref,
        config.twilio_account_sid,
        config.region,
        JSON.stringify(config),
      ]);
    }
    servicePool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase, "sentinel_app"), max: 4 });
    database = new TenantDatabase(servicePool);
    store = new PostgresAdminStore(database);
    const audit = new PostgresAuditStore(database, systemClock);
    const logger = createLogger({ level: "trace", clock: systemClock, sink: (line) => logLines.push(line) });
    const ids = new SequentialIds("5c000000-0000-4000-8000");
    app = createAdminApp({
      store,
      audit,
      segments: new PostgresSegmentLedger(database),
      retention: new RetentionService({ store: new PostgresRetention(database), audit, ids, logger }),
      clock: systemClock,
      ids,
      logger,
      sso: {
        states: new PostgresSsoStates(database, systemClock),
        store,
        secrets: new InMemorySecrets().set(oidcTenant.tenant_id, "secret:tenants/a/sso", clientSecret),
        publicUrl,
        clock: systemClock,
        ids,
        logger,
      },
    });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await issuer.stop();
    await servicePool.end();
    await ownerPool.end();
  });

  describe("OIDC with a fake issuer", () => {
    it("redirects with PKCE, state and nonce, signs in with a fresh session and creates the user with no roles", async () => {
      const login = await inject("GET", `/sso/${oidcTenant.tenant_ref}/login`);
      const authorize = new URL(String(login.headers["location"]));
      expect(authorize.pathname).toBe("/authorize");
      for (const name of ["state", "nonce", "code_challenge"]) expect(authorize.searchParams.get(name)?.length ?? 0).toBeGreaterThan(20);
      expect(authorize.searchParams.get("redirect_uri")).toBe(`${publicUrl.origin}${ADMIN_PREFIX}/sso/${oidcTenant.tenant_ref}/oidc/callback`);
      const callback = await oidcSignIn("synthetic-subject-1");
      expect(callback.status).toBe(302);
      expect(callback.headers["location"]).toBe("/admin/");
      const setCookie = String(callback.headers["set-cookie"]);
      for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/admin"]) expect(setCookie).toContain(flag);
      const session = await inject("GET", "/session", { cookie: cookieOf(callback.headers["set-cookie"]) });
      expect(session.status).toBe(200);
      const body = JSON.parse(session.body) as { tenant_ref: string; roles: string[]; user_ref: string };
      expect(body).toMatchObject({ tenant_ref: oidcTenant.tenant_ref, roles: [] });
      // The same subject signs in to the same user.
      const again = await oidcSignIn("synthetic-subject-1");
      const second = JSON.parse((await inject("GET", "/session", { cookie: cookieOf(again.headers["set-cookie"]) })).body) as { user_ref: string };
      expect(second.user_ref).toBe(body.user_ref);
    });

    it("refuses a reused or unknown state", async () => {
      const login = await inject("GET", `/sso/${oidcTenant.tenant_ref}/login`);
      const { code, state } = issuer.approve(String(login.headers["location"]), "synthetic-subject-2");
      expect((await inject("GET", `/sso/${oidcTenant.tenant_ref}/oidc/callback?code=${code}&state=${state}`)).status).toBe(302);
      expect((await inject("GET", `/sso/${oidcTenant.tenant_ref}/oidc/callback?code=${code}&state=${state}`)).status).toBe(401);
      expect((await inject("GET", `/sso/${oidcTenant.tenant_ref}/oidc/callback?code=x&state=unknown-state`)).status).toBe(401);
      expect((await inject("GET", `/sso/${oidcTenant.tenant_ref}/oidc/callback?code=x`)).status).toBe(401);
    });

    it.each([
      ["another key", () => ({ key: issuer.otherKey.privateKey })],
      ["another audience", () => ({ aud: "someone-else" })],
      ["another issuer", () => ({ iss: "https://evil.example.invalid" })],
      ["an expired token", () => ({ expired: true })],
      ["another nonce", () => ({ nonce: "not-the-nonce" })],
    ])("refuses an ID token with %s", async (_name, tamper) => {
      issuer.tamper = tamper();
      try {
        const result = await oidcSignIn("synthetic-subject-3");
        expect(result.status).toBe(401);
        expect(result.headers["set-cookie"]).toBeUndefined();
        expect(result.body).not.toMatch(/nonce|audience|signature|issuer/i);
      } finally {
        issuer.tamper = {};
      }
    });
  });

  describe("SAML with synthetic assertions", () => {
    it("signs in with a response and assertion signed by the tenant's IdP key", async () => {
      const requestId = await samlRequestId();
      const result = await postSaml(signedResponse({ requestId, acsUrl, audience: spEntityId }));
      expect(result.status).toBe(302);
      expect(result.headers["location"]).toBe("/admin/");
      const session = JSON.parse((await inject("GET", "/session", { cookie: cookieOf(result.headers["set-cookie"]) })).body) as { tenant_ref: string; roles: string[] };
      expect(session).toMatchObject({ tenant_ref: samlTenant.tenant_ref, roles: [] });
    });

    it("refuses the same response twice and a response to an unknown request", async () => {
      const requestId = await samlRequestId();
      const xml = signedResponse({ requestId, acsUrl, audience: spEntityId });
      expect((await postSaml(xml)).status).toBe(302);
      expect((await postSaml(xml)).status).toBe(401);
      expect((await postSaml(signedResponse({ requestId: "_never-requested", acsUrl, audience: spEntityId }))).status).toBe(401);
    });

    it.each([
      ["no signature", (id: string) => samlResponse({ requestId: id, acsUrl, audience: spEntityId })],
      ["only the assertion signed", (id: string) => signXml(samlResponse({ requestId: id, acsUrl, audience: spEntityId }), privatePem(idpKey.privateKey), "Assertion")],
      ["another key", (id: string) => signedResponse({ requestId: id, acsUrl, audience: spEntityId }, attackerKey.privateKey)],
      ["another audience", (id: string) => signedResponse({ requestId: id, acsUrl, audience: "https://other.example.invalid/sp" })],
      ["another issuer", (id: string) => signedResponse({ requestId: id, acsUrl, audience: spEntityId, issuer: "https://evil.example.invalid/saml" })],
      ["an expired assertion", (id: string) => signedResponse({ requestId: id, acsUrl, audience: spEntityId, notOnOrAfter: new Date(Date.now() - 10 * 60_000) })],
      ["another recipient", (id: string) => signedResponse({ requestId: id, acsUrl: "https://other.example.invalid/acs", audience: spEntityId })],
      [
        "the NameID changed after signing",
        (id: string) => signedResponse({ requestId: id, acsUrl, audience: spEntityId }).replace("officer.synthetic@example.invalid", "admin.synthetic@example.invalid"),
      ],
      [
        "a forged unsigned assertion placed before the signed one (signature wrapping)",
        (id: string) => {
          const signed = signedResponse({ requestId: id, acsUrl, audience: spEntityId });
          const forged = samlResponse({ requestId: id, acsUrl, audience: spEntityId, nameId: "admin.synthetic@example.invalid" });
          const forgedAssertion = /<saml:Assertion[\s\S]*<\/saml:Assertion>/.exec(forged)?.[0] ?? "";
          return signed.replace("<saml:Assertion ", `${forgedAssertion}<saml:Assertion `);
        },
      ],
    ])("refuses a response with %s", async (_name, build) => {
      const requestId = await samlRequestId();
      const result = await postSaml(build(requestId));
      expect(result.status).toBe(401);
      expect(result.headers["set-cookie"]).toBeUndefined();
    });

    it("reads the whole signed NameID when a comment splits it (CVE-2025-54369 shape), never the truncated part", async () => {
      // Exclusive canonicalization ignores comments, so the signature stays valid; a vulnerable reader would take
      // only the text before the comment ("admin.synthetic@example.invalid") and sign the attacker in as that.
      const requestId = await samlRequestId();
      const xml = signedResponse({ requestId, acsUrl, audience: spEntityId, nameId: "admin.synthetic@example.invalid.evil" }).replace(".evil<", "<!---->.evil<");
      const result = await postSaml(xml);
      expect(result.status).toBe(302);
      const context = issueTenantContext({ tenantId: samlTenant.tenant_id, tenantRef: samlTenant.tenant_ref, region: samlTenant.region, correlationId: randomUUID() });
      const hashOf = (nameId: string) => createHash("sha256").update(`saml|${idpEntityId}|${nameId}`).digest("hex");
      const count = async (nameId: string) =>
        (await database.withTenant(context, (client) => client.query("SELECT 1 FROM admin_users WHERE tenant_id = $1 AND subject_hash = $2", [samlTenant.tenant_id, hashOf(nameId)]))).rowCount;
      expect(await count("admin.synthetic@example.invalid.evil")).toBe(1);
      expect(await count("admin.synthetic@example.invalid")).toBe(0);
    });

    it("never signs anyone in as the forged subject", async () => {
      const forgedHash = createHash("sha256").update(`saml|${idpEntityId}|admin.synthetic@example.invalid`).digest("hex");
      const context = issueTenantContext({ tenantId: samlTenant.tenant_id, tenantRef: samlTenant.tenant_ref, region: samlTenant.region, correlationId: randomUUID() });
      const rows = await database.withTenant(context, (client) => client.query("SELECT 1 FROM admin_users WHERE tenant_id = $1 AND subject_hash = $2", [samlTenant.tenant_id, forgedHash]));
      expect(rows.rowCount).toBe(0);
    });

    it("refuses an empty POST and a response posted to the OIDC tenant", async () => {
      expect((await inject("POST", `/sso/${samlTenant.tenant_ref}/saml/acs`, { form: { RelayState: "" } })).status).toBe(401);
      expect((await inject("POST", `/sso/${oidcTenant.tenant_ref}/saml/acs`, { form: { SAMLResponse: "x" } })).status).toBe(404);
    });
  });

  describe("routing and the first admin", () => {
    it("answers 404 for an unknown, malformed or SSO-less tenant", async () => {
      for (const ref of ["tok_UNKNOWNTENANT000001", "not-a-token", plainTenant.tenant_ref]) expect((await inject("GET", `/sso/${ref}/login`)).status).toBe(404);
      expect((await inject("GET", `/sso/${samlTenant.tenant_ref}/oidc/callback?state=x`)).status).toBe(404);
    });

    it("grants tenant_admin only while the tenant has none", async () => {
      const context = issueTenantContext({ tenantId: oidcTenant.tenant_id, tenantRef: oidcTenant.tenant_ref, region: oidcTenant.region, correlationId: randomUUID() });
      const first = await store.listUsers(context, undefined, 10);
      const userRef = first[0]?.userRef ?? "";
      expect(await store.grantFirstAdmin(context, "tok_NOSUCHUSER000000001")).toBe("not_found");
      expect(await store.grantFirstAdmin(context, userRef)).toBe("granted");
      expect(await store.grantFirstAdmin(context, first[1]?.userRef ?? userRef)).toBe("admin_exists");
      expect((await store.listUsers(context, undefined, 10)).find((user) => user.userRef === userRef)?.roles).toEqual(["tenant_admin"]);
    });

    it("keeps tokens, assertions and secrets out of the log", () => {
      const logs = logLines.join("\n");
      expect(logs).toContain("admin.sso.failed");
      for (const leaked of [clientSecret, "synthetic-access-token", "officer.synthetic@example.invalid", "SAMLResponse"]) expect(logs).not.toContain(leaked);
    });
  });
});
