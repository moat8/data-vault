import { type Server, type ServerResponse, createServer } from "node:http";
import type { Socket } from "node:net";
import type { TldvPartName } from "../../src/modules/ingestion/sources/tldv/raw.js";
import type {
  TldvEndpoints,
  TldvMeeting,
  TldvNotes,
  TldvTranscriptSegment,
} from "../../src/modules/ingestion/sources/tldv/tldv-api.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **A tl;dv account, in memory, that lies the way tl;dv does** — what the tl;dv plugin's read path is
 * exercised through with synthetic fixtures.
 *
 * ⚠ **The prototype had no fake tl;dv to port** — stubs only — so this one is written from the probe,
 * shaped like `fake-fathom.ts`.
 *
 * ⚠⚠ **Read this before trusting a green run. This is not tl;dv.** What it *is* proof of, because the
 * plugin under test does the real work against it:
 *
 * - **Two stores that disagree, which is tl;dv's oddest property.** The **listing** is a search index:
 *   it sorts, filters and pages on its own hidden millisecond time and prints that time as a
 *   JavaScript **`Date.toString()`** in UTC, truncated to the second — on 1 033 of 1 033 live items,
 *   not the ISO the documentation promises. **`GET /meetings/{id}`** is the primary store: ISO 8601
 *   with milliseconds, plus `template`, `phoneNumber` and `metadata`. A test can make the two
 *   disagree by seconds and differ in an invitee name ({@link FakeTldvMeetingInput.listedAs}), which
 *   live they did on 3 and 1 of 12 meetings respectively.
 * - **Paging is tl;dv's**: `page` one-based and `limit` 1–100 are the only parameters that work;
 *   `pageSize`, `offset` and `cursor` are **silently ignored** (the prototype sent all four). `total`
 *   and `pages` are honest, and a page past the last answers `200` with `results: []`.
 * - ⚠⚠ **`page × limit > 10 000` answers a `500` with a ~2.5 MB JSON body carrying a fake owner
 *   email.** That is Elasticsearch's result window, and the real body leaks the key owner's email,
 *   their internal user id and the team's email domain. A kinder fake would let a walk that asks for
 *   that page pass, and would let a classifier that logs a body pass too.
 * - **`from`/`to` filter the listing's hidden time, both ends inclusive, at millisecond precision**,
 *   while the listing shows that time truncated to the second — so a `to` at the bare second misses
 *   the boundary meeting and a `to` at `+999 ms` catches it twice.
 * - **`204` with an empty body for no transcript** (not a `404`, not an empty `data`), and
 *   `200 {"structuredNotes":[],"markdownContent":null,"topics":[]}` for no notes. A meeting may also
 *   have `markdownContent: null` **with** structured notes, which one live meeting did.
 * - **`403 ForbiddenError` on a Free organizer's parts while `GET /meetings/{id}` is `200`**, in
 *   tl;dv's two envelope lengths — the transcript's short `{name, message}` and the notes' long one
 *   with `options`, `instanceId`, `layer` and `httpCode`.
 * - **`401 application/json AuthorizationRequiredError` for a dead or absent key on every path but
 *   `/health`**, which answers `200 {"status":"ok"}` to any key or none — the answer that made the
 *   prototype's key check prove nothing. A test can kill a key between any two calls
 *   ({@link FakeTldv.before}) or force any one answer ({@link FakeTldv.answerOnce}).
 * - **Every call is recorded with its key, its query and its status, in order**, so the budget, the
 *   call order and *"this parameter was never sent"* are all assertable.
 *
 * **What it cannot prove** — the header this file exists to carry:
 *
 * - **A `total` above 10 000.** The switch to a `to` window is exercised here; the wall's real
 *   behaviour on a big team is not. The largest account anybody has reached holds 1 106.
 * - **What an unfinished meeting answers.** Never caught live or on stage — stage says a meeting is
 *   listed only once tl;dv has finished it. The `204` here stands in for *not yet* and for *never*
 *   alike, which is exactly the ambiguity the age bands exist to bound.
 * - **Whether a deleted meeting's `GET /meetings/{id}` is `404` or `403`.** `404` is assumed.
 * - **The shape of a `429`.** Nothing has ever provoked one from tl;dv, and no answer of any status
 *   has ever carried a rate-limit header. Both shapes here are guesses a test asks for explicitly.
 * - **A key whose plan lapsed** (presumably `403` on the listing). and **a per-object `401` under a
 *   live key** (never seen anywhere. and a second key for one account.
 */

/** The key the fake accepts unless a test says otherwise. Any other key is a dead key. */
export const FAKE_TLDV_API_KEY = "tldv-test-key";

/** The email the result-window `500` leaks — the one a log must never carry. */
export const FAKE_TLDV_LEAKED_EMAIL = "key.owner@acme.example";

/** tl;dv's own result window: `page × limit` above this is the `500` [live]. */
const RESULT_WINDOW = 10_000;

const API_PREFIX = "/v1alpha1";
const MEETINGS_PATH = `${API_PREFIX}/meetings`;
const HEALTH_PATH = `${API_PREFIX}/health`;
const MEETING_PART = new RegExp(`^${API_PREFIX}/meetings/([^/]+)/(transcript|notes)$`);
const ONE_MEETING = new RegExp(`^${API_PREFIX}/meetings/([^/]+)$`);

/** `{structuredNotes: [], markdownContent: null, topics: []}` — tl;dv's *no notes* [live, n=3]. */
export const FAKE_TLDV_NO_NOTES: TldvNotes = { structuredNotes: [], markdownContent: null, topics: [] };

/** A meeting as a test seeds it: what both stores hold, and what only tl;dv knows. */
export type FakeTldvMeetingInput = Partial<TldvMeeting> & {
  /** 24 lowercase hex, unless a test is proving what an unaddressable item costs. */
  readonly id: string;
  /** ISO. `GET /meetings/{id}` serves this verbatim, with milliseconds. */
  readonly happenedAt: string;
  /**
   * The **index's** time, ISO with milliseconds — what the listing sorts, filters and prints as
   * `Date.toString()`. Defaults to `happenedAt`; live the two differed by −72 s, −6 s and +8 s on 3
   * of 12 meetings.
   */
  readonly listedHappenedAt?: string;
  /** Listing-only field overrides — live, two invitee names differed from `GET`'s on 1 of 12. */
  readonly listedAs?: Partial<TldvMeeting>;
  /** `null` — the default — is a `204`: a meeting with no transcript. */
  readonly transcriptSegments?: readonly TldvTranscriptSegment[] | null;
  /** Defaults to {@link FAKE_TLDV_NO_NOTES}. */
  readonly notes?: TldvNotes;
};

/** One answered request, as a test may assert on it. */
export interface FakeTldvRequest {
  /** The fake's clock when the request arrived. */
  readonly at: number;
  readonly method: string;
  readonly pathname: string;
  readonly query: Readonly<Record<string, string>>;
  /** The `x-api-key` header, or `undefined` when none was sent. */
  readonly key: string | undefined;
  /** Set when the answer is written. */
  status: number;
}

/** The Source's own spelling of the two parts, so the fake and the plugin cannot drift apart. */
export type { TldvPartName };

/** A forced answer, for the statuses no seeded state produces [{@link FakeTldv.answerOnce}]. */
export interface FakeTldvAnswer {
  readonly status: number;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface FakeTldv {
  readonly endpoints: TldvEndpoints;
  readonly host: string;
  readonly url: string;
  readonly requests: FakeTldvRequest[];

  add(meeting: FakeTldvMeetingInput): void;
  /** Changes what both stores hold — a rename is `{name}`. */
  update(id: string, change: Partial<TldvMeeting>): void;
  /** Deleted: out of the listing and out of both other calls, which then answer `404`. */
  remove(id: string): void;
  /**
   * ⚠ **Out of the search index only** — the listing omits it and `total` drops with it, while
   * `GET /meetings/{id}` still serves it. tl;dv's own listing flap, which stage saw drop the count by
   * exactly one in ~4 % of runs. {@link FakeTldv.show} puts it back.
   */
  hide(id: string): void;
  show(id: string): void;
  /** The transcript tl;dv has produced; `null` puts it back to the `204`. */
  setTranscript(id: string, segments: readonly TldvTranscriptSegment[] | null): void;
  setNotes(id: string, notes: TldvNotes): void;
  /** Answers one part with this status and tl;dv's own envelope; `undefined` stops. */
  answerPart(id: string, part: TldvPartName, status: 401 | 403 | 404 | 500 | undefined): void;
  /** Answers `GET /meetings/{id}` with this status; `undefined` stops. */
  answerMeeting(id: string, status: 401 | 403 | 404 | undefined): void;
  /** The key is dead: every path but `/health` answers tl;dv's JSON `401`. */
  killKey(key: string): void;
  /**
   * ⚠ **A second live key over the same meetings** — a colleague's, or the person's own second one.
   * tl;dv issues keys per person and lists a meeting to every key entitled to see it (stage: 655
   * meetings shared between two Owners' keys), so a key added here reads exactly what the configured
   * one reads. {@link FakeTldv.reset} forgets it, as it forgets every meeting.
   */
  acceptKey(key: string): void;
  /** Runs `act` once, just before the first request `match` accepts is answered. */
  before(match: (request: FakeTldvRequest) => boolean, act: () => void): void;
  /** Answers the first request `match` accepts with this instead. One shot, before everything else. */
  answerOnce(match: (request: FakeTldvRequest) => boolean, answer: FakeTldvAnswer): void;

  /** The listing pages this fake was asked for, in order — `"page=2 limit=100 to=…"`. */
  listingCalls(): string[];
  /** One meeting's own fetch calls in order, each with its status — e.g. `"transcript 403"`. */
  fetchCallsOf(id: string): string[];
  /**
   * The same three calls **with every `limit=1` listing call interleaved**, as `"listing 200"`.
   *
   * ⚠ A `limit=1` listing is the re-check's own call ({@link FakeTldv.fetchCallsOf} deliberately
   * leaves it out, because it belongs to no meeting): the walk asks a hundred at a time and the
   * connect probe runs outside a read. Nothing here says *which* meeting asked, so a test using this
   * should let one meeting refuse at a time.
   */
  callOrderOf(id: string): string[];
  /**
   * Forgets every meeting, hook and request, and makes the configured key live again — a
   * {@link FakeTldv.killKey} in one test must not end every test after it in a file that shares one
   * fake.
   */
  reset(): void;
  close(): Promise<void>;
}

export interface FakeTldvOptions {
  /** The key the fake accepts. Default {@link FAKE_TLDV_API_KEY}. */
  readonly apiKey?: string;
  /** The clock the request records are stamped with. */
  readonly now?: () => number;
}

interface Stored {
  listing: Partial<TldvMeeting>;
  /** Listing-only overrides, so the two stores can disagree as tl;dv's do. */
  listedAs: Partial<TldvMeeting>;
  fetched: Partial<TldvMeeting>;
  /** The index's own time in ms — sorted, filtered and printed truncated to the second. */
  listedAtMs: number;
  transcript: readonly TldvTranscriptSegment[] | null;
  notes: TldvNotes;
  readonly answers: Partial<Record<TldvPartName | "meeting", number>>;
  /** Out of the index, still in the primary store — the flap [{@link FakeTldv.hide}]. */
  hidden: boolean;
}

/**
 * tl;dv's listed time: a JavaScript `Date.toString()` in UTC, truncated to the second — e.g.
 * `Mon Jan 05 2026 10:30:00 GMT+0000 (Coordinated Universal Time)` [live, 1 033 of 1 033].
 *
 * Built by hand rather than by `new Date(...).toString()`, because that reads the machine's time
 * zone and every item tl;dv sends is in UTC whatever the reader's.
 */
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export function tldvListedTimeString(atMs: number): string {
  const at = new Date(Math.floor(atMs / 1000) * 1000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return (
    `${DAYS[at.getUTCDay()]} ${MONTHS[at.getUTCMonth()]} ${pad(at.getUTCDate())} ${at.getUTCFullYear()} ` +
    `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())} ` +
    "GMT+0000 (Coordinated Universal Time)"
  );
}

/** tl;dv's short error envelope: `{name, message}` [live, the transcript's `403` at 111 bytes]. */
function shortEnvelope(name: string, message: string): string {
  return JSON.stringify({ name, message });
}

/**
 * tl;dv's long envelope, with `options`, `instanceId`, `layer` and `httpCode` [live, the notes' `403`
 * at 330 bytes]. Two envelopes for one refusal is why nothing in this Source classifies by a body.
 */
function longEnvelope(name: string, message: string, httpCode: number): string {
  return JSON.stringify({
    name,
    message,
    options: { cause: { instanceId: "00000000-0000-4000-8000-000000000001", layer: "Usecase" }, httpCode, name },
    instanceId: "00000000-0000-4000-8000-000000000002",
    layer: "Entrypoint",
    httpCode,
  });
}

/**
 * ⚠⚠ The result-window `500`, at roughly the size the live one was — a ~2.5 MB JSON body whose
 * `options` carry the key owner's email. Nothing in the Source may read it, and nothing may log it.
 */
let resultWindowBody: string | undefined;
function resultWindow500(): string {
  if (resultWindowBody === undefined) {
    const filter = {
      term: { userEmail: FAKE_TLDV_LEAKED_EMAIL },
      userId: "65a1b2c3d4e5f6a7b8c9d0ff",
      listedForTeam: { domain: "acme.example" },
    };
    resultWindowBody = JSON.stringify({
      name: "MalformedRequestError",
      message: "Request was malformed",
      options: {
        cause: "Result window is too large, from + size must be less than or equal to: [10000]",
        // ~2.5 MB of it, as the live body was: the whole Elasticsearch request, repeated per shard.
        query: Array.from({ length: 6_000 }, () => filter),
      },
      instanceId: "00000000-0000-4000-8000-0000000003ff",
      layer: "Port",
    });
  }
  return resultWindowBody;
}

/** `"meeting 200"`, `"transcript 403"` — one of a meeting's own three calls, with what it answered. */
function fetchCall(id: string): (request: FakeTldvRequest) => string {
  return (request) => {
    const tail = request.pathname.slice(`${MEETINGS_PATH}/${id}`.length);
    return `${tail === "" ? "meeting" : tail.slice(1)} ${request.status}`;
  };
}

export async function startFakeTldv(options: FakeTldvOptions = {}): Promise<FakeTldv> {
  const now = options.now ?? Date.now;
  const configuredKey = options.apiKey ?? FAKE_TLDV_API_KEY;
  const liveKeys = new Set<string>([configuredKey]);
  const meetings = new Map<string, Stored>();
  const hooks: { match: (request: FakeTldvRequest) => boolean; act: () => void }[] = [];
  const forced: { match: (request: FakeTldvRequest) => boolean; answer: FakeTldvAnswer }[] = [];
  const requests: FakeTldvRequest[] = [];

  const stored = (id: string): Stored => {
    const meeting = meetings.get(id);
    if (!meeting) throw new Error(`the fake tl;dv has no meeting ${id}`);
    return meeting;
  };

  const send = (response: ServerResponse, record: FakeTldvRequest, answer: FakeTldvAnswer): void => {
    record.status = answer.status;
    const headers: Record<string, string> = { ...answer.headers };
    // ⚠ A `204` carries no body and **no `content-type`** [live]. Everything else is JSON, except
    // what a test forces.
    if (answer.contentType !== undefined) headers["content-type"] = answer.contentType;
    response.writeHead(answer.status, headers);
    response.end(answer.body ?? "");
  };

  const json = (status: number, body: unknown): FakeTldvAnswer => ({
    status,
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify(body),
  });

  const rawJson = (status: number, body: string): FakeTldvAnswer => ({
    status,
    contentType: "application/json; charset=utf-8",
    body,
  });

  /** One meeting as the **listing** carries it: the index's time, `Date.toString()`, no `GET` fields. */
  const listedItem = (meeting: Stored): TldvMeeting => ({
    ...meeting.listing,
    ...meeting.listedAs,
    happenedAt: tldvListedTimeString(meeting.listedAtMs),
  });

  const listing = (query: URLSearchParams): FakeTldvAnswer => {
    const positive = (name: string, fallback: number): number | "bad" => {
      const raw = query.get(name);
      if (raw === null) return fallback;
      const value = Number(raw);
      return Number.isInteger(value) && value > 0 ? value : "bad";
    };
    const page = positive("page", 1);
    const limit = positive("limit", 50);
    if (page === "bad" || limit === "bad" || limit > 100) {
      return json(400, { name: "BadRequestError", message: "Invalid queries, check 'errors' property for more info." });
    }

    const bound = (name: string): number | undefined | "bad" => {
      const raw = query.get(name);
      if (raw === null) return undefined;
      const ms = Date.parse(raw);
      return Number.isNaN(ms) ? "bad" : ms;
    };
    const from = bound("from");
    const to = bound("to");
    if (from === "bad" || to === "bad") {
      return json(400, { name: "ParamNormalizationError", message: "Given parameter is invalid." });
    }

    // ⚠⚠ Elasticsearch's result window, and the whole reason the walk opens a `to` window.
    if (page * limit > RESULT_WINDOW) return rawJson(500, resultWindow500());

    const matching = [...meetings.values()]
      .filter((meeting) => !meeting.hidden)
      // ⚠ Both ends inclusive, on the index's **millisecond** time, while the item prints the second.
      .filter((meeting) => from === undefined || meeting.listedAtMs >= from)
      .filter((meeting) => to === undefined || meeting.listedAtMs <= to)
      // Newest first by the listed time, with **no tie-breaker** — the live sort is `eventStartedAt
      // desc` alone, and the one tied pair seen kept its insertion order.
      .sort((left, right) => right.listedAtMs - left.listedAtMs);

    const total = matching.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const results = matching.slice((page - 1) * limit, page * limit).map(listedItem);
    return json(200, { page, pageSize: limit, pages, total, results });
  };

  const oneMeeting = (id: string): FakeTldvAnswer => {
    const meeting = meetings.get(id);
    if (!meeting) return json(404, { name: "NotFoundError", message: "Meeting not found" });
    const forcedStatus = meeting.answers.meeting;
    if (forcedStatus !== undefined) return refusalOf(forcedStatus, id, "meeting");
    return json(200, { ...meeting.listing, ...meeting.fetched });
  };

  const part = (id: string, name: TldvPartName): FakeTldvAnswer => {
    const meeting = meetings.get(id);
    if (!meeting) {
      // The transcript's `404` is the short envelope; the notes' is the long one [live].
      return name === "transcript"
        ? rawJson(404, shortEnvelope("NotFoundError", "Meeting not found"))
        : rawJson(404, longEnvelope("NotFoundError", `Meeting ${id} not found`, 404));
    }
    const forcedStatus = meeting.answers[name];
    if (forcedStatus !== undefined) return refusalOf(forcedStatus, id, name);
    if (name === "transcript") {
      // ⚠ `204`, empty body, **no `content-type`** — not a `404` and not an empty `data` [live].
      if (meeting.transcript === null) return { status: 204 };
      return json(200, { id: `t${id.slice(1)}`, meetingId: id, data: meeting.transcript });
    }
    return json(200, meeting.notes);
  };

  const refusalOf = (status: number, id: string, what: TldvPartName | "meeting"): FakeTldvAnswer => {
    if (status === 403) {
      const message =
        what === "meeting"
          ? "You are not allowed to access this resource"
          : "This meeting was organized by a Free user and cannot be accessed via API.";
      // The two envelope lengths, as tl;dv sends them: the transcript's short, the notes' long.
      return what === "notes"
        ? rawJson(403, longEnvelope("ForbiddenError", message, 403))
        : rawJson(403, shortEnvelope("ForbiddenError", message));
    }
    if (status === 404) return rawJson(404, shortEnvelope("NotFoundError", "Meeting not found"));
    if (status === 401) return unauthorized(`/v1alpha1/meetings/${id}`);
    return rawJson(status, shortEnvelope("InternalError", "Something went wrong"));
  };

  /** tl;dv's own refusal of a key: `401`, `application/json`, the path echoed [live]. */
  const unauthorized = (path: string): FakeTldvAnswer =>
    rawJson(
      401,
      shortEnvelope("AuthorizationRequiredError", `Authorization is required for request on GET ${path}`),
    );

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const key = request.headers["x-api-key"];
    const record: FakeTldvRequest = {
      at: now(),
      method: request.method ?? "GET",
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams),
      key: typeof key === "string" ? key : undefined,
      status: 0,
    };
    requests.push(record);

    const hook = hooks.find((one) => one.match(record));
    if (hook !== undefined) {
      hooks.splice(hooks.indexOf(hook), 1);
      hook.act();
    }

    // Before everything, including the key check: a forced `429` or a proxy's HTML `401` comes from
    // in front of tl;dv and knows nothing about keys.
    const force = forced.find((one) => one.match(record));
    if (force !== undefined) {
      forced.splice(forced.indexOf(force), 1);
      send(response, record, force.answer);
      return;
    }

    // ⚠ `/health` answers `200` to any key, to a fake key and to no key at all [live, n=3]. It is the
    // call the prototype validated keys with, and it proves nothing — nothing here may call it.
    if (url.pathname === HEALTH_PATH) {
      send(response, record, json(200, { status: "ok" }));
      return;
    }

    if (record.key === undefined || !liveKeys.has(record.key)) {
      send(response, record, unauthorized(url.pathname));
      return;
    }

    if (request.method === "GET" && url.pathname === MEETINGS_PATH) {
      send(response, record, listing(url.searchParams));
      return;
    }
    const partPath = MEETING_PART.exec(url.pathname);
    if (request.method === "GET" && partPath !== null) {
      send(response, record, part(partPath[1] as string, partPath[2] as TldvPartName));
      return;
    }
    const meetingPath = ONE_MEETING.exec(url.pathname);
    if (request.method === "GET" && meetingPath !== null) {
      send(response, record, oneMeeting(meetingPath[1] as string));
      return;
    }

    // No route: Express's own, and the one `text/html` answer tl;dv has ever been seen to give.
    send(response, record, { status: 404, contentType: "text/html", body: `Cannot GET ${url.pathname}` });
  });

  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const listener = await listenOnEphemeralPort(server, "fake-tldv");

  return {
    endpoints: { apiBaseUrl: `${listener.url}${API_PREFIX}` },
    host: `127.0.0.1:${listener.port}`,
    url: listener.url,
    requests,

    add: (input) => {
      const { listedHappenedAt, listedAs, transcriptSegments, notes, ...shared } = input;
      const listedAtMs = Date.parse(listedHappenedAt ?? input.happenedAt);
      if (Number.isNaN(listedAtMs)) throw new Error(`the fake tl;dv cannot list happenedAt ${input.happenedAt}`);
      meetings.set(input.id, {
        listing: shared,
        listedAs: listedAs ?? {},
        fetched: { happenedAt: input.happenedAt },
        listedAtMs,
        transcript: transcriptSegments ?? null,
        notes: notes ?? FAKE_TLDV_NO_NOTES,
        answers: {},
        hidden: false,
      });
    },
    update: (id, change) => {
      const meeting = stored(id);
      meeting.listing = { ...meeting.listing, ...change, id };
    },
    remove: (id) => {
      meetings.delete(id);
    },
    hide: (id) => {
      stored(id).hidden = true;
    },
    show: (id) => {
      stored(id).hidden = false;
    },
    setTranscript: (id, segments) => {
      stored(id).transcript = segments;
    },
    setNotes: (id, notes) => {
      stored(id).notes = notes;
    },
    answerPart: (id, name, status) => {
      const { answers } = stored(id);
      if (status === undefined) delete answers[name];
      else answers[name] = status;
    },
    answerMeeting: (id, status) => {
      const { answers } = stored(id);
      if (status === undefined) delete answers.meeting;
      else answers.meeting = status;
    },
    killKey: (key) => {
      liveKeys.delete(key);
    },
    acceptKey: (key) => {
      liveKeys.add(key);
    },
    before: (match, act) => {
      hooks.push({ match, act });
    },
    answerOnce: (match, answer) => {
      forced.push({ match, answer });
    },

    listingCalls: () =>
      requests
        .filter((request) => request.pathname === MEETINGS_PATH)
        .map((request) =>
          Object.entries(request.query)
            .map(([name, value]) => `${name}=${value}`)
            .join(" "),
        ),
    fetchCallsOf: (id) => requests.filter((request) => request.pathname.startsWith(`${MEETINGS_PATH}/${id}`)).map(fetchCall(id)),
    callOrderOf: (id) =>
      requests
        .filter(
          (request) =>
            request.pathname.startsWith(`${MEETINGS_PATH}/${id}`) ||
            (request.pathname === MEETINGS_PATH && request.query.limit === "1"),
        )
        .map((request) => (request.pathname === MEETINGS_PATH ? `listing ${request.status}` : fetchCall(id)(request))),
    reset: () => {
      meetings.clear();
      hooks.length = 0;
      forced.length = 0;
      requests.length = 0;
      liveKeys.clear();
      liveKeys.add(configuredKey);
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
