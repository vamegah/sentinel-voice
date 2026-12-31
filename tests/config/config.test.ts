// T-010: configuration validation. Invalid config must fail at start with the field path,
// no stack trace, and no configured values in the output.
import { describe, expect, it } from "vitest";
import { formatConfigError, loadConfig } from "../../src/config/index.js";
import { ConfigError, ErrorCode } from "../../src/errors/index.js";
import { startup } from "../../src/index.js";

const secretDatabaseUrl = "postgresql://demo_user:demo-secret-value@db.example.invalid/sentinel";
const validEnvironment = {
  SENTINEL_PUBLIC_BASE_URL: "https://voice.example.invalid",
  DATABASE_URL: secretDatabaseUrl,
  TAC_ANALYTICS_DISABLED: "true",
};

function captureStderr(): { write(text: string): void; text(): string } {
  let buffer = "";
  return {
    write(text: string) {
      buffer += text;
    },
    text: () => buffer,
  };
}

function issuesFor(environment: Record<string, string | undefined>): { path: string; message: string }[] {
  try {
    loadConfig(environment);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return [...(error as ConfigError).issues];
  }
  throw new Error("expected loadConfig to throw");
}

describe("loadConfig", () => {
  it("accepts a valid environment and applies the documented defaults", () => {
    const config = loadConfig(validEnvironment);
    expect(config.logLevel).toBe("info");
    expect(config.publicBaseUrl.href).toBe("https://voice.example.invalid/");
    expect(config.limits).toEqual({ maxCallSeconds: 300, maxConcurrentCalls: 3, callerCallsPerHour: 5, tenantCallsPerHour: 60, tenantFailedIdChecksPerHour: 30 });
  });

  it("reads explicit limits and log level", () => {
    const config = loadConfig({
      ...validEnvironment,
      SENTINEL_LOG_LEVEL: "DEBUG",
      SENTINEL_MAX_CALL_SECONDS: "120",
      SENTINEL_MAX_CONCURRENT_CALLS: "2",
      SENTINEL_CALLER_CALLS_PER_HOUR: "10",
      SENTINEL_TENANT_CALLS_PER_HOUR: "200",
      SENTINEL_TENANT_FAILED_ID_CHECKS_PER_HOUR: "12",
    });
    expect(config.logLevel).toBe("debug");
    expect(config.limits).toEqual({ maxCallSeconds: 120, maxConcurrentCalls: 2, callerCallsPerHour: 10, tenantCallsPerHour: 200, tenantFailedIdChecksPerHour: 12 });
  });

  it("names every missing required variable", () => {
    const paths = issuesFor({}).map((issue) => issue.path);
    expect(paths).toEqual(expect.arrayContaining(["SENTINEL_PUBLIC_BASE_URL", "DATABASE_URL", "TAC_ANALYTICS_DISABLED"]));
  });

  it.each([
    ["SENTINEL_PUBLIC_BASE_URL", "http://voice.example.invalid"],
    ["SENTINEL_PUBLIC_BASE_URL", "https://user:pass@voice.example.invalid"],
    ["SENTINEL_PUBLIC_BASE_URL", "not a url"],
    ["DATABASE_URL", "mysql://localhost/db"],
    ["TAC_ANALYTICS_DISABLED", "false"],
    ["SENTINEL_LOG_LEVEL", "verbose"],
    ["SENTINEL_MAX_CALL_SECONDS", "301"],
    ["SENTINEL_MAX_CALL_SECONDS", "29"],
    ["SENTINEL_MAX_CALL_SECONDS", "12.5"],
    ["SENTINEL_MAX_CONCURRENT_CALLS", "0"],
    ["SENTINEL_CALLER_CALLS_PER_HOUR", "-1"],
    ["SENTINEL_TENANT_CALLS_PER_HOUR", "0"],
    ["SENTINEL_TENANT_CALLS_PER_HOUR", "1001"],
    ["SENTINEL_TENANT_FAILED_ID_CHECKS_PER_HOUR", "0"],
    ["SENTINEL_TENANT_FAILED_ID_CHECKS_PER_HOUR", "501"],
  ])("rejects %s=%s with that field path", (name, value) => {
    const issues = issuesFor({ ...validEnvironment, [name]: value });
    expect(issues.map((issue) => issue.path)).toEqual([name]);
  });

  it("never puts a configured value into issue messages", () => {
    const issues = issuesFor({ ...validEnvironment, DATABASE_URL: "mysql://demo_user:demo-secret-value@host/db" });
    expect(JSON.stringify(issues)).not.toContain("demo-secret-value");
  });
});

describe("startup", () => {
  it("returns exit code 0 and the config for a valid environment", () => {
    const stderr = captureStderr();
    const result = startup(validEnvironment, stderr);
    expect(result.exitCode).toBe(0);
    expect(result.config?.limits.maxCallSeconds).toBe(300);
    expect(stderr.text()).toBe("");
  });

  it("fails with exit code 1, field paths, no stack trace and no secret values", () => {
    const stderr = captureStderr();
    const result = startup({ DATABASE_URL: "mysql://demo_user:demo-secret-value@host/db" }, stderr);
    const output = stderr.text();
    expect(result.exitCode).toBe(1);
    expect(result.config).toBeUndefined();
    expect(output).toContain(ErrorCode.ConfigInvalid);
    expect(output).toContain("SENTINEL_PUBLIC_BASE_URL:");
    expect(output).toContain("DATABASE_URL:");
    expect(output).toContain("TAC_ANALYTICS_DISABLED:");
    expect(output).not.toMatch(/\bat\s+\S+\s+\(/);
    expect(output).not.toContain(".ts:");
    expect(output).not.toContain("demo-secret-value");
  });
});

describe("formatConfigError", () => {
  it("prints one line per issue under a coded header", () => {
    const text = formatConfigError(new ConfigError([{ path: "A", message: "is required" }]));
    expect(text).toBe(`${ErrorCode.ConfigInvalid} Configuration is invalid.\n  A: is required`);
  });
});

describe("audit seal settings (T-045)", () => {
  it("is off with no bucket and defaults to GOVERNANCE, 1 day and 100 records", () => {
    expect(loadConfig(validEnvironment).auditSeal).toEqual({ targets: {}, lockMode: "GOVERNANCE", lockDays: 1, segmentSize: 100 });
  });
  it("reads one bucket per region, the owner account and the lock settings", () => {
    const config = loadConfig({
      ...validEnvironment,
      SENTINEL_AUDIT_SEAL_US: "us-east-1:sentinel-audit-demo",
      SENTINEL_AUDIT_SEAL_EU: "eu-west-1:sentinel-audit-eu",
      SENTINEL_AUDIT_SEAL_ACCOUNT_ID: "123456789012",
      SENTINEL_AUDIT_SEAL_LOCK_MODE: "compliance",
      SENTINEL_AUDIT_SEAL_LOCK_DAYS: "30",
      SENTINEL_AUDIT_SEAL_SEGMENT_SIZE: "500",
    });
    expect(config.auditSeal).toEqual({
      targets: { US: { awsRegion: "us-east-1", bucket: "sentinel-audit-demo" }, EU: { awsRegion: "eu-west-1", bucket: "sentinel-audit-eu" } },
      expectedBucketOwner: "123456789012",
      lockMode: "COMPLIANCE",
      lockDays: 30,
      segmentSize: 500,
    });
  });
  it("names invalid seal settings without echoing their values", () => {
    const issues = issuesFor({
      ...validEnvironment,
      SENTINEL_AUDIT_SEAL_US: "not-a-target",
      SENTINEL_AUDIT_SEAL_ACCOUNT_ID: "12345",
      SENTINEL_AUDIT_SEAL_LOCK_MODE: "LEGAL",
      SENTINEL_AUDIT_SEAL_LOCK_DAYS: "0",
      SENTINEL_AUDIT_SEAL_SEGMENT_SIZE: "5",
    });
    expect(issues.map((issue) => issue.path).sort()).toEqual([
      "SENTINEL_AUDIT_SEAL_ACCOUNT_ID",
      "SENTINEL_AUDIT_SEAL_LOCK_DAYS",
      "SENTINEL_AUDIT_SEAL_LOCK_MODE",
      "SENTINEL_AUDIT_SEAL_SEGMENT_SIZE",
      "SENTINEL_AUDIT_SEAL_US",
    ]);
    expect(JSON.stringify(issues)).not.toMatch(/not-a-target|12345|LEGAL/);
  });
});

describe("deployment region (T-046)", () => {
  it("defaults to US and reads US, EU or APAC in any case", () => {
    expect(loadConfig(validEnvironment).deploymentRegion).toBe("US");
    expect(loadConfig({ ...validEnvironment, SENTINEL_DEPLOYMENT_REGION: "eu" }).deploymentRegion).toBe("EU");
    expect(loadConfig({ ...validEnvironment, SENTINEL_DEPLOYMENT_REGION: "APAC" }).deploymentRegion).toBe("APAC");
  });
  it("names an unknown region", () => {
    expect(issuesFor({ ...validEnvironment, SENTINEL_DEPLOYMENT_REGION: "MARS" }).map((issue) => issue.path)).toEqual(["SENTINEL_DEPLOYMENT_REGION"]);
  });
});

describe("secrets backend (T-047)", () => {
  it("defaults to environment variables with the sentinelvoice/ name prefix", () => {
    expect(loadConfig(validEnvironment).secrets).toEqual({ backend: "env", awsRegions: {}, namePrefix: "sentinelvoice/" });
  });
  it("reads the AWS backend with one AWS region per tenant region", () => {
    const config = loadConfig({ ...validEnvironment, SENTINEL_SECRETS_BACKEND: "AWS", SENTINEL_SECRETS_AWS_US: "us-east-1", SENTINEL_SECRETS_AWS_EU: "eu-west-1", SENTINEL_SECRETS_NAME_PREFIX: "sv/" });
    expect(config.secrets).toEqual({ backend: "aws", awsRegions: { US: "us-east-1", EU: "eu-west-1" }, namePrefix: "sv/" });
  });
  it("refuses the AWS backend without any region, and invalid values, naming only the variables", () => {
    expect(issuesFor({ ...validEnvironment, SENTINEL_SECRETS_BACKEND: "aws" }).map((issue) => issue.path)).toEqual(["SENTINEL_SECRETS_BACKEND"]);
    const issues = issuesFor({ ...validEnvironment, SENTINEL_SECRETS_BACKEND: "vault9", SENTINEL_SECRETS_AWS_APAC: "sydney", SENTINEL_SECRETS_NAME_PREFIX: "a b" });
    expect(issues.map((issue) => issue.path).sort()).toEqual(["SENTINEL_SECRETS_AWS_APAC", "SENTINEL_SECRETS_BACKEND", "SENTINEL_SECRETS_NAME_PREFIX"]);
    expect(JSON.stringify(issues)).not.toMatch(/vault9|sydney/);
  });
});