// Local fake OIDC identity provider for demos and manual checks (T-052, decision 0014). SIMULATED: it is not a
// real identity provider and must never be used for a real tenant. Build first (`npm run build`), then
// `npm run dev:idp`. It listens on 127.0.0.1 only and offers three synthetic users.
// Environment (.env.local):
//   SENTINEL_ADMIN_PUBLIC_URL   the admin API's public origin; the only place it will redirect back to
//   SENTINEL_SECRET_DEMO_SSO    the client secret it expects from the demo tenant (16 characters or more)
//   SENTINEL_DEV_IDP_PORT       optional, default 8788
// Then set SENTINEL_DEMO_SSO_ISSUER=http://127.0.0.1:8788 and run `npm run seed:demo` again, so the demo tenant
// signs in through it. Users start with no roles: `npm run admin:grant` makes the first Tenant Admin.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { exportJWK, SignJWT } from "jose";
import { DEMO_SSO_CLIENT_ID } from "../../src/server/demo-tenant.js";

const users = [
  { sub: "dev-compliance-officer", label: "Synthetic compliance officer" },
  { sub: "dev-on-call-responder", label: "Synthetic on-call responder" },
  { sub: "dev-tenant-admin", label: "Synthetic tenant admin" },
] as const;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => `&#${String(character.charCodeAt(0))};`);
}

async function main(): Promise<number> {
  const publicUrl = process.env["SENTINEL_ADMIN_PUBLIC_URL"];
  const secret = process.env["SENTINEL_SECRET_DEMO_SSO"];
  const port = Number(process.env["SENTINEL_DEV_IDP_PORT"] ?? "8788");
  if (publicUrl === undefined || secret === undefined || secret.length < 16 || !Number.isInteger(port)) {
    process.stderr.write("SV-DEVIDP-001 Set SENTINEL_ADMIN_PUBLIC_URL and SENTINEL_SECRET_DEMO_SSO (16+ characters).\n");
    return 2;
  }
  const adminOrigin = new URL(publicUrl).origin;
  const allowedRedirect = `${adminOrigin}/admin/api/v1/sso/`;
  const issuer = `http://127.0.0.1:${String(port)}`;
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(await exportJWK(key.publicKey)), kid: "dev-key", alg: "RS256", use: "sig" };
  const codes = new Map<string, { challenge: string; nonce: string; redirectUri: string; sub: string; expires: number }>();

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const url = new URL(request.url ?? "/", issuer);
        const json = (status: number, body: unknown) => {
          response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
          response.end(JSON.stringify(body));
        };
        if (url.pathname === "/.well-known/openid-configuration") {
          return json(200, {
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_post"],
          });
        }
        if (url.pathname === "/jwks") return json(200, { keys: [jwk] });
        if (url.pathname === "/authorize" && request.method === "GET") {
          const redirectUri = url.searchParams.get("redirect_uri") ?? "";
          if (url.searchParams.get("client_id") !== DEMO_SSO_CLIENT_ID || !redirectUri.startsWith(allowedRedirect) || url.searchParams.get("code_challenge_method") !== "S256") {
            return json(400, { error: "invalid_request" });
          }
          const hidden = ["redirect_uri", "state", "nonce", "code_challenge"]
            .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(url.searchParams.get(name) ?? "")}">`)
            .join("");
          const buttons = users.map((user) => `<button name="sub" value="${user.sub}">${escapeHtml(user.label)}</button>`).join(" ");
          // form-action also governs the 302 that follows the POST, so the admin origin must be listed or the
          // browser blocks the redirect back to the callback (found in the R-11 browser check, Edge).
          response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": `default-src 'none'; form-action 'self' ${adminOrigin}`, "cache-control": "no-store" });
          response.end(
            `<!doctype html><meta charset="utf-8"><title>Fake identity provider</title><h1>Fake identity provider (SIMULATED, local only)</h1><p>Choose a synthetic user.</p><form method="post" action="/authorize">${hidden}${buttons}</form>`,
          );
          return;
        }
        if (url.pathname === "/authorize" && request.method === "POST") {
          const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          const redirectUri = form.get("redirect_uri") ?? "";
          const sub = users.find((user) => user.sub === form.get("sub"))?.sub;
          if (!redirectUri.startsWith(allowedRedirect) || sub === undefined) return json(400, { error: "invalid_request" });
          const code = randomUUID();
          codes.set(code, { challenge: form.get("code_challenge") ?? "", nonce: form.get("nonce") ?? "", redirectUri, sub, expires: Date.now() + 60_000 });
          const target = new URL(redirectUri);
          target.searchParams.set("code", code);
          target.searchParams.set("state", form.get("state") ?? "");
          response.writeHead(302, { location: target.href });
          response.end();
          return;
        }
        if (url.pathname === "/token" && request.method === "POST") {
          const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          const grant = codes.get(form.get("code") ?? "");
          codes.delete(form.get("code") ?? "");
          const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
          if (
            grant === undefined ||
            grant.expires < Date.now() ||
            grant.challenge !== challenge ||
            grant.redirectUri !== form.get("redirect_uri") ||
            form.get("client_id") !== DEMO_SSO_CLIENT_ID ||
            form.get("client_secret") !== secret
          ) {
            return json(400, { error: "invalid_grant" });
          }
          const now = Math.floor(Date.now() / 1000);
          const idToken = await new SignJWT({ nonce: grant.nonce })
            .setProtectedHeader({ alg: "RS256", kid: "dev-key" })
            .setIssuer(issuer)
            .setAudience(DEMO_SSO_CLIENT_ID)
            .setSubject(grant.sub)
            .setIssuedAt(now)
            .setExpirationTime(now + 300)
            .sign(key.privateKey);
          return json(200, { access_token: randomUUID(), token_type: "Bearer", expires_in: 300, id_token: idToken });
        }
        json(404, { error: "not_found" });
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  process.stdout.write(`Fake identity provider (SIMULATED) on ${issuer}. Set SENTINEL_DEMO_SSO_ISSUER=${issuer} and seed again. Ctrl+C stops it.\n`);
  await new Promise<void>((resolve) => process.once("SIGINT", resolve));
  server.close();
  return 0;
}
process.exitCode = await main();
