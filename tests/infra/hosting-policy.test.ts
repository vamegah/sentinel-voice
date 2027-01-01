// Decisions 0023 and 0026: offline policy checks on what runs on the server. Production is deploy/aws/server-deploy.sh
// (sent by the deploy workflow); deploy/aws/compose.yml is the same stack for local tests only. These tests keep the
// two in agreement (images, ports, network layout, service settings) and check the rules a syntax check cannot:
// what is exposed, that nothing secret is printed or committed, and that every image is pinned.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");
interface Service {
  image?: string;
  ports?: string[];
  network_mode?: string;
  build?: unknown;
  command?: string[];
  environment?: Record<string, string>;
}
const compose = parse(read("deploy", "aws", "compose.yml")) as { services: Record<string, Service> };
const server = read("deploy", "aws", "server-deploy.sh");
const dockerfile = read("deploy", "aws", "Dockerfile");
const envExample = read("deploy", "aws", "env.production.example");
const pinned = (name: string) => new RegExp(`^${name}="([^"]+)"$`, "m").exec(server)?.[1];

describe("server deploy script (deploy/aws/server-deploy.sh)", () => {
  it("uses the same pinned Caddy and PostgreSQL images as the local Compose stack", () => {
    expect(pinned("CADDY_IMAGE")).toBe(compose.services["caddy"]?.image);
    expect(pinned("POSTGRES_IMAGE")).toBe(compose.services["postgres"]?.image);
    for (const image of [pinned("CADDY_IMAGE"), pinned("POSTGRES_IMAGE")]) expect(image).toMatch(/:[^@]+@sha256:[0-9a-f]{64}$/);
  });

  it("publishes only 80 and 443, from Caddy; the service and the ticket receiver join Caddy's namespace (F-08 loopback trust)", () => {
    const published = [...server.matchAll(/-p (\d+):(\d+)/g)].map((match) => `${match[1] ?? ""}:${match[2] ?? ""}`);
    expect(published).toEqual(["80:80", "443:443"]);
    expect(compose.services["caddy"]?.ports).toEqual(["80:80", "443:443"]);
    expect((server.match(/--network "container:\$CADDY"/g) ?? []).length).toBe(2);
    expect(compose.services["app"]?.network_mode).toBe("service:caddy");
    expect(compose.services["tickets"]?.network_mode).toBe("service:caddy");
    expect(compose.services["postgres"]?.ports).toBeUndefined();
  });

  it("starts the service with the same fixed settings as the Compose stack", () => {
    const fixed = Object.entries(compose.services["app"]?.environment ?? {});
    expect(fixed.length).toBeGreaterThanOrEqual(7);
    for (const [name, value] of fixed) expect(server, name).toContain(`-e ${name}=${value}`);
    expect(compose.services["tickets"]?.command).toEqual(["node", "dist/scripts/dev/ticket-receiver.js"]);
    expect(server).toContain('"$1" node dist/scripts/dev/ticket-receiver.js');
  });

  it("checks PostgreSQL health over TCP, gives it only its own settings, and runs migrations before the new service starts", () => {
    expect(server).toContain('--health-cmd "pg_isready -h 127.0.0.1 -U sentinel_owner -d sentinelvoice"');
    expect(server).toContain('--env-file "$ETC/postgres.env"');
    expect(server.indexOf("seed-demo-tenant.js")).toBeLessThan(server.indexOf('start_app "$IMAGE"'));
    expect(server).toContain("\\getenv pw SENTINEL_APP_DB_PASSWORD");
  });

  it("keeps the previous settings and image, and rolls back to both when the new version is not ready", () => {
    expect(server).toContain('cp -p "$ETC/app.env" "$ETC/app.env.previous"');
    expect(server).toMatch(/if ! ready; then[\s\S]*restore_settings[\s\S]*start_app "\$PREVIOUS"/);
    expect(server).toContain('echo "$IMAGE" > "$ETC/current-image"');
    expect(server.indexOf('echo "$IMAGE" > "$ETC/current-image"')).toBeGreaterThan(server.indexOf("if ! ready; then"));
  });

  it("never prints setting values: it lists names only and redacts secret-like words in log lines", () => {
    expect(server).toContain('echo "settings: $(cut -d= -f1 "$ETC/app.env" | sort | tr \'\\n\' \' \')"');
    expect(server).toContain("sed -E 's/(TOKEN|KEY|SECRET|PASSWORD|postgresql:)[^ ]*/[redacted]/g'");
    expect(server).not.toMatch(/\bset -x\b|echo "\$POSTGRES_PASSWORD|echo "\$SENTINEL_APP_DB_PASSWORD/);
    expect(server).toContain("umask 077");
  });

  it("restarts the namespace sharers after Caddy once Docker is up after a reboot", () => {
    expect(server).toContain("ExecStart=/bin/sh -c 'docker start $PG && docker restart $CADDY && docker restart $APP $TICKETS'");
    expect(server).toContain("systemctl enable sentinelvoice.service");
  });
});

describe("service image (deploy/aws/Dockerfile)", () => {
  it("pins every base by digest, runs as node, and ships the deploy script and Caddyfile it is deployed with", () => {
    const bases = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((match) => match[1]);
    expect(bases.length).toBeGreaterThan(0);
    for (const base of bases) expect(base).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toContain("COPY deploy/aws/server-deploy.sh deploy/aws/Caddyfile /opt/sentinelvoice/");
  });
});

describe("local Compose stack (deploy/aws/compose.yml)", () => {
  it("binds the service to loopback and uses password authentication for PostgreSQL", () => {
    expect(compose.services["app"]?.environment?.["SENTINEL_HOST"]).toBe("127.0.0.1");
    const pg = compose.services["postgres"]?.environment ?? {};
    expect(pg["POSTGRES_PASSWORD"]).toMatch(/^\$\{POSTGRES_PASSWORD:\?/);
    expect(JSON.stringify(compose)).not.toMatch(/POSTGRES_HOST_AUTH_METHOD|trust/);
  });
});

describe("settings list (deploy/aws/env.production.example)", () => {
  it("holds placeholders only, and lists every secret the deploy workflow stores", () => {
    const lines = envExample.split(/\r?\n/).filter((entry) => /^[A-Z_]+=/.test(entry));
    for (const line of lines) expect(line.slice(line.indexOf("=") + 1), line.slice(0, line.indexOf("="))).toMatch(/<[^>]+>/);
    expect(envExample).not.toMatch(/\bAC[0-9a-fA-F]{32}\b|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
    const workflow = read(".github", "workflows", "deploy.yml");
    const stored = [...workflow.matchAll(/^ {10}([A-Z_]+): \$\{\{ secrets\.\1 \}\}$/gm)].map((match) => match[1] ?? "");
    const listed = new Set(lines.map((line) => line.slice(0, line.indexOf("="))));
    expect(stored.length).toBeGreaterThanOrEqual(12);
    for (const name of stored) expect(listed.has(name), name).toBe(true);
  });
});
