// AWS Secrets Manager SecretsPort (T-047; requirements 6 Security; design SecretsPort "Resolve vault
// references"; decision 0010). Contract from the GetSecretValue API reference, read 2026-12-26 (INT-38):
//   GetSecretValue { SecretId } returns the AWSCURRENT version's SecretString or SecretBinary; it needs
//   secretsmanager:GetSecretValue (and kms:Decrypt for a customer-managed key); each call is logged in
//   CloudTrail, so secret names must not hold sensitive data; client-side caching is recommended.
// Rules here:
// - secret:<path> maps to the secret name <namePrefix><path>. A tenant may read only paths under its own
//   prefix (the same rule as EnvSecrets), so one tenant's config cannot name another tenant's secret.
// - The secret is read in the AWS region set for the tenant's region (T-046); no region, no secret.
// - Only a non-empty SecretString is accepted; the whole string is the value (no JSON key lookup).
// - Values are cached in memory for cacheTtlMs (default 5 minutes); failures are not cached.
// - Every failure is ExternalFailureError("secrets"): no secret name, ARN or AWS message in errors or logs.
// Mock-tested only; never run against a real account (UNVERIFIED).
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { ExternalFailureError } from "../../errors/index.js";
import type { ClockPort } from "../../ports/clock.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { Region } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";

/** The part of SecretsManagerClient this adapter uses, so tests can pass a fake. */
export interface SecretsManagerSender {
  send(command: GetSecretValueCommand): Promise<unknown>;
}

const referencePattern = /^secret:([A-Za-z0-9/_.-]{1,200})$/;
const tenantPrefixPattern = /^[a-z0-9][a-z0-9_-]{0,62}\/$/;
/** Secrets Manager name characters (alphanumeric and /_+=.@-). */
const namePrefixPattern = /^[A-Za-z0-9/_+=.@-]{0,100}$/;
export const SECRETS_CACHE_TTL_MS = 300_000;
const MAX_SECRET_LENGTH = 65_536;

export interface AwsSecretsOptions {
  /** One sender (client) per tenant region that has an AWS region configured. */
  readonly senders: Readonly<Partial<Record<Region, SecretsManagerSender>>>;
  /** Tenant ID to the secret path prefix it may read, for example "demo/". */
  readonly tenantPrefixes: ReadonlyMap<string, string>;
  /** Prepended to every secret path to form the secret name. Default "sentinelvoice/". */
  readonly namePrefix?: string;
  readonly clock: ClockPort;
  readonly cacheTtlMs?: number;
}

export class AwsSecretsManagerSecrets implements SecretsPort {
  private readonly cache = new Map<string, { value: string; expiresAt: number }>();
  private readonly namePrefix: string;
  private readonly cacheTtlMs: number;

  constructor(private readonly options: AwsSecretsOptions) {
    for (const prefix of options.tenantPrefixes.values()) if (!tenantPrefixPattern.test(prefix)) throw new RangeError("secret path prefixes look like name/");
    this.namePrefix = options.namePrefix ?? "sentinelvoice/";
    if (!namePrefixPattern.test(this.namePrefix)) throw new RangeError("namePrefix may use letters, digits and /_+=.@- only");
    this.cacheTtlMs = options.cacheTtlMs ?? SECRETS_CACHE_TTL_MS;
    if (!Number.isInteger(this.cacheTtlMs) || this.cacheTtlMs < 0 || this.cacheTtlMs > 3_600_000) throw new RangeError("cacheTtlMs must be 0 to 3600000");
  }

  /** One SDK client per configured region; credentials come from the standard AWS chain. */
  static create(options: Omit<AwsSecretsOptions, "senders"> & { readonly awsRegions: Readonly<Partial<Record<Region, string>>> }): AwsSecretsManagerSecrets {
    const senders: Partial<Record<Region, SecretsManagerSender>> = {};
    for (const [region, awsRegion] of Object.entries(options.awsRegions) as [Region, string][]) senders[region] = new SecretsManagerClient({ region: awsRegion });
    return new AwsSecretsManagerSecrets({ ...options, senders });
  }

  async resolve(context: TenantContext, reference: string): Promise<string> {
    const path = referencePattern.exec(reference)?.[1];
    const prefix = this.options.tenantPrefixes.get(context.tenantId);
    if (path === undefined || prefix === undefined || !path.startsWith(prefix) || path.includes("..")) throw new ExternalFailureError("secrets");
    const sender = this.options.senders[context.region];
    if (sender === undefined) throw new ExternalFailureError("secrets");
    const secretId = `${this.namePrefix}${path}`;
    const key = `${context.region}|${secretId}`;
    const now = this.options.clock.now().getTime();
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expiresAt > now) return cached.value;
    let output: unknown;
    try {
      output = await sender.send(new GetSecretValueCommand({ SecretId: secretId }));
    } catch {
      // The AWS error may name the secret or account; it is not passed on.
      this.cache.delete(key);
      throw new ExternalFailureError("secrets");
    }
    const value = (output as { SecretString?: unknown } | null)?.SecretString;
    if (typeof value !== "string" || value.trim() === "" || value.length > MAX_SECRET_LENGTH) {
      this.cache.delete(key);
      throw new ExternalFailureError("secrets");
    }
    const trimmed = value.trim();
    if (this.cacheTtlMs > 0) this.cache.set(key, { value: trimmed, expiresAt: now + this.cacheTtlMs });
    return trimmed;
  }
}
