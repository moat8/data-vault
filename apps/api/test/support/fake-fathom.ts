import { type Server, type ServerResponse, createServer } from "node:http";
import type { Socket } from "node:net";
import type {
  FathomEndpoints,
  FathomMeeting,
  FathomTranscriptSegment,
} from "../../src/modules/ingestion/sources/fathom/fathom-api.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";
import { type Doorkeeper, createDoorkeeper } from "./fake-doorkeeper.js";

/**
 * **A Fathom account, in memory, that lies the way Fathom does** — what the Fathom plugin's read path
 * is exercised through using synthetic fixtures.
 *
 * ⚠ **Read this before trusting a green run.** This is not Fathom. What it *is* proof of, because
 * the plugin under test does the real work against it:
 *
 * - **Two buckets per access token — 60 light, 10 heavy — in fixed 60-second windows**, exact, each
 *   window starting at its first call, with `RateLimit-*` on every metered answer and an empty
 *   `text/html` `429` carrying `Retry-After`. Heavy is `/recordings/*` and the `include_summary` /
 *   `include_transcript` refusal; everything else is light. **Every answer to a live token counts** —
 *   a heavy `401` for a recording it may not read and a heavy `404` included; a dead token has no
 *   bucket to count in. A kinder fake would pass the heavy lane's arithmetic, and a lane key that
 *   stopped matching the client's URLs would pass too.
 * - **Paging is Fathom's**: ten a page whatever `limit` says, `next_cursor: ""` on the last page, and
 *   **page one again, `200`, for a cursor it does not know**. Cursors are opaque and fresh on every
 *   page, so a walk that repeats itself shows as a repeated `recording_id`, never as a repeated
 *   cursor — {@link FakeFathom.echoCursor} is the knob for the other guard.
 * - **`created_after` / `created_before` filter a hidden sub-second `created_at`** that lies in
 *   `[listed, listed + 1 s)`, while the listing shows it truncated. Both bounds are strict, the less
 *   forgiving reading the live probe could not rule out.
 * - **`action_items` only with `include_action_items=true`** (`null` otherwise), and
 *   `include_summary` / `include_transcript` refused with Fathom's own `400` JSON — in the heavy bucket.
 * - **`401` `text/html`, empty, for a dead token *and* for a recording the token may not read**, and
 *   `404` `text/html` for a recording that does not exist. An unknown route is Fathom's JSON `404`,
 *   unmetered.
 * - **`{summary: null}` and `{transcript: []}` for a part Fathom has not produced.**
 * - **Doorkeeper** at `/external/v1/oauth2/authorize` and `/external/v1/oauth2/token` — a consent
 *   clicked through at once, a one-time code bound to its redirect URI and PKCE S256, rotation, the
 *   old access token killed on refresh, `invalid_grant` for a replay, and `user_id`, `token_id`,
 *   `created_at`, `scope` in every `200` of both grants (`fake-doorkeeper.ts`, the same machine;
 *   `doorkeeper.userId` changes what a connect is told). Buckets are per access token, so a
 *   refreshed token starts with a fresh window, as Fathom's does.
 * - **Anything can change between any two calls** — {@link FakeFathom.before} runs a change just
 *   before a matching request is answered: kill the token, delete, un-share or rename a meeting,
 *   refuse a part.
 *
 * **What it cannot prove**: a team account (whether `user_id` is the member's), a meeting shared from
 * outside the organisation (Fathom's docs say an unfiltered listing omits it), a real multi-page
 * cursor (never seen live — seven meetings are one page), processing time on a fresh meeting (what a
 * part answers before Fathom finishes it), what a recording un-shared under a live token answers
 * ({@link FakeFathom.unshare} guesses `401`), the shape of a `5xx`, the token endpoint's own `429`, and
 * another person's consent on an unreviewed app — nor anything about Fathom's real consent page,
 * which this one skips.
 */

export interface FakeFathomOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  /** The resource owner every token response names — the Connection's account. */
  readonly userId?: number;
  /** The clock the rate windows run on. Share the budget's in a test that must not sleep. */
  readonly now?: () => number;
  /**
   * Calls per token per window. Fathom's own — 60 light, 10 heavy — unless a test that is not about
   * pacing lifts them, and says so.
   */
  readonly limits?: { readonly light: number; readonly heavy: number };
}

/** A meeting as a test seeds it: the wire item, plus what only Fathom knows. */
export type FakeFathomMeetingInput = Partial<FathomMeeting> & {
  readonly recording_id: number;
  /** Listed truncated to the second; the default is the recording's end plus twelve seconds. */
  readonly created_at: string;
  /** The hidden fraction of `created_at`, 0–999 ms. Default 537. */
  readonly createdAtFractionMs?: number;
  /** `[]` (the default) is a transcript Fathom has not produced. */
  readonly transcriptSegments?: readonly FathomTranscriptSegment[];
  /** `null` (the default) is a summary Fathom has not produced. */
  readonly summaryMarkdown?: string | null;
};

/** One answered request, as a test may assert on it. */
export interface FakeFathomRequest {
  /** The fake's clock when the request arrived. */
  readonly at: number;
  readonly method: string;
  readonly pathname: string;
  readonly query: Readonly<Record<string, string>>;
  /** Which bucket it was metered in; `none` for the token endpoint, a dead token and an unknown route. */
  bucket: "light" | "heavy" | "none";
  /** Set when the answer is written. */
  status: number;
}

export type FathomPartName = "transcript" | "summary";

export interface FakeFathom {
  readonly endpoints: FathomEndpoints;
  readonly host: string;
  readonly url: string;
  /** The consent page, clicked through at once: a `302` to `redirect_uri` with a code and the `state`. */
  readonly authorizationEndpoint: string;
  /** Where Doorkeeper's token endpoint is mounted on this fake. */
  readonly tokenEndpoint: string;
  /** The token half — `grant()` mints a live pair, `expire()` kills one. */
  readonly doorkeeper: Doorkeeper;
  readonly requests: FakeFathomRequest[];

  add(meeting: FakeFathomMeetingInput): void;
  /** Changes listed fields — a rename is `{title}`. */
  update(recordingId: number, change: Partial<FathomMeeting>): void;
  /** Deleted: gone from the listing and from `/recordings`, whose parts then answer `404`. */
  remove(recordingId: number): void;
  /**
   * No longer shared with this person: gone from the listing, while its parts answer `401` — the
   * refusal of a recording the token may not read, the same bytes as a dead token. The fake's model,
   * not a live observation: what Fathom answers for a recording un-shared under a live token was
   * never probed.
   */
  unshare(recordingId: number): void;
  /** The transcript Fathom has produced; `[]` puts it back to not ready. */
  setTranscript(recordingId: number, segments: readonly FathomTranscriptSegment[]): void;
  /** The summary Fathom has produced; `null` puts it back to not ready. */
  setSummary(recordingId: number, markdown: string | null): void;
  /** Answers one part with this status and an empty `text/html` body; `undefined` stops. */
  answerPart(recordingId: number, part: FathomPartName, status: 401 | 403 | 404 | undefined): void;
  /** Runs `act` once, just before the first request `match` accepts is answered. */
  before(match: (request: FakeFathomRequest) => boolean, act: () => void): void;

  /** Every cursor is unknown: each one is answered with page one. */
  forgetCursors: boolean;
  /** A page asked for by cursor carries that same cursor as its `next_cursor`. */
  echoCursor: boolean;
  /** Real milliseconds every metered answer waits, so overlapping calls can be observed. */
  latencyMs: number;
  /** The most heavy calls this fake has had open at once. */
  maxHeavyInFlight(): number;
  /** `429`s answered, per bucket. */
  throttled(bucket: "light" | "heavy"): number;
  /**
   * One meeting's fetch calls, in order — `lookup` (the window lookup, or a re-check: the same call),
   * `transcript`, `summary` — each with its status, e.g. `"transcript 401"`. `listedCreatedAt` is the
   * `created_at` the meeting is listed with. The census's walk carries no `created_after`, so it is not
   * here; a lookup of another meeting listed in the same second would be.
   */
  fetchCallsOf(recordingId: number, listedCreatedAt: string): string[];
  /** Requests to the token endpoint since the last reset — a renewal's POST. */
  tokenCalls(): number;
  /** Forgets every meeting, cursor, hook, window and request, and puts the knobs back. Tokens stay live. */
  reset(): void;
  close(): Promise<void>;
}

/** Fathom's limits per access token per window *(live)*. */
const FATHOM_LIMITS = { light: 60, heavy: 10 } as const;
const WINDOW_MS = 60_000;
const PAGE_SIZE = 10;
const API_PREFIX = "/external/v1";
const TOKEN_PATH = `${API_PREFIX}/oauth2/token`;
const AUTHORIZE_PATH = `${API_PREFIX}/oauth2/authorize`;
const MEETINGS_PATH = `${API_PREFIX}/meetings`;
const RECORDING_PART = new RegExp(`^${API_PREFIX}/recordings/([^/]+)/(transcript|summary)$`);

const OAUTH_INCLUDE_REFUSAL =
  "OAuth users are not allowed to include summary or transcript in this request. Please use /recordings endpoint instead.";

interface Stored {
  listing: FathomMeeting;
  readonly hiddenCreatedAtMs: number;
  transcript: readonly FathomTranscriptSegment[];
  summary: string | null;
  readonly answers: Partial<Record<FathomPartName, 401 | 403 | 404>>;
  /** Out of the listing, and every part a `401` — see {@link FakeFathom.unshare}. */
  unshared: boolean;
}

interface Window {
  startMs: number;
  count: number;
}

export async function startFakeFathom(options: FakeFathomOptions = {}): Promise<FakeFathom> {
  const now = options.now ?? Date.now;
  const limits = options.limits ?? FATHOM_LIMITS;
  const doorkeeper = createDoorkeeper({
    clientId: options.clientId ?? "fathom-client",
    clientSecret: options.clientSecret ?? "fathom-secret",
    userId: options.userId ?? 3_000_000,
  });

  const meetings = new Map<number, Stored>();
  const windows = new Map<string, { light: Window; heavy: Window }>();
  const cursors = new Map<string, number>();
  const hooks: { match: (request: FakeFathomRequest) => boolean; act: () => void }[] = [];
  const requests: FakeFathomRequest[] = [];
  const throttles = { light: 0, heavy: 0 };
  let minted = 0;
  let heavyInFlight = 0;
  let maxHeavyInFlight = 0;

  const state = { forgetCursors: false, echoCursor: false, latencyMs: 0 };

  const stored = (recordingId: number): Stored => {
    const meeting = meetings.get(recordingId);
    if (!meeting) throw new Error(`the fake Fathom has no meeting ${recordingId}`);
    return meeting;
  };

  /** Fathom lists `created_at` truncated to the second, in `Z` *(live)*. */
  const listedCreatedAt = (hiddenMs: number): string =>
    new Date(Math.floor(hiddenMs / 1000) * 1000).toISOString().replace(".000Z", "Z");

  const mintCursor = (offset: number): string => {
    minted += 1;
    const cursor = Buffer.from(JSON.stringify({ offset, n: minted })).toString("base64url");
    cursors.set(cursor, offset);
    return cursor;
  };

  const windowOf = (token: string, bucket: "light" | "heavy"): Window => {
    const pair = windows.get(token) ?? { light: { startMs: -Infinity, count: 0 }, heavy: { startMs: -Infinity, count: 0 } };
    windows.set(token, pair);
    const window = pair[bucket];
    if (now() >= window.startMs + WINDOW_MS) {
      window.startMs = now();
      window.count = 0;
    }
    return window;
  };

  const send = (
    response: ServerResponse,
    record: FakeFathomRequest,
    status: number,
    headers: Record<string, string>,
    body: string,
  ): void => {
    record.status = status;
    response.writeHead(status, headers);
    response.end(body);
  };

  const json = (value: unknown): string => JSON.stringify(value);

  const listing = (query: URLSearchParams): { status: number; body: string; contentType: string } => {
    if (query.has("include_summary") || query.has("include_transcript")) {
      return { status: 400, body: json({ error: OAUTH_INCLUDE_REFUSAL }), contentType: "application/json" };
    }
    const bound = (name: string): number | undefined | "bad" => {
      const raw = query.get(name);
      if (raw === null) return undefined;
      const ms = Date.parse(raw);
      return Number.isNaN(ms) ? "bad" : ms;
    };
    const after = bound("created_after");
    const before = bound("created_before");
    // Fathom's unparseable-date answer: `400`, `application/json`, and an empty body *(live)*.
    if (after === "bad" || before === "bad") return { status: 400, body: "", contentType: "application/json" };

    const matching = [...meetings.values()]
      .filter((meeting) => !meeting.unshared)
      .filter((meeting) => after === undefined || meeting.hiddenCreatedAtMs > after)
      .filter((meeting) => before === undefined || meeting.hiddenCreatedAtMs < before)
      .sort((left, right) => right.hiddenCreatedAtMs - left.hiddenCreatedAtMs || right.listing.recording_id - left.listing.recording_id);

    const sent = query.get("cursor") ?? undefined;
    const known = sent === undefined || state.forgetCursors ? undefined : cursors.get(sent);
    const offset = known ?? 0;
    const page = matching.slice(offset, offset + PAGE_SIZE);
    const withActionItems = query.get("include_action_items") === "true";
    const next =
      state.echoCursor && sent !== undefined
        ? sent
        : offset + PAGE_SIZE < matching.length
          ? mintCursor(offset + PAGE_SIZE)
          : "";

    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: json({
        items: page.map((meeting) => ({
          ...meeting.listing,
          created_at: listedCreatedAt(meeting.hiddenCreatedAtMs),
          action_items: withActionItems ? (meeting.listing.action_items ?? []) : null,
          transcript: null,
          default_summary: null,
          highlights: null,
          crm_matches: null,
        })),
        limit: PAGE_SIZE,
        next_cursor: next,
      }),
    };
  };

  const recordingPart = (id: string, part: FathomPartName): { status: number; body: string; contentType: string } => {
    const recordingId = Number(id);
    const meeting = /^\d+$/.test(id) ? meetings.get(recordingId) : undefined;
    if (!meeting) return { status: 404, body: "", contentType: "text/html" };
    const refused = meeting.unshared ? 401 : meeting.answers[part];
    if (refused !== undefined) return { status: refused, body: "", contentType: "text/html" };
    const body =
      part === "transcript"
        ? { transcript: meeting.transcript }
        : { summary: meeting.summary === null ? null : { template_name: "General", markdown_formatted: meeting.summary } };
    return { status: 200, body: json(body), contentType: "application/json; charset=utf-8" };
  };

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const part = RECORDING_PART.exec(url.pathname);
    const metered = request.method === "GET" && (url.pathname === MEETINGS_PATH || part !== null);
    const heavy = part !== null || url.searchParams.has("include_summary") || url.searchParams.has("include_transcript");
    const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1];

    // `bucket` is settled below, once the hook has had its chance to kill the token.
    const record: FakeFathomRequest = {
      at: now(),
      method: request.method ?? "GET",
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams),
      bucket: metered ? (heavy ? "heavy" : "light") : "none",
      status: 0,
    };
    requests.push(record);

    const hook = hooks.find((one) => one.match(record));
    if (hook !== undefined) {
      hooks.splice(hooks.indexOf(hook), 1);
      hook.act();
    }

    if (request.method === "GET" && url.pathname === AUTHORIZE_PATH) {
      // The consent page, clicked through: a code bound to this client, redirect URI and PKCE
      // challenge, handed back with the flow's `state`. Fathom's own page is on `fathom.video`.
      const query = url.searchParams;
      const redirectUri = query.get("redirect_uri") ?? "";
      const code =
        query.get("response_type") === "code" && redirectUri !== ""
          ? doorkeeper.consent({
              clientId: query.get("client_id") ?? "",
              redirectUri,
              codeChallenge: query.get("code_challenge") ?? "",
              codeChallengeMethod: query.get("code_challenge_method") ?? "",
            })
          : undefined;
      if (code === undefined) {
        send(response, record, 400, { "content-type": "text/html" }, "");
        return;
      }
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      if (query.has("state")) back.searchParams.set("state", query.get("state") ?? "");
      send(response, record, 302, { location: back.toString() }, "");
      return;
    }

    if (request.method === "POST" && url.pathname === TOKEN_PATH) {
      // The token endpoint is metered per app, not per token, and is not modelled.
      response.on("finish", () => {
        record.status = response.statusCode;
      });
      doorkeeper.answerTokenRequest(request, response);
      return;
    }

    if (!metered) {
      // No route: Fathom's framework answers JSON, with no rate headers *(live)*.
      send(response, record, 404, { "content-type": "application/json" }, json({ status: 404, error: "Not Found" }));
      return;
    }

    // Decided after the hook, so a test that kills the token "between two calls" is seen here.
    if (!doorkeeper.isLive(bearer)) {
      record.bucket = "none";
      send(response, record, 401, { "content-type": "text/html" }, "");
      return;
    }

    const bucket = heavy ? "heavy" : "light";
    record.bucket = bucket;
    const window = windowOf(bearer as string, bucket);
    const limit = limits[bucket];
    window.count += 1;
    const resetSeconds = String(Math.max(1, Math.ceil((window.startMs + WINDOW_MS - now()) / 1000)));

    if (window.count > limit) {
      throttles[bucket] += 1;
      send(
        response,
        record,
        429,
        {
          "content-type": "text/html",
          "retry-after": resetSeconds,
          "ratelimit-limit": String(limit),
          "ratelimit-remaining": "0",
          "ratelimit-reset": resetSeconds,
        },
        "",
      );
      return;
    }

    const answer = part !== null ? recordingPart(part[1] as string, part[2] as FathomPartName) : listing(url.searchParams);
    const headers = {
      "content-type": answer.contentType,
      "ratelimit-limit": String(limit),
      "ratelimit-remaining": String(limit - window.count),
      "ratelimit-reset": resetSeconds,
    };

    if (heavy) {
      heavyInFlight += 1;
      maxHeavyInFlight = Math.max(maxHeavyInFlight, heavyInFlight);
    }
    const finish = (): void => {
      if (heavy) heavyInFlight -= 1;
      send(response, record, answer.status, headers, answer.body);
    };
    if (state.latencyMs > 0) setTimeout(finish, state.latencyMs);
    else finish();
  });

  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const listener = await listenOnEphemeralPort(server, "fake-fathom");

  return {
    endpoints: { apiBaseUrl: `${listener.url}${API_PREFIX}` },
    host: `127.0.0.1:${listener.port}`,
    url: listener.url,
    authorizationEndpoint: `${listener.url}${AUTHORIZE_PATH}`,
    tokenEndpoint: `${listener.url}${TOKEN_PATH}`,
    doorkeeper,
    requests,

    add: (input) => {
      const { createdAtFractionMs, transcriptSegments, summaryMarkdown, ...listing } = input;
      const listedMs = Date.parse(input.created_at);
      if (Number.isNaN(listedMs)) throw new Error(`the fake Fathom cannot list created_at ${input.created_at}`);
      meetings.set(input.recording_id, {
        listing: listing as FathomMeeting,
        hiddenCreatedAtMs: Math.floor(listedMs / 1000) * 1000 + (createdAtFractionMs ?? 537),
        transcript: transcriptSegments ?? [],
        summary: summaryMarkdown ?? null,
        answers: {},
        unshared: false,
      });
    },
    update: (recordingId, change) => {
      const meeting = stored(recordingId);
      meeting.listing = { ...meeting.listing, ...change, recording_id: recordingId };
    },
    remove: (recordingId) => {
      meetings.delete(recordingId);
    },
    unshare: (recordingId) => {
      stored(recordingId).unshared = true;
    },
    setTranscript: (recordingId, segments) => {
      stored(recordingId).transcript = segments;
    },
    setSummary: (recordingId, markdown) => {
      stored(recordingId).summary = markdown;
    },
    answerPart: (recordingId, part, status) => {
      const answers = stored(recordingId).answers;
      if (status === undefined) delete answers[part];
      else answers[part] = status;
    },
    before: (match, act) => {
      hooks.push({ match, act });
    },

    get forgetCursors() {
      return state.forgetCursors;
    },
    set forgetCursors(value: boolean) {
      state.forgetCursors = value;
    },
    get echoCursor() {
      return state.echoCursor;
    },
    set echoCursor(value: boolean) {
      state.echoCursor = value;
    },
    get latencyMs() {
      return state.latencyMs;
    },
    set latencyMs(value: number) {
      state.latencyMs = value;
    },
    maxHeavyInFlight: () => maxHeavyInFlight,
    throttled: (bucket) => throttles[bucket],
    fetchCallsOf: (recordingId, listedCreatedAt) => {
      // The Extractor's window is `[listed − 1 s, listed + 1 s)`.
      const windowStart = new Date(Date.parse(listedCreatedAt) - 1_000).toISOString();
      return requests
        .filter(
          (request) =>
            (request.pathname === MEETINGS_PATH && request.query.created_after === windowStart) ||
            request.pathname.startsWith(`${API_PREFIX}/recordings/${recordingId}/`),
        )
        .map((request) => `${request.pathname === MEETINGS_PATH ? "lookup" : request.pathname.split("/").pop()} ${request.status}`);
    },
    tokenCalls: () => requests.filter((request) => request.pathname === TOKEN_PATH).length,
    reset: () => {
      meetings.clear();
      windows.clear();
      cursors.clear();
      hooks.length = 0;
      requests.length = 0;
      throttles.light = 0;
      throttles.heavy = 0;
      heavyInFlight = 0;
      maxHeavyInFlight = 0;
      Object.assign(state, { forgetCursors: false, echoCursor: false, latencyMs: 0 });
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
