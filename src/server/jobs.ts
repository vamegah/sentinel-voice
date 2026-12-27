// Scheduled jobs as a signed route (decision 0016 D; INT-42). On Vercel there is no long-running process for
// the setInterval loops, so a scheduled request runs one pass of each job instead:
//   GET /jobs/run   Authorization: Bearer <CRON_SECRET>
// Vercel Cron sends the project's CRON_SECRET as that bearer token. Anything else gets 401 with no detail,
// and the route does nothing. Each job is safe to run more than once (ticket leases, retention by database
// clock, sealing by segment ledger, session purge by expiry), so an overlapping or repeated run is harmless.
// A job that fails is logged and the others still run.
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { errorFields, type Logger } from "../observability/log.js";

export const JOBS_PATH = "/jobs/run";

export interface Job {
  readonly name: "ticket_retry" | "retention" | "audit_seal" | "session_purge";
  run(): Promise<unknown>;
}

export interface JobsRunResult {
  readonly ok: readonly string[];
  readonly failed: readonly string[];
}

/** Runs every job once, in order. Never throws. */
export async function runJobs(jobs: readonly Job[], logger: Logger): Promise<JobsRunResult> {
  const ok: string[] = [];
  const failed: string[] = [];
  for (const job of jobs) {
    try {
      await job.run();
      ok.push(job.name);
    } catch (error) {
      failed.push(job.name);
      logger.error("jobs.failed", { reason_code: job.name, ...errorFields(error) });
    }
  }
  logger.info("jobs.run", { count: ok.length, status: failed.length === 0 ? "ok" : "partial" });
  return { ok, failed };
}

/** Constant-time comparison of the Authorization header with "Bearer <secret>". */
export function bearerMatches(header: string | undefined, secret: string): boolean {
  if (header === undefined) return false;
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}

export function registerJobsRoute(app: FastifyInstance, options: { secret: string; jobs: readonly Job[]; logger: Logger }): void {
  if (options.secret.length < 16) throw new RangeError("the jobs secret must be at least 16 characters");
  app.get(JOBS_PATH, async (request, reply) => {
    const header = request.headers.authorization;
    if (!bearerMatches(typeof header === "string" ? header : undefined, options.secret)) {
      options.logger.warn("jobs.unauthorized", { http_status: 401 });
      return reply.code(401).type("text/plain").send("Unauthorized");
    }
    const result = await runJobs(options.jobs, options.logger);
    return reply.code(result.failed.length === 0 ? 200 : 500).type("application/json").send({ ok: result.ok, failed: result.failed });
  });
}
