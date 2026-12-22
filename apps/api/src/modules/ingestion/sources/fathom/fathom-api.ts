import type { SourceSession } from "../../source-session.js";

/**
 * **What Fathom's external API answers, as this Source reads it, and the three calls that ask it**.
 *
 * Wire types first, and deliberately loose: every field the OpenAPI calls required is still typed
 * optional and nullable here, because the body is JSON we did not write and the projection
 * (`projection.ts`) is the one place that turns an absent field into a `null`. A type that promised
 * more than the wire does would let a renderer read `undefined` where it expected a string.
 *
 * Two types one layer apart, the Gmail and Slack idiom: {@link FathomMeeting} is one item of a
 * `/meetings` page, and `FathomMeetingProjection` is the part of it the file renders and the version
 * digests. The Normalizer never sees a `FathomMeeting`.
 *
 * Then {@link FathomApi}: a thin wrapper over `session.http()` — no retry (the runtime's), no budget
 * (the transport's), no reading of a status (`errors.ts`'s and the Extractor's). What it owns is the
 * shape of a request: the two `include_*` rules, the one heavy prefix, and refusing a `2xx` it cannot
 * read.
 */

// ── Where Fathom is ──────────────────────────────────────────────────────────────────────────────

/** Where the external API lives. A parameter so a test can point the Source at a fake Fathom. */
export interface FathomEndpoints {
  /** Up to but not including `/meetings` — `https://api.fathom.ai/external/v1`. */
  readonly apiBaseUrl: string;
}

/** The real one. `fathom.ts` derives `apiHosts` and both budget keys from this same value. */
export const FATHOM_ENDPOINTS: FathomEndpoints = { apiBaseUrl: "https://api.fathom.ai/external/v1" };

/**
 * The consent page, on Fathom's app host. The token endpoint is on the API host, and neither goes
 * through the budgeted transport: the connect flow and renewal call them with their own `fetch`.
 */
export const FATHOM_AUTHORIZATION_ENDPOINT = "https://fathom.video/external/v1/oauth2/authorize";
export const FATHOM_TOKEN_ENDPOINT = "https://api.fathom.ai/external/v1/oauth2/token";

/**
 * ⚠⚠ **The path Fathom meters as heavy, and the one constant both sides read**.
 *
 * Fathom counts `/recordings/{id}/transcript` and `/recordings/{id}/summary` in a bucket of their own,
 * ten a minute per token *(live)*. The heavy lane's key is `<host><base path>` + this, and
 * {@link FathomApi} builds both heavy URLs from it. A mis-spelled prefix fails no boot — it simply
 * never matches, and the call is priced at the light catch-all and meets Fathom's heavy `429` — so
 * the two sides must not be able to spell it twice.
 */
export const FATHOM_HEAVY_PATH = "/recordings";

/** The API base's host and its path without a trailing slash — the halves both budget keys are made of. */
export function fathomBaseOf(endpoints: FathomEndpoints): { readonly host: string; readonly path: string } {
  const base = new URL(endpoints.apiBaseUrl);
  // A trailing slash would make `…/v1//recordings`, which matches no lane on whole segments.
  return { host: base.host, path: base.pathname.replace(/\/+$/, "") };
}

/** The heavy lane's budget key: `api.fathom.ai/external/v1/recordings`. */
export function fathomHeavyLaneKey(endpoints: FathomEndpoints): string {
  const { host, path } = fathomBaseOf(endpoints);
  return `${host}${path}${FATHOM_HEAVY_PATH}`;
}

/** A person as Fathom names one: `recorded_by`, a calendar invitee, an action item's assignee. */
export interface FathomPerson {
  readonly name?: string | null;
  readonly email?: string | null;
  /** Listed, never rendered, so never projected. */
  readonly email_domain?: string | null;
  /** Listed, never rendered, so never projected. */
  readonly team?: string | null;
}

/** One calendar invitee. `is_external` and the matched speaker name are listed and never rendered. */
export interface FathomInvitee extends FathomPerson {
  readonly is_external?: boolean | null;
  readonly matched_speaker_display_name?: string | null;
}

/**
 * One action item, as `include_action_items=true` lists it — light, and a list on every item, `[]`
 * when there are none *(live)*. Descriptions came in English on Russian meetings *(live)*; printed as
 * given.
 */
export interface FathomActionItem {
  readonly description?: string | null;
  /** Listed, never rendered, so never projected. */
  readonly user_generated?: boolean | null;
  readonly completed?: boolean | null;
  /** `HH:MM:SS` relative to the recording's start. */
  readonly recording_timestamp?: string | null;
  /** `https://fathom.video/calls/<call id>?timestamp=<seconds>`. */
  readonly recording_playback_url?: string | null;
  /** Both halves can be null *(live)*. */
  readonly assignee?: FathomPerson | null;
}

/**
 * One item of a `/meetings` page.
 *
 * `recording_id` is the identity. `created_at` is listed **truncated to the second** while Fathom
 * filters on a hidden sub-second value *(live)*; it is immutable and is half of the object id
 * (`paths.ts`). Everything from `share_url` down is listed and never rendered — named here so a test
 * can prove that changing it moves neither the digest nor the file.
 */
export interface FathomMeeting {
  readonly recording_id: number;
  readonly created_at: string;
  readonly title?: string | null;
  /** The calendar event's title; null for an impromptu call. */
  readonly meeting_title?: string | null;
  /** `https://fathom.video/calls/<call id>` — the call id is **not** the `recording_id`. */
  readonly url?: string | null;
  /** ⚠ A recurring series stamps its **first** occurrence here — a 2026 call can say 2021. */
  readonly recording_start_time?: string | null;
  readonly recording_end_time?: string | null;
  /** A language code such as `ru` or `en`, or `unknown`. */
  readonly transcript_language?: string | null;
  readonly recorded_by?: FathomPerson | null;
  readonly calendar_invitees?: readonly FathomInvitee[] | null;
  /** Present only with `include_action_items=true`, which every listing call sends. */
  readonly action_items?: readonly FathomActionItem[] | null;

  readonly share_url?: string | null;
  readonly shared_with?: string | null;
  readonly meeting_url?: string | null;
  readonly scheduled_start_time?: string | null;
  readonly scheduled_end_time?: string | null;
  readonly meeting_type?: string | null;
  readonly calendar_invitees_domains_type?: string | null;
  readonly transcript?: unknown;
  readonly default_summary?: unknown;
  readonly highlights?: unknown;
  readonly crm_matches?: unknown;
}

/**
 * One segment of `/recordings/{id}/transcript` — one turn, not merged with its neighbours. The file
 * prints `timestamp` as given and never parses it, and prints no email.
 */
export interface FathomTranscriptSegment {
  readonly speaker?: {
    readonly display_name?: string | null;
    /** Never rendered: the invitee list carries the emails. */
    readonly matched_calendar_invitee_email?: string | null;
  } | null;
  readonly text?: string | null;
  /** `HH:MM:SS`, relative to the meeting's start. */
  readonly timestamp?: string | null;
}

/**
 * One page of `/meetings`: `{items, limit, next_cursor}`. `limit` is always `10` and the parameter
 * is ignored *(live)*. The last page's `next_cursor` is `""` — not `null`, not absent — and sending
 * it back returns page one *(live)*.
 */
export interface FathomMeetingsPage {
  readonly items: readonly FathomMeeting[];
  readonly limit?: number | null;
  readonly next_cursor?: string | null;
}

/** `/recordings/{id}/transcript`. `[]` is a part Fathom has not produced yet. */
export interface FathomTranscriptResponse {
  readonly transcript?: readonly FathomTranscriptSegment[] | null;
}

/** `/recordings/{id}/summary`. `{summary: null}` is a part Fathom has not produced yet *(live)*. */
export interface FathomSummaryResponse {
  readonly summary?: {
    readonly template_name?: string | null;
    readonly markdown_formatted?: string | null;
  } | null;
}

/**
 * A `2xx` whose body this Source cannot read — not JSON, or JSON without the shape the call promises.
 * Classified `retry`: an edge proxy's page or a half-written answer is transient, and a
 * body we cannot read is never evidence that a meeting or a part is gone.
 */
export class FathomResponseUnreadable extends Error {
  constructor(what: string, why: string) {
    super(`Fathom answered ${what} with a 2xx this Source cannot read: ${why}`);
    this.name = "FathomResponseUnreadable";
  }
}

/**
 * **Every call this Source makes, and none of them holds a credential**.
 *
 * Three calls, and the list is closed:
 *
 * - **`/meetings`** — the census walk and the window lookup. Light. ⚠ Always with
 *   `include_action_items=true` (light, and allowed under OAuth), and **never** with
 *   `include_summary` or `include_transcript`: under OAuth those answer `400` and cost a *heavy*
 *   unit *(live)*. No `limit` either — Fathom ignores it and pages at ten.
 * - **`/recordings/{id}/transcript`** and **`/recordings/{id}/summary`** — heavy, one meeting's parts.
 *
 * No `/teams`, `/team_members` or `/me`-shaped call: identity comes from the token response's
 * `user_id` and costs nothing (`fathom.ts`, `providerAccount`).
 */
export class FathomApi {
  readonly #session: SourceSession;
  readonly #base: string;

  constructor(session: SourceSession, endpoints: FathomEndpoints) {
    this.#session = session;
    const { host, path } = fathomBaseOf(endpoints);
    this.#base = `${new URL(endpoints.apiBaseUrl).protocol}//${host}${path}`;
  }

  /**
   * One page of `/meetings`. `createdBefore` always, `createdAfter` for the window lookup only, and
   * the cursor passed back verbatim. Instants are sent as ISO 8601; Fathom accepts a fraction and an
   * offset *(live)*.
   */
  async listMeetings(input: {
    readonly createdAfter?: string;
    readonly createdBefore: string;
    readonly cursor: string | undefined;
  }): Promise<FathomMeetingsPage> {
    const url = new URL(`${this.#base}/meetings`);
    if (input.createdAfter !== undefined) url.searchParams.set("created_after", input.createdAfter);
    url.searchParams.set("created_before", input.createdBefore);
    url.searchParams.set("include_action_items", "true");
    if (input.cursor !== undefined) url.searchParams.set("cursor", input.cursor);

    const body = await this.#json("/meetings", url.toString());
    if (!Array.isArray((body as { items?: unknown }).items)) {
      throw new FathomResponseUnreadable("/meetings", "the page has no items list");
    }
    return body as FathomMeetingsPage;
  }

  /** One meeting's transcript — heavy. The Extractor reads the answer, a `404` included. */
  async transcript(recordingId: number): Promise<FathomTranscriptResponse> {
    return (await this.#json("a transcript", this.#heavy(recordingId, "transcript"))) as FathomTranscriptResponse;
  }

  /** One meeting's summary — heavy. */
  async summary(recordingId: number): Promise<FathomSummaryResponse> {
    return (await this.#json("a summary", this.#heavy(recordingId, "summary"))) as FathomSummaryResponse;
  }

  /** Built from {@link FATHOM_HEAVY_PATH} and from nothing else, so the URL and the lane key agree. */
  #heavy(recordingId: number, part: "transcript" | "summary"): string {
    return `${this.#base}${FATHOM_HEAVY_PATH}/${recordingId}/${part}`;
  }

  /** A `GET`, and a body that is a JSON object — or a {@link FathomResponseUnreadable}. */
  async #json(what: string, url: string): Promise<object> {
    const response = await this.#session.http().send({ method: "GET", url });
    let body: unknown;
    try {
      body = response.json();
    } catch {
      throw new FathomResponseUnreadable(what, "the body is not JSON");
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new FathomResponseUnreadable(what, "the body is not a JSON object");
    }
    return body;
  }
}
