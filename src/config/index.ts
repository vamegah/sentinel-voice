// Configuration loader (T-010). Reads environment variables, validates them, and fails fast with
// the failing field names. Values are never echoed, because some are secret (DATABASE_URL).
import { z } from "zod";
import { ConfigError, type ConfigIssue } from "../errors/index.js";

const logLevels = ["trace", "debug", "info", "warn", "error"] as const;

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.length > 0 && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "postgres:" || url.protocol === "postgresql:") && url.hostname.length > 0;
  } catch {
    return false;
  }
}

function boundedInteger(min: number, max: number, fallback: number) {
  return z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return fallback;
      if (!/^[0-9]+$/.test(value.trim())) {
        context.addIssue({ code: "custom", message: `must be a whole number from ${String(min)} to ${String(max)}` });
        return z.NEVER;
      }
      const parsed = Number(value.trim());
      if (parsed < min || parsed > max) {
        context.addIssue({ code: "custom", message: `must be a whole number from ${String(min)} to ${String(max)}` });
        return z.NEVER;
      }
      return parsed;
    });
}

const environmentSchema = z.object({
  SENTINEL_LOG_LEVEL: z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return "info" as const;
      const level = value.trim().toLowerCase();
      if (!(logLevels as readonly string[]).includes(level)) {
        context.addIssue({ code: "custom", message: `must be one of ${logLevels.join(", ")}` });
        return z.NEVER;
      }
      return level as (typeof logLevels)[number];
    }),
  SENTINEL_PUBLIC_BASE_URL: z
    .string({ error: "is required" })
    .refine(isHttpsUrl, { message: "must be an https URL without credentials (used for Twilio signature validation)" }),
  DATABASE_URL: z
    .string({ error: "is required" })
    .refine(isPostgresUrl, { message: "must be a postgres:// or postgresql:// URL" }),
  TAC_ANALYTICS_DISABLED: z
    .string({ error: "is required and must be true (decision D-10)" })
    .refine((value) => value.trim().toLowerCase() === "true", { message: "must be true (decision D-10)" }),
  SENTINEL_HOST: z
    .string()
    .optional()
    .transform((value, context) => {
      const host = value === undefined || value.trim() === "" ? "127.0.0.1" : value.trim();
      if (!/^[A-Za-z0-9.:-]{1,253}$/.test(host)) {
        context.addIssue({ code: "custom", message: "must be a host name or IP address" });
        return z.NEVER;
      }
      return host;
    }),
  SENTINEL_PORT: boundedInteger(1, 65535, 8000),
  SENTINEL_TENANT_SECRET_PREFIXES: z
    .string()
    .optional()
    .transform((value, context) => {
      const entries = new Map<string, string>();
      for (const part of (value ?? "").split(",").map((item) => item.trim()).filter((item) => item !== "")) {
        const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})=([a-z0-9][a-z0-9_-]{0,62}\/)$/.exec(part);
        if (match?.[1] === undefined || match[2] === undefined) {
          context.addIssue({ code: "custom", message: "must be a comma-separated list of <tenant UUID>=<prefix>/" });
          return z.NEVER;
        }
        entries.set(match[1], match[2]);
      }
      return entries;
    }),
  SENTINEL_MAX_CALL_SECONDS: boundedInteger(30, 300, 300),
  SENTINEL_MAX_CONCURRENT_CALLS: boundedInteger(1, 100, 3),
  SENTINEL_CALLER_CALLS_PER_HOUR: boundedInteger(1, 60, 5),
});

export interface AppConfig {
  readonly logLevel: (typeof logLevels)[number];
  readonly publicBaseUrl: URL;
  /** Secret. Never log or print. */
  readonly databaseUrl: string;
  /** Address the voice server binds to. Default 127.0.0.1: reachable only through a local tunnel or proxy. */
  readonly host: string;
  readonly port: number;
  /** Tenant ID to the secret path prefix it may read with the environment secrets adapter (decision 0005). */
  readonly tenantSecretPrefixes: ReadonlyMap<string, string>;
  readonly limits: {
    /** Hard cap per call (D-14: 5 minutes). */
    readonly maxCallSeconds: number;
    /** Concurrent calls on the deployment (D-14 demo default 3). */
    readonly maxConcurrentCalls: number;
    /** Calls per caller number per hour (D-03 default 5). */
    readonly callerCallsPerHour: number;
  };
}

export type Environment = Readonly<Record<string, string | undefined>>;

/** Validates the environment. Throws ConfigError listing every failing variable; never includes values. */
export function loadConfig(environment: Environment): AppConfig {
  const result = environmentSchema.safeParse(environment);
  if (!result.success) {
    const issues: ConfigIssue[] = result.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.map(String).join(".") : "(environment)",
      message: issue.message,
    }));
    throw new ConfigError(issues);
  }
  const values = result.data;
  return {
    logLevel: values.SENTINEL_LOG_LEVEL,
    publicBaseUrl: new URL(values.SENTINEL_PUBLIC_BASE_URL),
    databaseUrl: values.DATABASE_URL,
    host: values.SENTINEL_HOST,
    port: values.SENTINEL_PORT,
    tenantSecretPrefixes: values.SENTINEL_TENANT_SECRET_PREFIXES,
    limits: {
      maxCallSeconds: values.SENTINEL_MAX_CALL_SECONDS,
      maxConcurrentCalls: values.SENTINEL_MAX_CONCURRENT_CALLS,
      callerCallsPerHour: values.SENTINEL_CALLER_CALLS_PER_HOUR,
    },
  };
}

/** One line per issue, for startup output. Contains field names and rules only. */
export function formatConfigError(error: ConfigError): string {
  return [`${error.code} ${error.publicMessage}`, ...error.issues.map((issue) => `  ${issue.path}: ${issue.message}`)].join("\n");
}
