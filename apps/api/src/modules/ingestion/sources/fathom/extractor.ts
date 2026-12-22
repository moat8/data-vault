import { Logger } from "@nestjs/common";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { HttpResponseError } from "../../transport.js";
import { FATHOM_SOURCE_TYPE, type FathomConfig } from "./config.js";
import { FathomMeetingGone } from "./errors.js";
import {
  FathomApi,
  type FathomEndpoints,
  type FathomMeeting,
  FathomResponseUnreadable,
  type FathomTranscriptSegment,
} from "./fathom-api.js";
import {
  type FathomObjectAddress,
  FathomMeetingUnaddressable,
  fathomMeetingTitle,
  fathomSourceObjectId,
  parseFathomSourceObjectId,
} from "./paths.js";
import { type FathomMeetingProjection, projectFathomMeeting } from "./projection.js";
import { FATHOM_MEETING_KIND, type FathomMeetingRaw, type FathomPart } from "./raw.js";
import { fathomAgeBand, fathomVersion } from "./version.js";

/**
 * **The Extractor** — the census walk and the one-meeting fetch, and nothing else: it never retries,
 * never renews a credential and never decides a Connection is broken. `sources/gmail/extractor.ts` is the shape.
 *
 * | | the census | `fetchObject` |
 * |---|---|---|
 * | calls | `/meetings`, every page, light | one window lookup (light), the transcript, the summary (heavy), and one more lookup per part that answered `401` |
 * | how it says *I did not see everything* | `markIncomplete` — or it throws, and there is no census | it throws, and the runtime skips one meeting |
 * | how it says *nothing changed* | it never does: every pass walks in full | not its question |
 *
 * **One clock sample per pass and one per fetch.** The census's gives both `created_before` and every
 * entry's age term; a fetch's gives the band the file words a missing part by. The Normalizer reads
 * neither.
 */

const logger = new Logger("FathomExtractor");

/**
 * **The window lookup's half-width**. Fathom filters on a hidden sub-second `created_at`
 * that lies in `[listed, listed + 1 s)` and lists it truncated *(live)*; `[listed − 1 s, listed + 1 s)`
 * finds it whatever the filter's boundary inclusivity.
 */
const WINDOW_HALF_WIDTH_MS = 1_000;

/**
 * A window is two seconds wide, so a second page of it is not something anybody will see. Followed
 * anyway, under the walk's own guards, and bounded, because an address a page boundary hid would be
 * called gone.
 */
const MAX_WINDOW_PAGES = 5;

const NOT_READY = { state: "notReady" } as const;
const REFUSED = { state: "refused" } as const;

/** One listed meeting the census can address, with the id it will be fetched by. */
interface Listed {
  readonly meeting: FathomMeeting;
  readonly projection: FathomMeetingProjection;
  readonly sourceObjectId: string;
}

class FathomRead {
  readonly #session: SourceSession;
  readonly #api: FathomApi;
  readonly #context: ExtractorContext<FathomConfig>;
  readonly #now: () => number;

  constructor(session: SourceSession, endpoints: FathomEndpoints, context: ExtractorContext<FathomConfig>, now: () => number) {
    this.#session = session;
    this.#api = new FathomApi(session, endpoints);
    this.#context = context;
    this.#now = now;
  }

  /**
   * **The census: the whole of `/meetings`, every pass**.
   *
   * - **It never declines.** Fathom has no quiescence probe, and a partial walk could see neither a
   *   deletion nor a late transcript. `minReadInterval` is the gate instead (`fathom.ts`).
   * - **`created_before = <pass start>`** pins the walk: a meeting created mid-walk cannot shift an
   *   offset page, and the next pass names it. **`include_action_items=true`** because the file renders
   *   them and the digest must see them.
   * - **Paging ends on a `next_cursor` that is `null`, absent or `""`** — the last page sends `""`, and
   *   sending that back returns page one *(live)*.
   * - ⚠ **Three guards void the census with `markIncomplete`**: a `next_cursor` equal to the one just
   *   sent, a `recording_id` seen twice (the order moved under the offset cursor, or Fathom served page
   *   one again for a cursor it did not like), and an **empty walk** — the Extractor cannot see what
   *   the Connection holds, so it cannot tell an empty account from an empty answer, and an empty
   *   answer must never earn a deletion permit. The first two stop the walk: continuing could loop.
   *   A fourth, which no live answer has needed: an item with no usable address (`addressOf`).
   * - **Buffered, then yielded newest first**, ties by `recording_id` descending, so the slow tail of
   *   a first fill is old meetings.
   *
   * A listing `401`, `403` or `429` is thrown, and a census that threw is absent — read-wide by
   * construction, since a census makes no per-object call.
   */
  async census(): Promise<AsyncIterable<CensusEntry>> {
    // Before any call: every meeting named here lands under `fathom/<user_id>/`, so a census without
    // the account would spend a walk producing addresses nothing can land.
    this.#requireAccount();

    const passMs = this.#now();
    const createdBefore = new Date(passMs).toISOString();
    const seen = new Set<unknown>();
    const listed: Listed[] = [];
    let cursor: string | undefined;

    for (;;) {
      const page = await this.#call("walking the Fathom listing", () => this.#api.listMeetings({ createdBefore, cursor }));

      let repeated = false;
      for (const meeting of page.items) {
        const recordingId: unknown = (meeting as Partial<FathomMeeting> | null)?.recording_id;
        if (seen.has(recordingId)) {
          repeated = true;
          continue;
        }
        seen.add(recordingId);
        const addressed = addressOf(meeting);
        if (addressed !== undefined) {
          listed.push(addressed);
          continue;
        }
        // ⚠ Left out, and the census voided — see `addressOf`. The walk goes on: what it can address
        // is still fetched, and only the deletion permit is given up.
        logger.warn(`connection ${this.#context.connectionId}: a Fathom listing item has no usable address; it is left out`);
        this.#session.markIncomplete(
          "the Fathom listing carried a meeting with no usable recording_id or created_at — it cannot be addressed, " +
            "so this walk cannot prove what is absent",
        );
      }
      if (repeated) {
        this.#session.markIncomplete(
          "the Fathom listing named one recording twice in one walk — the order moved under the cursor, or a cursor " +
            "was answered with page one again — so this walk cannot prove what is absent",
        );
        break;
      }

      const next = page.next_cursor;
      if (isLastPage(next)) break;
      if (next === cursor) {
        this.#session.markIncomplete(
          "the Fathom listing answered a page with the cursor it was asked for — the walk would loop, so it stopped " +
            "and cannot prove what is absent",
        );
        break;
      }
      cursor = next;
    }

    if (seen.size === 0) {
      this.#session.markIncomplete(
        "the Fathom listing named no meeting at all — an empty account and an empty answer look the same from here, " +
          "and an empty answer must not delete anything",
      );
    }

    const entries: CensusEntry[] = listed
      .sort(newestFirst)
      .map(({ meeting, projection, sourceObjectId }) => ({
        sourceObjectId,
        kind: FATHOM_MEETING_KIND,
        version: fathomVersion(meeting.recording_id, projection, passMs),
      }));
    return (async function* (): AsyncGenerator<CensusEntry, void> {
      yield* entries;
    })();
  }

  /**
   * **One meeting, by its address**  — for every census entry whose version moved, and for
   * a Device's addressed Prepare.
   *
   * 1. **The window lookup** (light): `/meetings` around the id's instant, picked by `recording_id`.
   *    Fathom has no get-one-meeting endpoint, which is why the id carries an instant at all. Not
   *    found → `itemGone`: it vanished between the census and the fetch.
   * 2. **The transcript**, then 3. **the summary** (heavy). Each answer is a part's state — see
   *    {@link FathomRead.#part} — and a missing part still lands the file.
   * 4. The Entity: the projection, both parts, the account from the read context, and the band from
   *    this fetch's own clock.
   *
   * ⚠ Everything thrown from inside is wrapped in `ObjectReadFailure` — *this was about the meeting I
   * was fetching* — so a `retry` costs this meeting only. The missing account is raised outside the
   * wrapper on purpose: it is not a fact about one meeting, and wrapping it would turn a broken
   * Connection into one skip per meeting and a read that reports success.
   */
  async one(ref: ObjectRef): Promise<Entity<FathomMeetingRaw>> {
    const account = this.#requireAccount();
    let subject = `the Fathom meeting ${ref.sourceObjectId}`;

    try {
      const address = parseFathomSourceObjectId(ref.sourceObjectId);
      if (address === undefined) throw new FathomMeetingGone(ref.sourceObjectId, "its object id does not parse");
      const fetchedAtMs = this.#now();

      const meeting = await this.#lookUp(address, ref.sourceObjectId);
      if (meeting === undefined) throw new FathomMeetingGone(ref.sourceObjectId, "the listing no longer names it");
      const listing = projectFathomMeeting(meeting);
      subject = `the Fathom meeting ${ref.sourceObjectId} (${fathomMeetingTitle(listing)})`;

      const transcript = await this.#transcriptOf(address, ref.sourceObjectId);
      const summary = await this.#summaryOf(address, ref.sourceObjectId);

      const raw: FathomMeetingRaw = {
        recordingId: address.recordingId,
        account,
        listing,
        transcript,
        summary,
        band: fathomAgeBand(listing.created_at, fetchedAtMs),
      };
      return {
        stableId: providerObjectId(ref.sourceObjectId),
        sourceType: FATHOM_SOURCE_TYPE,
        title: fathomMeetingTitle(listing),
        kind: FATHOM_MEETING_KIND,
        contentAt: new Date(listing.created_at),
        breadcrumbs: [],
        sourceUrl: listing.url ?? undefined,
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
   * The window lookup: `[listed − 1 s, listed + 1 s)`, `include_action_items=true`, the item whose
   * `recording_id` matches — or `undefined`. A match listed under a *different* id is `undefined` too:
   * `created_at` is immutable, so a recording listed at another second is not the meeting this
   * address names, and the census will name it afresh.
   */
  async #lookUp(address: FathomObjectAddress, sourceObjectId: string): Promise<FathomMeeting | undefined> {
    const listedMs = address.createdAt.getTime();
    const window = {
      createdAfter: new Date(listedMs - WINDOW_HALF_WIDTH_MS).toISOString(),
      createdBefore: new Date(listedMs + WINDOW_HALF_WIDTH_MS).toISOString(),
    };

    let cursor: string | undefined;
    for (let pages = 0; pages < MAX_WINDOW_PAGES; pages += 1) {
      const page = await this.#call("looking a Fathom meeting up", () => this.#api.listMeetings({ ...window, cursor }));
      const match = page.items.find((meeting) => meeting?.recording_id === address.recordingId);
      if (match !== undefined) return addressOf(match)?.sourceObjectId === sourceObjectId ? match : undefined;
      const next = page.next_cursor;
      if (isLastPage(next) || next === cursor) return undefined;
      cursor = next;
    }
    return undefined;
  }

  async #transcriptOf(address: FathomObjectAddress, sourceObjectId: string): Promise<FathomPart<readonly FathomTranscriptSegment[]>> {
    const answer = await this.#part(address, sourceObjectId, "transcript", () =>
      this.#call("reading a transcript", () => this.#api.transcript(address.recordingId)),
    );
    if ("state" in answer) return answer;
    const segments = answer.body.transcript;
    // `[]` is Fathom's own not-ready *(live)*; an absent or `null` list says no more than that.
    if (segments === null || segments === undefined) return NOT_READY;
    if (!Array.isArray(segments)) throw new FathomResponseUnreadable("a transcript", "`transcript` is not a list");
    return segments.length === 0 ? NOT_READY : { state: "present", content: segments };
  }

  async #summaryOf(address: FathomObjectAddress, sourceObjectId: string): Promise<FathomPart<string>> {
    const answer = await this.#part(address, sourceObjectId, "summary", () =>
      this.#call("reading a summary", () => this.#api.summary(address.recordingId)),
    );
    if ("state" in answer) return answer;
    const summary = answer.body.summary;
    // `{summary: null}` is Fathom's own not-ready *(live)*.
    if (summary === null || summary === undefined) return NOT_READY;
    if (typeof summary !== "object") throw new FathomResponseUnreadable("a summary", "`summary` is not an object");
    const markdown = summary.markdown_formatted;
    if (markdown !== null && markdown !== undefined && typeof markdown !== "string") {
      throw new FathomResponseUnreadable("a summary", "`markdown_formatted` is not a string");
    }
    return markdown === null || markdown === undefined || markdown.trim() === "" ? NOT_READY : { state: "present", content: markdown };
  }

  /**
   * **What one heavy call's refusal makes of its part**  — the body when it answered, or
   * the part's state when its status says so.
   *
   * | The heavy call answers | The part is |
   * |---|---|
   * | 200 | read by the caller: content → present, `{summary: null}` / `{transcript: []}` → not ready |
   * | 404 | **not ready** — never `itemGone`: the window lookup just listed the meeting |
   * | 403 (never seen live) | **refused** |
   * | 401 | **re-checked** — see {@link FathomRead.#recheck} |
   * | anything else | thrown, classified by `errors.ts` |
   *
   * A not-ready or refused part still lands the file. Skipping it instead was refused: a new meeting
   * would have no file, and would be fetched again on every pass for ever.
   */
  async #part<T>(
    address: FathomObjectAddress,
    sourceObjectId: string,
    part: "transcript" | "summary",
    call: () => Promise<T>,
  ): Promise<{ readonly body: T } | FathomPart<never>> {
    try {
      return { body: await call() };
    } catch (error) {
      if (error instanceof HttpResponseError) {
        const { status } = error.response;
        if (status === 404) return NOT_READY;
        if (status === 403) return REFUSED;
        if (status === 401) return this.#recheck(address, sourceObjectId, part);
      }
      throw error;
    }
  }

  /**
   * ⚠⚠ **A heavy `401`, re-checked on the same token**. Fathom answers `401`
   * `text/html`, empty — the same bytes as a dead token — for a recording this token may not read
   * *(live)*. Thrown as `credentialStale`, it would spend a refresh, kill every other process's access
   * token with it, and — refused again on the fresh token — send the Connection to `needs_reconnect`
   * over one meeting. So the window lookup is repeated first, and its answer says which `401` it was:
   *
   * | The re-check answers | Meaning | Outcome |
   * |---|---|---|
   * | 200, meeting listed | the token reads; this recording refuses it | the part is **refused** |
   * | 200, meeting gone | un-shared or deleted since the first lookup | `itemGone` |
   * | 401 | the token is dead (usually another process renewed) | the re-check's own error, thrown: `credentialStale` |
   * | anything else | — | thrown, classified by `errors.ts` |
   *
   * - **Each refused part gets its own re-check**: the token can die between the two heavy calls, and
   *   a transcript's re-check says nothing about the summary's `401`.
   * - **It never touches the token endpoint.** Renewing is the runtime's, on the thrown
   *   `credentialStale`, and its re-read makes a race converge: a per-recording `401` with the token
   *   killed in between → the re-check is `401` → renewal → the retry's re-check is `200` → refused.
   * - Residual, accepted: a part Fathom has not produced yet that answers `401` (unverified) carries the
   *   *does not share* mark until the next band re-fetches it.
   */
  async #recheck(address: FathomObjectAddress, sourceObjectId: string, part: "transcript" | "summary"): Promise<FathomPart<never>> {
    const meeting = await this.#lookUp(address, sourceObjectId);
    if (meeting === undefined) {
      throw new FathomMeetingGone(sourceObjectId, `its ${part} answered 401 and the listing no longer names it`);
    }
    logger.log(
      `connection ${this.#context.connectionId}: the ${part} of Fathom recording ${address.recordingId} refuses a token ` +
        "that still reads the listing; it lands marked as not shared",
    );
    return REFUSED;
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

  /** The account every path is rooted at, or a read that fails — `fatal`, never one skip per meeting. */
  #requireAccount(): string {
    const account = this.#context.providerAccountId;
    if (account === undefined || account === "") throw new FathomAccountUnknown(this.#context.connectionId);
    return account;
  }
}

/**
 * A listed meeting with the id it will be fetched by, or `undefined` for one nobody could fetch — a
 * `recording_id` that is not a positive integer, or a `created_at` that is not an instant. No Fathom
 * response has carried one.
 *
 * ⚠ **The census leaves such an item out *and* voids itself**, and the second half is the one that
 * matters. Leaving it out alone would be safe for that item — it never had an address, so it never
 * had a row — and unsafe for everything else: the day Fathom changes how it spells `created_at`,
 * every item is unaddressable, the walk ends on its own terms over nothing, and the census deletes
 * the whole Connection. Throwing instead would fail every pass for ever over one item. Voiding costs
 * the permit only while such an item is listed, and it errs toward keeping files.
 */
function addressOf(meeting: FathomMeeting | null | undefined): Listed | undefined {
  if (meeting === null || meeting === undefined || typeof meeting !== "object") return undefined;
  try {
    const projection = projectFathomMeeting(meeting);
    return { meeting, projection, sourceObjectId: fathomSourceObjectId(meeting.recording_id, meeting.created_at) };
  } catch (error) {
    if (error instanceof FathomMeetingUnaddressable) return undefined;
    throw error;
  }
}

/**
 * **The last page's `next_cursor` is `""`** — not `null`, not absent — and sending it back returns page
 * one *(live)*. All three end the walk.
 */
function isLastPage(next: string | null | undefined): next is "" | null | undefined {
  return next === null || next === undefined || next === "";
}

/** Newest `created_at` first, ties by `recording_id` descending. */
function newestFirst(left: Listed, right: Listed): number {
  const byCreated = Date.parse(right.meeting.created_at) - Date.parse(left.meeting.created_at);
  return byCreated !== 0 ? byCreated : right.meeting.recording_id - left.meeting.recording_id;
}

/**
 * Thrown when a read needs the Connection's Fathom `user_id` and the column is null. **Read-wide on
 * purpose**: raised outside `ObjectReadFailure`, so the classifier answers `fatal` and the read stops
 * rather than invent a path segment.
 */
export class FathomAccountUnknown extends Error {
  constructor(connectionId: string) {
    super(
      `connection ${connectionId} has no provider account id, so this read cannot say whose meetings it is reading — ` +
        "a Fathom path is rooted at fathom/<user_id>/ and a read may not invent one",
    );
    this.name = "FathomAccountUnknown";
  }
}

/**
 * **The slot: `census` and `fetchObject`**, because the declaration is `{ kind: "census" }` — there is
 * no `enumerate`, and the type refuses one [`source-plugin.ts`, `CensusExtractor`].
 *
 * `endpoints` and `now` are parameters for the reason `slack.ts` gives: an Extractor nailed to
 * `api.fathom.ai` and `Date.now` cannot be driven by a test, and the age bands are unreachable
 * without a clock one can move.
 */
export function fathomExtractor(endpoints: FathomEndpoints, now: () => number): CensusExtractor<FathomConfig, FathomMeetingRaw> {
  return {
    census: (session: SourceSession, context: ExtractorContext<FathomConfig>) =>
      new FathomRead(session, endpoints, context, now).census(),

    fetchObject: (session: SourceSession, context: ExtractorContext<FathomConfig>, ref: ObjectRef) =>
      new FathomRead(session, endpoints, context, now).one(ref),
  };
}
