import { Body, Controller, HttpCode, Post, Req } from "@nestjs/common";
import {
  DASHBOARD_API_BASE_PATH,
  REQUESTABLE_SOURCES,
  clientAnalyticsEventSchema,
  requestSourceRequestSchema,
} from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { ApiError } from "../../platform/http/api-error.js";
import { requireSessionRequest } from "../../platform/http/principal.js";
import { SourceRegistry } from "../ingestion/source-registry.js";

/** An event the browser reports. The Account is never in it. */
export const recordAnalyticsEventSchema = z.object({
  event: clientAnalyticsEventSchema,
  sourceType: z.string().min(1).max(64),
});

export class RecordAnalyticsEventDto extends createZodDto(recordAnalyticsEventSchema) {}

export class RequestSourceDto extends createZodDto(requestSourceRequestSchema) {}

/**
 * Typed text as it may reach PostHog: control and format characters out
 * (a bidi override, a zero-width space), then every whitespace run — newlines too — one space, trimmed.
 */
const clean = (text: string): string =>
  text
    .replace(/(?![\t\n\v\f\r])[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

/** Cleaned and lowercased. */
const fold = (text: string): string => clean(text).toLowerCase();

/**
 * A spreadsheet opening an export reads a leading `=`, `+`, `-`, `@`, tab or CR as a formula, so such
 * text gets a `'` in front — cut back to the catalogue's `max`, which the input limit already is.
 */
const defuse = (text: string, max: number): string => (/^[=+\-@\t\r]/.test(text) ? `'${text}`.slice(0, max) : text);

/** A list entry's name or slug, folded, to its slug. */
const REQUESTABLE_BY_KEY = new Map(
  REQUESTABLE_SOURCES.flatMap(({ slug, name }) => [
    [fold(name), slug],
    [slug, slug],
  ]),
);

/**
 * **`POST /api/dashboard/analytics/events`** — never gated: `record-analytics-event`.
 *
 * How `source_clicked` reaches PostHog without the browser talking to it: the catalog's Link reports
 * the click here and this sends it as the session's Account. A Source the registry does not have is
 * refused, so the counts hold only real `source_type`s. The answer does not wait on PostHog.
 */
@Controller(DASHBOARD_API_BASE_PATH)
export class DashboardAnalyticsController {
  readonly #analytics: AnalyticsService;
  readonly #registry: SourceRegistry;

  constructor(analytics: AnalyticsService, registry: SourceRegistry) {
    this.#analytics = analytics;
    this.#registry = registry;
  }

  @Post("analytics/events")
  @HttpCode(204)
  record(@Req() request: object, @Body() body: RecordAnalyticsEventDto): void {
    const { session } = requireSessionRequest(request);
    const source = this.#registry.find(body.sourceType);
    if (source === undefined) {
      throw new ApiError(400, "validation_failed", "Request failed validation", {
        issues: [{ path: ["source_type"], message: "not a Source in the catalog" }],
      });
    }
    this.#analytics.capture(body.event, { accountId: session.accountId }, {
      source_type: source.sourceType,
      experimental: source.experimental,
    });
  }

  /**
   * **`POST /api/dashboard/analytics/source-requests`** — never gated: `request-source`. A Source the person misses, sent as `source_requested`: the
   * list's slug when the text names an entry, the folded text otherwise. A Source the catalog already
   * serves is sent too — typing it is still a data point. Free text is cleaned and defused first; text
   * that cleans to nothing is refused like a blank one.
   */
  @Post("analytics/source-requests")
  @HttpCode(204)
  requestSource(@Req() request: object, @Body() body: RequestSourceDto): void {
    const { session } = requireSessionRequest(request);
    const typed = fold(body.requested);
    if (typed === "") {
      throw new ApiError(400, "validation_failed", "Request failed validation", {
        issues: [{ path: ["requested"], message: "nothing left once control characters are removed" }],
      });
    }
    const slug = REQUESTABLE_BY_KEY.get(typed);
    const note = clean(body.note ?? "");
    this.#analytics.capture("source_requested", { accountId: session.accountId }, {
      requested: slug ?? defuse(typed, 100),
      known: slug !== undefined,
      ...(note ? { note: defuse(note, 500) } : {}),
    });
  }
}
