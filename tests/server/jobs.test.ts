// Decision 0016 D: the scheduled jobs route and the hosting settings.
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { loadConfig } from "../../src/config/index.js";
import { ConfigError } from "../../src/errors/index.js";
import { createLogger } from "../../src/observability/log.js";
import { JOBS_PATH, bearerMatches, registerJobsRoute, runJobs, type Job } from "../../src/server/jobs.js";

const secret = "synthetic-cron-secret-000000001";

function logger() {
  const lines: string[] = [];
  return { lines, log: createLogger({ level: "debug", clock: new FakeClock(), sink: (line) => lines.push(line) }) };
}

describe("jobs runner", () => {
  it("runs every job in order, and keeps going after a failure", async () => {
    const order: string[] = [];
    const { log, lines } = logger();
    const jobs: Job[] = [
      { name: "ticket_retry", run: () => Promise.resolve(void order.push("ticket_retry")) },
      { name: "retention", run: () => Promise.reject(new Error("database down")) },
      { name: "session_purge", run: () => Promise.resolve(void order.push("session_purge")) },
    ];
    expect(await runJobs(jobs, log)).toEqual({ ok: ["ticket_retry", "session_purge"], failed: ["retention"] });
    expect(order).toEqual(["ticket_retry", "session_purge"]);
    expect(lines.join("\n")).not.toContain("database down");
  });

  it("matches only the exact bearer token", () => {
    expect(bearerMatches(`Bearer ${secret}`, secret)).toBe(true);
    expect(bearerMatches(undefined, secret)).toBe(false);
    expect(bearerMatches(secret, secret)).toBe(false);
    expect(bearerMatches(`Bearer ${secret}x`, secret)).toBe(false);
    expect(bearerMatches(`bearer ${secret}`, secret)).toBe(false);
  });
});

describe("jobs route", () => {
  async function app(jobs: Job[]) {
    const instance = Fastify();
    registerJobsRoute(instance, { secret, jobs, logger: logger().log });
    await instance.ready();
    return instance;
  }

  it("answers 401 and runs nothing without the right bearer token", async () => {
    let runs = 0;
    const instance = await app([{ name: "retention", run: () => Promise.resolve(void (runs += 1)) }]);
    for (const headers of [{}, { authorization: "Bearer nope" }, { authorization: secret }]) {
      const response = await instance.inject({ method: "GET", url: JOBS_PATH, headers });
      expect(response.statusCode).toBe(401);
      expect(response.body).toBe("Unauthorized");
    }
    expect(runs).toBe(0);
  });

  it("runs the jobs with the token, 200 when all pass and 500 when one fails", async () => {
    const passing = await app([{ name: "retention", run: () => Promise.resolve() }]);
    const ok = await passing.inject({ method: "GET", url: JOBS_PATH, headers: { authorization: `Bearer ${secret}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: ["retention"], failed: [] });
    const failing = await app([{ name: "audit_seal", run: () => Promise.reject(new Error("x")) }]);
    const bad = await failing.inject({ method: "GET", url: JOBS_PATH, headers: { authorization: `Bearer ${secret}` } });
    expect(bad.statusCode).toBe(500);
    expect(bad.json()).toEqual({ ok: [], failed: ["audit_seal"] });
  });

  it("refuses a short secret", () => {
    expect(() => registerJobsRoute(Fastify(), { secret: "short", jobs: [], logger: logger().log })).toThrow(RangeError);
  });
});

describe("hosting settings", () => {
  const base = { SENTINEL_PUBLIC_BASE_URL: "https://voice.example.test", DATABASE_URL: "postgresql://sentinel_app@127.0.0.1:55432/x", TAC_ANALYTICS_DISABLED: "true" };

  it("defaults to one process: memory sessions, timer jobs, both servers", () => {
    expect(loadConfig(base).hosting).toEqual({ sessionStore: "memory", jobs: "loop", serviceRole: "all" });
  });

  it("accepts the Vercel shape", () => {
    expect(loadConfig({ ...base, SENTINEL_SESSION_STORE: "Postgres", SENTINEL_JOBS: "cron", SENTINEL_SERVICE_ROLE: "voice", CRON_SECRET: secret }).hosting).toEqual({
      sessionStore: "postgres",
      jobs: "cron",
      serviceRole: "voice",
      cronSecret: secret,
    });
  });

  it.each([
    [{ SENTINEL_SESSION_STORE: "redis" }, "SENTINEL_SESSION_STORE"],
    [{ SENTINEL_JOBS: "hourly" }, "SENTINEL_JOBS"],
    [{ SENTINEL_SERVICE_ROLE: "both" }, "SENTINEL_SERVICE_ROLE"],
    [{ CRON_SECRET: "short" }, "CRON_SECRET"],
    [{ SENTINEL_JOBS: "cron" }, "CRON_SECRET"],
  ])("rejects %j without printing the value", (override, path) => {
    try {
      loadConfig({ ...base, ...override });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).issues.map((issue) => issue.path)).toContain(path);
      expect(JSON.stringify((error as ConfigError).issues)).not.toContain("short");
    }
  });
});
