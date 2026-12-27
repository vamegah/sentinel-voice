// T-047: AWS Secrets Manager SecretsPort with a mocked sender (MOCKED: no AWS call is made). Checks the
// request, tenant prefix and region rules, value checks, caching, and that no secret value, name or AWS
// message appears in errors or logs.
import { GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { AwsSecretsManagerSecrets, SECRETS_CACHE_TTL_MS, type SecretsManagerSender } from "../../src/adapters/secrets/vault.js";
import { ExternalFailureError } from "../../src/errors/index.js";
import { createLogger } from "../../src/observability/log.js";
import { issueTenantContext } from "../../src/tenancy/context.js";

const tenantA = "11111111-1111-4111-8111-111111111111";
const tenantB = "22222222-2222-4222-8222-222222222222";
const correlationId = "33333333-3333-4333-8333-333333333333";
const contextA = issueTenantContext({ tenantId: tenantA, tenantRef: "tok_VAULTTENANTA0000001", region: "US", correlationId });
const contextAinEu = issueTenantContext({ tenantId: tenantA, tenantRef: "tok_VAULTTENANTA0000001", region: "EU", correlationId });
const contextB = issueTenantContext({ tenantId: tenantB, tenantRef: "tok_VAULTTENANTB0000002", region: "US", correlationId });
const secretValue = "synthetic-vault-value-7f3a";

class FakeSender implements SecretsManagerSender {
  readonly sent: GetSecretValueCommand[] = [];
  constructor(private readonly answer: (secretId: string) => unknown) {}
  send(command: GetSecretValueCommand): Promise<unknown> {
    this.sent.push(command);
    try {
      return Promise.resolve(this.answer(command.input.SecretId ?? ""));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
  }
}
function awsError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });
}

function build(answer: (secretId: string) => unknown, options: { ttl?: number } = {}) {
  const sender = new FakeSender(answer);
  const clock = new FakeClock("2027-01-02T10:00:00.000Z");
  const secrets = new AwsSecretsManagerSecrets({
    senders: { US: sender },
    tenantPrefixes: new Map([
      [tenantA, "tenant-a/"],
      [tenantB, "tenant-b/"],
    ]),
    clock,
    ...(options.ttl === undefined ? {} : { cacheTtlMs: options.ttl }),
  });
  return { sender, clock, secrets };
}

async function failure(promise: Promise<unknown>): Promise<ExternalFailureError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ExternalFailureError);
    return error as ExternalFailureError;
  }
  throw new Error("expected a failure");
}

describe("AwsSecretsManagerSecrets (mocked sender)", () => {
  it("reads <prefix><path> as SecretId in the tenant region's client and returns the trimmed SecretString", async () => {
    const t = build(() => ({ SecretString: ` ${secretValue}\n`, Name: "sentinelvoice/tenant-a/llm" }));
    expect(await t.secrets.resolve(contextA, "secret:tenant-a/llm")).toBe(secretValue);
    expect(t.sender.sent).toHaveLength(1);
    expect(t.sender.sent[0]).toBeInstanceOf(GetSecretValueCommand);
    expect(t.sender.sent[0]?.input).toEqual({ SecretId: "sentinelvoice/tenant-a/llm" });
  });

  it("refuses another tenant's path, a malformed reference and a path with .. before calling AWS", async () => {
    const t = build(() => ({ SecretString: secretValue }));
    await failure(t.secrets.resolve(contextA, "secret:tenant-b/llm"));
    await failure(t.secrets.resolve(contextB, "secret:tenant-a/llm"));
    await failure(t.secrets.resolve(contextA, "tenant-a/llm"));
    await failure(t.secrets.resolve(contextA, "secret:tenant-a/../tenant-b/llm"));
    const unknownTenant = issueTenantContext({ tenantId: "44444444-4444-4444-8444-444444444444", tenantRef: "tok_VAULTTENANTC0000003", region: "US", correlationId });
    await failure(t.secrets.resolve(unknownTenant, "secret:tenant-a/llm"));
    expect(t.sender.sent).toEqual([]);
  });

  it("resolves nothing for a tenant whose region has no AWS region configured", async () => {
    const t = build(() => ({ SecretString: secretValue }));
    await failure(t.secrets.resolve(contextAinEu, "secret:tenant-a/llm"));
    expect(t.sender.sent).toEqual([]);
  });

  it("refuses binary, empty and missing values", async () => {
    for (const output of [{ SecretBinary: new Uint8Array([1, 2]) }, { SecretString: "   " }, {}, null]) {
      const t = build(() => output);
      await failure(t.secrets.resolve(contextA, "secret:tenant-a/llm"));
    }
  });

  it("caches a value for five minutes and reads it again after that", async () => {
    let version = 1;
    const t = build(() => ({ SecretString: `${secretValue}-${String(version)}` }));
    expect(await t.secrets.resolve(contextA, "secret:tenant-a/llm")).toBe(`${secretValue}-1`);
    version = 2;
    t.clock.advance(SECRETS_CACHE_TTL_MS - 1);
    expect(await t.secrets.resolve(contextA, "secret:tenant-a/llm")).toBe(`${secretValue}-1`);
    t.clock.advance(1);
    expect(await t.secrets.resolve(contextA, "secret:tenant-a/llm")).toBe(`${secretValue}-2`);
    expect(t.sender.sent).toHaveLength(2);
  });

  it("does not cache failures, and with a TTL of 0 reads every time", async () => {
    let fail = true;
    const t = build(() => {
      if (fail) throw awsError("InternalServiceError", "synthetic outage");
      return { SecretString: secretValue };
    });
    await failure(t.secrets.resolve(contextA, "secret:tenant-a/llm"));
    fail = false;
    expect(await t.secrets.resolve(contextA, "secret:tenant-a/llm")).toBe(secretValue);
    const noCache = build(() => ({ SecretString: secretValue }), { ttl: 0 });
    await noCache.secrets.resolve(contextA, "secret:tenant-a/llm");
    await noCache.secrets.resolve(contextA, "secret:tenant-a/llm");
    expect(noCache.sender.sent).toHaveLength(2);
  });

  it("keeps the secret name, ARN, AWS message and value out of errors and logs", async () => {
    const arnMessage = "Secrets Manager can't find the specified secret arn:aws:secretsmanager:us-east-1:000000000000:secret:sentinelvoice/tenant-a/llm";
    const t = build(() => {
      throw awsError("ResourceNotFoundException", arnMessage);
    });
    const error = await failure(t.secrets.resolve(contextA, "secret:tenant-a/llm"));
    const lines: string[] = [];
    const logger = createLogger({ level: "trace", clock: new FakeClock(), sink: (line) => lines.push(line) });
    logger.error("secrets.failed", { error_name: error.name, error_code: error.code });
    const text = [error.message, error.publicMessage, String(error.cause), JSON.stringify(error), ...lines].join("\n");
    for (const leaked of ["arn:aws", "sentinelvoice/tenant-a", "tenant-a/llm", "ResourceNotFound", "000000000000", secretValue]) expect(text).not.toContain(leaked);
    expect(error.cause).toBeUndefined();
  });

  it("checks its settings when created", () => {
    const clock = new FakeClock();
    expect(() => new AwsSecretsManagerSecrets({ senders: {}, tenantPrefixes: new Map([[tenantA, "Bad Prefix"]]), clock })).toThrow(RangeError);
    expect(() => new AwsSecretsManagerSecrets({ senders: {}, tenantPrefixes: new Map(), namePrefix: "bad prefix", clock })).toThrow(RangeError);
    expect(() => new AwsSecretsManagerSecrets({ senders: {}, tenantPrefixes: new Map(), cacheTtlMs: -1, clock })).toThrow(RangeError);
  });
});
