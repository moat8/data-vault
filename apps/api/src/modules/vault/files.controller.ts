import type { ServerResponse } from "node:http";
import { Controller, Get, Query, Req, Res } from "@nestjs/common";
import { DEVICE_API_BASE_PATH } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { ApiError } from "../../platform/http/api-error.js";
import { reportHttpError } from "../../platform/http/http-request-log.js";
import { type FileServeOutcome, MetricsService } from "../../platform/metrics/metrics.service.js";
import { contentDispositionFor } from "./content-disposition.js";
import { requireDeviceCaller } from "./device-request.js";
import { streamToResponse } from "./download-stream.js";
import { PulseService } from "./pulse.service.js";
import { FileDeliveryService, MAX_DOWNLOADABLE_BYTES } from "./file-delivery.service.js";

/**
 * **`GET /api/device/files/download?path=…`** — the one route that serves bytes.
 *
 * Four things about it, each of which the prototype got wrong in a way somebody could feel:
 *
 * 1. **Always `application/octet-stream`**, never the type that arrived from the Source
 *    (`content-type: artifact.content_type`, `app.js:1316`). A stranger's mail does not get to
 *    choose how our response is interpreted.
 * 2. **Streamed, not buffered** (`res.send(object.body)`), which is what turns the 100 MiB cap from
 *    a memory artefact into a product number.
 * 3. **`503` + `Retry-After` on a miss, never `410`.** `410 Gone` means permanently removed, so a
 *    client is right to treat it as non-retryable — it is the server that is lying. The content is
 *    absent, and absent is temporary.
 * 4. **It enqueues nothing.** A miss is reported by the Device through `POST /api/device/prepare`, in one
 *    list, once — `no-state-changing-get.test.ts` walks this handler's call graph and fails the
 *    build if a write ever becomes reachable from it.
 */

/**
 * `?path=` and nothing else. **The path is the only identifier on this surface**  and
 * it is not a tenant selector: it is looked up *inside* the caller's `VaultScope` and inside the
 * Connections its token names, so another Vault's path is the same `404` an invented one is.
 */
export const downloadQuerySchema = z.object({ path: z.string().min(1).max(1024) });

export class DownloadQueryDto extends createZodDto(downloadQuerySchema) {}

const REFUSAL_OUTCOME = {
  "not-in-manifest": "not_in_manifest",
  "not-deliverable": "not_deliverable",
  "too-large": "too_large",
  "not-buffered": "not_buffered",
} as const satisfies Record<string, FileServeOutcome>;

@Controller(DEVICE_API_BASE_PATH)
export class FilesController {
  readonly #delivery: FileDeliveryService;
  readonly #metrics: MetricsService;

  constructor(delivery: FileDeliveryService, metrics: MetricsService, private readonly pulses: PulseService) {
    this.#delivery = delivery;
    this.#metrics = metrics;
  }

  /**
   * `@Res()` rather than a returned value, because the body is a stream and the global
   * `snake_case` interceptor would otherwise try to walk it. Everything that can fail is decided
   * **before** a header is written. once bytes start moving there is no status code left to change. and a source
   * that breaks mid-stream destroys the connection instead of appending an apology to the file.
   */
  @Get("files/download")
  async download(
    @Req() request: object,
    @Query() query: DownloadQueryDto,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const { scope, connections, fileFilters } = requireDeviceCaller(request);
    const delivery = await this.#delivery.open(scope, connections, fileFilters, query.path).catch((error: unknown) => {
      this.#metrics.fileServe("open_failed");
      throw error;
    });

    if (delivery.outcome !== "streaming") this.#metrics.fileServe(REFUSAL_OUTCOME[delivery.outcome]);
    if (delivery.outcome === "not-in-manifest") {
      throw new ApiError(404, "not_found", "No such file in this Vault");
    }
    // The same `404` and the same code, deliberately: the two are one answer from a Device's side —
    // *there is no content here and there will not be* — and the client's word for it is `gone`,
    // which ends the retry loop. A
    // distinct wire code would be a fourth thing for a Device to learn in order to do the same thing.
    if (delivery.outcome === "not-deliverable") {
      throw new ApiError(404, "not_found", "That file is listed but its content cannot be retrieved");
    }
    if (delivery.outcome === "too-large") {
      throw new ApiError(413, "file_too_large", "This file is larger than this server delivers", {
        sizeBytes: delivery.sizeBytes,
        limitBytes: MAX_DOWNLOADABLE_BYTES,
      });
    }
    // A long download pass can outlast the pulse. Only an allowed file can keep that pass alive.
    this.pulses.continueSync(scope);
    if (delivery.outcome === "not-buffered") {
      // Set before the throw, so the envelope the global filter writes carries it.
      response.setHeader("retry-after", String(delivery.retryAfterSeconds));
      throw new ApiError(503, "content_unavailable", "That file is not in the Delivery Buffer right now", {
        retryAfterSeconds: delivery.retryAfterSeconds,
      });
    }

    // No `content-length`. A body
    // handed over as one buffer arrives with a length, a piped one arrives `chunked`.
    response.setHeader("content-type", "application/octet-stream");
    response.setHeader("content-disposition", contentDispositionFor(delivery.path));
    // `x-content-type-options: nosniff` is not set here any more — `installSecurityHeaders` puts it
    // on every response this process writes, and a second copy here would be the one somebody edits
    // while the global one stays wrong. `content-disposition.ts` still explains why it matters most
    // on this response.
    response.setHeader("cache-control", "no-store");
    response.statusCode = 200;

    try {
      await streamToResponse(response, delivery.body);
      this.#metrics.fileServe("served");
    } catch (error) {
      this.#metrics.fileServe("stream_broken");
      // The headers are long gone. `pipeline` has already destroyed the response, so the Device
      // sees a truncated body on a connection that broke — which is the honest signal, and the one
      // its own hash check catches.
      reportHttpError(request, error, response.headersSent ? response.statusCode : 500);
    }
  }
}
