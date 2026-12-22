import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { contentDispositionFor, downloadFilename } from "../src/modules/vault/content-disposition.js";
import { streamToResponse } from "../src/modules/vault/download-stream.js";

/**
 * **"Streamed, not buffered" as an assertion about buffering**.
 *
 * The integration suite can see that a real download arrives `chunked` with no `content-length`,
 * which is the *framing*. This file asserts the thing underneath it: that bytes reach the response
 * **while the source is still producing them**. The source below withholds its second chunk until
 * the test releases it, so an implementation that read the object into memory before writing would
 * have written nothing by the time the assertion runs — it cannot pass by accident, and it cannot
 * pass at all if `streamToResponse` ever grows a `readAllBytes`.
 */

/** A response that records what it was written and when, without a socket anywhere. */
function recordingResponse(): { written: string[]; stream: Writable } {
  const written: string[] = [];
  return {
    written,
    stream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        written.push(chunk.toString("utf8"));
        callback();
      },
    }),
  };
}

/** A source that emits `first`, then waits to be told it may emit `second` and finish. */
function stallingSource(first: string, second: string): { body: ReadableStream<Uint8Array>; release: () => void } {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(first));
      await gate;
      controller.enqueue(encoder.encode(second));
      controller.close();
    },
  });
  return { body, release };
}

describe("the download is streamed, not buffered", () => {
  it("writes the first chunk to the response before the source has produced the last one", async () => {
    const response = recordingResponse();
    const source = stallingSource("the first chunk", "the last chunk");

    const piping = streamToResponse(response.stream, source.body);
    // Enough turns of the loop for a streaming pipe to have moved everything available; not enough
    // for the withheld chunk to exist. A buffering implementation has written nothing here.
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    expect(response.written.join("")).toBe("the first chunk");

    source.release();
    await piping;

    expect(response.written.join("")).toBe("the first chunkthe last chunk");
    // Two writes, not one concatenated buffer handed over at the end.
    expect(response.written.length).toBeGreaterThan(1);
  });

  it("destroys the response when the source breaks, rather than ending it cleanly", async () => {
    const response = recordingResponse();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("half a file"));
        controller.error(new Error("the object store stopped answering"));
      },
    });

    await expect(streamToResponse(response.stream, body)).rejects.toThrow("the object store stopped answering");
    // A truncated body on a broken connection — there is no status code left to change by then, and
    // the Device's own hash check is what catches it.
    expect(response.stream.destroyed).toBe(true);
  });
});

describe("content-disposition", () => {
  it("carries both spellings of the filename — the ASCII fallback and RFC 5987", () => {
    expect(contentDispositionFor("fixture/2026/06/notes.md")).toBe(
      "attachment; filename=\"notes.md\"; filename*=UTF-8''notes.md",
    );
    // A name a Latin-1 client cannot spell still arrives intact in the starred form.
    expect(contentDispositionFor("fixture/письмо.md")).toBe(
      "attachment; filename=\"______.md\"; filename*=UTF-8''%D0%BF%D0%B8%D1%81%D1%8C%D0%BC%D0%BE.md",
    );
  });

  it("cannot be made to inject a header or address a dotfile", () => {
    // The name comes from a Source, which is somebody's mailbox — this is attacker-influenced text.
    expect(downloadFilename('fixture/a"b.md')).toBe("ab.md");
    expect(downloadFilename("fixture/evil\r\nx-injected: 1.md")).toBe("evilx-injected: 1.md");
    expect(downloadFilename("fixture/../../.ssh/authorized_keys")).toBe("authorized_keys");
    expect(downloadFilename("fixture/")).toBe("download");
  });
});
