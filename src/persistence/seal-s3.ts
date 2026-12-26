// S3 store for sealed audit segments (T-045, decision 0008). Contract from the Amazon S3 API reference, read
// 2026-12-26 (INT-36):
//   PutObject with x-amz-object-lock-mode and x-amz-object-lock-retain-until-date; a request with an Object
//   Lock retention period needs Content-MD5 or an SDK checksum (we send ChecksumAlgorithm SHA256 with the
//   value); If-None-Match: * refuses an existing key with 412.
//   HeadObject returns the lock mode and retain-until date (needs s3:GetObjectRetention) and, with
//   ChecksumMode ENABLED, the stored SHA-256 checksum.
//   GetBucketVersioning returns Status Enabled or Suspended (nothing if never enabled).
//   GetObjectLockConfiguration returns ObjectLockEnabled Enabled.
// Credentials come from the standard AWS chain. Mock-tested only; never run against a real bucket (UNVERIFIED).
import {
  GetBucketVersioningCommand,
  GetObjectLockConfigurationCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { BucketLockState, SealedObjectInfo, SealPut, SealPutResult, SealStorePort } from "../ports/seal-store.js";

/** The part of S3Client this adapter uses, so tests can pass a fake. */
export interface S3Sender {
  send(command: PutObjectCommand | HeadObjectCommand | GetBucketVersioningCommand | GetObjectLockConfigurationCommand): Promise<unknown>;
}

function statusOf(error: unknown): number | undefined {
  const metadata = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata;
  return typeof metadata?.httpStatusCode === "number" ? metadata.httpStatusCode : undefined;
}

export class S3SealStore implements SealStorePort {
  constructor(
    private readonly client: S3Sender,
    private readonly bucket: string,
    private readonly expectedBucketOwner?: string,
  ) {}

  /** A store for one bucket with an SDK client in that bucket's AWS region. */
  static create(target: { awsRegion: string; bucket: string }, expectedBucketOwner?: string): S3SealStore {
    return new S3SealStore(new S3Client({ region: target.awsRegion }), target.bucket, expectedBucketOwner);
  }

  private owner(): { ExpectedBucketOwner?: string } {
    return this.expectedBucketOwner === undefined ? {} : { ExpectedBucketOwner: this.expectedBucketOwner };
  }

  async put(object: SealPut): Promise<SealPutResult> {
    try {
      const output = (await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: object.key,
          Body: object.body,
          ContentType: "application/x-ndjson",
          IfNoneMatch: "*",
          ChecksumAlgorithm: "SHA256",
          ChecksumSHA256: object.sha256Base64,
          ObjectLockMode: object.lockMode,
          ObjectLockRetainUntilDate: object.retainUntil,
          ...this.owner(),
        }),
      )) as { VersionId?: string };
      return { alreadyExists: false, ...(output.VersionId === undefined ? {} : { versionId: output.VersionId }) };
    } catch (error) {
      if (statusOf(error) === 412) return { alreadyExists: true };
      throw error;
    }
  }

  async head(key: string): Promise<SealedObjectInfo | undefined> {
    try {
      const output = (await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key, ChecksumMode: "ENABLED", ...this.owner() }))) as {
        VersionId?: string;
        ObjectLockMode?: string;
        ObjectLockRetainUntilDate?: Date;
        ChecksumSHA256?: string;
      };
      const lockMode = output.ObjectLockMode === "GOVERNANCE" || output.ObjectLockMode === "COMPLIANCE" ? output.ObjectLockMode : undefined;
      return {
        ...(output.VersionId === undefined ? {} : { versionId: output.VersionId }),
        ...(lockMode === undefined ? {} : { lockMode }),
        ...(output.ObjectLockRetainUntilDate instanceof Date ? { retainUntil: output.ObjectLockRetainUntilDate } : {}),
        ...(output.ChecksumSHA256 === undefined ? {} : { sha256Base64: output.ChecksumSHA256 }),
      };
    } catch (error) {
      if (statusOf(error) === 404) return undefined;
      throw error;
    }
  }

  async bucketLockState(): Promise<BucketLockState> {
    const versioning = (await this.client.send(new GetBucketVersioningCommand({ Bucket: this.bucket, ...this.owner() }))) as { Status?: string };
    let objectLockEnabled = false;
    try {
      const lock = (await this.client.send(new GetObjectLockConfigurationCommand({ Bucket: this.bucket, ...this.owner() }))) as {
        ObjectLockConfiguration?: { ObjectLockEnabled?: string };
      };
      objectLockEnabled = lock.ObjectLockConfiguration?.ObjectLockEnabled === "Enabled";
    } catch (error) {
      // A bucket without an Object Lock configuration answers with an error; any 4xx means "not enabled".
      const status = statusOf(error);
      if (status === undefined || status >= 500) throw error;
    }
    return { versioningEnabled: versioning.Status === "Enabled", objectLockEnabled };
  }
}
