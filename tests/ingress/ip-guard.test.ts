// Threat-model F-08: per-address failure limit on the Twilio routes and the unknown Account SID cache on our own
// routes. Unit tests on IpFailureGuard and UnknownAccountCache with the fake clock, and requests injected into
// the TAC ingress with chosen peer addresses (Fastify inject remoteAddress). All addresses are documentation
// ranges (RFC 5737) and all values synthetic.
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { IP_FAILURES_PER_MINUTE, IpFailureGuard } from "../../src/abuse/ip-guard.js";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { RELAY_CALLBACK_PATH } from "../../src/ingress/relay-callback.js";
import { createTacIngress, type TacIngress } from "../../src/ingress/tac-ingress.js";
import { UNKNOWN_ACCOUNT_TTL_SECONDS, UnknownAccountCache } from "../../src/ingress/unknown-accounts.js";
import type { TenantResolverPort } from "../../src/ports/tenant-resolver.js";
import { demoSidA } from "../fixtures/tenants.js";
import { callbackParams, createIngressHarness, publicBaseUrl, signForm, tokenA, unknownSid } from "./ingress-harness.js";

describe("IpFailureGuard", () => {
  it("limits an address at the limit for the rest of the clock minute, and only that address", () => {
    const clock = new FakeClock("2027-01-02T10:00:00.000Z");
    const guard = new IpFailureGuard(clock, 3);
    for (let n = 0; n < 2; n += 1) guard.recordFailure("203.0.113.1");
    expect(guard.isLimited("203.0.113.1")).toBe(false);
    guard.recordFailure("203.0.113.1");
    expect(guard.isLimited("203.0.113.1")).toBe(true);
    expect(guard.isLimited("203.0.113.2")).toBe(false);
    clock.advance(59_999);
    expect(guard.isLimited("203.0.113.1")).toBe(true);
    clock.advance(1);
    expect(guard.isLimited("203.0.113.1")).toBe(false);
  });

  it("keeps at most the configured number of addresses, dropping the oldest", () => {
    const guard = new IpFailureGuard(new FakeClock("2027-01-02T10:00:00.000Z"), 1, 100);
    for (let n = 0; n < 250; n += 1) guard.recordFailure(`198.51.100.${String(n % 256)}-${String(n)}`);
    expect(guard.size).toBe(100);
    expect(guard.isLimited("198.51.100.0-0")).toBe(false);
    expect(guard.isLimited("198.51.100.249-249")).toBe(true);
  });

  it("refuses limits that are not positive whole numbers", () => {
    const clock = new FakeClock("2027-01-02T10:00:00.000Z");
    expect(() => new IpFailureGuard(clock, 0)).toThrow(RangeError);
    expect(() => new IpFailureGuard(clock, 5, 1.5)).toThrow(RangeError);
  });
});

describe("UnknownAccountCache", () => {
  it("remembers an Account SID for the TTL, and keeps at most the configured number", () => {
    const clock = new FakeClock("2027-01-02T10:00:00.000Z");
    const cache = new UnknownAccountCache(clock, UNKNOWN_ACCOUNT_TTL_SECONDS, 2);
    cache.remember("a");
    expect(cache.has("a")).toBe(true);
    clock.advance(UNKNOWN_ACCOUNT_TTL_SECONDS * 1000);
    expect(cache.has("a")).toBe(false);
    for (const sid of ["a", "b", "c"]) cache.remember(sid);
    expect(cache.size).toBe(2);
    expect(cache.has("a")).toBe(false);
    expect(cache.has("c")).toBe(true);
  });
});

describe("F-08 on the TAC ingress", () => {
  const previousAnalytics = process.env["TAC_ANALYTICS_DISABLED"];
  let server: TacIngress | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    if (previousAnalytics === undefined) delete process.env["TAC_ANALYTICS_DISABLED"];
    else process.env["TAC_ANALYTICS_DISABLED"] = previousAnalytics;
  });

  async function start() {
    process.env["TAC_ANALYTICS_DISABLED"] = "true";
    const ingress = createIngressHarness();
    const lookups: string[] = [];
    const counting: TenantResolverPort = {
      resolveByAccountSid: (accountSid, correlationId) => {
        lookups.push(accountSid);
        return ingress.baseDeps.tenants.resolveByAccountSid(accountSid, correlationId);
      },
    };
    server = createTacIngress({ ...ingress.baseDeps, tenants: counting, host: "127.0.0.1", port: 0 });
    const port = await server.start();
    const callbackUrl = `https://${publicBaseUrl.host}${RELAY_CALLBACK_PATH}`;
    const started = server;
    const post = async (path: string, params: Record<string, string>, signature: string | undefined, remoteAddress: string, forwardedFor?: string) => {
      const response = await started.server.fastify.inject({
        method: "POST",
        url: path,
        remoteAddress,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...(signature === undefined ? {} : { "x-twilio-signature": signature }),
          ...(forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor }),
        },
        payload: new URLSearchParams(params).toString(),
      });
      return response.statusCode;
    };
    const signedCallback = () => {
      const params = callbackParams();
      return { params, signature: signForm(tokenA, callbackUrl, params) };
    };
    return { ingress, lookups, post, signedCallback, port };
  }

  it("answers 429 without a tenant lookup once an address has 20 refusals this minute; other addresses and the next minute are not affected", async () => {
    const t = await start();
    for (let n = 0; n < IP_FAILURES_PER_MINUTE; n += 1) expect(await t.post(RELAY_CALLBACK_PATH, callbackParams(), "bm90LWEtc2lnbmF0dXJl", "203.0.113.7")).toBe(403);
    const before = t.lookups.length;
    const valid = t.signedCallback();
    expect(await t.post(RELAY_CALLBACK_PATH, valid.params, valid.signature, "203.0.113.7")).toBe(429);
    expect(t.lookups.length).toBe(before);
    expect(t.ingress.h.logLines.join("\n")).toContain("ingress.ip_limited");
    expect(t.ingress.h.logLines.join("\n")).not.toContain("203.0.113.7");
    expect(await t.post(RELAY_CALLBACK_PATH, valid.params, valid.signature, "203.0.113.8")).toBe(200);
    t.ingress.h.clock.advance(60_000);
    expect(await t.post(RELAY_CALLBACK_PATH, valid.params, valid.signature, "203.0.113.7")).toBe(200);
  });

  it("never counts requests that pass verification", async () => {
    const t = await start();
    const valid = t.signedCallback();
    for (let n = 0; n < 100; n += 1) expect(await t.post(RELAY_CALLBACK_PATH, valid.params, valid.signature, "203.0.113.20")).toBe(200);
  });

  it("covers the SDK's /twiml route", async () => {
    const t = await start();
    for (let n = 0; n < IP_FAILURES_PER_MINUTE; n += 1) expect(await t.post("/twiml", callbackParams(), undefined, "203.0.113.30")).toBe(403);
    expect(await t.post("/twiml", callbackParams(), undefined, "203.0.113.30")).toBe(429);
  });

  it("uses X-Forwarded-For only from a loopback peer (Caddy), never from any other peer", async () => {
    const t = await start();
    // A non-loopback peer cannot move its failures to another address with the header.
    for (let n = 0; n < IP_FAILURES_PER_MINUTE; n += 1) await t.post(RELAY_CALLBACK_PATH, callbackParams(), undefined, "203.0.113.40", `198.51.100.${String(n)}`);
    const valid = t.signedCallback();
    expect(await t.post(RELAY_CALLBACK_PATH, valid.params, valid.signature, "203.0.113.40", "198.51.100.200")).toBe(429);
    // Behind Caddy on loopback, the forwarded client address is the one counted.
    for (let n = 0; n < IP_FAILURES_PER_MINUTE; n += 1) await t.post(RELAY_CALLBACK_PATH, callbackParams(), undefined, "127.0.0.1", "198.51.100.50");
    expect(await t.post(RELAY_CALLBACK_PATH, valid.params, valid.signature, "127.0.0.1", "198.51.100.50")).toBe(429);
    expect(await t.post(RELAY_CALLBACK_PATH, valid.params, valid.signature, "127.0.0.1", "198.51.100.51")).toBe(200);
  });

  it("looks up an unknown Account SID once per minute on our routes, and never caches a known tenant", async () => {
    const t = await start();
    const unknown = callbackParams({ AccountSid: unknownSid });
    for (let n = 0; n < 3; n += 1) expect(await t.post(RELAY_CALLBACK_PATH, unknown, "bm90LWEtc2lnbmF0dXJl", `203.0.113.${String(60 + n)}`)).toBe(403);
    expect(t.lookups.filter((sid) => sid === unknownSid)).toHaveLength(1);
    t.ingress.h.clock.advance(UNKNOWN_ACCOUNT_TTL_SECONDS * 1000);
    expect(await t.post(RELAY_CALLBACK_PATH, unknown, "bm90LWEtc2lnbmF0dXJl", "203.0.113.70")).toBe(403);
    expect(t.lookups.filter((sid) => sid === unknownSid)).toHaveLength(2);
    // A known tenant with a bad signature is refused but not cached: its valid request still succeeds.
    expect(await t.post(RELAY_CALLBACK_PATH, callbackParams(), "bm90LWEtc2lnbmF0dXJl", "203.0.113.71")).toBe(403);
    const valid = t.signedCallback();
    expect(await t.post(RELAY_CALLBACK_PATH, valid.params, valid.signature, "203.0.113.72")).toBe(200);
  });

  it("counts refused WebSocket upgrades on /ws and answers 429 at the limit", async () => {
    const t = await start();
    // Same client as tests/ingress/tac-ingress.test.ts; the peer is loopback, so X-Forwarded-For names the client.
    const upgrade = () =>
      new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${String(t.port)}/ws?accountSid=${demoSidA}`, {
          headers: { "x-forwarded-for": "198.51.100.90", "x-twilio-signature": "bm90LWEtc2lnbmF0dXJl" },
        });
        socket.on("open", () => {
          socket.terminate();
          resolve(101);
        });
        socket.on("unexpected-response", (_request, response) => {
          resolve(response.statusCode ?? 0);
          socket.terminate();
        });
        socket.on("error", reject);
        setTimeout(() => {
          socket.terminate();
          resolve(-1);
        }, 1000);
      });
    const statuses: number[] = [];
    for (let n = 0; n <= IP_FAILURES_PER_MINUTE; n += 1) statuses.push(await upgrade());
    expect(statuses.slice(0, IP_FAILURES_PER_MINUTE).every((status) => status === 403 || status === 400)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});
