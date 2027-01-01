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

/** An AWS region name such as us-east-1, or undefined when unset (T-047). */
function awsRegion() {
  return z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return undefined;
      if (!/^[a-z]{2}(?:-[a-z]+)+-[0-9]$/.test(value.trim())) {
        context.addIssue({ code: "custom", message: "must be an AWS region name, for example us-east-1" });
        return z.NEVER;
      }
      return value.trim();
    });
}
/** "<AWS region>:<bucket>" for one tenant region's sealed audit segments (T-045, decision 0008). */
function sealTarget() {
  return z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return undefined;
      const match = /^([a-z]{2}(?:-[a-z]+)+-[0-9]):([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])$/.exec(value.trim());
      if (match?.[1] === undefined || match[2] === undefined) {
        context.addIssue({ code: "custom", message: "must be <AWS region>:<bucket name>, for example us-east-1:my-bucket" });
        return z.NEVER;
      }
      return { awsRegion: match[1], bucket: match[2] };
    });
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
  SENTINEL_ADMIN_PORT: boundedInteger(1, 65535, 8001),
  SENTINEL_ADMIN_PUBLIC_URL: z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return undefined;
      try {
        const url = new URL(value.trim());
        const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
        if ((url.protocol === "https:" || (url.protocol === "http:" && local)) && url.username === "" && url.password === "" && url.search === "" && (url.pathname === "/" || url.pathname === "")) {
          return url;
        }
      } catch {
        // reported below
      }
      context.addIssue({ code: "custom", message: "must be an https origin without a path (http only for localhost)" });
      return z.NEVER;
    }),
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
  // Threat-model F-04 (owner approved 2026-12-31): per-tenant hourly caps, high enough not to block judges.
  SENTINEL_TENANT_CALLS_PER_HOUR: boundedInteger(1, 1000, 60),
  SENTINEL_TENANT_FAILED_ID_CHECKS_PER_HOUR: boundedInteger(1, 500, 30),
  SENTINEL_DEPLOYMENT_REGION: z
    .string()
    .optional()
    .transform((value, context) => {
      const region = value === undefined || value.trim() === "" ? "US" : value.trim().toUpperCase();
      if (region !== "US" && region !== "EU" && region !== "APAC") {
        context.addIssue({ code: "custom", message: "must be US, EU or APAC" });
        return z.NEVER;
      }
      return region;
    }),
  SENTINEL_SECRETS_BACKEND: z
    .string()
    .optional()
    .transform((value, context) => {
      const backend = value === undefined || value.trim() === "" ? "env" : value.trim().toLowerCase();
      if (backend !== "env" && backend !== "aws") {
        context.addIssue({ code: "custom", message: "must be env or aws" });
        return z.NEVER;
      }
      return backend;
    }),
  SENTINEL_SECRETS_AWS_US: awsRegion(),
  SENTINEL_SECRETS_AWS_EU: awsRegion(),
  SENTINEL_SECRETS_AWS_APAC: awsRegion(),
  SENTINEL_SECRETS_NAME_PREFIX: z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return "sentinelvoice/";
      if (!/^[A-Za-z0-9/_+=.@-]{1,100}$/.test(value.trim())) {
        context.addIssue({ code: "custom", message: "may use letters, digits and /_+=.@- (up to 100)" });
        return z.NEVER;
      }
      return value.trim();
    }),
  SENTINEL_AUDIT_SEAL_US: sealTarget(),
  SENTINEL_AUDIT_SEAL_EU: sealTarget(),
  SENTINEL_AUDIT_SEAL_APAC: sealTarget(),
  SENTINEL_AUDIT_SEAL_ACCOUNT_ID: z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return undefined;
      if (!/^[0-9]{12}$/.test(value.trim())) {
        context.addIssue({ code: "custom", message: "must be a 12-digit AWS account ID" });
        return z.NEVER;
      }
      return value.trim();
    }),
  SENTINEL_AUDIT_SEAL_LOCK_MODE: z
    .string()
    .optional()
    .transform((value, context) => {
      const mode = value === undefined || value.trim() === "" ? "GOVERNANCE" : value.trim().toUpperCase();
      if (mode !== "GOVERNANCE" && mode !== "COMPLIANCE") {
        context.addIssue({ code: "custom", message: "must be GOVERNANCE or COMPLIANCE" });
        return z.NEVER;
      }
      return mode;
    }),
  SENTINEL_AUDIT_SEAL_LOCK_DAYS: boundedInteger(1, 36500, 1),
  SENTINEL_AUDIT_SEAL_SEGMENT_SIZE: boundedInteger(10, 10000, 100),
  SENTINEL_SESSION_STORE: choice(["memory", "postgres"], "memory"),
  SENTINEL_JOBS: choice(["loop", "cron"], "loop"),
  SENTINEL_SERVICE_ROLE: choice(["all", "voice", "admin"], "all"),
  CRON_SECRET: z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value === "") return undefined;
      if (value.length < 16 || /\s/.test(value)) {
        context.addIssue({ code: "custom", message: "must be at least 16 characters without spaces" });
        return z.NEVER;
      }
      return value;
    }),
});

/** An optional lower-case choice with a default. */
function choice<const T extends readonly [string, ...string[]]>(values: T, fallback: T[number]) {
  return z
    .string()
    .optional()
    .transform((value, context): T[number] => {
      const chosen = value === undefined || value.trim() === "" ? fallback : value.trim().toLowerCase();
      if (!(values as readonly string[]).includes(chosen)) {
        context.addIssue({ code: "custom", message: `must be ${values.join(" or ")}` });
        return z.NEVER;
      }
      return chosen;
    });
}

export interface AppConfig {
  readonly logLevel: (typeof logLevels)[number];
  readonly publicBaseUrl: URL;
  /** Secret. Never log or print. */
  readonly databaseUrl: string;
  /** Address the voice server binds to. Default 127.0.0.1: reachable only through a local tunnel or proxy. */
  readonly host: string;
  readonly port: number;
  /** Port of the admin API (T-050), on the same host as the voice server. Default 8001. */
  readonly adminPort: number;
  /** Public origin of the admin API, used for SSO callback URLs (T-051). Without it, sign-in is unavailable. */
  readonly adminPublicUrl?: URL;
  /** Tenant ID to the secret path prefix it may read with the environment secrets adapter (decision 0005). */
  readonly tenantSecretPrefixes: ReadonlyMap<string, string>;
  readonly limits: {
    /** Hard cap per call (D-14: 5 minutes). */
    readonly maxCallSeconds: number;
    /** Concurrent calls on the deployment (D-14 demo default 3). */
    readonly maxConcurrentCalls: number;
    /** Calls per caller number per hour (D-03 default 5). */
    readonly callerCallsPerHour: number;
    /** Answered calls per tenant per hour (F-04 default 60). */
    readonly tenantCallsPerHour: number;
    /** Employee IDs not found per tenant per hour before ID checks stop for an hour (F-04 default 30). */
    readonly tenantFailedIdChecksPerHour: number;
  };
  /**
   * Where tenant secret references are resolved (T-047, decision 0010). env: SENTINEL_SECRET_* variables
   * (default). aws: AWS Secrets Manager in the AWS region set for the tenant's region.
   */
  readonly secrets: {
    readonly backend: "env" | "aws";
    readonly awsRegions: Readonly<Partial<Record<"US" | "EU" | "APAC", string>>>;
    readonly namePrefix: string;
  };
  /** Region this deployment processes data in (T-046, decision 0009). Default US. */
  readonly deploymentRegion: "US" | "EU" | "APAC";
  /**
   * Sealed audit export (T-045, decision 0008). A tenant's segments go only to the bucket of its own region;
   * a region with no bucket is not sealed. Credentials come from the standard AWS chain, never from here.
   */
  readonly auditSeal: {
    readonly targets: Readonly<Partial<Record<"US" | "EU" | "APAC", { readonly awsRegion: string; readonly bucket: string }>>>;
    /** Expected bucket owner account; requests fail if the bucket belongs to another account. */
    readonly expectedBucketOwner?: string;
    readonly lockMode: "GOVERNANCE" | "COMPLIANCE";
    readonly lockDays: number;
    readonly segmentSize: number;
  };
  /**
   * Hosting shape (decision 0016). sessionStore: memory (one process; default) or postgres (shared by every
   * instance, migration 0009). jobs: loop (timers in this process; default) or cron (a signed route runs one
   * pass, for Vercel). serviceRole: all (voice and admin; default), voice or admin.
   */
  readonly hosting: {
    readonly sessionStore: "memory" | "postgres";
    readonly jobs: "loop" | "cron";
    readonly serviceRole: "all" | "voice" | "admin";
    /** Secret. Bearer token of the jobs route; required when jobs is cron. Never log or print. */
    readonly cronSecret?: string;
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
  if (
    values.SENTINEL_SECRETS_BACKEND === "aws" &&
    values.SENTINEL_SECRETS_AWS_US === undefined &&
    values.SENTINEL_SECRETS_AWS_EU === undefined &&
    values.SENTINEL_SECRETS_AWS_APAC === undefined
  ) {
    throw new ConfigError([{ path: "SENTINEL_SECRETS_BACKEND", message: "aws needs at least one of SENTINEL_SECRETS_AWS_US, _EU or _APAC" }]);
  }
  if (values.SENTINEL_JOBS === "cron" && values.CRON_SECRET === undefined) {
    throw new ConfigError([{ path: "CRON_SECRET", message: "is required when SENTINEL_JOBS is cron" }]);
  }
  return {
    hosting: {
      sessionStore: values.SENTINEL_SESSION_STORE,
      jobs: values.SENTINEL_JOBS,
      serviceRole: values.SENTINEL_SERVICE_ROLE,
      ...(values.CRON_SECRET === undefined ? {} : { cronSecret: values.CRON_SECRET }),
    },
    logLevel: values.SENTINEL_LOG_LEVEL,
    publicBaseUrl: new URL(values.SENTINEL_PUBLIC_BASE_URL),
    databaseUrl: values.DATABASE_URL,
    host: values.SENTINEL_HOST,
    port: values.SENTINEL_PORT,
    adminPort: values.SENTINEL_ADMIN_PORT,
    ...(values.SENTINEL_ADMIN_PUBLIC_URL === undefined ? {} : { adminPublicUrl: values.SENTINEL_ADMIN_PUBLIC_URL }),
    tenantSecretPrefixes: values.SENTINEL_TENANT_SECRET_PREFIXES,
    limits: {
      maxCallSeconds: values.SENTINEL_MAX_CALL_SECONDS,
      maxConcurrentCalls: values.SENTINEL_MAX_CONCURRENT_CALLS,
      callerCallsPerHour: values.SENTINEL_CALLER_CALLS_PER_HOUR,
      tenantCallsPerHour: values.SENTINEL_TENANT_CALLS_PER_HOUR,
      tenantFailedIdChecksPerHour: values.SENTINEL_TENANT_FAILED_ID_CHECKS_PER_HOUR,
    },
    secrets: {
      backend: values.SENTINEL_SECRETS_BACKEND,
      awsRegions: {
        ...(values.SENTINEL_SECRETS_AWS_US === undefined ? {} : { US: values.SENTINEL_SECRETS_AWS_US }),
        ...(values.SENTINEL_SECRETS_AWS_EU === undefined ? {} : { EU: values.SENTINEL_SECRETS_AWS_EU }),
        ...(values.SENTINEL_SECRETS_AWS_APAC === undefined ? {} : { APAC: values.SENTINEL_SECRETS_AWS_APAC }),
      },
      namePrefix: values.SENTINEL_SECRETS_NAME_PREFIX,
    },
    deploymentRegion: values.SENTINEL_DEPLOYMENT_REGION,
    auditSeal: {
      targets: {
        ...(values.SENTINEL_AUDIT_SEAL_US === undefined ? {} : { US: values.SENTINEL_AUDIT_SEAL_US }),
        ...(values.SENTINEL_AUDIT_SEAL_EU === undefined ? {} : { EU: values.SENTINEL_AUDIT_SEAL_EU }),
        ...(values.SENTINEL_AUDIT_SEAL_APAC === undefined ? {} : { APAC: values.SENTINEL_AUDIT_SEAL_APAC }),
      },
      ...(values.SENTINEL_AUDIT_SEAL_ACCOUNT_ID === undefined ? {} : { expectedBucketOwner: values.SENTINEL_AUDIT_SEAL_ACCOUNT_ID }),
      lockMode: values.SENTINEL_AUDIT_SEAL_LOCK_MODE,
      lockDays: values.SENTINEL_AUDIT_SEAL_LOCK_DAYS,
      segmentSize: values.SENTINEL_AUDIT_SEAL_SEGMENT_SIZE,
    },
  };
}

/** One line per issue, for startup output. Contains field names and rules only. */
export function formatConfigError(error: ConfigError): string {
  return [`${error.code} ${error.publicMessage}`, ...error.issues.map((issue) => `  ${issue.path}: ${issue.message}`)].join("\n");
}
