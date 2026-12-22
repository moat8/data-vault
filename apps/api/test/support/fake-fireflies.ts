import { type Server, type ServerResponse, createServer } from "node:http";
import type { Socket } from "node:net";
import type {
  FirefliesEndpoints,
  FirefliesMeeting,
  FirefliesOperation,
  FirefliesUser,
} from "../../src/modules/ingestion/sources/fireflies/fireflies-api.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **A Fireflies account, in memory, that answers the way Fireflies documents it** — what the read path
 * is exercised through. The fixtures use synthetic values.
 *
 * What it is proof of, because the plugin does the real work against it:
 *
 * - **GraphQL over one `POST`**, dispatched on the operation's root field (`user`, `transcripts`,
 *   `transcript`); the key is `authorization: Bearer <key>`.
 * - **Every error inside a `200`**: `{data: null, errors: [{message, code, extensions: {code, status,
 *   metadata}}]}` — `auth_failed` for a dead or absent key, `object_not_found` for a missing meeting,
 *   `forbidden`/`paid_required` on demand, `too_many_requests` with `metadata.retryAfter` in ms since
 *   the epoch. The `message` names {@link FAKE_FIREFLIES_LEAKED_EMAIL}, so a log that prints one fails.
 * - **Offset paging over a hidden time**: `transcripts` filters `toDate` against each meeting's listed
 *   time (default `date`), sorts newest first and slices `skip`/`limit`; `limit` above 50 is
 *   `invalid_arguments`. A meeting added mid-walk lands on top and shifts the next page — a repeat.
 *
 * What it cannot prove: the listing's real order and `skip` ceiling, `DateTime`'s real name, a Free
 * key's access to parts, the real bytes of any error — every ⏳.
 */

/** The key the fake accepts unless a test says otherwise. */
export const FAKE_FIREFLIES_API_KEY = "fireflies-test-key";

/** The email every error `message` carries — the one a log or a `reason` must never hold. */
export const FAKE_FIREFLIES_LEAKED_EMAIL = "key.owner@firefly.example";

/** The owner of {@link FAKE_FIREFLIES_API_KEY}. */
export const FAKE_FIREFLIES_USER: FirefliesUser = { user_id: "u_0000000001", email: "owner@example.com", name: "Owner Person" };

const GRAPHQL_PATH = "/graphql";
const LISTING_LIMIT_MAX = 50;

/** A meeting as a test seeds it: what `transcript(id)` answers, plus the listing's hidden time. */
export type FakeFirefliesMeetingInput = FirefliesMeeting & {
  readonly id: string;
  /** The time the listing sorts and filters on; defaults to `date`. */
  readonly listedAt?: number;
};

/** One answered request. */
export interface FakeFirefliesRequest {
  readonly at: number;
  readonly operation: FirefliesOperation | "unknown";
  readonly query: string;
  readonly variables: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly method: string;
  /** The key after `Bearer `, or `undefined`. */
  readonly key: string | undefined;
  /** HTTP status, set when answered. */
  status: number;
  /** The first `errors[]` code answered, if any. */
  code: string | undefined;
}

/** A forced answer [{@link FakeFireflies.answerOnce}]. */
export interface FakeFirefliesAnswer {
  readonly status: number;
  readonly contentType?: string;
  readonly body: string;
}

/** `forbidden` or `paid_required` — for the full query only (`parts`), or for the light one too (`all`). */
export interface FakeFirefliesRefusal {
  readonly code: "forbidden" | "paid_required";
  readonly scope: "parts" | "all";
}

export interface FakeFireflies {
  readonly endpoints: FirefliesEndpoints;
  readonly host: string;
  readonly url: string;
  readonly requests: FakeFirefliesRequest[];

  add(meeting: FakeFirefliesMeetingInput): void;
  /** Changes what Fireflies holds — a rename is `{title}`, readiness is `{meeting_info, sentences, summary}`. */
  update(id: string, change: Partial<FirefliesMeeting>): void;
  remove(id: string): void;
  refuse(id: string, refusal: FakeFirefliesRefusal | undefined): void;
  setUser(user: Record<string, unknown>): void;
  killKey(key: string): void;
  acceptKey(key: string, user: FirefliesUser): void;
  /** Runs `act` once, just before the first request `match` accepts is answered. */
  before(match: (request: FakeFirefliesRequest) => boolean, act: () => void): void;
  /** Answers the first request `match` accepts with this instead. One shot, before the key check. */
  answerOnce(match: (request: FakeFirefliesRequest) => boolean, answer: FakeFirefliesAnswer): void;

  /** How many requests named this operation. */
  callsOf(operation: FirefliesOperation): number;
  /** The listing calls in order — `"toDate=… limit=50 skip=0"`. */
  listingCalls(): string[];
  /** One meeting's `transcript(id)` calls in order — `"full ok"`, `"light paid_required"`. */
  fetchCallsOf(id: string): string[];
  reset(): void;
  close(): Promise<void>;
}

/** Fireflies' error envelope. `metadata` carries `retryAfter` on `too_many_requests`. */
export function firefliesErrorBody(code: string, status: number, metadata: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: null,
    errors: [
      {
        message: `Request refused for ${FAKE_FIREFLIES_LEAKED_EMAIL}`,
        friendly: true,
        code,
        extensions: { code, status, helpUrls: [`https://docs.fireflies.ai/miscellaneous/error-codes#${code}`], metadata },
      },
    ],
  });
}

/** The same envelope, answered as Fireflies answers it: HTTP `200`. */
export function firefliesError(code: string, status: number, metadata: Record<string, unknown> = {}): FakeFirefliesAnswer {
  return { status: 200, contentType: "application/json", body: firefliesErrorBody(code, status, metadata) };
}

const ROOT_FIELD = /\{\s*(\w+)/;

interface Stored {
  meeting: FirefliesMeeting;
  readonly listedAt: number;
  refusal: FakeFirefliesRefusal | undefined;
}

export async function startFakeFireflies(options: { readonly apiKey?: string; readonly now?: () => number } = {}): Promise<FakeFireflies> {
  const now = options.now ?? Date.now;
  const configuredKey = options.apiKey ?? FAKE_FIREFLIES_API_KEY;
  const users = new Map<string, Record<string, unknown>>([[configuredKey, { ...FAKE_FIREFLIES_USER }]]);
  const meetings = new Map<string, Stored>();
  const hooks: { match: (request: FakeFirefliesRequest) => boolean; act: () => void }[] = [];
  const forced: { match: (request: FakeFirefliesRequest) => boolean; answer: FakeFirefliesAnswer }[] = [];
  const requests: FakeFirefliesRequest[] = [];

  const ok = (data: unknown): FakeFirefliesAnswer => ({ status: 200, contentType: "application/json", body: JSON.stringify({ data }) });

  const listing = (variables: Readonly<Record<string, unknown>>): FakeFirefliesAnswer => {
    const limit = typeof variables.limit === "number" ? variables.limit : LISTING_LIMIT_MAX;
    const skip = typeof variables.skip === "number" ? variables.skip : 0;
    if (limit < 1 || limit > LISTING_LIMIT_MAX || skip < 0) return firefliesError("invalid_arguments", 400);
    const toDate = typeof variables.toDate === "string" ? Date.parse(variables.toDate) : undefined;
    const items = [...meetings.values()]
      .filter((stored) => toDate === undefined || stored.listedAt <= toDate)
      .sort((left, right) => right.listedAt - left.listedAt)
      .slice(skip, skip + limit)
      .map(({ meeting }) => {
        const { sentences: _sentences, summary: _summary, ...listed } = meeting;
        return listed;
      });
    return ok({ transcripts: items });
  };

  const oneMeeting = (id: unknown, full: boolean): FakeFirefliesAnswer => {
    const stored = typeof id === "string" ? meetings.get(id) : undefined;
    if (stored === undefined) return firefliesError("object_not_found", 404, { objectType: "Transcript" });
    const { refusal } = stored;
    if (refusal !== undefined && (full || refusal.scope === "all")) return firefliesError(refusal.code, 403);
    if (full) return ok({ transcript: stored.meeting });
    const { sentences: _sentences, summary: _summary, ...listed } = stored.meeting;
    return ok({ transcript: listed });
  };

  const send = (response: ServerResponse, record: FakeFirefliesRequest, answer: FakeFirefliesAnswer): void => {
    record.status = answer.status;
    try {
      const parsed = JSON.parse(answer.body) as { errors?: { code?: string }[] };
      record.code = parsed.errors?.[0]?.code;
    } catch {
      record.code = undefined;
    }
    response.writeHead(answer.status, answer.contentType === undefined ? {} : { "content-type": answer.contentType });
    response.end(answer.body);
  };

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let parsed: { query?: unknown; variables?: unknown } = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof parsed;
      } catch {
        parsed = {};
      }
      const query = typeof parsed.query === "string" ? parsed.query : "";
      const root = ROOT_FIELD.exec(query)?.[1];
      const authorization = request.headers.authorization;
      const record: FakeFirefliesRequest = {
        at: now(),
        operation: root === "user" || root === "transcripts" || root === "transcript" ? root : "unknown",
        query,
        variables: (parsed.variables ?? {}) as Record<string, unknown>,
        headers: { "content-type": request.headers["content-type"], accept: request.headers.accept },
        method: request.method ?? "",
        key: authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined,
        status: 0,
        code: undefined,
      };
      requests.push(record);

      const hook = hooks.find((one) => one.match(record));
      if (hook !== undefined) {
        hooks.splice(hooks.indexOf(hook), 1);
        hook.act();
      }
      const force = forced.find((one) => one.match(record));
      if (force !== undefined) {
        forced.splice(forced.indexOf(force), 1);
        send(response, record, force.answer);
        return;
      }

      if (request.method !== "POST" || request.url !== GRAPHQL_PATH) {
        send(response, record, { status: 404, contentType: "text/html", body: "<html>Not found</html>" });
        return;
      }
      const user = record.key === undefined ? undefined : users.get(record.key);
      if (user === undefined) {
        send(response, record, firefliesError("auth_failed", 401));
        return;
      }
      if (record.operation === "user") send(response, record, ok({ user }));
      else if (record.operation === "transcripts") send(response, record, listing(record.variables));
      else if (record.operation === "transcript") send(response, record, oneMeeting(record.variables.id, query.includes("sentences")));
      else send(response, record, firefliesError("invalid_arguments", 400));
    });
  });

  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const listener = await listenOnEphemeralPort(server, "fake-fireflies");

  const stored = (id: string): Stored => {
    const meeting = meetings.get(id);
    if (meeting === undefined) throw new Error(`the fake Fireflies has no meeting ${id}`);
    return meeting;
  };
  const isFetchOf = (id: string) => (request: FakeFirefliesRequest) =>
    request.operation === "transcript" && request.variables.id === id;

  return {
    endpoints: { graphqlUrl: `${listener.url}${GRAPHQL_PATH}` },
    host: `127.0.0.1:${listener.port}`,
    url: listener.url,
    requests,

    add: ({ listedAt, ...meeting }) => {
      const at = listedAt ?? meeting.date;
      if (typeof at !== "number") throw new Error(`the fake Fireflies cannot list meeting ${meeting.id} without a date`);
      meetings.set(meeting.id, { meeting, listedAt: at, refusal: undefined });
    },
    update: (id, change) => {
      const meeting = stored(id);
      meeting.meeting = { ...meeting.meeting, ...change };
    },
    remove: (id) => {
      meetings.delete(id);
    },
    refuse: (id, refusal) => {
      stored(id).refusal = refusal;
    },
    setUser: (user) => {
      users.set(configuredKey, user);
    },
    killKey: (key) => {
      users.delete(key);
    },
    acceptKey: (key, user) => {
      users.set(key, { ...user });
    },
    before: (match, act) => {
      hooks.push({ match, act });
    },
    answerOnce: (match, answer) => {
      forced.push({ match, answer });
    },

    callsOf: (operation) => requests.filter((request) => request.operation === operation).length,
    listingCalls: () =>
      requests
        .filter((request) => request.operation === "transcripts")
        .map(({ variables }) => `toDate=${String(variables.toDate)} limit=${String(variables.limit)} skip=${String(variables.skip)}`),
    fetchCallsOf: (id) =>
      requests
        .filter(isFetchOf(id))
        .map((request) => `${request.query.includes("sentences") ? "full" : "light"} ${request.code ?? "ok"}`),
    reset: () => {
      meetings.clear();
      hooks.length = 0;
      forced.length = 0;
      requests.length = 0;
      users.clear();
      users.set(configuredKey, { ...FAKE_FIREFLIES_USER });
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
