// T-055 (decision 0020): offline policy checks on infra/*.tf, in the default `npm test` run. `terraform validate`
// checks the schemas (CI job "terraform"); this test checks the safety rules that validate cannot: no secret
// values in state, no number purchase, no delete rights, no identifiers in the repository, exact pins.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(process.cwd(), "infra");
const files = readdirSync(dir).filter((name) => name.endsWith(".tf"));
const source = files.map((name) => readFileSync(join(dir, name), "utf8")).join("\n");
const lock = readFileSync(join(dir, ".terraform.lock.hcl"), "utf8");

/** The text of one top-level block, from its header to the matching closing brace. */
function block(header: RegExp): string {
  const match = header.exec(source);
  if (match === null) throw new Error(`block not found: ${String(header)}`);
  let depth = 0;
  for (let index = source.indexOf("{", match.index); index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}" && --depth === 0) return source.slice(match.index, index + 1);
  }
  throw new Error("unbalanced braces");
}

describe("infra policy", () => {
  it("has the expected files", () => {
    expect(files.sort()).toEqual(["s3.tf", "secrets.tf", "twilio.tf", "variables.tf", "versions.tf"]);
  });

  it("pins the CLI and providers exactly, and the lock file matches the pins", () => {
    expect(source).toMatch(/required_version\s*=\s*"= 1\.17\.3"/);
    const pins = [...source.matchAll(/source\s*=\s*"([^"]+)"\s*\n\s*version\s*=\s*"([^"]+)"/g)].map((match) => [match[1], match[2]]);
    expect(pins).toEqual([
      ["hashicorp/aws", "= 6.75.0"],
      ["twilio/twilio", "= 0.18.46"],
    ]);
    for (const [name, version] of [
      ["hashicorp/aws", "6.75.0"],
      ["twilio/twilio", "0.18.46"],
    ] as const) {
      expect(lock).toMatch(new RegExp(`provider "registry\\.terraform\\.io/${name}" \\{\\s*version\\s*=\\s*"${version.replace(/\./g, "\\.")}"`));
    }
  });

  it("never puts a secret value into Terraform state", () => {
    expect(source).not.toMatch(/aws_secretsmanager_secret_version/);
    expect(source).not.toMatch(/secret_string|secret_binary/);
    expect(source).not.toMatch(/\b(auth_token|api_secret|password)\s*=/);
  });

  it("never buys or releases a Twilio number: import only, no number fields, prevent_destroy, off by default", () => {
    const number = block(/resource "twilio_api_accounts_incoming_phone_numbers" "demo"/);
    expect(number).not.toMatch(/\b(phone_number|area_code)\s*=/);
    expect(number).toMatch(/prevent_destroy\s*=\s*true/);
    expect(block(/^import \{/m)).toMatch(/to\s*=\s*twilio_api_accounts_incoming_phone_numbers\.demo/);
    expect(block(/variable "manage_twilio"/)).toMatch(/default\s*=\s*false/);
    expect(source.match(/resource "twilio_/g)?.length).toBe(2);
  });

  it("keeps the audit bucket locked: versioning, Object Lock, GOVERNANCE by default, no public access, no destroy", () => {
    expect(block(/resource "aws_s3_bucket" "audit_seal"/)).toMatch(/object_lock_enabled\s*=\s*true[\s\S]*prevent_destroy\s*=\s*true/);
    expect(block(/resource "aws_s3_bucket_versioning" "audit_seal"/)).toMatch(/status\s*=\s*"Enabled"/);
    expect(block(/variable "audit_seal_lock_mode"/)).toMatch(/default\s*=\s*"GOVERNANCE"/);
    const access = block(/resource "aws_s3_bucket_public_access_block" "audit_seal"/);
    for (const setting of ["block_public_acls", "block_public_policy", "ignore_public_acls", "restrict_public_buckets"]) {
      expect(access).toMatch(new RegExp(`${setting}\\s*=\\s*true`));
    }
  });

  it("grants the service only the actions its code calls, with no delete, bypass or wildcard", () => {
    const actions = [...source.matchAll(/actions\s*=\s*\[([^\]]*)\]/g)].flatMap((match) => [...(match[1] ?? "").matchAll(/"([^"]+)"/g)].map((action) => action[1]));
    expect(actions.sort()).toEqual(
      [
        "s3:GetBucketObjectLockConfiguration",
        "s3:GetBucketVersioning",
        "s3:GetObject",
        "s3:GetObjectRetention",
        "s3:PutObject",
        "s3:PutObjectRetention",
        "secretsmanager:GetSecretValue",
      ].sort(),
    );
    for (const action of actions) expect(action).not.toMatch(/\*|Delete|Bypass|Put.*Policy|PutBucket/);
  });

  it("holds no account IDs, SIDs, phone numbers, access keys or concrete URLs", () => {
    expect(source).not.toMatch(/\b(AC|PN|SK|UT|AP)[0-9a-f]{32}\b/);
    expect(source).not.toMatch(/\+[1-9][0-9]{7,14}\b/);
    expect(source).not.toMatch(/\bAKIA[0-9A-Z]{16}\b/);
    expect(source).not.toMatch(/\b[0-9]{12}\b/);
    // URLs only in comments (documentation), never as values.
    for (const line of source.split("\n").filter((entry) => /https?:\/\/[A-Za-z0-9]/.test(entry))) expect(line.trim()).toMatch(/^#/);
  });
});
