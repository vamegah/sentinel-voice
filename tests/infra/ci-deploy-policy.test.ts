// Decision 0026: offline policy checks on the AWS deploy (deploy/aws/bootstrap.yml and stack.yml, and
// .github/workflows/deploy.yml and destroy.yml), the same design as CrisisLine's decision 0015. cfn-lint, shellcheck
// and actionlint check the syntax in CI (job deploy-assets); these tests check the rules that keep the deploy gated
// and scoped: who may assume the role, what it may do, what the server exposes, and that no secret is printed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, type Tags } from "yaml";

const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");
// CloudFormation short-form tags, kept as { "!Tag": value } so the tests can look inside them.
const cfnTags: Tags = ["Ref", "Sub", "GetAtt", "If", "Equals", "Not", "Select", "GetAZs", "Base64", "And", "Or", "Join"].flatMap((name) => [
  { tag: `!${name}`, resolve: (value: unknown) => ({ [`!${name}`]: value }) },
  { tag: `!${name}`, collection: "seq" as const, resolve: (value: unknown) => ({ [`!${name}`]: (value as { toJSON(): unknown }).toJSON() }) },
]);
const cfn = (file: string) => parse(read("deploy", "aws", file), { customTags: cfnTags }) as Template;

interface Statement {
  Sid?: string;
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}
interface Resource {
  Type: string;
  Condition?: string;
  Properties?: Record<string, unknown>;
}
interface Template {
  Parameters: Record<string, { Default?: unknown; AllowedValues?: unknown[] }>;
  Rules?: Record<string, unknown>;
  Resources: Record<string, Resource>;
}
interface Step {
  uses?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Job {
  if?: string;
  environment?: string | { name: string };
  permissions?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: unknown;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs: Record<string, Job>;
}

const bootstrap = cfn("bootstrap.yml");
const stack = cfn("stack.yml");
const deploy = parse(read(".github", "workflows", "deploy.yml")) as Workflow;
const destroy = parse(read(".github", "workflows", "destroy.yml")) as Workflow;
const deployJob = deploy.jobs["deploy"] ?? {};
const destroyJob = destroy.jobs["destroy"] ?? {};
const deployRaw = read(".github", "workflows", "deploy.yml");
const actionsOf = (statement: Statement) => (Array.isArray(statement.Action) ? statement.Action : [statement.Action ?? ""]);
const policyOf = (role: Resource | undefined) => ((role?.Properties?.["Policies"] as { PolicyDocument: { Statement: Statement[] } }[] | undefined) ?? [])[0]?.PolicyDocument.Statement ?? [];
const stepIndex = (job: Job, test: (step: Step) => boolean) => (job.steps ?? []).findIndex(test);

describe("bootstrap (deploy/aws/bootstrap.yml)", () => {
  const role = bootstrap.Resources["DeployRole"];
  const statements = policyOf(role);

  it("reuses an existing GitHub OIDC provider by default and requires its ARN, because an account has only one", () => {
    expect(bootstrap.Parameters["CreateOidcProvider"]?.Default).toBe("false");
    expect(bootstrap.Resources["GitHubOidcProvider"]?.Condition).toBe("MakeProvider");
    expect(JSON.stringify(bootstrap.Rules)).toContain('"!Not":[{"!Equals":[{"!Ref":"ExistingOidcProviderArn"},""]}]');
    expect(bootstrap.Resources["GitHubOidcProvider"]?.Properties?.["ClientIdList"]).toEqual(["sts.amazonaws.com"]);
  });

  it("trusts only jobs in the production environment of this repository, by its immutable subject", () => {
    expect(bootstrap.Parameters["GitHubSubjectPrefix"]?.Default).toBe("repo:vamegah@102638632/sentinel-voice@1509545106");
    expect(bootstrap.Parameters["GitHubEnvironment"]?.Default).toBe("production");
    const trust = JSON.stringify(role?.Properties?.["AssumeRolePolicyDocument"]);
    expect(trust).toContain('"token.actions.githubusercontent.com:aud":"sts.amazonaws.com"');
    expect(trust).toContain('"token.actions.githubusercontent.com:sub":{"!Sub":"${GitHubSubjectPrefix}:environment:${GitHubEnvironment}"}');
    expect(trust).toContain('"StringEquals"');
    expect(trust).not.toContain("StringLike");
  });

  it("scopes every write to the sentinelvoice stack, its instance role, its ECR repository and its parameters", () => {
    const sid = (name: string) => statements.find((statement) => statement.Sid === name);
    expect(JSON.stringify(sid("CloudFormationOwnStack")?.Resource)).toContain("stack/${AppStackName}/*");
    expect(JSON.stringify(sid("InstanceRoleOfTheStack")?.Resource)).toContain("role/${AppStackName}-instance");
    expect(JSON.stringify(sid("EcrRepositoryOfTheStack")?.Resource)).toContain("repository/${AppStackName}");
    expect(JSON.stringify(sid("AppParameters")?.Resource)).toContain("parameter/${AppStackName}/*");
    expect(sid("Ec2ForTheStack")?.Condition?.["StringEquals"]?.["aws:RequestedRegion"]).toEqual({ "!Ref": "AWS::Region" });
    expect(sid("OnlyOnTheStackServer")?.Condition?.["StringEquals"]?.["ssm:resourceTag/sentinelvoice:stack"]).toEqual({ "!Ref": "AppStackName" });
    expect(bootstrap.Parameters["AppStackName"]?.Default).toBe("sentinelvoice");
  });

  it("lets the instance role get only the SSM core policy, and never grants a whole-service or global wildcard", () => {
    const deny = statements.find((statement) => statement.Sid === "OnlySsmCorePolicyMayBeAttached");
    expect(deny?.Effect).toBe("Deny");
    expect(JSON.stringify(deny?.Condition)).toContain("AmazonSSMManagedInstanceCore");
    for (const statement of statements) {
      for (const action of actionsOf(statement)) expect(action, statement.Sid).not.toMatch(/^\*$|^[a-z0-9]+:\*$/);
    }
    // The only wildcard action is EC2's read-only Describe family, limited to the region.
    expect(statements.flatMap(actionsOf).filter((action) => action.includes("*"))).toEqual(["ec2:Describe*"]);
  });
});

describe("application stack (deploy/aws/stack.yml)", () => {
  it("opens only 80 and 443 to everyone and has no SSH", () => {
    const ingress = (stack.Resources["WebSecurityGroup"]?.Properties?.["SecurityGroupIngress"] as { FromPort: number; ToPort: number }[]) ?? [];
    expect([...new Set(ingress.map((rule) => rule.FromPort))].sort((a, b) => a - b)).toEqual([80, 443]);
    expect(ingress.every((rule) => rule.FromPort === rule.ToPort)).toBe(true);
    expect(JSON.stringify(stack)).not.toMatch(/KeyName|"FromPort":22\b/);
  });

  it("encrypts both disks, keeps PostgreSQL on its own data disk, and requires IMDSv2", () => {
    expect(stack.Resources["DataVolume"]?.Properties?.["Encrypted"]).toBe(true);
    expect(JSON.stringify(stack.Resources["Server"]?.Properties?.["BlockDeviceMappings"])).toContain('"Encrypted":true');
    expect(stack.Resources["Server"]?.Properties?.["MetadataOptions"]).toEqual({ HttpTokens: "required", HttpPutResponseHopLimit: 1 });
    const userData = JSON.stringify(stack.Resources["Server"]?.Properties?.["UserData"]);
    expect(userData).toContain("/srv/sentinel-data");
    expect(userData).toContain("install -d -m 700 -o 999 -g 999 /srv/sentinel-data/pgdata");
  });

  it("lets the instance read only its own settings and pull only its own image", () => {
    const statements = policyOf(stack.Resources["InstanceRole"]);
    const settings = statements.find((statement) => statement.Sid === "ReadOwnSettings");
    expect(JSON.stringify(settings?.Resource)).toContain("parameter/${AWS::StackName}/app/*");
    expect(actionsOf(settings ?? {})).toEqual(["ssm:GetParametersByPath", "ssm:GetParameter"]);
    expect(statements.find((statement) => statement.Sid === "PullOwnImage")?.Resource).toEqual({ "!GetAtt": "Repository.Arn" });
    expect(stack.Resources["Repository"]?.Properties?.["ImageTagMutability"]).toBe("IMMUTABLE");
  });

  it("tags the server so the deploy role may run commands on it, and uses a range apart from CrisisLine's", () => {
    expect(JSON.stringify(stack.Resources["Server"]?.Properties?.["Tags"])).toContain('"Key":"sentinelvoice:stack"');
    expect(stack.Resources["Vpc"]?.Properties?.["CidrBlock"]).toBe("10.81.0.0/16");
  });
});

describe("deploy workflow", () => {
  it("runs after a successful CI push to main in this repository, or by hand from main, one run at a time, with approval", () => {
    expect(Object.keys(deploy.on).sort()).toEqual(["workflow_dispatch", "workflow_run"]);
    expect(deploy.on["workflow_run"]).toEqual({ workflows: ["ci"], types: ["completed"], branches: ["main"] });
    expect(deployJob.if).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(deployJob.if).toContain("github.event.workflow_run.event == 'push'");
    expect(deployJob.if).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
    expect(deployJob.if).toContain("github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'");
    expect((deployJob.environment as { name: string }).name).toBe("production");
    expect(deployJob.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(deploy.concurrency).toEqual({ group: "sentinelvoice-production", "cancel-in-progress": false });
  });

  it("checks every required setting before AWS is touched, naming settings and never printing values", () => {
    const check = stepIndex(deployJob, (step) => step.name === "Check required settings");
    const credentials = stepIndex(deployJob, (step) => step.uses?.startsWith("aws-actions/configure-aws-credentials@") === true);
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(credentials);
    const step = deployJob.steps?.[check];
    const store = deployJob.steps?.find((entry) => entry.name === "Store settings in Parameter Store");
    // Every secret stored in Parameter Store is checked first.
    const secretsIn = (entry: Step | undefined) => Object.keys(entry?.env ?? {}).filter((name) => entry?.env?.[name]?.startsWith("${{ secrets."));
    expect(secretsIn(step).sort()).toEqual(secretsIn(store).sort());
    expect(secretsIn(store)).toHaveLength(12);
    expect(step?.run).toContain('case "$value" in *[[:space:]\\"\\\'\\<\\>]*)');
    expect(step?.run).not.toMatch(/echo[^\n]*\$value/);
  });

  it("stores secrets as SecureString, builds the image once per commit, and reaches the server only through SSM", () => {
    const store = deployJob.steps?.find((entry) => entry.name === "Store settings in Parameter Store")?.run ?? "";
    expect(store).toMatch(/SENTINEL_SECRET_DEMO_TICKET_KEY; do\s+put "\$name" SecureString/);
    expect(deployRaw).not.toMatch(/\bssh\b|LIGHTSAIL|PRODUCTION_ENV_FILE/);
    expect(deployRaw).toContain("--document-name AWS-RunShellScript");
    expect(deployRaw).toContain("docker run --rm --entrypoint cat '$IMAGE' /opt/sentinelvoice/server-deploy.sh");
    const build = deployJob.steps?.find((entry) => entry.name === "Build and push the image");
    expect(build?.if).toBe("steps.image.outputs.exists == 'false'");
    expect(build?.with?.["file"]).toBe("deploy/aws/Dockerfile");
  });

  it("checks both public names and expects 403 for an unsigned call for an unknown account", () => {
    const smoke = deployJob.steps?.find((entry) => entry.name === "Check the public URLs")?.run ?? "";
    expect(smoke).toContain('for host in "$VOICE_HOST" "$ADMIN_HOST"');
    expect(smoke).toContain('--data-urlencode "AccountSid=AC${zeros}"');
    expect(smoke).toContain('[ "$code" = "403" ]');
  });
});

describe("destroy workflow", () => {
  it("starts only by hand from main, with the typed confirmation, in the production environment", () => {
    expect(Object.keys(destroy.on)).toEqual(["workflow_dispatch"]);
    expect(destroyJob.if).toBe("github.ref == 'refs/heads/main'");
    expect(destroyJob.environment).toBe("production");
    expect(destroy.concurrency?.group).toBe("sentinelvoice-production");
    expect(destroyJob.steps?.[0]?.run).toContain('if [ "$CONFIRM" != "$STACK" ]');
  });

  it("stops the service and PostgreSQL before the snapshot, and snapshots before deleting the stack", () => {
    const stop = stepIndex(destroyJob, (step) => step.name?.startsWith("Stop the containers") === true);
    const snapshot = stepIndex(destroyJob, (step) => step.name === "Snapshot the data disk");
    const remove = stepIndex(destroyJob, (step) => step.name === "Delete the stack");
    expect(stop).toBeGreaterThan(0);
    expect(snapshot).toBeGreaterThan(stop);
    expect(remove).toBeGreaterThan(snapshot);
    expect(destroyJob.steps?.[stop]?.run).toContain("docker stop --time 60 sentinelvoice-postgres");
    expect(destroyJob.steps?.[snapshot]?.run).toContain("aws ec2 wait snapshot-completed");
  });
});
