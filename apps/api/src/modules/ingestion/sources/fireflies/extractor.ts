import { Logger } from "@nestjs/common";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { FIREFLIES_SOURCE_TYPE, type FirefliesConfig } from "./config.js";
import { FirefliesConnectionUnidentified, FirefliesMeetingGone } from "./errors.js";
import {
  FirefliesApi,
  FirefliesApiError,
  type FirefliesEndpoints,
  type FirefliesListedMeeting,
  type FirefliesMeeting,
  type FirefliesSentence,
  type FirefliesSummary,
} from "./fireflies-api.js";
import {
  FirefliesMeetingUnaddressable,
  firefliesMeetingTitle,
  firefliesSourceObjectId,
  parseFirefliesSourceObjectId,
} from "./paths.js";
import { type FirefliesMeetingProjection, projectFirefliesMeeting } from "./projection.js";
import { FIREFLIES_MEETING_KIND, type FirefliesMeetingRaw, type FirefliesPart } from "./raw.js";
import { firefliesAgeBand, firefliesVersion } from "./version.js";

/**
 * **The Extractor: the census walk and the one-meeting fetch**.
 * `sources/tldv/extractor.ts` and `sources/fathom/extractor.ts` are the shape: it never retries,
 * never renews and never decides a Connection is broken. One clock sample per pass, one per fetch.
 */

const logger = new Logger("FirefliesExtractor");

/** The walk's page size, and the short page that ends it. */
const LISTING_LIMIT = 50;

/** Fireflies' own "never will" — the summary lands marked *did not provide*. */
const SUMMARY_NOT_PROVIDED: ReadonlySet<string> = new Set(["failed", "skipped"]);

/** A per-meeting refusal: the file lands with both parts refused rather than being skipped. */
const REFUSING_CODES: ReadonlySet<string> = new Set(["forbidden", "paid_required"]);

const NOT_READY = { state: "notReady" } as const;
const REFUSED = { state: "refused" } as const;

interface Listed {
  readonly id: string;
  readonly projection: FirefliesMeetingProjection;
}

class FirefliesRead {
  readonly #session: SourceSession;
  readonly #api: FirefliesApi;
  readonly #context: ExtractorContext<FirefliesConfig>;
  readonly #now: () => number;

  constructor(
    session: SourceSession,
    endpoints: FirefliesEndpoints,
    context: ExtractorContext<FirefliesConfig>,
    now: () => number,
  ) {
    this.#session = session;
    this.#api = new FirefliesApi(session, endpoints);
    this.#context = context;
    this.#now = now;
  }

  /**
   * **The census: the whole of `transcripts`, every pass**. `toDate` = the pass's start
   * pins the offset walk against mid-walk arrivals; `skip` by 50 until a short page. Guards void it
   * with `markIncomplete`: a repeated id (de-duplicated), an item without an id or a date, an empty
   * walk. A listing failure is thrown, and a census that threw is absent. Yielded newest first.
   */
  async census(): Promise<AsyncIterable<CensusEntry>> {
    this.#requireIdentity();
    const passMs = this.#now();
    const toDate = new Date(passMs).toISOString();
    const seen = new Set<string>();
    const listed: Listed[] = [];

    for (let skip = 0; ; skip += LISTING_LIMIT) {
      const page = await this.#call("walking the Fireflies listing", () =>
        this.#api.transcripts({ toDate, limit: LISTING_LIMIT, skip }),
      ).catch((error: unknown) => {
        // A `skip` past a ceiling Fireflies imposes ends the walk and voids it.
        if (skip > 0 && error instanceof FirefliesApiError && error.code === "invalid_arguments") return undefined;
        throw error;
      });
      if (page === undefined) {
        this.#session.markIncomplete(
          `the Fireflies listing refused skip=${skip} as invalid_arguments — a ceiling on the offset, so this walk ` +
            "cannot prove what is absent",
        );
        break;
      }
      let fresh = 0;
      for (const item of page) {
        const id = item?.id;
        if (typeof id === "string" && seen.has(id)) {
          this.#session.markIncomplete(
            "the Fireflies listing named one meeting twice in one walk — the order moved under the offset, so this " +
              "walk cannot prove what is absent",
          );
          continue;
        }
        if (typeof id === "string") seen.add(id);
        fresh += 1;
        const addressed = addressOf(item);
        if (addressed !== undefined) {
          listed.push(addressed);
          continue;
        }
        logger.warn(`connection ${this.#context.connectionId}: a Fireflies listing item has no usable address; it is left out`);
        this.#session.markIncomplete(
          "the Fireflies listing carried a meeting with no usable id or date — it cannot be addressed, so this walk " +
            "cannot prove what is absent",
        );
      }
      // A full page of nothing new would be the same page for ever: stop, already voided above.
      if (page.length < LISTING_LIMIT || fresh === 0) break;
    }

    if (seen.size === 0) {
      this.#session.markIncomplete(
        "the Fireflies listing named no meeting at all — an empty account and an empty answer look the same from " +
          "here, and an empty answer must not delete anything",
      );
    }

    const entries: CensusEntry[] = listed.sort(newestFirst).map(({ id, projection }) => ({
      sourceObjectId: id,
      kind: FIREFLIES_MEETING_KIND,
      version: firefliesVersion(id, projection, passMs),
    }));
    return (async function* (): AsyncGenerator<CensusEntry, void> {
      yield* entries;
    })();
  }

  /**
   * **One meeting, by its address**  — one `transcript(id)`, the parts by §5.3's table, the
   * band from this fetch's own clock. Everything thrown inside is wrapped in `ObjectReadFailure`; the
   * missing identity and a cancelled read are not about one meeting and leave unwrapped.
   */
  async one(ref: ObjectRef): Promise<Entity<FirefliesMeetingRaw>> {
    const { account, connectionName } = this.#requireIdentity();
    let subject = `the Fireflies meeting ${ref.sourceObjectId}`;

    try {
      const id = parseFirefliesSourceObjectId(ref.sourceObjectId);
      if (id === undefined) throw new FirefliesMeetingGone(ref.sourceObjectId, "its object id is not a usable transcript id");
      const fetchedAtMs = this.#now();

      const fetched = await this.#fetch(id);
      const listing = projectFirefliesMeeting(fetched.meeting);
      subject = `the Fireflies meeting ${id} (${firefliesMeetingTitle(listing)})`;

      const raw: FirefliesMeetingRaw = {
        id,
        account,
        connectionName,
        listing,
        transcript: fetched.refused ? REFUSED : transcriptOf(fetched.meeting),
        summary: fetched.refused ? REFUSED : summaryOf(fetched.meeting, listing),
        band: firefliesAgeBand(listing, fetchedAtMs),
      };
      return {
        stableId: providerObjectId(id),
        sourceType: FIREFLIES_SOURCE_TYPE,
        title: firefliesMeetingTitle(listing),
        kind: FIREFLIES_MEETING_KIND,
        contentAt: new Date(listing.date),
        breadcrumbs: [],
        sourceUrl: listing.transcript_url ?? undefined,
        body: undefined,
        raw,
      };
    } catch (error) {
      if (error instanceof SourceReadAborted) throw error;
      throw new ObjectReadFailure(error, subject);
    }
  }

  /**
   * `transcript(id)`, or — when it refuses the key for this one meeting — the listing fields alone, so
   * the file lands with both parts refused. Refused again → `itemGone`, access lost, as
   * tl;dv's `TldvMeetingRefused`; any other failure of that second call is what is thrown — the
   * re-read's own error, never the first's, as tl;dv's re-check.
   */
  async #fetch(id: string): Promise<{ readonly meeting: FirefliesMeeting; readonly refused: boolean }> {
    let meeting: FirefliesMeeting | null;
    try {
      meeting = await this.#call("reading a Fireflies meeting", () => this.#api.transcript(id));
    } catch (error) {
      if (!isRefusal(error)) throw error;
      const listed = await this.#call("re-reading a refused Fireflies meeting", () => this.#api.listedTranscript(id)).catch(
        (second: unknown) => {
          if (isRefusal(second)) throw new FirefliesMeetingGone(id, "Fireflies refuses this key even the meeting's listing fields");
          throw second;
        },
      );
      if (listed === null) throw new FirefliesMeetingGone(id, "Fireflies answered no transcript for it");
      logger.log(
        `connection ${this.#context.connectionId}: Fireflies refused transcript for meeting ${id} ` +
          `(${error.code}, status ${error.status ?? "none"}); the file lands marked as not shared`,
      );
      return { meeting: listed, refused: true };
    }
    if (meeting === null) throw new FirefliesMeetingGone(id, "Fireflies answered no transcript for it");
    return { meeting, refused: false };
  }

  /** One provider call inside a read that may be cancelled (`sources/tldv/extractor.ts`). */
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

  /** Both halves of the account folder, or a read that fails `fatal` before any call. */
  #requireIdentity(): { readonly account: string; readonly connectionName: string } {
    const account = this.#context.providerAccountId;
    if (account === undefined || account === "") {
      throw new FirefliesConnectionUnidentified(this.#context.connectionId, "provider account id");
    }
    const pathName = this.#context.pathName;
    if (pathName === null || pathName === "") {
      throw new FirefliesConnectionUnidentified(this.#context.connectionId, "path name");
    }
    return { account, connectionName: pathName };
  }
}

/** `forbidden` or `paid_required` — one meeting refusing the key. */
function isRefusal(error: unknown): error is FirefliesApiError & { readonly code: string } {
  return error instanceof FirefliesApiError && error.code !== undefined && REFUSING_CODES.has(error.code);
}

/** A listed item with its id, or `undefined` for one nobody could fetch or place — the census voids itself. */
function addressOf(item: FirefliesListedMeeting | null): Listed | undefined {
  if (item === null || typeof item !== "object") return undefined;
  try {
    return { id: firefliesSourceObjectId(item.id), projection: projectFirefliesMeeting(item) };
  } catch (error) {
    if (error instanceof FirefliesMeetingUnaddressable) return undefined;
    throw error;
  }
}

/** Newest `date` first, ties by id descending. */
function newestFirst(left: Listed, right: Listed): number {
  const byDate = right.projection.date - left.projection.date;
  return byDate !== 0 ? byDate : right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
}

/** `sentences` non-empty → present, in `index` order, nulls dropped; anything else → not ready. */
function transcriptOf(meeting: FirefliesMeeting): FirefliesPart<readonly FirefliesSentence[]> {
  const sentences = Array.isArray(meeting.sentences)
    ? meeting.sentences.filter((sentence): sentence is FirefliesSentence => sentence !== null && typeof sentence === "object")
    : [];
  if (sentences.length === 0) return NOT_READY;
  return { state: "present", content: [...sentences].sort((left, right) => (left.index ?? 0) - (right.index ?? 0)) };
}

/**
 * Any rendered field non-empty → present; else `failed`/`skipped` → not provided; else not ready — the
 * band words it *did not provide* from `m`.
 */
function summaryOf(meeting: FirefliesMeeting, listing: FirefliesMeetingProjection): FirefliesPart<FirefliesSummary> {
  const { summary } = meeting;
  if (summary !== null && summary !== undefined && typeof summary === "object" && rendersText(summary)) {
    return { state: "present", content: summary };
  }
  return listing.summary_status !== null && SUMMARY_NOT_PROVIDED.has(listing.summary_status) ? { state: "notProvided" } : NOT_READY;
}

/** The summary fields the file renders  — an `extended_sections` entry by its `content`, never its title alone. */
const RENDERED_SUMMARY_FIELDS = ["overview", "short_summary", "gist", "keywords", "action_items", "outline", "topics_discussed"] as const;

function rendersText(summary: FirefliesSummary): boolean {
  const sections = Array.isArray(summary.extended_sections) ? summary.extended_sections : [];
  return RENDERED_SUMMARY_FIELDS.some((field) => hasText(summary[field])) || sections.some((section) => hasText(section?.content));
}

/** A string with a non-blank character, or a list holding one. */
function hasText(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  return Array.isArray(value) && value.some(hasText);
}

/**
 * **The slot: `census` and `fetchObject`** [`source-plugin.ts`, `CensusExtractor`]. `endpoints` and
 * `now` are parameters so a test can point it at a fake Fireflies and move the clock through the bands.
 */
export function firefliesExtractor(
  endpoints: FirefliesEndpoints,
  now: () => number,
): CensusExtractor<FirefliesConfig, FirefliesMeetingRaw> {
  return {
    census: (session: SourceSession, context: ExtractorContext<FirefliesConfig>) =>
      new FirefliesRead(session, endpoints, context, now).census(),

    fetchObject: (session: SourceSession, context: ExtractorContext<FirefliesConfig>, ref: ObjectRef) =>
      new FirefliesRead(session, endpoints, context, now).one(ref),
  };
}
