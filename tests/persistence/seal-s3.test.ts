// T-045 unit tests for the S3 seal store against a fake sender (MOCKED: no AWS call is made). They pin the
// request fields taken from the S3 API reference (INT-36) and the mapping of responses and errors.
import { GetBucketVersioningCommand, GetObjectLockConfigurationCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { S3SealStore, type S3Sender } from "../../src/persistence/seal-s3.js";

type Command = Parameters<S3Sender["send"]>[0];
function serviceError(status: number): Error {
  return Object.assign(new Error(`synthetic ${String(status)}`), { $metadata: { httpStatusCode: status } });
}
class FakeSender implements S3Sender {
  readonly sent: Command[] = [];
  constructor(private readonly answer: (command: Command) => unknown) {}
  send(command: Command): Promise<unknown> {
    this.sent.push(command);
    try {
      return Promise.resolve(this.answer(command));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
  }
}
const retainUntil = new Date("2027-01-03T12:00:00.000Z");
const put = { key: "audit/tok_SEALTENANT00000001/00000001-1-10.jsonl", body: Buffer.from("line\n"), sha256Base64: "c2hh", lockMode: "GOVERNANCE" as const, retainUntil };

describe("S3SealStore (mocked sender)", () => {
  it("uploads with If-None-Match, a SHA-256 checksum, the lock mode, the retain-until date and the expected owner", async () => {
    const sender = new FakeSender(() => ({ VersionId: "v1" }));
    const store = new S3SealStore(sender, "sentinel-audit-demo", "123456789012");
    expect(await store.put(put)).toEqual({ alreadyExists: false, versionId: "v1" });
    const command = sender.sent[0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command?.input).toEqual({
      Bucket: "sentinel-audit-demo",
      Key: put.key,
      Body: put.body,
      ContentType: "application/x-ndjson",
      IfNoneMatch: "*",
      ChecksumAlgorithm: "SHA256",
      ChecksumSHA256: "c2hh",
      ObjectLockMode: "GOVERNANCE",
      ObjectLockRetainUntilDate: retainUntil,
      ExpectedBucketOwner: "123456789012",
    });
  });

  it("reports an existing key (412) and passes other errors on", async () => {
    expect(await new S3SealStore(new FakeSender(() => { throw serviceError(412); }), "b-1").put(put)).toEqual({ alreadyExists: true });
    await expect(new S3SealStore(new FakeSender(() => { throw serviceError(403); }), "b-1").put(put)).rejects.toThrow("synthetic 403");
  });

  it("reads the lock mode, retain-until date, version and checksum, asking for the checksum", async () => {
    const sender = new FakeSender(() => ({ VersionId: "v1", ObjectLockMode: "COMPLIANCE", ObjectLockRetainUntilDate: retainUntil, ChecksumSHA256: "c2hh" }));
    const store = new S3SealStore(sender, "b-1");
    expect(await store.head(put.key)).toEqual({ versionId: "v1", lockMode: "COMPLIANCE", retainUntil, sha256Base64: "c2hh" });
    expect(sender.sent[0]).toBeInstanceOf(HeadObjectCommand);
    expect(sender.sent[0]?.input).toEqual({ Bucket: "b-1", Key: put.key, ChecksumMode: "ENABLED" });
  });

  it("returns undefined for a missing object and leaves out lock fields S3 did not return", async () => {
    expect(await new S3SealStore(new FakeSender(() => { throw serviceError(404); }), "b-1").head(put.key)).toBeUndefined();
    expect(await new S3SealStore(new FakeSender(() => ({ ObjectLockMode: "OTHER" })), "b-1").head(put.key)).toEqual({});
  });

  it("reads bucket versioning and Object Lock, treating a missing lock configuration as not enabled", async () => {
    const enabled = new FakeSender((command) =>
      command instanceof GetBucketVersioningCommand ? { Status: "Enabled" } : { ObjectLockConfiguration: { ObjectLockEnabled: "Enabled" } },
    );
    expect(await new S3SealStore(enabled, "b-1").bucketLockState()).toEqual({ versioningEnabled: true, objectLockEnabled: true });
    expect(enabled.sent.map((command) => command.constructor.name)).toEqual([GetBucketVersioningCommand.name, GetObjectLockConfigurationCommand.name]);

    const neverVersioned = new FakeSender((command) => {
      if (command instanceof GetBucketVersioningCommand) return {};
      throw serviceError(404);
    });
    expect(await new S3SealStore(neverVersioned, "b-1").bucketLockState()).toEqual({ versioningEnabled: false, objectLockEnabled: false });

    const outage = new FakeSender((command) => {
      if (command instanceof GetBucketVersioningCommand) return { Status: "Enabled" };
      throw serviceError(503);
    });
    await expect(new S3SealStore(outage, "b-1").bucketLockState()).rejects.toThrow("synthetic 503");
  });
});
