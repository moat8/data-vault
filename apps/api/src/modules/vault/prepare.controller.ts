import { Body, Controller, HttpCode, Post, Req } from "@nestjs/common";
import { DEVICE_API_BASE_PATH } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { requireDeviceCaller } from "./device-request.js";
import { MAX_PREPARE_PATHS, type PrepareReport, PrepareService } from "./prepare.service.js";
import { MetricsService } from "../../platform/metrics/metrics.service.js";

/**
 * **`POST /api/device/prepare`** — the call the Device makes *instead of* deciding.
 *
 * The prototype's client collected the paths it could not fetch, threw them away, and asked for the
 * whole Vault with `{force_full_sync: true}` (`cli/moat8.js:929-932`) — the server then enumerated
 * every non-revoked Connection, having been told nothing. This body is the same information the
 * client already had, sent: **`{paths}`**, once per sync pass, and the server decides what that
 * costs.
 *
 * **No `Idempotency-Key`**: this write is repeatable by construction, because
 * preparation coalesces per unit server-side. A Device that sends the same list twice gets the same
 * jobs, and that is a property of the queue rather than of a header.
 */

/**
 * `{paths: [...]}`, capped and bounded per element. 1 800 misses collapse into units of preparation long before they reach a provider. and a
 * per-path length bound stops an authenticated caller asking the database to compare megabytes.
 *
 * `force_full_sync` is **not** accepted, under any spelling. The inversion is the decision: a
 * policy flag here would let the client keep choosing the granularity it cannot price.
 */
export const prepareRequestSchema = z.object({
  paths: z.array(z.string().min(1).max(1024)).min(1).max(MAX_PREPARE_PATHS),
});

export class PrepareRequestDto extends createZodDto(prepareRequestSchema) {}

@Controller(DEVICE_API_BASE_PATH)
export class PrepareController {
  readonly #prepare: PrepareService;

  readonly #metrics: MetricsService;

  constructor(prepare: PrepareService, metrics: MetricsService) {
    this.#prepare = prepare;
    this.#metrics = metrics;
  }

  /**
   * `200`, not `202`: the answer is not "accepted, ask later" but a per-path verdict the Device
   * acts on immediately — `gone` means delete it now, `available` means retry the download now, and
   * only `queued` involves waiting.
   */
  @Post("prepare")
  @HttpCode(200)
  async prepare(@Req() request: object, @Body() body: PrepareRequestDto): Promise<PrepareReport> {
    const { scope, connections, fileFilters } = requireDeviceCaller(request);
    const report = await this.#prepare.prepare(scope, connections, fileFilters, body.paths);
    // Counted here and not in the service, for the reason the refresh consumer counts outside
    // `process()`: the service owns what a prepare *does*, this owns what it *answered*. Telemetry
    // never throws, so a report is returned whatever happens below.
    for (const result of report.results) this.#metrics.prepare(result.outcome);
    return report;
  }
}
