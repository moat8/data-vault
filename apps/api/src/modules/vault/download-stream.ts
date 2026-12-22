import { Readable } from "node:stream";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * **The bytes go through, never into memory**.
 *
 * The prototype answered a download with `res.send(object.body)` — the whole object materialised in
 * the process before a byte reached the socket, which is what made its 100 MB cap a memory artefact
 * instead of a product number. `pipeline` is the whole fix: the object store's `fetch` body is
 * already a `ReadableStream`, and this pushes it into the response with back-pressure, so the
 * server holds a chunk rather than a file.
 *
 * It is a free function over a `Writable` rather than a method on the controller because that is
 * what makes the property testable: `download-stream.test.ts` pipes a source that withholds its
 * second chunk and asserts the first has already reached the response — an assertion that is
 * *about buffering* and cannot be satisfied by an implementation that buffers.
 *
 * `pipeline` also owns the failure path: if the source breaks half way, it destroys the
 * destination, so a truncated body arrives as a broken connection. That is the honest signal —
 * headers are long gone by then, and there is no status code left to change.
 */
export async function streamToResponse(destination: Writable, body: ReadableStream<Uint8Array>): Promise<void> {
  // `Readable.fromWeb` wants the `node:stream/web` declaration of `ReadableStream`; the port hands
  // back the global one, and they are the same object at runtime under Node 24.
  const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  await pipeline(source, destination);
}
