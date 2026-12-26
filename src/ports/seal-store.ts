// Object store for sealed audit segments (T-045, decision 0008). The S3 adapter is
// src/persistence/seal-s3.ts; tests use fakes. Contract details are in docs/integration-evidence.md (INT-36).

export type LockMode = "GOVERNANCE" | "COMPLIANCE";

export interface SealPut {
  readonly key: string;
  readonly body: Uint8Array;
  /** Base64 SHA-256 of the body, sent as the upload checksum (required for Object Lock uploads). */
  readonly sha256Base64: string;
  readonly lockMode: LockMode;
  readonly retainUntil: Date;
}

export interface SealPutResult {
  /** True when an object with this key already existed and nothing was written (If-None-Match). */
  readonly alreadyExists: boolean;
  readonly versionId?: string;
}

/** What the store reports about one stored object. Fields are absent when the store does not return them. */
export interface SealedObjectInfo {
  readonly versionId?: string;
  readonly lockMode?: LockMode;
  readonly retainUntil?: Date;
  readonly sha256Base64?: string;
}

/** The bucket's versioning and Object Lock configuration as read back from the store. */
export interface BucketLockState {
  readonly versioningEnabled: boolean;
  readonly objectLockEnabled: boolean;
}

export interface SealStorePort {
  /** Writes the object only if the key does not exist yet. */
  put(object: SealPut): Promise<SealPutResult>;
  /** Reads the object's metadata, or undefined if it does not exist. */
  head(key: string): Promise<SealedObjectInfo | undefined>;
  bucketLockState(): Promise<BucketLockState>;
}
