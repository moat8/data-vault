import type { SourceSession } from "../../source-session.js";
import type { HttpResponse } from "../../transport.js";

/**
 * **What tl;dv's external API answers, as this Source reads it**.
 *
 * Wire types first, then {@link TldvApi} — the four calls that ask for them: `GET /meetings`,
 * `GET /meetings/{id}`, `/transcript` and `/notes`. The client is a thin wrapper over
 * `session.http()`: no retry (the runtime's), no budget (the transport's), no reading of a status
 * (`errors.ts`'s and the Extractor's). What it owns is the shape of a request — which parameters the
 * listing sends, and refusing a `2xx` it cannot read.
 *
 * **Deliberately loose**, Fathom's rule: every field tl;dv's OpenAPI calls required is optional and
 * nullable here, because the body is JSON we did not write and `projection.ts` is the one place that
 * turns an absent field into a `null`. tl;dv's spec is `v1alpha1` and says to expect changes.
 *
 * Two types one layer apart: {@link TldvMeeting} is a `/meetings` item **or** a
 * `GET /meetings/{id}` body — the two differ only in `happenedAt`'s format and three fields nothing
 * renders — and `TldvMeetingProjection` is the part of it the file shows and the version digests.
 * The Normalizer never sees a {@link TldvMeeting}.
 */

/** A person as tl;dv names one: the `organizer`, or one of the `invitees`. */
export interface TldvPerson {
  /** `""` on 1 246 of 5 793 live invitees, so mostly the email prints alone. */
  readonly name?: string | null;
  readonly email?: string | null;
}

/**
 * One meeting, from either store.
 *
 * ⚠ **`happenedAt` arrives in two formats.** The listing sends a JavaScript `Date.toString()` in UTC
 * — `Www Mmm DD YYYY HH:MM:SS GMT+0000 (Coordinated Universal Time)` — on 1 033 of 1 033 live items,
 * not the ISO the documentation promises; `GET /meetings/{id}` sends ISO 8601 with milliseconds.
 * `projection.ts` parses both to one whole second, which is what keeps a format change on tl;dv's
 * side from re-fetching a corpus.
 */
export interface TldvMeeting {
  /** 24 lowercase hex — a MongoDB ObjectId, and the whole `sourceObjectId`. */
  readonly id?: string | null;
  readonly name?: string | null;
  readonly happenedAt?: string | null;
  /** Seconds, fractional on 898 of 1 033 live meetings. */
  readonly duration?: number | null;
  readonly organizer?: TldvPerson | null;
  /** "Invited, or participated", in tl;dv's order; 0 to 11 per meeting live. */
  readonly invitees?: readonly (TldvPerson | null)[] | null;
  /** Always `https://tldv.io/app/meetings/<id>` live, and projected anyway: it is what the file links. */
  readonly url?: string | null;
  /** `GET` only, `{id, label}` or `{}`. Names the notes template, not the notes — never rendered. */
  readonly template?: unknown;
  /** A Meet or Zoom code. Never rendered. */
  readonly extraProperties?: { readonly conferenceId?: string | null } | null;
  /** `GET` only, `null` on 12 of 12 live. Never rendered. */
  readonly phoneNumber?: string | null;
  /** `GET` only, `null` on 12 of 12 live. Never rendered. */
  readonly metadata?: unknown;
}

/** One turn of a transcript. `startTime`/`endTime` are integer seconds live; the end is dropped. */
export interface TldvTranscriptSegment {
  readonly speaker?: string | null;
  readonly text?: string | null;
  readonly startTime?: number | null;
  /** Never rendered. */
  readonly endTime?: number | null;
}

/** `GET /meetings/{id}/transcript`. Its own `id` is the transcript's, not the meeting's. */
export interface TldvTranscript {
  readonly id?: string | null;
  readonly meetingId?: string | null;
  readonly data?: readonly (TldvTranscriptSegment | null)[] | null;
}

/** One of tl;dv's note topics. `summary` was `""` on every topic ever seen, and is never rendered. */
export interface TldvTopic {
  readonly id?: string | null;
  /** The order the topics are meant to read in; the rebuild sorts on it. */
  readonly order?: number | null;
  readonly title?: string | null;
  readonly summary?: string | null;
}

/** One note under a topic. `timestamp` is seconds into the meeting. */
export interface TldvStructuredNote {
  /** Never rendered. */
  readonly segmentId?: string | null;
  readonly timestamp?: number | null;
  readonly text?: string | null;
  /** Which {@link TldvTopic} it belongs to; a note matching none goes last under `### Notes`. */
  readonly topicId?: string | null;
}

/**
 * `GET /meetings/{id}/notes`.
 *
 * ⚠ **`markdownContent` can be `null` while notes exist** — 1 of 9 live meetings with notes had 103
 * `structuredNotes` and 8 `topics` and no markdown. The renderer rebuilds from the structure then. All three empty is the not-ready answer.
 */
export interface TldvNotes {
  readonly structuredNotes?: readonly (TldvStructuredNote | null)[] | null;
  readonly markdownContent?: string | null;
  readonly topics?: readonly (TldvTopic | null)[] | null;
}

// ── One page of the listing ──────────────────────────────────────────────────────────────────────

/**
 * One page of `GET /meetings`: `{page, pageSize, pages, total, results}` [live].
 *
 * `total` and `pages` are honest — two full walks returned `total` distinct ids and
 * `pages = ceil(total / limit)` — and a page past the last answers `results: []` rather than a
 * refusal. Both are what the walk's guards are written against.
 */
export interface TldvMeetingsPage {
  readonly page?: number | null;
  readonly pageSize?: number | null;
  readonly pages?: number | null;
  /** The listing's own count, and the census's completeness test: `distinct < total` is a gap. */
  readonly total?: number | null;
  readonly results?: readonly (TldvMeeting | null)[] | null;
}

// ── Where tl;dv is ───────────────────────────────────────────────────────────────────────────────

/** Where the external API lives. A parameter so a test can point the Source at a fake tl;dv. */
export interface TldvEndpoints {
  /** Up to but not including `/meetings` — `https://pasta.tldv.io/v1alpha1`. */
  readonly apiBaseUrl: string;
}

/** The real one. `tldv.ts` derives `apiHosts` and the one budget key from this same value. */
export const TLDV_ENDPOINTS: TldvEndpoints = { apiBaseUrl: "https://pasta.tldv.io/v1alpha1" };

/**
 * ⚠ **The cheapest page tl;dv will serve**: the whole of the connect probe, and the light
 * call `fetchObject` re-checks a per-object `401` with.
 *
 * A *real listing call*, because `/health` answers `200 {"status":"ok"}` to any key, to a fake key
 * and to no key at all *(live)*: it proves nothing, and validating a key with it is the prototype's
 * own bug. A constant because two callers spell it.
 */
export const TLDV_PROBE_LIMIT = 1;

/** The API base's host — the budget's one lane key and the transport's one allowed host. */
export function tldvHostOf(endpoints: TldvEndpoints): string {
  return new URL(endpoints.apiBaseUrl).host;
}

/**
 * A `2xx` whose body this Source cannot read — not JSON, or JSON without the shape the call promises.
 * Classified `retry`: an edge proxy's page or a half-written answer is transient, and a
 * body we cannot read is never evidence that a meeting or a part is gone.
 */
export class TldvResponseUnreadable extends Error {
  constructor(what: string, why: string) {
    super(`tl;dv answered ${what} with a 2xx this Source cannot read: ${why}`);
    this.name = "TldvResponseUnreadable";
  }
}

/**
 * **Every call this Source makes, and none of them holds a credential**.
 *
 * Four calls, and the list is closed:
 *
 * - **`GET /meetings`** — the census walk (`limit=100`, `page` from 1, a `to` window past the
 *   10 000 wall) and the connect probe and the `401` re-check (`limit=1`). Light.
 * - **`GET /meetings/{id}`** — everything the file renders.
 * - **`GET /meetings/{id}/transcript`** and **`/notes`** — the two parts.
 *
 * ⚠ **`/health` is never called.** It answers `200 {"status":"ok"}` to any key, to a fake key and to
 * no key at all *(live)*, so it proves nothing at connect and the probe is a real listing call
 * instead. `/download` and `POST /meetings/import` are out of scope and unmodelled.
 *
 * ⚠ **`page × limit` never exceeds 10 000.** That is the walk's rule rather than this client's — the
 * client sends the page it is asked for — but it is why `listMeetings` takes a `to` and why nothing
 * here ever reads a `500`'s body: the answer past the wall is a ~2.5 MB body carrying the key
 * owner's email.
 */
export class TldvApi {
  readonly #session: SourceSession;
  readonly #base: string;

  constructor(session: SourceSession, endpoints: TldvEndpoints) {
    this.#session = session;
    // A trailing slash would make `…/v1alpha1//meetings`, which matches no lane on whole segments.
    const base = new URL(endpoints.apiBaseUrl);
    this.#base = `${base.protocol}//${base.host}${base.pathname.replace(/\/+$/, "")}`;
  }

  /**
   * One page of the listing. `page` is one-based and `limit` is 1–100 *(live)*; `to` is sent only
   * for a window past the 10 000 wall, as an ISO instant at millisecond precision, and tl;dv filters
   * on the **listing's own** time inclusively.
   *
   * `pageSize`, `offset` and `cursor` are silently ignored by tl;dv and are never sent: the
   * prototype sent all four because nobody knew which worked.
   */
  async listMeetings(input: { readonly page: number; readonly limit: number; readonly to?: string }): Promise<TldvMeetingsPage> {
    const url = new URL(`${this.#base}/meetings`);
    url.searchParams.set("page", String(input.page));
    url.searchParams.set("limit", String(input.limit));
    if (input.to !== undefined) url.searchParams.set("to", input.to);

    const body = await this.#json("the meeting listing", url.toString());
    const { results } = body as TldvMeetingsPage;
    if (results !== null && results !== undefined && !Array.isArray(results)) {
      throw new TldvResponseUnreadable("the meeting listing", "`results` is not a list");
    }
    return body as TldvMeetingsPage;
  }

  /** One meeting. The Extractor reads the answer's status — a `404` and a `403` both mean something. */
  async meeting(meetingId: string): Promise<TldvMeeting> {
    return (await this.#json("a meeting", `${this.#base}/meetings/${meetingId}`)) as TldvMeeting;
  }

  /**
   * One meeting's transcript, or **`undefined` for tl;dv's `204`** — the answer for a meeting with no
   * transcript *(live: a 34-second call, three weeks old)*. A `204` carries no body and no
   * `content-type`, so it is read here rather than left to `JSON.parse`.
   */
  async transcript(meetingId: string): Promise<TldvTranscript | undefined> {
    const response = await this.#send(`${this.#base}/meetings/${meetingId}/transcript`);
    if (response.status === 204 || response.body.length === 0) return undefined;
    return this.#readJson("a transcript", response) as TldvTranscript;
  }

  /** One meeting's notes. All three keys empty is tl;dv's own not-ready answer *(live)*. */
  async notes(meetingId: string): Promise<TldvNotes> {
    return (await this.#json("notes", `${this.#base}/meetings/${meetingId}/notes`)) as TldvNotes;
  }

  async #send(url: string): Promise<HttpResponse> {
    return this.#session.http().send({ method: "GET", url });
  }

  /** A `GET`, and a body that is a JSON object — or a {@link TldvResponseUnreadable}. */
  async #json(what: string, url: string): Promise<object> {
    return this.#readJson(what, await this.#send(url));
  }

  #readJson(what: string, response: HttpResponse): object {
    let body: unknown;
    try {
      body = response.json();
    } catch {
      throw new TldvResponseUnreadable(what, "the body is not JSON");
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new TldvResponseUnreadable(what, "the body is not a JSON object");
    }
    return body;
  }
}
