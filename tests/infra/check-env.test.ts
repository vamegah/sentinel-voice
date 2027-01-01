// deploy/aws/check-env.mjs: the env file guard the deploy job runs before copying settings to the instance. Uses the
// real template and synthetic values only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkEnv, templateKeys } from "../../deploy/aws/check-env.mjs";

const template = readFileSync(join(process.cwd(), "deploy", "aws", "env.production.example"), "utf8");
const keys = templateKeys(template);
const value = (key: string) => `synthetic-${key.toLowerCase().replace(/_/g, "-")}`;
const filled = (overrides: Record<string, string | undefined> = {}) =>
  keys
    .filter((key) => !(key in overrides) || overrides[key] !== undefined)
    .map((key) => `${key}=${overrides[key] ?? value(key)}`)
    .join("\n");

describe("env file guard", () => {
  it("reads every key of the template", () => {
    expect(keys).toContain("SENTINEL_PUBLIC_BASE_URL");
    expect(keys).toContain("SENTINEL_SECRET_DEMO_TWILIO_AUTH_TOKEN");
    expect(keys).toContain("SENTINEL_TENANT_FAILED_ID_CHECKS_PER_HOUR");
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("accepts a complete file, with comments, blank lines and values that contain = or :", () => {
    const text = `# production\n\n${filled({ SENTINEL_TENANT_SECRET_PREFIXES: "5e1d0c4b-7a2f-4c9e-8b3d-1f6a2e9c0d47=demo/", DATABASE_URL: "postgresql://u:p@postgres:5432/db" })}\n`;
    expect(checkEnv(text, template)).toEqual([]);
  });

  it("refuses the template itself, because its placeholders are still there", () => {
    expect(checkEnv(template, template).some((problem) => problem.endsWith("still a template placeholder"))).toBe(true);
  });

  it.each([
    ["a missing key", filled({ SENTINEL_DEMO_ACCOUNT_SID: undefined }), "SENTINEL_DEMO_ACCOUNT_SID: missing"],
    ["an empty value", filled({ POSTGRES_PASSWORD: "" }), "POSTGRES_PASSWORD: empty value"],
    ["a placeholder", filled({ SENTINEL_SECRET_DEMO_LLM: "<OpenRouter key>" }), "SENTINEL_SECRET_DEMO_LLM: still a template placeholder"],
    ["a space", filled({ VOICE_HOST: "voice example" }), "VOICE_HOST: value contains a space or a quote"],
    ["a quote", filled({ ADMIN_HOST: '"admin.example.invalid"' }), "ADMIN_HOST: value contains a space or a quote"],
    ["a duplicate", `${filled()}\nVOICE_HOST=again`, "VOICE_HOST: set twice"],
    ["a line that is not KEY=value", `${filled()}\nexport FOO`, "not a KEY=value line"],
    ["a carriage return", filled().replace("\n", "\r\n"), "carriage return"],
  ])("refuses %s", (_label, text, expected) => {
    expect(checkEnv(text, template).some((problem) => problem.includes(expected))).toBe(true);
  });

  it("names keys and line numbers only, never values", () => {
    const secret = "synthetic-secret-value-1234";
    const problems = checkEnv(filled({ SENTINEL_SECRET_DEMO_TICKET_KEY: `${secret} x`, SENTINEL_SECRET_DEMO_EMPLOYEE_ID_KEY: `<${secret}>` }), template);
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).not.toContain(secret);
  });
});
