// Decision 0023: offline policy checks on the AWS hosting (infra/hosting/*.tf, deploy/aws/). `terraform validate`
// checks the schema (CI job terraform); these tests check the safety rules a schema check cannot: what is exposed,
// that no secret or private key reaches Terraform state or the repository, and that every image is pinned.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");
const hostingDir = join(process.cwd(), "infra", "hosting");
const tf = readdirSync(hostingDir)
  .filter((name) => name.endsWith(".tf"))
  .map((name) => readFileSync(join(hostingDir, name), "utf8"))
  .join("\n");
const lock = read("infra", "hosting", ".terraform.lock.hcl");
interface Service {
  image?: string;
  ports?: string[];
  network_mode?: string;
  build?: unknown;
  environment?: Record<string, string>;
}
const compose = parse(read("deploy", "aws", "compose.yml")) as { services: Record<string, Service> };
const dockerfile = read("deploy", "aws", "Dockerfile");
const envExample = read("deploy", "aws", "env.production.example");

describe("hosting Terraform policy", () => {
  it("pins Terraform and the AWS provider exactly, with checksums for four platforms", () => {
    expect(tf).toMatch(/required_version\s*=\s*"= 1\.17\.3"/);
    expect(tf).toMatch(/version\s*=\s*"= 6\.75\.0"/);
    expect(lock).toContain('version     = "6.75.0"');
    expect((lock.match(/"h1:/g) ?? []).length).toBe(4);
  });

  it("imports the owner's public key and never creates a private key in state", () => {
    expect(tf).toMatch(/resource "aws_lightsail_key_pair" "owner"[\s\S]*?public_key\s*=/);
    expect(tf).not.toMatch(/pgp_key|tls_private_key|private_key\s*=/);
  });

  it("opens only 80 and 443 to everyone and 22 to the owner's range, which may not be 0.0.0.0/0", () => {
    const ports = [...tf.matchAll(/from_port\s*=\s*(\d+)/g)].map((match) => Number(match[1]));
    expect(ports.sort((a, b) => a - b)).toEqual([22, 80, 443]);
    expect(tf).toMatch(/from_port\s*=\s*22[\s\S]*?cidrs\s*=\s*\[var\.ssh_allowed_cidr\]/);
    expect(tf).toMatch(/!contains\(\["0\.0\.0\.0\/0"\], var\.ssh_allowed_cidr\)/);
    expect(tf).toMatch(/ip_address_type\s*=\s*"ipv4"/);
  });

  it("boots from the repository at a full commit SHA and passes no secret through user data or variables", () => {
    expect(tf).toMatch(/raw\.githubusercontent\.com\/vamegah\/sentinel-voice\/\$\{var\.git_commit\}\/deploy\/aws\/bootstrap\.sh/);
    expect(tf).toMatch(/\^\[0-9a-f\]\{40\}\$/);
    expect(tf).not.toMatch(/SENTINEL_SECRET_|POSTGRES_PASSWORD|DATABASE_URL|auth_token/);
  });

  it("keeps PostgreSQL data on a separate disk", () => {
    expect(tf).toContain('resource "aws_lightsail_disk" "data"');
    expect(tf).toContain('resource "aws_lightsail_disk_attachment" "data"');
  });
});

describe("hosting IAM policy (infra/hosting/iam-policy.json)", () => {
  interface Statement {
    Sid?: string;
    Effect?: string;
    Action?: string | string[];
    Resource?: string | string[];
    Condition?: Record<string, Record<string, string>>;
  }
  const policy = JSON.parse(read("infra", "hosting", "iam-policy.json")) as { Version?: string; Statement?: Statement[] };
  const statements = policy.Statement ?? [];
  const actionsOf = (statement: Statement) => (Array.isArray(statement.Action) ? statement.Action : [statement.Action ?? ""]);

  it("allows only named actions, denies temporary SSH keys, and never uses a whole-service or global wildcard", () => {
    expect(policy.Version).toBe("2012-10-17");
    const denies = statements.filter((statement) => statement.Effect === "Deny");
    expect(denies.map((statement) => statement.Action)).toEqual(["lightsail:GetInstanceAccessDetails"]);
    for (const statement of statements.filter((entry) => entry.Effect !== "Deny")) {
      expect(statement.Effect, statement.Sid).toBe("Allow");
      for (const action of actionsOf(statement)) {
        expect(action, statement.Sid).not.toMatch(/^\*$|:\*$/);
        expect(action, statement.Sid).toMatch(/^(lightsail|route53):[A-Za-z*]+$/);
      }
    }
    // The only wildcard action is the read-only Get* family.
    const wildcards = statements.flatMap(actionsOf).filter((action) => action.includes("*"));
    expect(wildcards).toEqual(["lightsail:Get*"]);
  });

  it("limits every Lightsail statement to us-east-1 and Route 53 changes to one hosted zone", () => {
    for (const statement of statements.filter((entry) => entry.Effect === "Allow" && actionsOf(entry).some((action) => action.startsWith("lightsail:")))) {
      expect(statement.Condition?.["StringEquals"]?.["aws:RequestedRegion"], statement.Sid).toBe("us-east-1");
    }
    const change = statements.find((entry) => actionsOf(entry).includes("route53:ChangeResourceRecordSets"));
    expect(change?.Resource).toMatch(/^arn:aws:route53:::hostedzone\/[^*]+$/);
  });
});

describe("production Compose policy", () => {
  it("publishes only 80 and 443, from Caddy; the app and the ticket receiver share Caddy's network", () => {
    const published = Object.entries(compose.services).filter(([, service]) => (service.ports ?? []).length > 0);
    expect(published.map(([name]) => name)).toEqual(["caddy"]);
    expect(compose.services["caddy"]?.ports).toEqual(["80:80", "443:443"]);
    expect(compose.services["app"]?.network_mode).toBe("service:caddy");
    expect(compose.services["tickets"]?.network_mode).toBe("service:caddy");
    expect(compose.services["postgres"]?.ports).toBeUndefined();
  });

  it("checks PostgreSQL health over TCP, and recreates the namespace sharers together on deploy and after boot", () => {
    const pgHealth = (compose.services["postgres"] as { healthcheck?: { test?: string[] } } | undefined)?.healthcheck?.test ?? [];
    expect(pgHealth).toEqual(["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "sentinel_owner", "-d", "sentinelvoice"]);
    const deploySh = read("deploy", "aws", "deploy.sh");
    expect(deploySh).toContain("compose up -d --force-recreate caddy app tickets");
    expect(deploySh).toMatch(/ExecStart=\/usr\/bin\/docker compose .* up -d --force-recreate caddy app tickets/);
    expect(deploySh).toContain("systemctl enable sentinelvoice.service");
    const bootstrapSh = read("deploy", "aws", "bootstrap.sh");
    expect(bootstrapSh).toContain("cloud-init status --wait");
    expect(bootstrapSh).toContain("DPkg::Lock::Timeout=600");
  });

  it("binds the service to loopback and uses password authentication for PostgreSQL", () => {
    expect(compose.services["app"]?.environment?.["SENTINEL_HOST"]).toBe("127.0.0.1");
    const pg = compose.services["postgres"]?.environment ?? {};
    expect(pg["POSTGRES_PASSWORD"]).toMatch(/^\$\{POSTGRES_PASSWORD:\?/);
    expect(JSON.stringify(compose)).not.toMatch(/POSTGRES_HOST_AUTH_METHOD|trust/);
  });

  it("pins every image and the Dockerfile base by digest", () => {
    for (const [name, service] of Object.entries(compose.services)) {
      if (service.build !== undefined || service.image?.startsWith("sentinelvoice:")) continue;
      expect(service.image, name).toMatch(/:[^@]+@sha256:[0-9a-f]{64}$/);
    }
    const bases = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((match) => match[1]);
    expect(bases.length).toBeGreaterThan(0);
    for (const base of bases) expect(base).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(dockerfile).toMatch(/^USER node$/m);
  });

  it("ships an env template with placeholders only", () => {
    // Names that carry a secret or an account identifier must hold a <placeholder>. The two receiver URLs under
    // SENTINEL_SECRET_ are fixed loopback addresses, not secrets.
    const loopbackUrls = new Set(["SENTINEL_SECRET_DEMO_TICKET_URL", "SENTINEL_SECRET_DEMO_NOTICE_URL"]);
    const secretName = (name: string) => (name.startsWith("SENTINEL_SECRET_") && !loopbackUrls.has(name)) || /PASSWORD|DATABASE_URL|_ACCOUNT_SID$/.test(name);
    const checked: string[] = [];
    for (const line of envExample.split(/\r?\n/).filter((entry) => /^[A-Z_]+=/.test(entry))) {
      const name = line.slice(0, line.indexOf("="));
      if (!secretName(name)) continue;
      checked.push(name);
      expect(line.slice(line.indexOf("=") + 1), name).toMatch(/<[^>]+>/);
    }
    expect(checked.length).toBeGreaterThanOrEqual(10);
    expect(envExample).not.toMatch(/\bAC[0-9a-fA-F]{32}\b/);
  });
});
