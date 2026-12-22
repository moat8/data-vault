import type { ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { FileDelivery, FileDeliveryService } from "../src/modules/vault/file-delivery.service.js";
import { type DownloadQueryDto, FilesController } from "../src/modules/vault/files.controller.js";
import type { PulseService } from "../src/modules/vault/pulse.service.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { ApiError } from "../src/platform/http/api-error.js";
import { MetricsService } from "../src/platform/metrics/metrics.service.js";
import { deviceRequest } from "./support/device-request.js";
import { samples } from "./support/exposition.js";

const QUERY = { path: "notes/a.md" } as DownloadQueryDto;

function controller(open: () => Promise<FileDelivery>): { controller: FilesController; metrics: MetricsService } {
  const config = { config: { metricsPort: 0, metricsHost: "127.0.0.1" } } as unknown as ConfigService;
  const metrics = new MetricsService(config);
  const delivery = { open } as unknown as FileDeliveryService;
  const pulses = { continueSync: () => undefined } as unknown as PulseService;
  return { controller: new FilesController(delivery, metrics, pulses), metrics };
}

/** A response with the three things the handler touches — headers, status, a writable body — no socket. */
function fakeResponse(): ServerResponse & { text: () => string } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  // A real response has listeners; on a bare stream a destroy-with-error would be an unhandled event.
  stream.on("error", () => {});
  return Object.assign(stream, {
    statusCode: 0,
    setHeader: () => stream,
    text: () => Buffer.concat(chunks).toString("utf8"),
  }) as unknown as ServerResponse & { text: () => string };
}

function streaming(body: ReadableStream<Uint8Array>): FileDelivery {
  return { outcome: "streaming", path: "notes/a.md", sizeBytes: 5, body } as FileDelivery;
}

function bodyOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(source) {
      source.enqueue(new TextEncoder().encode(text));
      source.close();
    },
  });
}

async function outcomes(metrics: MetricsService): Promise<Record<string, number>> {
  return samples(await metrics.render(), "m8r_file_serves_total");
}

const REFUSALS: ReadonlyArray<{ delivery: FileDelivery; outcome: string; status: number }> = [
  { delivery: { outcome: "not-in-manifest" }, outcome: "not_in_manifest", status: 404 },
  { delivery: { outcome: "not-deliverable" }, outcome: "not_deliverable", status: 404 },
  { delivery: { outcome: "too-large", sizeBytes: 1 }, outcome: "too_large", status: 413 },
  { delivery: { outcome: "not-buffered", retryAfterSeconds: 30 }, outcome: "not_buffered", status: 503 },
];

describe("FilesController — serve metrics", () => {
  for (const { delivery, outcome, status } of REFUSALS) {
    it(`counts ${delivery.outcome} once as ${outcome}, and the ApiError ${status} is still thrown`, async () => {
      const { controller: files, metrics } = controller(async () => delivery);

      const download = files.download(deviceRequest(), QUERY, fakeResponse());
      const thrown: unknown = await download.catch((error: unknown) => error);

      expect(thrown).toBeInstanceOf(ApiError);
      expect((thrown as ApiError).getStatus()).toBe(status);
      expect(await outcomes(metrics)).toEqual({ [`{outcome="${outcome}"}`]: 1 });
    });
  }

  it("counts an open() that rejects as open_failed, and rethrows", async () => {
    const { controller: files, metrics } = controller(() => Promise.reject(new Error("bucket down")));

    await expect(files.download(deviceRequest(), QUERY, fakeResponse())).rejects.toThrow("bucket down");

    expect(await outcomes(metrics)).toEqual({ '{outcome="open_failed"}': 1 });
  });

  it("counts a body streamed to the end as served, once", async () => {
    const { controller: files, metrics } = controller(async () => streaming(bodyOf("hello")));
    const response = fakeResponse();

    await files.download(deviceRequest(), QUERY, response);

    expect(response.statusCode).toBe(200);
    expect(response.text()).toBe("hello");
    expect(await outcomes(metrics)).toEqual({ '{outcome="served"}': 1 });
  });

  it("counts a body that breaks mid-stream as stream_broken and does not throw: the headers are gone", async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(source) {
        source.enqueue(new TextEncoder().encode("half"));
        source.error(new Error("the object store stopped answering"));
      },
    });
    const { controller: files, metrics } = controller(async () => streaming(broken));

    await expect(files.download(deviceRequest(), QUERY, fakeResponse())).resolves.toBeUndefined();

    expect(await outcomes(metrics)).toEqual({ '{outcome="stream_broken"}': 1 });
  });
});
