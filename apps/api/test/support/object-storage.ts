import { S3ObjectStorage } from "../../src/platform/storage/s3-object-storage.js";

/**
 * The **real** MinIO from `docker-compose.dev.yml`, for the integration suite. There is no in-memory bucket anywhere in this repo, and there
 * should not be one: the sweep's whole job is an ordering between two systems, and a fake that
 * agreed with whatever the sweep did would prove the suite ran rather than that the invariant holds.
 *
 * The one thing a test *does* stand in for is a storage delete that **fails** — a real bucket will
 * not do that on request. That wrapper lives in the sweep's own test file, wraps this client, and
 * forwards every call it is not deliberately breaking.
 *
 * Like `integration-env.ts`, this file reads `process.env` directly; the app's "only
 * `platform/config` reads the environment" rule governs `apps/api/src`, not its harness.
 */

/** Compose's `minio` service, on the host ports the compose file remaps to. */
const DEFAULT_ENDPOINT = "http://localhost:9002";
const DEFAULT_ACCESS_KEY_ID = "moat8";
const DEFAULT_SECRET_ACCESS_KEY = "moat8-minio";

/** One bucket for the whole suite. Keys are Vault-prefixed, so no two test files can collide. */
export const TEST_BUCKET = "moat8-test-delivery-buffer";

export interface TestObjectStorageEnv {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export function testObjectStorageEnv(): TestObjectStorageEnv {
  return {
    endpoint: process.env.OBJECT_STORAGE_ENDPOINT ?? DEFAULT_ENDPOINT,
    bucket: process.env.OBJECT_STORAGE_BUCKET ?? TEST_BUCKET,
    accessKeyId: process.env.OBJECT_STORAGE_ACCESS_KEY_ID ?? DEFAULT_ACCESS_KEY_ID,
    secretAccessKey: process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY ?? DEFAULT_SECRET_ACCESS_KEY,
  };
}

/**
 * A client pointed at the suite's bucket, with the bucket created if it is not there. A deploy
 * provisions its bucket out of band; this is the harness doing the same against a MinIO that
 * `docker compose up` just started empty.
 */
export async function testObjectStorage(): Promise<S3ObjectStorage> {
  const env = testObjectStorageEnv();
  const storage = new S3ObjectStorage({ ...env, region: "us-east-1" });
  await storage.ensureBucket();
  return storage;
}
