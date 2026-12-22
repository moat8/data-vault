import type { SourceSession } from "../../source-session.js";

/**
 * **Fireflies' one GraphQL endpoint, and the wire shapes both halves of this Source read**.
 *
 * ⚠ **The wire types below are the contract between the read (block B) and the file (block A)**:
 * `raw.ts` carries `FirefliesSentence[]` and `FirefliesSummary` to the Normalizer as Fireflies gave
 * them. Every field is optional and nullable on purpose — the body is JSON we did not write — and the
 * projection (`projection.ts`) is the one place a listing field's absence becomes `null`.
 *
 * `FirefliesApi` below is the client: `user`, `transcripts` and `transcript`, one `POST` each.
 */

/** Where the API lives. A parameter, so a test can point the Source at a fake Fireflies. */
export interface FirefliesEndpoints {
  /** The one GraphQL endpoint: `https://api.fireflies.ai/graphql`. */
  readonly graphqlUrl: string;
}

/** The real one. `fireflies.ts` derives `apiHosts` and the budget key from this same value. */
export const FIREFLIES_ENDPOINTS: FirefliesEndpoints = { graphqlUrl: "https://api.fireflies.ai/graphql" };

/** The host the transport's allowlist and the budget lane are keyed on. */
export function firefliesHostOf(endpoints: FirefliesEndpoints): string {
  return new URL(endpoints.graphqlUrl).host;
}

/** `user` without an `id` — the key's owner. */
export interface FirefliesUser {
  readonly user_id?: string | null;
  readonly email?: string | null;
  readonly name?: string | null;
}

/** One `meeting_attendees` entry. */
export interface FirefliesAttendee {
  readonly displayName?: string | null;
  readonly email?: string | null;
}

/**
 * **One item of `transcripts`: the listing fields the census asks for**. `date` is ms
 * since the epoch, UTC; `duration` is minutes; `summary_status` is `processing | processed | failed |
 * skipped`.
 */
export interface FirefliesListedMeeting {
  readonly id?: string | null;
  readonly title?: string | null;
  readonly date?: number | null;
  readonly dateString?: string | null;
  readonly duration?: number | null;
  readonly organizer_email?: string | null;
  readonly participants?: readonly (string | null)[] | null;
  readonly meeting_attendees?: readonly (FirefliesAttendee | null)[] | null;
  readonly transcript_url?: string | null;
  readonly meeting_link?: string | null;
  readonly meeting_info?: { readonly summary_status?: string | null } | null;
  readonly is_live?: boolean | null;
}

/**
 * One sentence of the transcript. ⏳ `start_time`/`end_time` are `String` in the schema with no unit
 * (the Realtime API says seconds as a float): the file prints them as given and never parses them.
 */
export interface FirefliesSentence {
  readonly index?: number | null;
  readonly speaker_name?: string | null;
  readonly text?: string | null;
  readonly raw_text?: string | null;
  readonly start_time?: string | number | null;
  readonly end_time?: string | number | null;
}

/** One `extended_sections` entry — a section the workspace's summary customisation added. */
export interface FirefliesSummarySection {
  readonly title?: string | null;
  readonly content?: string | null;
}

/**
 * **The summary: a bag of strings whose composition the workspace configures**.
 * ⏳ `keywords` and `action_items` are `String` in the schema and a list in some SDKs; both are
 * admitted, and the renderer handles both.
 */
export interface FirefliesSummary {
  readonly overview?: string | null;
  readonly short_summary?: string | null;
  readonly gist?: string | null;
  readonly keywords?: string | readonly (string | null)[] | null;
  readonly action_items?: string | readonly (string | null)[] | null;
  readonly outline?: string | null;
  readonly topics_discussed?: readonly (string | null)[] | null;
  readonly extended_sections?: readonly (FirefliesSummarySection | null)[] | null;
}

/** `transcript(id)`: the listing fields plus the two parts. */
export interface FirefliesMeeting extends FirefliesListedMeeting {
  readonly sentences?: readonly (FirefliesSentence | null)[] | null;
  readonly summary?: FirefliesSummary | null;
}

/** The three operations, as log lines and errors name them. */
export type FirefliesOperation = "user" | "transcripts" | "transcript";

/** The listing fields, asked of `transcripts` and of `transcript(id)` alike. */
const LISTED_FIELDS = `id title date dateString duration organizer_email participants
    meeting_attendees { displayName email }
    transcript_url meeting_link
    meeting_info { summary_status }
    is_live`;

const USER_QUERY = "query User { user { user_id email name } }";

const CENSUS_QUERY = `query Census($toDate: DateTime, $limit: Int, $skip: Int) {
  transcripts(toDate: $toDate, limit: $limit, skip: $skip) {
    ${LISTED_FIELDS}
  }
}`;

const MEETING_QUERY = `query Meeting($id: String!) {
  transcript(id: $id) {
    ${LISTED_FIELDS}
    sentences { index speaker_name text raw_text start_time end_time }
    summary { overview short_summary gist keywords action_items outline topics_discussed
              extended_sections { title content } }
  }
}`;

/** The listing fields of one meeting — the refused file's only source. */
const LISTED_MEETING_QUERY = `query ListedMeeting($id: String!) {
  transcript(id: $id) {
    ${LISTED_FIELDS}
  }
}`;

/**
 * **A `2xx` this Source cannot read** — not JSON, or JSON without `data` and `errors`, or the named
 * field in the wrong shape. `retry`: an edge's HTML page is transient, and a body we cannot
 * read is never evidence that a meeting is gone.
 */
export class FirefliesResponseUnreadable extends Error {
  constructor(operation: FirefliesOperation, why: string) {
    super(`Fireflies answered ${operation} with a 2xx this Source cannot read: ${why}`);
    this.name = "FirefliesResponseUnreadable";
  }
}

/**
 * **A non-empty `errors[]`, from its first entry**. Code, status and `retryAfter` only:
 * the entry's `message` is never kept, so it cannot reach a log line or a `reason`.
 */
export class FirefliesApiError extends Error {
  readonly operation: FirefliesOperation;
  readonly code: string | undefined;
  readonly status: number | undefined;
  /** `extensions.metadata.retryAfter` — ms since the epoch, on `too_many_requests`. */
  readonly retryAfter: number | undefined;

  constructor(operation: FirefliesOperation, entry: unknown) {
    const { code, extensions } = (entry ?? {}) as { code?: unknown; extensions?: FirefliesErrorExtensions | null };
    const named = typeof extensions?.code === "string" ? extensions.code : typeof code === "string" ? code : undefined;
    const status = typeof extensions?.status === "number" ? extensions.status : undefined;
    super(`Fireflies answered ${operation} with the error ${named ?? "(no code)"}, status ${status ?? "(none)"}`);
    this.name = "FirefliesApiError";
    this.operation = operation;
    this.code = named;
    this.status = status;
    const retryAfter = extensions?.metadata?.retryAfter;
    this.retryAfter = typeof retryAfter === "number" ? retryAfter : undefined;
  }
}

interface FirefliesErrorExtensions {
  readonly code?: unknown;
  readonly status?: unknown;
  readonly metadata?: { readonly retryAfter?: unknown } | null;
}

/**
 * **Every call this Source makes, through the session and never with a credential**: one
 * `POST` per operation, the `errors[]` envelope thrown before `data` is read. No retry, no budget, no
 * classification — those are the runtime's and `errors.ts`'s.
 */
export class FirefliesApi {
  readonly #session: SourceSession;
  readonly #endpoints: FirefliesEndpoints;

  constructor(session: SourceSession, endpoints: FirefliesEndpoints) {
    this.#session = session;
    this.#endpoints = endpoints;
  }

  /** `query { user { user_id email name } }` — the key's owner. */
  async user(): Promise<FirefliesUser> {
    const user = await this.#query("user", USER_QUERY, {});
    if (user === null || typeof user !== "object") throw new FirefliesResponseUnreadable("user", "`user` is not an object");
    return user as FirefliesUser;
  }

  /** One page of the listing, light fields only. `toDate` is ISO with milliseconds. */
  async transcripts(page: { readonly toDate: string; readonly limit: number; readonly skip: number }): Promise<
    readonly (FirefliesListedMeeting | null)[]
  > {
    const items = await this.#query("transcripts", CENSUS_QUERY, page);
    if (!Array.isArray(items)) throw new FirefliesResponseUnreadable("transcripts", "`transcripts` is not a list");
    return items as readonly (FirefliesListedMeeting | null)[];
  }

  /** One meeting with its two parts, or `null` when Fireflies answers none. */
  async transcript(id: string): Promise<FirefliesMeeting | null> {
    return this.#meeting(MEETING_QUERY, id);
  }

  /** The same meeting's listing fields alone — asked only after `transcript(id)` refused the key. */
  async listedTranscript(id: string): Promise<FirefliesListedMeeting | null> {
    return this.#meeting(LISTED_MEETING_QUERY, id);
  }

  async #meeting(query: string, id: string): Promise<FirefliesMeeting | null> {
    const meeting = await this.#query("transcript", query, { id });
    // Only an explicit `null` says there is no meeting; a missing field is a body we cannot read.
    if (meeting === null) return null;
    if (typeof meeting !== "object") throw new FirefliesResponseUnreadable("transcript", "`transcript` is not an object");
    return meeting as FirefliesMeeting;
  }

  /** One `POST`; the operation's field of `data`, or the first `errors[]` entry thrown. */
  async #query(operation: FirefliesOperation, query: string, variables: object): Promise<unknown> {
    const response = await this.#session.http().send({
      method: "POST",
      url: this.#endpoints.graphqlUrl,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    let body: unknown;
    try {
      body = response.json();
    } catch {
      throw new FirefliesResponseUnreadable(operation, "the body is not JSON");
    }
    if (body === null || typeof body !== "object") throw new FirefliesResponseUnreadable(operation, "the body is not a JSON object");
    const { data, errors } = body as { data?: unknown; errors?: unknown };
    // ⚠ A `200` that is a failure: `errors` wins, and `data` is never handed on.
    if (Array.isArray(errors) && errors.length > 0) throw new FirefliesApiError(operation, errors[0]);
    if (data === null || typeof data !== "object") throw new FirefliesResponseUnreadable(operation, "no `data` and no `errors`");
    return (data as Record<string, unknown>)[operation];
  }
}
