// Decision 0024: offline policy checks on the gated GitHub deploy (.github/workflows/deploy.yml and destroy.yml)
// and its one-time AWS setup (infra/bootstrap). Schema checks run in the CI terraform job; these tests check the
// rules that keep the deploy gated: who may assume which role, what each job may do, and that nothing secret is
// published from a public repository.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");
const bootstrapDir = join(process.cwd(), "infra", "bootstrap");
const bootstrap = readdirSync(bootstrapDir)
  .filter((name) => name.endsWith(".tf"))
  .map((name) => readFileSync(join(bootstrapDir, name), "utf8"))
  .join("\n");

interface Step {
  uses?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  environment?: string;
  permissions?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: unknown;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs: Record<string, Job>;
}
const deploy = parse(read(".github", "workflows", "deploy.yml")) as Workflow;
const destroy = parse(read(".github", "workflows", "destroy.yml")) as Workflow;
const rawWorkflows = read(".github", "workflows", "deploy.yml") + read(".github", "workflows", "destroy.yml");

const roleOf = (job: Job) => job.steps?.find((step) => step.uses?.startsWith("aws-actions/configure-aws-credentials@"))?.["with" as keyof Step] as Record<string, string> | undefined;

describe("bootstrap trust and permissions", () => {
  it("trusts GitHub's OIDC issuer with audience sts.amazonaws.com and the repository's immutable subject", () => {
    expect(bootstrap).toContain('url            = "https://token.actions.githubusercontent.com"');
    expect(bootstrap).toContain('client_id_list = ["sts.amazonaws.com"]');
    expect(bootstrap).toContain('default     = "repo:vamegah@102638632/sentinel-voice@1509545106"');
    expect((bootstrap.match(/variable = "token\.actions\.githubusercontent\.com:aud"/g) ?? []).length).toBe(2);
    expect((bootstrap.match(/variable = "token\.actions\.githubusercontent\.com:sub"/g) ?? []).length).toBe(2);
    expect(bootstrap).not.toMatch(/StringLike"\s*\n\s*variable = "token\.actions\.githubusercontent\.com:sub"/);
  });

  it("reuses an existing GitHub OIDC provider when its ARN is given, and only creates one otherwise", () => {
    // One provider per account for this URL; CrisisLine's bootstrap may already own it in the same account.
    expect(bootstrap).toContain('count          = var.github_oidc_provider_arn == null ? 1 : 0');
    expect(bootstrap).toMatch(/data "aws_iam_openid_connect_provider" "existing" \{\s*count = var\.github_oidc_provider_arn == null \? 0 : 1/);
    expect(bootstrap).toContain('condition     = contains(self.client_id_list, "sts.amazonaws.com")');
    expect(bootstrap).toContain('variable "github_oidc_provider_arn"');
    expect(bootstrap).toContain("default     = null");
    // Both trust policies use the chosen provider, never the created one directly.
    expect((bootstrap.match(/identifiers = \[local\.github_oidc_provider_arn\]/g) ?? []).length).toBe(2);
    expect(bootstrap).not.toContain("identifiers = [aws_iam_openid_connect_provider.github.arn]");
  });

  it("lets the plan role run only for jobs on main without an environment, and the deploy role only in the gated environments", () => {
    expect(bootstrap).toContain('plan_subjects   = ["${var.github_sub_prefix}:ref:refs/heads/main"]');
    expect(bootstrap).toContain('deploy_subjects = ["${var.github_sub_prefix}:environment:production", "${var.github_sub_prefix}:environment:production-destroy"]');
  });

  it("gives the plan role no Lightsail or IAM writes, and denies temporary SSH keys in both roles", () => {
    const planPolicy = bootstrap.slice(bootstrap.indexOf('data "aws_iam_policy_document" "plan"'), bootstrap.indexOf('data "aws_iam_policy_document" "deploy"'));
    expect(planPolicy).toContain('actions   = ["lightsail:Get*"]');
    expect(planPolicy).not.toMatch(/lightsail_writes|"lightsail:(Create|Delete|Put|Open|Close|Attach|Detach|Allocate|Release|Import|Enable|Disable)/);
    expect(planPolicy).not.toMatch(/"s3:PutObject"[^\]]*\]\s*\n\s*resources = \["\$\{aws_s3_bucket\.state\.arn\}\/\$\{local\.state_key\}"\]/);
    expect((bootstrap.match(/actions\s*= \["lightsail:GetInstanceAccessDetails"\]/g) ?? []).length).toBe(2);
    expect(bootstrap).not.toMatch(/"iam:|"lightsail:\*"|actions\s*= \["\*"\]/);
  });

  it("grants ListBucket on the state bucket without a prefix condition, so a missing state reads as 404", () => {
    const lists = [...bootstrap.matchAll(/sid\s*= "StateList"[\s\S]*?\n {2}\}/g)].map((match) => match[0]);
    expect(lists).toHaveLength(2);
    for (const block of lists) expect(block).not.toContain("condition");
  });

  it("keeps the state bucket private, versioned, encrypted and TLS-only", () => {
    for (const fragment of ['status = "Enabled"', "block_public_acls       = true", "restrict_public_buckets = true", 'sse_algorithm = "AES256"', 'object_ownership = "BucketOwnerEnforced"', 'variable = "aws:SecureTransport"']) {
      expect(bootstrap).toContain(fragment);
    }
  });
});

describe("gated deploy workflow", () => {
  it("runs on main only, one run at a time, with no default token permissions", () => {
    expect(Object.keys(deploy.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect((deploy.on["push"] as { branches?: string[] }).branches).toEqual(["main"]);
    expect(deploy.permissions).toEqual({});
    expect(deploy.concurrency).toEqual({ group: "sentinelvoice-production", "cancel-in-progress": false });
    for (const [name, job] of Object.entries(deploy.jobs)) expect(job.if ?? "", name).toContain("github.ref == 'refs/heads/main'");
  });

  it("uses the read-only role without approval and the deploy role only in the production environment", () => {
    expect(deploy.jobs["plan"]?.environment).toBeUndefined();
    expect(roleOf(deploy.jobs["plan"] ?? {})?.["role-to-assume"]).toBe("${{ vars.AWS_PLAN_ROLE_ARN }}");
    for (const name of ["apply", "app"]) {
      expect(deploy.jobs[name]?.environment, name).toBe("production");
      expect(roleOf(deploy.jobs[name] ?? {})?.["role-to-assume"], name).toBe("${{ vars.AWS_DEPLOY_ROLE_ARN }}");
    }
    for (const job of Object.values(deploy.jobs)) expect(job.permissions).toEqual({ contents: "read", "id-token": "write" });
  });

  it("reads secrets only in the approved app job, and always closes SSH again", () => {
    // The deploy secrets (SSH key, env file) only in the approved app job; the owner's SSH range is a secret too, so
    // public logs mask it, and is read by the Terraform jobs only.
    // Distinct names: the env file secret is read by the check step and by the copy step of the same job.
    const secretNames = (job: Job) => [...new Set([...JSON.stringify(job).matchAll(/secrets\.([A-Z_]+)/g)].map((match) => match[1]))];
    expect(secretNames(deploy.jobs["app"] ?? {}).sort()).toEqual(["LIGHTSAIL_SSH_PRIVATE_KEY", "PRODUCTION_ENV_FILE"]);
    for (const name of ["plan", "apply"]) expect(secretNames(deploy.jobs[name] ?? {}), name).toEqual(["SSH_ALLOWED_CIDR"]);
    expect(rawWorkflows).not.toContain("vars.SSH_ALLOWED_CIDR");
    const steps = deploy.jobs["app"]?.steps ?? [];
    const open = steps.findIndex((step) => step.run?.includes("open-instance-public-ports"));
    const close = steps.findIndex((step) => step.run?.includes("close-instance-public-ports"));
    expect(open).toBeGreaterThanOrEqual(0);
    expect(close).toBeGreaterThan(open);
    expect(steps[close]?.if).toBe("always()");
    expect(steps[open]?.run).toContain("cidrs=${RUNNER_IP}/32");
    expect(JSON.stringify(steps)).toContain("StrictHostKeyChecking=yes");
    // The key is written (CRs stripped, mode 600) before the first ssh that uses it.
    const deployRun = steps.find((step) => step.run?.includes("deploy.sh"))?.run ?? "";
    const write = deployRun.indexOf(`printf '%s\\n' "$SSH_KEY" | tr -d '\\r' > ~/.ssh/deploy_key`);
    expect(write).toBeGreaterThanOrEqual(0);
    expect(deployRun.indexOf("chmod 600 ~/.ssh/deploy_key")).toBeGreaterThan(write);
    expect(deployRun.indexOf('ssh "${opts[@]}"')).toBeGreaterThan(write);
    // The smoke check names a well-formed Account SID (without one the SDK answers 400, not 403).
    const smoke = steps.find((step) => step.name?.startsWith("smoke check"))?.run ?? "";
    expect(smoke).toContain('--data-urlencode "AccountSid=AC${zeros}"');
    expect(smoke).toContain('[ "$code" = "403" ]');
  });
});

describe("env file guard and rollback in the app job", () => {
  const steps = deploy.jobs["app"]?.steps ?? [];
  const check = steps.findIndex((step) => step.run?.includes("node deploy/aws/check-env.mjs"));
  const credentials = steps.findIndex((step) => step.uses?.startsWith("aws-actions/configure-aws-credentials@"));
  const copy = steps.findIndex((step) => step.run?.includes("deploy.sh"));

  it("checks the env file against the template before AWS access and before anything is copied", () => {
    expect(steps[0]?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(JSON.stringify(steps[0])).toContain('"persist-credentials":false');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(credentials);
    expect(check).toBeLessThan(copy);
    expect(steps[check]?.run).toContain("deploy/aws/env.production.example");
    expect(steps[check]?.run).toContain("umask 077");
    expect(steps[check]?.run).toContain('rm -f "$RUNNER_TEMP/sv.env"');
  });

  it("keeps the previous env file and puts it back when deploy.sh fails", () => {
    const run = steps[copy]?.run ?? "";
    const keep = run.indexOf("cp -p /opt/sentinelvoice/.env.production /opt/sentinelvoice/.env.production.prev");
    const install = run.indexOf("install -m 600 -o root -g root /tmp/sv.env /opt/sentinelvoice/.env.production");
    expect(keep).toBeGreaterThanOrEqual(0);
    expect(install).toBeGreaterThan(keep);
    expect(run).toContain('if ! ssh "${opts[@]}" "ubuntu@$HOST" "sudo /opt/sentinelvoice/app/deploy/aws/deploy.sh $COMMIT"; then');
    expect(run).toContain("install -m 600 -o root -g root /opt/sentinelvoice/.env.production.prev /opt/sentinelvoice/.env.production");
    expect(run.indexOf("exit 1", run.indexOf(".env.production.prev /opt"))).toBeGreaterThan(0);
  });
});

describe("gated destroy workflow", () => {
  it("starts only by hand with the typed confirmation, and destroys only after approval in production-destroy", () => {
    expect(Object.keys(destroy.on)).toEqual(["workflow_dispatch"]);
    expect(destroy.permissions).toEqual({});
    expect(destroy.jobs["plan-destroy"]?.if).toContain("inputs.confirm == 'destroy sentinelvoice'");
    expect(destroy.jobs["plan-destroy"]?.environment).toBeUndefined();
    expect(destroy.jobs["destroy"]?.environment).toBe("production-destroy");
    expect(destroy.jobs["destroy"]?.needs).toBe("plan-destroy");
    expect(roleOf(destroy.jobs["destroy"] ?? {})?.["role-to-assume"]).toBe("${{ vars.AWS_DEPLOY_ROLE_ARN }}");
    expect([...JSON.stringify(destroy).matchAll(/secrets\.([A-Z_]+)/g)].map((match) => match[1])).toEqual(["SSH_ALLOWED_CIDR", "SSH_ALLOWED_CIDR"]);
  });
});

describe("both workflows", () => {
  it("pin every action by full commit SHA and pass no plan file through public artifacts", () => {
    const uses = [...rawWorkflows.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1] ?? "");
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/);
    expect(rawWorkflows).not.toMatch(/actions\/(upload|download)-artifact@/);
    expect(rawWorkflows).not.toMatch(/\bAC[0-9a-fA-F]{32}\b|aws_access_key_id\s*:/i);
  });
});
