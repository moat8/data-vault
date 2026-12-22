import { Body, Controller, HttpCode, Logger, Post, Req } from "@nestjs/common";
import { DEVICE_API_BASE_PATH } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { ApiError } from "../../platform/http/api-error.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import { MetricsService } from "../../platform/metrics/metrics.service.js";
import { InstructionsService } from "./instructions.service.js";
import { requireDeviceCaller } from "./device-request.js";
import type { DeviceDeliveryReport } from "./deliveries.repository.js";
import { type PulseAnswer, PulseService } from "./pulse.service.js";

/**
 * **`POST /api/device/pulse`** — the freshness driver's server half.
 *
 * **No `{vaultId}` in the path**. The contract package still spells
 * `/v1/vaults/:id/pulse` because it describes the prototype, and that spelling is fixed at cutover;
 * the Vault comes from the token and from nowhere else, so this surface's list of client-supplied
 * identifiers does not grow by a row.
 *
 * A `POST` because it writes: it stamps `last_pulse_at` and it enqueues a refresh. Both are the
 * point — a pulse is the **demand signal** that permits reading a Source at all.
 */

/**
 * `pulse.ts`'s request, as the DTO sees it: `snake_case` on the wire, camelCase by the time it gets
 * here — `SnakeCaseToCamelCasePipe` is the one place that translation happens.
 *
 * `manifestVersion` is **required and nullable**, exactly as the contract types it: `null` is a
 * Device that has never synced this Vault, and omitting the field is a client that did not read the
 * contract. `platform` and `version` are what the shipped client sends; they are accepted and
 * bounded so an authenticated caller cannot post a megabyte, and nothing reads them — the version
 * that matters is the `x-moat8-client-version` header the floor guard checks.
 */
export const pulseRequestSchema = z.object({
  manifestVersion: z.string().max(64).nullable(),
  platform: z.string().max(64).optional(),
  version: z.string().max(64).optional(),
  /**
   * The delivery confirmation, **not parsed here** [T6]. It is admitted as `unknown` so that a
   * malformed report cannot fail the pulse: warmth and the demand signal are what the Device came
   * for, and a Vault going cold over a bad number in a side field would be the wrong trade. The
   * handler parses it with {@link deliveryReportSchema} and counts what happened.
   */
  lastSync: z
    .unknown()
    .optional()
    .describe(
      "The Device's account of the sync pass it has just finished: manifest_version, listed, " +
        "written, present, missing, failed, too_large, finished_at. Shape and bounds are " +
        "@moat8/contract's deliveryReportSchema. Admitted as unknown on purpose — a malformed " +
        "report is dropped and counted, never a reason to fail the pulse.",
    ),
});

/**
 * The report itself, in the shape the pipe hands it over. Bounds live here because
 * these numbers reach the delivered share a manager reads — a report that does not fit is dropped
 * whole rather than clamped, since a clamped number is a wrong number that looks right.
 */
const reportedCount = z.number().int().min(0).max(10_000_000);

const deliveryReportSchema = z.object({
  manifestVersion: z.string().min(1).max(64),
  listed: reportedCount,
  written: reportedCount,
  present: reportedCount,
  missing: reportedCount,
  failed: reportedCount,
  tooLarge: reportedCount,
  finishedAt: z.string().min(1).max(64),
});

export class PulseRequestDto extends createZodDto(pulseRequestSchema) {}

@Controller(DEVICE_API_BASE_PATH)
export class PulseController {
  readonly #pulse: PulseService;
  readonly #metrics: MetricsService;
  readonly #logger = new Logger(PulseController.name);

  constructor(pulse: PulseService, metrics: MetricsService, private readonly instructions: InstructionsService) {
    this.#pulse = pulse;
    this.#metrics = metrics;
  }

  /**
   * `200`, not `202`: the answer is the whole point of the call. The Device acts on it immediately
   * — syncs, or sleeps for the number this response names.
   *
   * Serialised to `snake_case` by the one global interceptor, so the wire reads
   * `{status, manifest_version, refresh: {state, reused, last_refresh_at}, pulse_interval_seconds,
   * retry_after_seconds}` — which is what `packages/contract`'s `pulseResponseSchema` already
   * accepts, and what `client-core`'s loop already acts on.
   */
  @Post("pulse")
  @HttpCode(200)
  async pulse(@Req() request: object, @Body() body: PulseRequestDto): Promise<PulseAnswer & { instructionsVersion?: string }> {
    // A session is refused here for the same reason it is on the Manifest: a Vault's contents, and
    // its freshness, are a Device's business.
    const { scope, deviceId, connections, fileFilters, manifestVersion: resolvedVersion } = requireDeviceCaller(request);
    const lastSync = this.#reportOf(body.lastSync);
    try {
      const answer = await this.#pulse.pulse(
        scope,
        { manifestVersion: body.manifestVersion, lastSync, deviceId, connections, fileFilters, resolvedVersion },
        new Date(),
      );
      this.#metrics.pulse("accepted");
      try {
        const instructionsVersion = await this.instructions.version(scope, connections, fileFilters);
        return { ...answer, instructionsVersion };
      } catch (cause) {
        this.#logger.warn({ operation: "instructions_version_unavailable", ...safeErrorForLog(cause) });
        return answer;
      }
    } catch (error) {
      // A refusal is the contract answering — an `ApiError` below 500, a stale manifest version
      // say — and a failure is this server not answering. Told apart so that an alert on `failed`
      // does not fire on a Device that sent the wrong version.
      this.#metrics.pulse(error instanceof ApiError && error.getStatus() < 500 ? "refused" : "failed");
      throw error;
    }
  }

  /**
   * The report, or nothing — and the difference is counted [T6].
   *
   * A Device that sent no report and a Device whose report was refused are **not** the same thing,
   * and neither is zero delivered. The counter is what tells them apart later, when a board shows
   * "not confirmed" and somebody asks whether that is silence or rejection.
   */
  #reportOf(raw: unknown): DeviceDeliveryReport | undefined {
    if (raw === undefined) return undefined;
    const parsed = deliveryReportSchema.safeParse(raw);
    if (!parsed.success) {
      this.#metrics.deliveryReport("rejected");
      return undefined;
    }
    this.#metrics.deliveryReport("accepted");
    const report = parsed.data;
    const finishedAt = new Date(report.finishedAt);
    return {
      manifestVersion: report.manifestVersion,
      listed: report.listed,
      written: report.written,
      present: report.present,
      missing: report.missing,
      failed: report.failed,
      tooLarge: report.tooLarge,
      // An unparseable date is stored as absent rather than as the epoch: nothing reads it but a
      // person, and `1970` would read as a fact rather than as a missing one.
      finishedAt: Number.isNaN(finishedAt.getTime()) ? null : finishedAt,
    };
  }
}
