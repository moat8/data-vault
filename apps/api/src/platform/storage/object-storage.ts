/**
 * The object store, as a port.
 *
 * Deliberately four verbs and no more. Everything the Delivery Buffer does to a bucket is *put
 * these bytes*, *stream them back*, *is it there*, *delete it*.
 *
 * **The interface exists so the invariant has one place to live, not so the store can be faked.**
 * Integration tests run against the MinIO in `docker-compose.dev.yml`, and the one test that uses a stand-in is the sweep's failure test, which
 * *wraps* the real store to make a single `delete` throw — the failure that must leave the superset
 * invariant intact is precisely the one a real bucket will not perform on request.
 */

export interface StoredObject {
  /** `content-length`, as the store reports it. */
  readonly sizeBytes: number;
  /**
   * The bytes, unbuffered. `GET /api/device/files/download` streams rather than buffers, and
   * with a 100 MiB limit that is the difference between a product number and a memory artefact —
   * so the port hands back a stream and never a `Buffer`, leaving the buffering decision to the
   * caller that can afford it.
   */
  readonly body: ReadableStream<Uint8Array>;
}

export interface ObjectStorage {
  /**
   * Writes `body` at `key`, overwriting. Called **after** the `buffer_objects` row exists
   *  — a surplus row is harmless, a surplus object is the leak.
   */
  put(key: string, body: Uint8Array, contentType?: string): Promise<void>;
  /** The stream, or `undefined` when the key is not there. A miss is not an error here. */
  open(key: string): Promise<StoredObject | undefined>;
  exists(key: string): Promise<boolean>;
  /**
   * Removes the object. **A key that is not there is a no-op, not an error** — that is what makes
   * the sweep safely re-runnable over a row whose object a previous run already deleted.
   */
  delete(key: string): Promise<void>;
}

/** Anything the store answered that was not a success, carrying the status so a log can say which. */
export class ObjectStorageError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "ObjectStorageError";
    this.status = status;
  }
}

/** Drains a `StoredObject` into memory. For tests and small reads; the download route must not. */
export async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
