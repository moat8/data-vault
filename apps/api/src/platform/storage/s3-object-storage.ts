import { createHash, createHmac } from "node:crypto";
import { ObjectStorageError, type ObjectStorage, type StoredObject } from "./object-storage.js";

/**
 * The S3 adapter — path-style addressing, SigV4, `fetch`. It talks to the MinIO in
 * `docker-compose.dev.yml` in tests and to whatever S3-compatible bucket a deploy points it at.
 *
 * ## Why this is ~120 lines of signing and not a dependency
 *
 * The build spec's *Dependencies* table is exhaustive ("these are the versions to install, not a
 * starting point for research") and it names **no object-storage client**. Rather than install one
 * outside the table, the four verbs of [`object-storage.ts`](./object-storage.ts) are signed by
 * hand: SigV4 is a fixed, published algorithm, the surface used here is four requests wide, and it
 * is exercised against a **real** bucket by the integration suite rather than against a fake that
 * would agree with whatever the signer did. If a later layer needs presigned URLs, multipart or
 * conditional writes, that is the moment to reopen the dependency question — report it, do not
 * grow this file into a client library.
 *
 * ## Path-style, and no `s3:ListBucket`
 *
 * Virtual-host style (`bucket.host`) does not work against a plain MinIO, and nothing here lists a
 * bucket.
 */

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";
/** SHA-256 of the empty string — the payload hash of every GET, HEAD and DELETE below. */
const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export interface S3ObjectStorageOptions {
  /** Origin only, e.g. `http://localhost:9002` — no path, no trailing slash. */
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Uint8Array | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/**
 * RFC 3986 encoding, which `encodeURIComponent` is *almost*: it leaves `!'()*` alone and S3's
 * canonical request does not. Getting this wrong produces a `SignatureDoesNotMatch` on exactly the
 * keys that contain those characters and on no others, which is the worst kind of intermittent.
 */
function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Each `/`-separated segment is encoded; the separators are not. */
function canonicalPath(bucket: string, key: string): string {
  const segments = key.split("/").map(uriEncode);
  return `/${uriEncode(bucket)}/${segments.join("/")}`;
}

export class S3ObjectStorage implements ObjectStorage {
  readonly #options: S3ObjectStorageOptions;

  constructor(options: S3ObjectStorageOptions) {
    this.#options = { ...options, endpoint: options.endpoint.replace(/\/+$/, "") };
  }

  async put(key: string, body: Uint8Array, contentType?: string): Promise<void> {
    const response = await this.#send("PUT", canonicalPath(this.#options.bucket, key), body, {
      ...(contentType === undefined ? {} : { "content-type": contentType }),
    });
    if (!response.ok) await this.#fail("put", key, response);
  }

  async open(key: string): Promise<StoredObject | undefined> {
    const response = await this.#send("GET", canonicalPath(this.#options.bucket, key));
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) await this.#fail("open", key, response);
    return {
      sizeBytes: Number(response.headers.get("content-length") ?? 0),
      // `fetch`'s body is already a `ReadableStream<Uint8Array>`; there is no buffering step here
      // and there must not be one [`object-storage.ts`].
      body: response.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    };
  }

  async exists(key: string): Promise<boolean> {
    const response = await this.#send("HEAD", canonicalPath(this.#options.bucket, key));
    await response.body?.cancel();
    if (response.status === 404) return false;
    if (!response.ok) await this.#fail("exists", key, response);
    return true;
  }

  async delete(key: string): Promise<void> {
    const response = await this.#send("DELETE", canonicalPath(this.#options.bucket, key));
    // S3 answers 204 whether or not the key was there; 404 is MinIO's answer for a missing
    // *bucket*, and both are "there is nothing here", which is a no-op by contract.
    if (!response.ok && response.status !== 404) await this.#fail("delete", key, response);
    await response.body?.cancel();
  }

  /**
   * Creates the bucket if it is not there. **Provisioning, not a data-plane verb** — it is not on
   * the `ObjectStorage` port, because a running api must never be the thing that creates its own
   * bucket. A deploy provisions the bucket; this exists so the integration harness can point at a
   * freshly-started MinIO without a `mc` step in the compose file.
   */
  async ensureBucket(): Promise<void> {
    const head = await this.#send("HEAD", `/${uriEncode(this.#options.bucket)}`);
    await head.body?.cancel();
    if (head.ok) return;
    const created = await this.#send("PUT", `/${uriEncode(this.#options.bucket)}`, new Uint8Array());
    // 409 is "somebody else created it between the HEAD and the PUT", which is success here.
    if (!created.ok && created.status !== 409) await this.#fail("ensureBucket", this.#options.bucket, created);
    await created.body?.cancel();
  }

  async #fail(operation: string, key: string, response: Response): Promise<never> {
    const detail = await response.text().catch(() => "");
    throw new ObjectStorageError(
      `object storage ${operation} of ${JSON.stringify(key)} answered ${response.status}${detail ? `: ${detail}` : ""}`,
      response.status,
    );
  }

  async #send(
    method: string,
    path: string,
    body?: Uint8Array,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const url = new URL(this.#options.endpoint + path);
    const payloadHash = body === undefined ? EMPTY_PAYLOAD_SHA256 : sha256Hex(body);
    const now = new Date();
    const amzDate = `${now.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;
    const dateStamp = amzDate.slice(0, 8);

    const headers: Record<string, string> = {
      ...extraHeaders,
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };

    // Only the three headers below are signed. Signing `content-type` as well would be legal and
    // buys nothing: the signature covers the payload hash already, and every extra signed header
    // is another way for a proxy that rewrites it to produce SignatureDoesNotMatch.
    const signedHeaderNames = ["host", "x-amz-content-sha256", "x-amz-date"];
    const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headers[name]}\n`).join("");
    const signedHeaders = signedHeaderNames.join(";");

    const canonicalRequest = [
      method,
      path,
      "", // no query string is used by any of the four verbs
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.#options.region}/${SERVICE}/aws4_request`;
    const stringToSign = [ALGORITHM, amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");

    const dateKey = hmac(`AWS4${this.#options.secretAccessKey}`, dateStamp);
    const regionKey = hmac(dateKey, this.#options.region);
    const serviceKey = hmac(regionKey, SERVICE);
    const signingKey = hmac(serviceKey, "aws4_request");
    const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

    headers.authorization =
      `${ALGORITHM} Credential=${this.#options.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return fetch(url, {
      method,
      headers,
      // `Uint8Array` is a valid `fetch` body; `@types/node`'s `RequestInit` types it through
      // undici's `BodyInit`, which is not a global here, so the cast is at the narrowest point.
      ...(body === undefined || body.byteLength === 0 ? {} : { body: body as unknown as string }),
    });
  }
}
