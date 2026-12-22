import { Logger } from "@nestjs/common";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { HttpResponseError } from "../../transport.js";
import { TLDV_SOURCE_TYPE, type TldvConfig } from "./config.js";
import { TldvConnectionUnidentified, TldvMeetingGone, TldvMeetingRefused } from "./errors.js";
import {
  TldvMeetingUnaddressable,
  parseTldvSourceObjectId,
  tldvMeetingTitle,
  tldvSourceObjectId,
} from "./paths.js";
import { type TldvMeetingProjection, projectTldvMeeting } from "./projection.js";
import { TLDV_MEETING_KIND, type TldvMeetingNotes, type TldvMeetingRaw, type TldvPart, type TldvPartName } from "./raw.js";
import { TLDV_PROBE_LIMIT, TldvApi, type TldvEndpoints, type TldvMeeting, type TldvTranscriptSegment } from "./tldv-api.js";
import { tldvAgeBand, tldvVersion } from "./version.js";

/**
 * **The Extractor** — the census walk and the one-meeting fetch, and nothing else: it never retries,
 * never renews a credential and never decides a Connection is broken.
 * `sources/fathom/extractor.ts` is the shape.
 *
 * | | the census | `fetchObject` |
 * |---|---|---|
 * | calls | `GET /meetings`, `limit=100`, every page, light — and the whole walk a second time when the listing shrank | `GET /meetings/{id}`, `/transcript`, `/notes`, and one `GET /meetings?limit=1` per call that answered `401` |
 * | how it says *I did not see everything* | `markIncomplete` — or it throws, and there is no census | it throws, and the runtime skips one meeting |
 * | how it says *nothing changed* | it never does: every pass walks in full | not its question |
 *
 * **One clock sample per pass and one per fetch.** The census's gives every entry's age term; a
 * fetch's gives the band the file words a missing part by. The Normalizer reads neither.
 */

const logger = new Logger("TldvExtractor");

/** `limit=100` is tl;dv's maximum and the walk's one page size: 11 calls at 1 000 meetings. */
const LISTING_LIMIT = 100;

/**
 * ⚠⚠ **Elasticsearch's result window, and the number this walk exists to stay under**.
 *
 * `page × limit > 10 000` answers a `500` whose ~2.5 MB body carries the key owner's email, their
 * internal user id and the team's email domain *(live)*. The walk **never requests it**: when the
 * next page would cross, it opens a `to` window and starts at page one again.
 */
const RESULT_WINDOW = 10_000;

/**
 * ⚠ **What a `to` window is opened at**: the oldest listed `happenedAt` seen so far, at the whole
 * second, **plus 999 ms**.
 *
 * `to` is inclusive and filters on the listing's own time at *millisecond* precision, while the
 * listing *shows* that time truncated to the second *(live)*. So a `to` at the bare second would
 * exclude the boundary meeting itself and every meeting sharing its second — a gap. At `+999 ms` the
 * boundary meeting comes twice and is de-duplicated, which is the one duplicate the live 22-call
 * check measured.
 */
const WINDOW_TAIL_MS = 999;

const NOT_READY = { state: "notReady" } as const;
const REFUSED = { state: "refused" } as const;

/** One listed meeting the census can address, with the id it will be fetched by. */
interface Listed {
  readonly projection: TldvMeetingProjection;
  readonly sourceObjectId: string;
}

/** What one walk of the listing saw. `distinct` is what §4.3's second walk compares. */
interface Walk {
  readonly listed: readonly Listed[];
  /** Distinct ids seen, addressable or not — the count `connections.cursor` remembers. */
  readonly distinct: number;
}

/** The two facts about the Connection every tl;dv path is built from. */
interface TldvIdentity {
  readonly account: string;
  readonly connectionName: string;
}

/**
 * ⚠ **The last complete pass's distinct count, off `connections.cursor`**  — `{"listed":
 * n}`, or `undefined` for a first pass, a reset, or anything this Source did not write.
 *
 * Read defensively rather than trusted: the column is a plugin's own JSON and a malformed value must
 * cost one skipped second walk, never a throw inside a census.
 */
export function tldvRememberedCount(cursor: string | undefined): number | undefined {
  if (cursor === undefined || cursor === "") return undefined;
  try {
    const listed: unknown = (JSON.parse(cursor) as { readonly listed?: unknown }).listed;
    return typeof listed === "number" && Number.isInteger(listed) && listed >= 0 ? listed : undefined;
  } catch {
    return undefined;
  }
}

/** What the census writes back, and the only thing this Source stores in `connections.cursor`. */
function tldvCursorOf(distinct: number): string {
  return JSON.stringify({ listed: distinct });
}

class TldvRead {
  readonly #session: SourceSession;
  readonly #api: TldvApi;
  readonly #context: ExtractorContext<TldvConfig>;
  readonly #now: () => number;

  constructor(session: SourceSession, endpoints: TldvEndpoints, context: ExtractorContext<TldvConfig>, now: () => number) {
    this.#session = session;
    this.#api = new TldvApi(session, endpoints);
    this.#context = context;
    this.#now = now;
  }

  /**
   * **The census: the whole of `/meetings`, every pass**.
   *
   * - **It never declines.** Page one's `ETag` is stable and could serve as a quiescence token, but
   *   an 11-call walk is not worth one, and a partial walk could see neither a deletion nor a late
   *   part. `minReadInterval` is the gate instead (`tldv.ts`).
   * - **`limit=100`, `page` from 1, nothing else.** `pageSize`, `offset` and `cursor` are silently
   *   ignored by tl;dv; the prototype sent all four because nobody knew which worked. No
   *   `onlyParticipated`, no `meetingType`: everything the key lists is read.
   * - **Paging ends** on `page > pages` or a page answering `results: []`.
   * - ⚠ **Past 10 000 results the walk opens a `to` window** rather than asking for the page that
   *   leaks (see {@link RESULT_WINDOW}).
   *
   * ## ⚠⚠ The guards are tl;dv's, not Fathom's
   *
   * A tl;dv meeting enters the listing *after it ends*, sorted by its **start**, so a meeting
   * arriving mid-walk is inserted **above** the cursor and shifts later pages down — that yields a
   * **duplicate** at a page boundary, never a gap. So, unlike Fathom, where a repeated id voids the
   * walk:
   *
   * - **A repeated id is de-duplicated silently.** Expected and harmless.
   * - **`distinct < total` → `markIncomplete`.** The exact signal of a gap, and `total` is the
   *   **first page's** — a `to` window's own total counts a different set and is never compared.
   * - **An empty walk → `markIncomplete`.** The Extractor cannot see what the Connection holds, so
   *   an empty account and an empty answer look alike from here, and an empty answer must never earn
   *   a deletion permit.
   * - **An unaddressable item is left out *and* voids the census** — Fathom's fourth guard,
   *   inherited: left out alone, the day tl;dv changes how it spells `happenedAt` every item is
   *   unaddressable, the walk ends on its own terms over nothing, and the census deletes the whole
   *   Connection.
   *
   * ## ⚠ And one more walk, for a flap only tl;dv has shown
   *
   * On the largest stage account the listed count dropped by **exactly one in ~4 % of runs** and came
   * back. `total` drops with the index, so the walk looks complete and a census would retire the
   * meeting and re-fetch it a pass later — a delete plus a new file on every Device, several times a
   * day. So the last complete pass's distinct count is remembered in `connections.cursor`, and a walk
   * that comes back **below** it is done again in the same pass, under the same guards; the second
   * walk is what is yielded. Still short → the deletion is real. One extra walk on a rare shrinking
   * pass, and a real deletion pays it in the same pass, so it costs no latency.
   *
   * A listing `401`, `403` or `429` is thrown, and a census that threw is absent — read-wide by
   * construction, since a census makes no per-object call.
   */
  async census(): Promise<AsyncIterable<CensusEntry>> {
    // Before any call: every meeting named here lands under `tldv/<name>__<12 hex>/`, so a census
    // without both halves of that segment would spend a walk producing addresses nothing can land.
    this.#requireIdentity();

    const passMs = this.#now();
    const remembered = tldvRememberedCount(this.#context.cursor);

    let walk = await this.#walk();
    if (remembered !== undefined && walk.distinct < remembered) {
      logger.log(
        `connection ${this.#context.connectionId}: tl;dv listed ${walk.distinct} meetings where the last complete ` +
          `pass listed ${remembered}; walking the listing again before anything is allowed to be absent`,
      );
      walk = await this.#walk();
    }

    // Recorded whatever the guards said: the runtime keeps a census Source's cursor only after a
    // read whose census completed and whose bodies were not truncated, so this is by construction
    // the count of a pass that earned its deletion permit [`source-runtime.ts`, `#advanceableCursor`].
    this.#session.recordCursor(tldvCursorOf(walk.distinct));

    // **Yielded in the listing's own order — newest first** — and not re-sorted. tl;dv orders by the
    // listed time with no tie-breaker, a `to` window resumes that sequence item for item *(live)*,
    // and a sort of our own would only be a second opinion about a total order tl;dv already has.
    const entries: CensusEntry[] = walk.listed.map(({ projection, sourceObjectId }) => ({
      sourceObjectId,
      kind: TLDV_MEETING_KIND,
      version: tldvVersion(sourceObjectId, projection, passMs),
    }));
    return (async function* (): AsyncGenerator<CensusEntry, void> {
      yield* entries;
    })();
  }

  /** One walk of the whole listing, buffered and de-duplicated. See {@link TldvRead.census}. */
  async #walk(): Promise<Walk> {
    const seen = new Set<string>();
    const listed: Listed[] = [];
    /** The first page's `total`, and the only one `distinct < total` is ever held against. */
    let total: number | undefined;
    /** The oldest listed instant seen so far — what a `to` window is opened at. */
    let oldest: string | undefined;
    let page = 1;
    let to: string | undefined;

    for (;;) {
      if (page * LISTING_LIMIT > RESULT_WINDOW) {
        // ⚠ The window switch. `oldest` cannot be absent here — reaching page 101 means a hundred
        // pages of meetings were listed — but a walk that asked tl;dv for the page that leaks would
        // be unforgivable, so the impossible case ends the walk instead of assuming.
        if (oldest === undefined) {
          this.#session.markIncomplete(
            "the tl;dv listing reached its ten-thousand-result window without naming one meeting this Source could " +
              "place, so there is no instant to open a window at and this walk cannot prove what is absent",
          );
          break;
        }
        const next = new Date(Date.parse(oldest) + WINDOW_TAIL_MS).toISOString();
        // ⚠ **And the window must move.** A window that opened at the same instant as the last one
        // would ask for the same ten thousand again, for ever, against a provider — which is what
        // ten thousand meetings sharing one second would do. It cannot happen on any account anybody
        // has seen; it ends the walk rather than looping, and voids the census, because a walk that
        // stopped early may not say what is absent.
        if (to !== undefined && next >= to) {
          this.#session.markIncomplete(
            "the tl;dv listing could not be walked past its ten-thousand-result window — a window opened at the " +
              "same instant as the one before it, so this walk cannot prove what is absent",
          );
          break;
        }
        to = next;
        page = 1;
        continue;
      }

      const answer = await this.#call("walking the tl;dv listing", () =>
        this.#api.listMeetings({ page, limit: LISTING_LIMIT, to }),
      );
      if (total === undefined) total = typeof answer.total === "number" ? answer.total : undefined;

      const results = answer.results ?? [];
      for (const item of results) {
        const id = idOf(item);
        if (id !== undefined) {
          // De-duplicated **silently**: a meeting inserted above the walk's cursor shifts a page
          // boundary, and that is a repeat rather than a gap.
          if (seen.has(id)) continue;
          seen.add(id);
        }

        // `id` is only ever a string for an item that *is* an object, so the two narrowings agree.
        const addressed = item === null || item === undefined || id === undefined ? undefined : addressOf(item, id);
        if (addressed !== undefined) {
          listed.push(addressed);
          // ⚠ The **minimum**, not the last one seen. tl;dv lists newest first with no tie-breaker, so
          // the two are the same today — and a `to` opened at anything but the oldest instant would
          // skip whatever lies between it and the real oldest, which is a gap rather than a duplicate.
          // A comparison costs nothing and removes the dependency on a sort order tl;dv can change.
          if (oldest === undefined || addressed.projection.happenedAt < oldest) oldest = addressed.projection.happenedAt;
          continue;
        }
        // ⚠ Left out, and the census voided — see {@link addressOf}. The walk goes on: what it can
        // address is still fetched, and only the deletion permit is given up.
        logger.warn(`connection ${this.#context.connectionId}: a tl;dv listing item has no usable address; it is left out`);
        this.#session.markIncomplete(
          "the tl;dv listing carried a meeting with no usable id or happenedAt — it cannot be addressed, so this " +
            "walk cannot prove what is absent",
        );
      }

      if (results.length === 0) break;
      const { pages } = answer;
      if (typeof pages === "number" && page >= pages) break;
      page += 1;
    }

    if (seen.size === 0) {
      this.#session.markIncomplete(
        "the tl;dv listing named no meeting at all — an empty account and an empty answer look the same from here, " +
          "and an empty answer must not delete anything",
      );
    } else if (total !== undefined && seen.size < total) {
      // ⚠ The gap signal, and the only one tl;dv gives: something left the listing mid-walk, so a
      // page boundary skipped over it and this walk cannot say what is absent.
      this.#session.markIncomplete(
        `the tl;dv listing said it held ${total} meetings and named ${seen.size} distinct ones — something left it ` +
          "mid-walk, so this walk cannot prove what is absent",
      );
    }

    return { listed, distinct: seen.size };
  }

  /**
   * **One meeting, by its address**  — for every census entry whose version moved, and for
   * a Device's addressed Prepare, years after the file was first written.
   *
   * 1. **`GET /meetings/{id}`** (light). `404` → `itemGone`; `403`, and a `401` the re-check proves is
   *    this meeting's, → `itemGone` (access lost), one skip. Everything on disk renders from this answer: ISO
   *    `happenedAt` with milliseconds, invitee names as the primary store has them.
   * 2. **`/transcript`**, then 3. **`/notes`**. Each answer is a part's *state* — see
   *    {@link TldvRead.#part} — and a missing part still lands the file, which is the whole reason
   *    stage's 6.1 % of meetings with no transcript have files at all.
   * 4. The Entity: the projection from step 1, both parts, the fingerprint and the Connection's name
   *    off the read context, and the band from **this fetch's own clock**.
   *
   * ⚠ Everything thrown from inside is wrapped in `ObjectReadFailure` — *this was about the meeting I
   * was fetching* — so a `retry` costs this meeting only. The missing identity is raised outside the
   * wrapper on purpose: it is not a fact about one meeting, and wrapping it would turn a broken
   * Connection into one skip per meeting and a read that reports success.
   */
  async one(ref: ObjectRef): Promise<Entity<TldvMeetingRaw>> {
    const { account, connectionName } = this.#requireIdentity();
    let subject = `the tl;dv meeting ${ref.sourceObjectId}`;

    try {
      const meetingId = parseTldvSourceObjectId(ref.sourceObjectId);
      // Validated **before any request**, which is what keeps this Source from ever provoking
      // tl;dv's `403` for a malformed id path or its `400` for a non-Mongo one.
      if (meetingId === undefined) throw new TldvMeetingGone(ref.sourceObjectId, "its object id is not 24 lowercase hex");
      const fetchedAtMs = this.#now();

      const meeting = this.#place(await this.#meeting(meetingId), meetingId);
      subject = `the tl;dv meeting ${ref.sourceObjectId} (${tldvMeetingTitle(meeting)})`;

      const transcript = await this.#transcriptOf(meetingId);
      const notes = await this.#notesOf(meetingId);

      const raw: TldvMeetingRaw = {
        meetingId,
        account,
        connectionName,
        meeting,
        transcript,
        notes,
        band: tldvAgeBand(meeting, fetchedAtMs),
      };
      return {
        stableId: providerObjectId(tldvSourceObjectId(meetingId)),
        sourceType: TLDV_SOURCE_TYPE,
        title: tldvMeetingTitle(meeting),
        kind: TLDV_MEETING_KIND,
        contentAt: new Date(meeting.happenedAt),
        breadcrumbs: [],
        sourceUrl: meeting.url ?? undefined,
        body: undefined,
        raw,
      };
    } catch (error) {
      // A cancelled read is the read's, not this meeting's: it leaves unwrapped.
      if (error instanceof SourceReadAborted) throw error;
      throw new ObjectReadFailure(error, subject);
    }
  }

  /**
   * Step 1, and the only call whose status decides whether a file lands at all.
   *
   * ⚠ A `403` here has never been seen for a valid id — live, `GET /meetings/{id}` answered `200` on
   * all twelve sampled, *including* the three whose parts were refused — and it is a per-object skip
   * rather than a read-wide refusal precisely because of that: one colleague's meeting must never
   * cost a person their whole Connection. ⚠⚠ A `401` here is the same sentence said with the wrong
   * status, and it is re-checked before it is believed — see {@link TldvRead.#proveTheKeyReads}.
   */
  /**
   * ⚠ Step 1's body → the projection the file renders, or a warning and a per-object skip. An `happenedAt` nobody can parse means the meeting cannot be dated, and a meeting that
   * cannot be dated cannot be placed. Never seen live; **the listing's own time is deliberately not a
   * fallback** — the two stores disagree by seconds, and a file must not flip between them.
   */
  #place(body: TldvMeeting, meetingId: string): TldvMeetingProjection {
    try {
      return projectTldvMeeting(body);
    } catch (error) {
      if (error instanceof TldvMeetingUnaddressable) {
        logger.warn(
          `connection ${this.#context.connectionId}: tl;dv served the meeting ${meetingId} but this Source cannot ` +
            `place it (${error.message}); it is skipped and asked for again next pass`,
        );
      }
      throw error;
    }
  }

  async #meeting(meetingId: string): Promise<TldvMeeting> {
    try {
      return await this.#call("reading a tl;dv meeting", () => this.#api.meeting(meetingId));
    } catch (error) {
      if (error instanceof HttpResponseError) {
        const { status } = error.response;
        if (status === 404) throw new TldvMeetingGone(meetingId, "tl;dv answered 404 for it");
        if (status === 403) throw new TldvMeetingRefused(meetingId, "it answered 403 for an id it had listed");
        if (status === 401) {
          // ⚠⚠ The re-check, and the one place it ends a *meeting* rather than a part.
          // It either throws — and the key is dead, or tl;dv is — or it proves the key reads, which
          // makes this `401` the same statement a `403` here makes: one meeting, one skip, no file.
          // No log line of its own: the error below carries the same three facts, and the runtime
          // logs it as it logs every skip. A refused *part* has no such error, which is why it does.
          await this.#proveTheKeyReads(`the tl;dv meeting ${meetingId}`);
          throw new TldvMeetingRefused(
            meetingId,
            "it answered 401 for an id it had listed, to a key that still reads the listing",
          );
        }
      }
      throw error;
    }
  }

  async #transcriptOf(meetingId: string): Promise<TldvPart<readonly (TldvTranscriptSegment | null)[]>> {
    const answer = await this.#part(meetingId, "transcript", () =>
      this.#call("reading a tl;dv transcript", () => this.#api.transcript(meetingId)),
    );
    if ("state" in answer) return answer;
    // `204` with an empty body is tl;dv's own *no transcript* *(live)*, and the client reads it as
    // `undefined`; `data: []`, an absent list and a list that is not one say no more than that.
    const segments = answer.body?.data;
    if (segments === null || segments === undefined || !Array.isArray(segments) || segments.length === 0) return NOT_READY;
    return { state: "present", content: segments };
  }

  async #notesOf(meetingId: string): Promise<TldvPart<TldvMeetingNotes>> {
    const answer = await this.#part(meetingId, "notes", () =>
      this.#call("reading tl;dv notes", () => this.#api.notes(meetingId)),
    );
    if ("state" in answer) return answer;
    const { markdownContent, structuredNotes, topics } = answer.body;
    // []` or a malformed body →
    // not ready*]. Throwing instead would be `retry`, on a `200` — the same meeting refused on every
    // pass for ever, with no file, over a shape tl;dv would have to have changed deliberately.
    const markdown = typeof markdownContent === "string" ? markdownContent : null;
    const notes = Array.isArray(structuredNotes) ? structuredNotes : [];
    // ⚠ `{structuredNotes: [], markdownContent: null, topics: []}` is tl;dv's own *no notes*
    // *(live, on the three shortest meetings)*. `markdownContent: null` **with** structured notes is
    // not: one live meeting had 103 notes and 8 topics and no markdown, and the renderer rebuilds it.
    if ((markdown ?? "").trim() === "" && notes.length === 0) return NOT_READY;
    return {
      state: "present",
      content: { markdownContent: markdown, structuredNotes: notes, topics: Array.isArray(topics) ? topics : [] },
    };
  }

  /**
   * **What one part call's refusal makes of its part**  — the body when it answered, or
   * the part's state when its status says so. A part answer is never a classifier outcome: the file
   * lands whenever step 1 was `200`.
   *
   * | The part call answers | The part is |
   * |---|---|
   * | 200 with content | read by the caller: present, or **not ready** when it is empty |
   * | `204` (transcript), empty notes | **not ready** |
   * | **403** — *"organized by a Free user and cannot be accessed via API"* *(live)* | **refused** |
   * | 404 — the meeting left between the calls | **not ready**; the file lands, the next census retires it |
   * | **401** | **re-checked** — see {@link TldvRead.#proveTheKeyReads}; the key reads → **refused** |
   * | anything else | thrown, classified by `errors.ts` |
   *
   * Skipping a not-ready or refused meeting as `forbidden` was refused: a new meeting would have no
   * file and would be re-fetched on every pass, for ever.
   */
  async #part<T>(meetingId: string, part: TldvPartName, call: () => Promise<T>): Promise<{ readonly body: T } | TldvPart<never>> {
    try {
      return { body: await call() };
    } catch (error) {
      if (error instanceof HttpResponseError) {
        const { status } = error.response;
        // Never `itemGone`: `GET /meetings/{id}` answered `200` a call ago, so the file lands and
        // the next census is what retires the meeting.
        if (status === 404) return NOT_READY;
        if (status === 403) return REFUSED;
        if (status === 401) {
          await this.#proveTheKeyReads(`the ${part} of the tl;dv meeting ${meetingId}`);
          // ⚠ The one log line a refused *part* leaves — nothing else says it happened, because a
          // marked file is a successful read. The connection, the meeting and the part, and never
          // the key. This path has never been walked against real tl;dv, and a line in production is
          // how anybody would learn it ever does.
          logger.log(
            `connection ${this.#context.connectionId}: the ${part} of the tl;dv meeting ${meetingId} refuses a key ` +
              "that still reads the listing; the file lands marked as not shared",
          );
          return REFUSED;
        }
      }
      throw error;
    }
  }

  /**
   * ⚠⚠ **A `401` inside `fetchObject`, re-checked on the same key**  — the ~10 lines that
   * stand between one odd meeting and the end of a Connection.
   *
   * A tl;dv Credential is an `apiKey`. So one `credentialStale` is **irreversible** — remove the Source, add it again, a new
   * Connection, a full re-read of every file and a re-delivery to every Device. A `401` that is
   * really *this meeting refuses you* must therefore never be read as *your key is dead*, and the
   * only thing that tells the two apart is asking tl;dv something else with the same key:
   *
   * | `GET /meetings?limit=1` answers | Meaning | Outcome |
   * |---|---|---|
   * | 200 | the key reads; this meeting refuses it | on the meeting: `itemGone`; on a part: **refused** |
   * | 401, JSON | the key is dead | this call's own error, thrown → `credentialStale` |
   * | anything else | — | this call's own error, thrown, classified by §8 |
   *
   * - **The re-check's own error is what is thrown**, never the part's: the part's `401` has just
   *   been shown to be about one meeting, so the honest failure is the one the light call had. A
   *   `403` there is §8's lapsed-plan row (`fatal`, the Connection stays `active`), a `429` is
   *   `throttled`, a `5xx` is `retry` — each exactly as the same answer to the walk would be.
   * - **Each call gets its own re-check.** The key can die between two of the three, so one part's
   *   `200` says nothing about the next part's `401`.
   * - **The walk's own `401` never comes here.** The listing *is* the call that proves a key, so a
   *   re-check of it would be the same question asked twice.
   * - It is the **connect probe's own call** (`TLDV_PROBE_LIMIT`), the cheapest page tl;dv serves,
   *   on a path rare by construction: a per-object `401` has never been seen on tl;dv or on stage.
   *
   * `what` is the call that answered `401`, for the sentence a cancelled read ends with.
   */
  async #proveTheKeyReads(what: string): Promise<void> {
    await this.#call(`re-checking the tl;dv key after ${what} answered 401`, () =>
      this.#api.listMeetings({ page: 1, limit: TLDV_PROBE_LIMIT }),
    );
  }

  /**
   * **One provider call, inside a read that may be cancelled.** The transport aborts a request both
   * for its own timeout and for the read's cancellation, and both arrive as an `AbortError`. A *cancelled* read must not be
   * retried, so it is told apart here, where the session's signal is in reach, and ends as
   * `SourceReadAborted`, the way the sibling Extractors end one.
   */
  async #call<T>(what: string, call: () => Promise<T>): Promise<T> {
    this.#stopIfCancelled(what);
    try {
      return await call();
    } catch (error) {
      this.#stopIfCancelled(what);
      throw error;
    }
  }

  #stopIfCancelled(what: string): void {
    if (this.#session.signal.aborted) {
      throw new SourceReadAborted({ kind: "fatal", reason: `the read was cancelled while ${what}` });
    }
  }

  /**
   * **Both halves of the account segment, or a read that fails** — `fatal`, never one skip per
   * meeting.
   *
   * `pathName` is `null` for every Connection whose Source does not carry an account name into its
   * paths, and tl;dv is one that does; its absence here is a defect
   * rather than a state, checked anyway because the failure it would otherwise cause is a folder
   * called `null__3f9a1c2d5e7b` that no later read could move.
   */
  #requireIdentity(): TldvIdentity {
    const account = this.#context.providerAccountId;
    if (account === undefined || account === "") {
      throw new TldvConnectionUnidentified(this.#context.connectionId, "provider account id");
    }
    const pathName = this.#context.pathName;
    if (pathName === null || pathName === "") {
      throw new TldvConnectionUnidentified(this.#context.connectionId, "path name");
    }
    return { account, connectionName: pathName };
  }
}

/**
 * The id of a listing item, when it has one that is a string at all — the de-duplication key, read
 * **before** the item is addressed, because a repeat must be dropped whether or not this Source can
 * place it.
 */
function idOf(meeting: TldvMeeting | null | undefined): string | undefined {
  if (meeting === null || meeting === undefined || typeof meeting !== "object") return undefined;
  const { id } = meeting;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * A listed meeting with the id it will be fetched by, or `undefined` for one nobody could fetch — an
 * `id` that is not 24 lowercase hex, or a `happenedAt` that is not an instant. No tl;dv response has
 * carried either.
 *
 * ⚠ **The census leaves such an item out *and* voids itself**, and the second half is the one that
 * matters. Leaving it out alone would be safe for that item — it never had an address, so it never
 * had a row — and unsafe for everything else: the day tl;dv changes how it spells `happenedAt`, every
 * item is unaddressable, the walk ends on its own terms over nothing, and the census deletes the
 * whole Connection. Throwing instead would fail every pass for ever over one item. Voiding costs the
 * permit only while such an item is listed, and it errs toward keeping files.
 */
function addressOf(meeting: TldvMeeting, id: string): Listed | undefined {
  try {
    return { projection: projectTldvMeeting(meeting), sourceObjectId: tldvSourceObjectId(id) };
  } catch (error) {
    if (error instanceof TldvMeetingUnaddressable) return undefined;
    throw error;
  }
}

/**
 * **The slot: `census` and `fetchObject`**, because the declaration is `{ kind: "census" }` — there is
 * no `enumerate`, and the type refuses one [`source-plugin.ts`, `CensusExtractor`].
 *
 * `endpoints` and `now` are parameters for the reason `slack.ts` gives: an Extractor nailed to
 * `pasta.tldv.io` and `Date.now` cannot be driven by a test, and the age bands are unreachable
 * without a clock one can move.
 */
export function tldvExtractor(endpoints: TldvEndpoints, now: () => number): CensusExtractor<TldvConfig, TldvMeetingRaw> {
  return {
    census: (session: SourceSession, context: ExtractorContext<TldvConfig>) =>
      new TldvRead(session, endpoints, context, now).census(),

    fetchObject: (session: SourceSession, context: ExtractorContext<TldvConfig>, ref: ObjectRef) =>
      new TldvRead(session, endpoints, context, now).one(ref),
  };
}
