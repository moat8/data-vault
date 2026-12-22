import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { isEnumerating } from "../src/modules/ingestion/source-plugin.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { LINEAR_SOURCE_TYPE, defineLinearSource } from "../src/modules/ingestion/sources/linear/linear.js";
import type { VendoredRaw } from "../src/modules/ingestion/vendored/vendored-normalizer.js";
import {
  FetchHttpTransport,
  type HttpRequest,
  type HttpTransport,
} from "../src/modules/ingestion/transport.js";
import {
  MAX_FRAME_BYTES,
  WorkerProtocolError,
  encodeRequestFailure,
  encodeResponse,
  parseFrame,
  withinFrameCeiling,
} from "../src/modules/ingestion/vendored/worker-protocol.js";
import {
  attachVendoredAuthority,
  staticVendoredAuthority,
} from "../src/modules/ingestion/vendored/vendored-authority.js";
import { airweaveBackendDir, beginForkRead, describeWithFork } from "./support/airweave-fork.js";
import {
  type FakeProvider,
  type ProviderHandler,
  type RecordedRequest,
  startFakeProvider,
} from "./support/fake-vendored-provider.js";
import { collectEntities, withToken } from "./support/vendored-worker.js";

/**
 * A vendored Source reaches the network through our client.
 *
 * ⚠⚠ **This is the load-bearing property of the whole design**. Inside the worker the
 * vendor's client is a shim: it implements their twelve-member surface, forwards each call back
 * across the channel, and returns the answer. What that buys is not convenience — it is that the
 * request budget, the address validation after DNS resolution and after every redirect, and the
 * streaming limits keep the only position in the call stack where they can work.
 *
 * So the suites below drive a **real forked Source class**, in a **real worker process**, against a
 * **real HTTP server**, with the requests performed by the **Runtime's own `FetchHttpTransport`**.
 * The first suite is the wire's half and needs none of that.
 *
 * ⚠ **The fork suites skip when no checkout is present, and the boundary is still enforced without
 * them.** `vendored-worker-channel.test.ts`'s *"the worker cannot reach the network"* runs on every
 * machine, needs no fork, and probes nineteen escape routes against a real HTTP server that must
 * record nothing. What is skipped here is *a vendored Source reading through us* — not *the worker
 * cannot open a socket*.
 */

/**
 * A header only *our* side can add, stamped by the transport's `Authorizer`.
 *
 * ⚠⚠ **This is what makes "a request that left Python directly would fail the suite" a
 * demonstration rather than a claim**. The fake provider below binds `127.0.0.1` on a
 * port the worker is *told*, so a request that escaped the sandbox would physically arrive — and
 * would arrive **without this header**, because the header is added by an `Authorizer` that lives in
 * this process. Every assertion over `provider.requests` therefore checks two different things at
 * once: that the request arrived, and that it arrived *through us*.
 *
 * The mutation that proves it is recorded in the commit message: replacing the shim's
 * `bridge.perform(...)` with a real `httpx.AsyncClient().request(...)` in
 * `python/moat8_source_worker/vendor_client.py`. The sandbox's audit hook refuses the socket, the
 * read ends `fatal`, and the provider records nothing at all — three assertions red, from one edit.
 */
const RUNTIME_HEADER = "x-moat8-performed-by-the-runtime";

/**
 * **The re-send's backoff, spent instantly**. The probe's `status/429` and `status/500`
 * are re-sent with a second and then four between attempts, and this suite is about *where* a
 * request went rather than *when*.
 */
const NO_WAITING = async (): Promise<void> => undefined;

interface RuntimeSide {
  readonly transport: HttpTransport;
  /** Every request this side was asked to perform, in order. */
  readonly performed: Array<{ method: string; url: string; timeoutMs: number | undefined }>;
  /**
   * The value this side stamps, freshly generated per test.
   *
   * ⚠ Checking that the header *exists* is not the check. Review turned the sandbox off and had an
   * escaped request send `x-moat8-performed-by-the-runtime: forged`, and the assertion passed —
   * a header a bypasser can spell is not evidence of anything. Only a value it cannot guess is.
   */
  readonly nonce: string;
}

/**
 * The Runtime's transport, as a vendored read is given it.
 *
 * Two layers, and only the outer one is the test's:
 *
 * - **the rewrite** — a vendored Source's provider URL is hard-coded in the vendor's own file
 *   (`https://api.linear.app/graphql`), and ⚠ **no vendor edit is needed to point it somewhere
 *   else**, because their code never resolves it: the request travels out here and *we* decide what
 *   address it names. The runtime's own adapter, unmodified, with a real `fetch`, a real
 *   allowed-host list and the `Authorizer` seam the credential normally arrives through
 *   [`transport.ts`].
 */
function runtimeSide(provider: FakeProvider, vendorHosts: readonly string[] = []): RuntimeSide {
  const nonce = `runtime-${Math.random().toString(36).slice(2)}`;
  const performed: RuntimeSide["performed"] = [];
  const inner = new FetchHttpTransport({
    allowedHosts: [provider.host],
    authorize: (request: HttpRequest): HttpRequest => ({
      ...request,
      headers: { ...request.headers, [RUNTIME_HEADER]: nonce },
    }),
  });

  return {
    nonce,
    performed,
    transport: {
      async send(request) {
        const url = new URL(request.url);
        if (vendorHosts.includes(url.host)) {
          url.protocol = "http:";
          url.host = provider.host;
        }
        performed.push({ method: request.method, url: url.toString(), timeoutMs: request.timeoutMs });
        return inner.send({ ...request, url: url.toString() });
      },
    },
  };
}

/**
 * **The three records agree, exactly** — see the demonstration test for what each one catches.
 *
 * Two of the probe's calls are known not to reach a provider and both are deliberate:
 * `refused-destination` is refused by the transport before a socket opens (so it is *performed* but
 * never *arrives*), and `after-close` never leaves the shim at all (so it is neither). Naming them
 * here rather than subtracting two anonymous units is what keeps this from being arithmetic that
 * happens to work out.
 *
 * ⚠ **And two of them are made three times each**: `status/429` and
 * `status/500` are statuses our side re-sends, and the probe's provider keeps answering them, so
 * each costs three attempts before its answer reaches the shim. `probe.attempted` does not move —
 * a re-send is invisible inside the worker, which is the property — so the two records that *do*
 * move are named rather than folded into a total. `refused-destination` is a refusal of the
 * runtime's own and is never re-sent, which is why it still counts once.
 */
function expectTheChainHolds(attempted: readonly string[], runtime: RuntimeSide, provider: FakeProvider): void {
  expect(attempted).toEqual([
    "request",
    "get",
    "post",
    "put",
    "delete",
    "patch",
    "head",
    "options",
    "stream",
    "timeout",
    "status/401",
    "status/403",
    "status/404",
    "status/429",
    "status/500",
    "refused-destination",
    "after-close",
  ]);
  const neverLeftTheShim = ["after-close"];
  const neverReachedAProvider = [...neverLeftTheShim, "refused-destination"];
  // Our side's extra attempts: `RESEND_ATTEMPTS - 1` (three attempts, so two extra) on each of the
  // two statuses a re-send answers. The constant is private to `worker-channel.ts`; spelling the
  // arithmetic here is what makes a change to it show up as a number a reader can check.
  const extraAttemptsEach = 3 - 1;
  const reSent = ["status/429", "status/500"].length * extraAttemptsEach;

  expect(runtime.performed.length).toBe(attempted.length - neverLeftTheShim.length + reSent);
  expect(provider.requests.length).toBe(attempted.length - neverReachedAProvider.length + reSent);
}

/** Everything the provider was asked for that did not carry **this run's** stamp. Empty is the assertion. */
function notPerformedByTheRuntime(provider: FakeProvider, runtime: RuntimeSide): RecordedRequest[] {
  return provider.requests.filter((request) => request.headers[RUNTIME_HEADER] !== runtime.nonce);
}

describe("a request crosses as a frame", () => {
  it("parses a request the shim wrote, body and all", () => {
    const frame = parseFrame(
      JSON.stringify({
        kind: "request",
        id: 7,
        method: "POST",
        url: "https://api.linear.app/graphql",
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        bodyBase64: Buffer.from('{"query":"{viewer{id}}"}').toString("base64"),
        timeoutMs: 12_000,
      }),
    );

    expect(frame.kind).toBe("request");
    if (frame.kind !== "request") throw new Error("unreachable");
    expect(frame.request.id).toBe(7);
    expect(frame.request.method).toBe("POST");
    expect(frame.request.url).toBe("https://api.linear.app/graphql");
    expect(frame.request.headers).toEqual({ authorization: "Bearer t", "content-type": "application/json" });
    expect(Buffer.from(frame.request.body ?? new Uint8Array()).toString("utf8")).toBe('{"query":"{viewer{id}}"}');
    expect(frame.request.timeoutMs).toBe(12_000);
  });

  it("⚠ clamps a timeout the worker asked for to 120 s, so no vendored Source holds a request longer", () => {
    const timeoutOf = (timeoutMs: number): number | undefined => {
      const frame = parseFrame(JSON.stringify({ kind: "request", id: 1, method: "GET", url: "https://x.invalid/a", timeoutMs }));
      if (frame.kind !== "request") throw new Error("unreachable");
      return frame.request.timeoutMs;
    };

    expect(timeoutOf(3_600_000)).toBe(120_000);
    expect(timeoutOf(120_001)).toBe(120_000);
    expect(timeoutOf(120_000)).toBe(120_000);
    expect(timeoutOf(30_000)).toBe(30_000);
  });

  it("treats a bodyless request as bodyless rather than as an empty body", () => {
    const frame = parseFrame(JSON.stringify({ kind: "request", id: 0, method: "GET", url: "https://x.invalid/a" }));
    if (frame.kind !== "request") throw new Error("unreachable");

    expect(frame.request.body).toBeUndefined();
    expect(frame.request.headers).toEqual({});
    expect(frame.request.timeoutMs).toBeUndefined();
  });

  it("refuses a request frame it cannot read, rather than inventing a default for it", () => {
    // Every one of these is a *caster's* silent success: `Number(undefined)` is NaN, `String(null)`
    // is "null", and `Buffer.from("!!!", "base64")` is an empty buffer rather than an error. A frame
    // arrives from a process running fifty-odd thousand lines of somebody else's Python, so the
    // answer to each is a named refusal.
    for (const bad of [
      { kind: "request", method: "GET", url: "https://x.invalid/" }, // no id
      { kind: "request", id: 1.5, method: "GET", url: "https://x.invalid/" }, // not an integer
      { kind: "request", id: -1, method: "GET", url: "https://x.invalid/" }, // not addressable
      { kind: "request", id: 1, url: "https://x.invalid/" }, // no method
      { kind: "request", id: 1, method: "GET" }, // no url
      { kind: "request", id: 1, method: "GET", url: "https://x.invalid/", headers: { a: 3 } },
      { kind: "request", id: 1, method: "GET", url: "https://x.invalid/", bodyBase64: "not base64!!" },
    ]) {
      expect(() => parseFrame(JSON.stringify(bad))).toThrow(WorkerProtocolError);
    }
  });

  it("answers on one line, with the body as bytes rather than as text", () => {
    // ⚠ Base64 and not a JSON string: a provider's body is **bytes**. A JSON string cannot hold a
    // lone surrogate or a byte sequence that is not UTF-8, so a body that survived the crossing
    // "usually" is a body that corrupts the day a provider answers in latin-1 or with a gzip frame
    // our own transport did not decode. The cost is a third more wire and no decisions.
    const line = encodeResponse(7, 200, { "content-type": "application/json" }, new Uint8Array([0xff, 0xfe, 0x41]));

    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({
      kind: "response",
      id: 7,
      status: 200,
      headers: { "content-type": "application/json" },
      bodyBase64: Buffer.from([0xff, 0xfe, 0x41]).toString("base64"),
    });
  });

  it("turns an answer too big to frame into one request's failure, not the whole read's", () => {
    // Exercise the framing guard beyond the transport's 32 MiB body cap: an oversized line must
    // fail one request before `channel.Inbound` can turn it into a failure of the whole read.
    const enormous = encodeResponse(3, 200, {}, new Uint8Array(MAX_FRAME_BYTES));
    const answer = JSON.parse(withinFrameCeiling(3, enormous)) as Record<string, unknown>;

    expect(answer.id).toBe(3);
    expect(answer.status).toBeUndefined();
    expect(String(answer.failure)).toMatch(/over this channel's \d+ ceiling/);

    // And a line that fits is handed back untouched — byte for byte, not re-encoded.
    const ordinary = encodeResponse(4, 200, {}, new Uint8Array([1, 2, 3]));
    expect(withinFrameCeiling(4, ordinary)).toBe(ordinary);
  });

  it("answers a request the runtime could not perform with a reason and no response", () => {
    const line = encodeRequestFailure(7, "refusing to open a connection to evil.invalid");

    expect(JSON.parse(line)).toEqual({ kind: "response", id: 7, failure: "refusing to open a connection to evil.invalid" });
  });
});

// ── the fake provider's answers ───────────────────────────────────────────────────────────────
//
// ⚠ These are the minimum a Source needs in order to *read*, and they are not `linear`'s fixture
// set. A second page, an object missing its optional fields, an error
// body.

const LINEAR_NODES: Readonly<Record<string, unknown>> = {
  teams: {
    id: "team-1",
    name: "Platform",
    key: "PLA",
    description: "The platform team",
    color: "#fff",
    icon: "rocket",
    private: false,
    timezone: "UTC",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    parent: null,
    issueCount: 2,
  },
  projects: {
    id: "proj-1",
    name: "Vault",
    slugId: "vault",
    description: "Vault work",
    priority: 1,
    startDate: "2026-02-01",
    targetDate: "2026-09-01",
    state: "started",
    createdAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-08-02T00:00:00.000Z",
    completedAt: null,
    startedAt: "2026-02-02T00:00:00.000Z",
    progress: 0.4,
    teams: { nodes: [{ id: "team-1", name: "Platform" }] },
    lead: { name: "Ada" },
  },
  users: {
    id: "user-1",
    name: "Ada Lovelace",
    displayName: "ada",
    email: "ada@example.invalid",
    avatarUrl: null,
    description: null,
    timezone: "UTC",
    active: true,
    admin: true,
    guest: false,
    lastSeen: null,
    statusEmoji: null,
    statusLabel: null,
    statusUntilAt: null,
    createdIssueCount: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-08-03T00:00:00.000Z",
    teams: { nodes: [{ id: "team-1", name: "Platform", key: "PLA" }] },
  },
  issues: {
    id: "issue-1",
    identifier: "PLA-7",
    title: "Prove the boundary",
    description: "Every request this Source makes is performed by the Source Runtime.",
    priority: 2,
    completedAt: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-08-04T00:00:00.000Z",
    dueDate: null,
    archivedAt: null,
    state: { name: "In Progress" },
    team: { id: "team-1", name: "Platform" },
    project: { id: "proj-1", name: "Vault" },
    assignee: { name: "Ada" },
    comments: {
      nodes: [
        {
          id: "comment-1",
          body: "Looks separable to me.",
          createdAt: "2026-03-02T00:00:00.000Z",
          updatedAt: "2026-03-02T00:00:00.000Z",
          user: { id: "user-1", name: "Ada" },
        },
      ],
    },
  },
};

/** Answers a Linear GraphQL POST by looking for the collection its query names. */
const linearProvider: ProviderHandler = (request) => {
  const query = String((JSON.parse(request.body || "{}") as { query?: string }).query ?? "");
  for (const collection of Object.keys(LINEAR_NODES)) {
    if (query.includes(`${collection}(`)) {
      return {
        body: JSON.stringify({
          data: { [collection]: { nodes: [LINEAR_NODES[collection]], pageInfo: { hasNextPage: false, endCursor: null } } },
        }),
      };
    }
  }
  return { body: JSON.stringify({ data: { viewer: { id: "user-1" } } }) };
};

/** Answers Todoist's REST paths — a second Source shape over the same one request path. */
const todoistProvider: ProviderHandler = (request) => {
  const collection = (request.path.split("?")[0] ?? "").split("/").pop();
  const results: Readonly<Record<string, unknown[]>> = {
    projects: [
      {
        id: "proj-t1",
        name: "Inbox",
        url: "https://todoist.com/p/1",
        color: "grey",
        order: 1,
        is_shared: false,
        is_favorite: false,
        is_inbox_project: true,
        is_team_inbox: false,
        view_style: "list",
        parent_id: null,
      },
    ],
    sections: [{ id: "sec-1", name: "Today", project_id: "proj-t1", order: 1 }],
    tasks: [
      {
        id: "task-1",
        content: "Prove the boundary twice",
        description: "a second Source shape",
        project_id: "proj-t1",
        section_id: "sec-1",
        priority: 3,
        labels: ["vendored"],
        order: 1,
        created_at: "2026-06-01T10:00:00.000000Z",
        url: "https://todoist.com/task/1",
        is_completed: false,
        due: { date: "2026-09-10", string: "Sep 10", is_recurring: false },
      },
    ],
    comments: [{ id: "com-1", task_id: "task-1", content: "started", posted_at: "2026-06-02T10:00:00.000000Z" }],
  };
  return { body: JSON.stringify({ results: results[collection ?? ""] ?? [], next_cursor: null }) };
};

/** Answers the twelve-member probe: a verb echo, a chunked stream, and the status ladder. */
const probeProvider: ProviderHandler = (request) => {
  const [, section, rest] = request.path.split("/");
  if (section === "stream") return { chunks: ["first chunk;", "second chunk;", "third chunk"] };
  if (section === "status") {
    return { status: Number(rest), body: JSON.stringify({ error: `the provider said ${rest}` }) };
  }
  return { body: JSON.stringify({ verb: request.method, path: request.path }) };
};

// ── the suites that need a checkout of the fork ───────────────────────────────────────────────

// `describeWithFork` is what decides whether any of this runs; by the time a test body
// executes, this is a real path. The fallback keeps the type honest without five casts below.
const BACKEND = airweaveBackendDir() ?? "";
const SEED = "2026-07-15T09:30:00+00:00";

describeWithFork("a forked Source reads through the Source Runtime's transport", () => {
  it("yields entities driven entirely from our side, against a real HTTP server", async () => {
    const provider = await startFakeProvider(linearProvider);
    const runtime = runtimeSide(provider, ["api.linear.app"]);
    try {
      const read = beginForkRead(
        BACKEND,
        { source: "linear", config: {}, cursor: { last_synced_at: SEED } },
        { http: runtime.transport, ...withToken("linear-pat-abc") },
      );

      const entities = (await collectEntities(read)) as Array<Record<string, unknown>>;

      // The Source ran, and it ran to the end: the team, the project, the user, the issue and the
      // issue's comment — four collections, five entities, in the order the vendor yields them.
      expect(entities.map((entity) => entity.entity_id)).toEqual([
        "team-1",
        "proj-1",
        "user-1",
        "issue-1",
        "comment-1",
      ]);
      for (const entity of entities) expect(entity.name).toBeTruthy();

      // ⚠ **The whole entity dump, unaltered** — a superset, never a projection. This wire must not be able to force that
      // answer later.
      const issue = entities.find((entity) => entity.entity_id === "issue-1");
      expect(issue).toMatchObject({
        identifier: "PLA-7",
        title: "Prove the boundary",
        state: "In Progress",
        team_name: "Platform",
        project_name: "Vault",
        updated_at: "2026-08-04T00:00:00Z",
      });
      expect(Object.keys(issue ?? {})).toEqual(expect.arrayContaining(["breadcrumbs", "airweave_system_metadata"]));

      // ⚠ **Every request the Source made was performed by the Runtime's transport, and the fake
      // provider's record proves it.** Four GraphQL posts — teams, projects, users, issues — each
      // one recorded here *and* stamped by the transport's authorizer.
      expect(provider.requests.length).toBe(4);
      expect(runtime.performed.length).toBe(provider.requests.length);
      expect(provider.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
        "POST /graphql",
        "POST /graphql",
        "POST /graphql",
        "POST /graphql",
      ]);
      expect(notPerformedByTheRuntime(provider, runtime)).toEqual([]);

      // The vendor's hard-coded URL never resolved anything on its own — it arrived here as a
      // *name* and this side decided what it meant. No file under the vendor's Source tree was
      // touched to achieve it.
      expect(runtime.performed.every((call) => call.url.startsWith(provider.origin))).toBe(true);

      // The token is the one we handed the worker, presented by the Source itself.
      expect(provider.requests.map((request) => request.headers.authorization)).toEqual(
        new Array(4).fill("Bearer linear-pat-abc"),
      );

      // The cursor went in, was read on the way out, and came back advanced.
      expect(provider.requests.every((request) => request.body.includes(SEED))).toBe(true);
      expect((read.cursorOut as Record<string, unknown>)?.last_synced_at).not.toBe(SEED);
    } finally {
      await provider.close();
    }
  });

  it("carries a second Source of a different shape over the same path, with no code of its own", async () => {
    // ⚠ `linear` is GraphQL and declares a cursor; `todoist` is REST and declares none. Nothing in
    // the shim, the bridge or the channel knows the difference.
    const provider = await startFakeProvider(todoistProvider);
    const runtime = runtimeSide(provider, ["api.todoist.com"]);
    try {
      const read = beginForkRead(
        BACKEND,
        // The fork's `TodoistSource` under the probe's own row: `todoist` itself is now
        // an experimental Source, and this test is about the path, not about Todoist.
        { source: "vendored.todoist-probe", config: {}, cursor: null },
        { http: runtime.transport, ...withToken("todoist-pat-xyz") },
      );

      const entities = (await collectEntities(read)) as Array<Record<string, unknown>>;

      expect(entities.map((entity) => entity.entity_id)).toEqual(["proj-t1", "sec-1", "task-1", "com-1"]);
      // ⚠ Exact, not "greater than zero". `linear` and `todoist` cannot report what they attempted
      // — they are the vendor's code and this ticket edits none of it — so an exact count is the
      // only thing standing where `probe.attempted` stands in the probe tests. A call answered
      // anywhere but by this provider changes this number.
      expect(provider.requests.length).toBe(5);
      expect(provider.requests.every((request) => request.method === "GET")).toBe(true);
      expect(provider.requests.map((request) => request.headers.authorization)).toEqual(
        new Array(provider.requests.length).fill("Bearer todoist-pat-xyz"),
      );
      expect(notPerformedByTheRuntime(provider, runtime)).toEqual([]);
      expect(runtime.performed.length).toBe(provider.requests.length);
      // A Source with no `cursor_class` keeps none, and nothing pretends otherwise.
      expect(read.cursorOut).toEqual({});
    } finally {
      await provider.close();
    }
  });

  it("would be red if a request left Python directly, and red if one never left it", async () => {
    // ⚠⚠ **The demonstration, not the claim.** The Source here is told to reach
    // `127.0.0.1:<port>` — an address the worker could dial if the sandbox failed, and the same
    // server the runtime is pointed at.
    //
    // **Three independent records, and one chain of exact equalities between them.** They are
    // written by three different processes, and no single bypass can keep all three consistent:
    //
    //   - `probe.attempted`     — what the Source called, counted inside the worker;
    //   - `runtime.performed`   — what this process was asked to perform;
    //   - `provider.requests`   — what a socket somebody else is listening on actually received.
    //
    // What each one catches, stated because the first version of this comment got it wrong:
    //
    //   - a Source that opened its own socket → an extra arrival at the provider, and one whose
    //     stamp is not `runtime.nonce`, because the stamp is added by an `Authorizer` in *this*
    //     process and a bypasser can forge the header's name but not its value;
    //   - a shim that answered a member **locally** → drops one from `performed` *and* one from
    //     `provider.requests`, so those two stay equal to each other — which is exactly what the
    //     earlier version of this test missed. `attempted` is what breaks: it is counted on the
    //     far side of the wire and does not move.
    //
    // Verified by mutation, described in the commit message: giving `vendor_client`'s `_send` a
    // real `httpx.AsyncClient` turns this file red at the sandbox's refusal, with the provider's
    // record empty.
    const provider = await startFakeProvider(probeProvider);
    const runtime = runtimeSide(provider);
    try {
      const read = beginForkRead(
        BACKEND,
        { source: "vendored.client-probe", config: { baseUrl: provider.origin }, cursor: null },
        { http: runtime.transport, sleep: NO_WAITING },
      );
      const [probe] = (await collectEntities(read)) as Array<{ attempted: string[] }>;

      expectTheChainHolds(probe?.attempted ?? [], runtime, provider);
      expect(notPerformedByTheRuntime(provider, runtime)).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  it("implements all twelve client members, and a Source calling any of them behaves", async () => {
    const provider = await startFakeProvider(probeProvider);
    const runtime = runtimeSide(provider);
    try {
      const read = beginForkRead(
        BACKEND,
        { source: "vendored.client-probe", config: { baseUrl: provider.origin }, cursor: null },
        { http: runtime.transport, sleep: NO_WAITING },
      );

      const [probe] = (await collectEntities(read)) as Array<{
        attempted: string[];
        members: Array<Record<string, unknown>>;
        stream: Record<string, unknown>;
        timeout: { before: number; after: number; request: Record<string, unknown> };
        raiseForStatus: Array<{ status: number; raised: string | null }>;
        refusedByTheRuntime: {
          raised: string | null;
          message: string;
          isHttpxRequestError: boolean;
          isHttpxTransportError: boolean;
          requestUrl: string;
        };
        isClosed: { before: boolean; after: boolean };
        afterClose: string;
      }>;

      // ⚠ **The boundary is checked here too, and not only in the test named for it.** Review
      // turned the sandbox off and let a member escape Python: this test stayed green, because it
      // asserted only that the provider had *heard* each path — which an escaped request satisfies
      // just as well. The boundary is a property of every vendored read, so every vendored test
      // states it.
      expectTheChainHolds(probe?.attempted ?? [], runtime, provider);
      expect(notPerformedByTheRuntime(provider, runtime)).toEqual([]);

      // 1–8: `request` and the seven verbs, each one answered by the provider and each one a real
      // `httpx.Response` — the duck typing stops at the response type.
      expect(probe?.members.map((member) => member.member)).toEqual([
        "request",
        "get",
        "post",
        "put",
        "delete",
        "patch",
        "head",
        "options",
      ]);
      expect(probe?.members.every((member) => member.isRealHttpxResponse === true)).toBe(true);
      expect(probe?.members.every((member) => member.responseType === "httpx.Response")).toBe(true);
      expect(probe?.members.every((member) => member.status === 200 && member.isSuccess === true)).toBe(true);
      expect(provider.requests.map((request) => `${request.method} ${request.path}`)).toEqual(
        expect.arrayContaining([
          "GET /verb/request",
          "GET /verb/get?page=2",
          "POST /verb/post",
          "PUT /verb/put",
          "DELETE /verb/delete",
          "PATCH /verb/patch",
          "HEAD /verb/head",
          "OPTIONS /verb/options",
        ]),
      );

      // 9: `stream` crosses as a request like any other — it has no framing of its own, deliberately
      // [worker-protocol.ts] — and what comes back is a response a Source can actually iterate.
      expect(probe?.stream.isRealHttpxResponse).toBe(true);
      expect(probe?.stream.joined).toBe("first chunk;second chunk;third chunk");
      expect(provider.requests.map((request) => request.path)).toContain("/stream");

      // 10 and 11: `aclose` and `is_closed`, and a closed client refuses rather than hanging.
      expect(probe?.isClosed).toEqual({ before: false, after: true });
      expect(probe?.afterClose).toMatch(/client has been closed/);

      // 12: `timeout` is a property **with a setter**, and the value the Source set reaches the
      // wire — read here off the transport, which is the only place it could be observed.
      expect(probe?.timeout.after).toBe(5);
      const afterTimeoutSet = runtime.performed.find((call) => call.url.endsWith("/verb/after-timeout-set"));
      expect(afterTimeoutSet?.timeoutMs).toBe(5_000);

      // ⚠ And the vendor's own status handling, unchanged, over the responses this shim built.
      // `raise_for_status` is theirs; it reads `is_success`, `status_code`, `headers` and `json()`.
      expect(probe?.raiseForStatus).toEqual([
        { status: 401, raised: "SourceAuthError" },
        { status: 403, raised: "SourceEntityForbiddenError" },
        { status: 404, raised: "SourceEntityNotFoundError" },
        { status: 429, raised: "SourceRateLimitError" },
        { status: 500, raised: "SourceServerError" },
      ]);

      // A request the runtime refuses has no status to report, so the shim raises rather than
      // inventing one a Source would retry against a provider that never heard from us.
      //
      // ⚠ **And what it raises is one of httpx's own**. This is the half of "our client
      // raises exceptions their Sources recognise" that a status cannot cover: a Source's handling
      // for a request that did not complete is written against `httpx.RequestError`, so a
      // `RuntimeError` of ours would have been invisible to every one of those handlers. The
      // request is read off it rather than merely present, because `httpx.RequestError.request`
      // raises when the exception was built without one — which is what a handler hits first.
      expect(probe?.refusedByTheRuntime.raised).toBe("ChannelRequestRefused");
      expect(probe?.refusedByTheRuntime.message).toMatch(/refusing to open a connection/);
      expect(probe?.refusedByTheRuntime.isHttpxRequestError).toBe(true);
      expect(probe?.refusedByTheRuntime.isHttpxTransportError).toBe(true);
      expect(probe?.refusedByTheRuntime.requestUrl).toBe("https://a-host-the-runtime-never-allowed.invalid/x");
      expect(provider.requests.map((request) => request.path)).not.toContain("/x");
    } finally {
      await provider.close();
    }
  });

  /**
   * `linear` read as an ordinary Source of the catalog.**.
   *
   * The same seam one layer up: instead of driving the channel directly, this drives the *plugin's*
   * Extractor through a `RuntimeSourceSession` — the object the Source Runtime builds — and takes
   * what comes out through the real Exporter. So what is asserted is what a reader of the Vault
   * could observe: which entities appeared, what the files are called, and what the provider was
   * asked for.
   *
   * ⚠ The boundary property is asserted here too, and not only in the tests named for it: every
   * request the vendored Source made carries this run's stamp, which only our transport can add.
   */
  it("reads through its plugin into canonical Entities and files, and every request is still ours", async () => {
    const provider = await startFakeProvider(linearProvider);
    const runtime = runtimeSide(provider, ["api.linear.app"]);
    const controller = new AbortController();
    try {
      const plugin = defineLinearSource({ backendDir: BACKEND });
      const session = new RuntimeSourceSession({
        sourceType: LINEAR_SOURCE_TYPE,
        connectionId: "connection-1",
        cursor: undefined,
        mode: "full",
        signal: controller.signal,
        http: runtime.transport,
      });
      // ⚠ **What `SourceRuntime.#session` attaches, attached here for the same reason**: the token a vendored Source presents is not on the session and not in the job — it is
      // asked for across the channel, and this is what answers. A session built without one starts
      // no worker at all, which is `VendoredAuthorityMissing` and is deliberate.
      attachVendoredAuthority(session, staticVendoredAuthority("linear-plugin-token"));
      const context = {
        config: {},
        connectionId: "connection-1",
        cursor: undefined,
        pathName: "Linear",
        mode: "full" as const,
        providerAccountId: "linear-user-1",
      };

      // `isEnumerating` rather than a cast: the plugin type is a union of three arms, and reaching
      // `enumerate` through the guard is what says out loud that this Source is not a census one.
      if (!isEnumerating(plugin)) throw new Error("linear declares alwaysFull, so it enumerates");

      const entities: Entity<VendoredRaw>[] = [];
      for await (const entity of plugin.extractor.enumerate(session, context)) entities.push(entity);

      // Five entities, in the order the vendor yields them, each one canonical: a provider-derived
      // id, a kind from the vendor's own class, and a body the ported text builder rendered.
      expect(entities.map((entity) => entity.stableId)).toEqual(["team-1", "proj-1", "user-1", "issue-1", "comment-1"]);
      expect(entities.map((entity) => entity.kind)).toEqual(["team", "project", "user", "issue", "comment"]);
      expect(entities.every((entity) => entity.sourceType === LINEAR_SOURCE_TYPE)).toBe(true);
      expect(entities.every((entity) => entity.title.trim() !== "")).toBe(true);

      // ⚠ **The two things ported out of the vendor's pipeline, observed rather than described.**
      // The flagged-field copier is what fills `name`, and so the title.
      const issue = entities.find((entity) => entity.stableId === "issue-1");
      expect(issue?.title).toBe("Prove the boundary");
      // The text builder's **field walk**. value}` rather than as a rendered section. Their labels, their formatter, their
      // order — computed over there, where the live pydantic model and its flags are.
      expect(issue?.raw.fields).toEqual(
        expect.arrayContaining([
          { label: "Identifier", value: "PLA-7" },
          { label: "Title", value: "Prove the boundary" },
          { label: "Team Name", value: "Platform" },
        ]),
      );
      // ⚠ And the prose, which is the point of carrying the walk over rather than picking fields
      // here: an issue's `description` is one of the fields the vendor flagged `embeddable`, and the
      // table names it as the body, so the file carries the *content* and not only its metadata.
      expect(issue?.body).toContain("Every request this Source makes is performed by the Source Runtime.");
      // The whole dump is still in the raw pocket — a superset, never a projection.
      expect(Object.keys(issue?.raw.dump ?? {})).toEqual(expect.arrayContaining(["identifier", "airweave_system_metadata"]));

      // Normalizable, through the Exporter that refuses an id, a leaf or an empty result it cannot
      // accept — which is what makes "complete and normalizable" a check rather than a claim.
      const exporter = new Exporter();
      const paths = entities.flatMap((entity) => exporter.export(entity, plugin.normalizer).map((file) => file.object.path));
      expect(paths).toHaveLength(5);
      // The account segment is the Connection's own two halves, copied off the context.
      expect(paths.every((path) => path.startsWith("linear/Linear__linear-user-1/") && path.endsWith(".md"))).toBe(true);
      expect(paths.some((path) => path.startsWith("linear/Linear__linear-user-1/issue/"))).toBe(true);

      // Every request the Source made was performed here, and arrived stamped.
      expect(provider.requests.length).toBe(4);
      expect(runtime.performed.length).toBe(provider.requests.length);
      expect(notPerformedByTheRuntime(provider, runtime)).toEqual([]);

      // ⚠ **`alwaysFull` means no cursor goes out and none is recorded**. Until then every read walks the whole corpus. which is what earns the deletion permit on every read.
      expect(provider.requests.every((request) => !request.body.includes("last_synced_at"))).toBe(true);
      expect(session.recordedCursor).toEqual({ recorded: false, cursor: undefined });
    } finally {
      controller.abort();
      await provider.close();
    }
  });

  it("edits no vendor connector beyond Jira and Notion's own reads, and names the files it does edit", () => {
    // Checked rather than promised. The fork is a repository, so "no vendor edit" is a fact `git`
    // can state — and the day somebody reaches for a one-line patch to a connector instead of
    // fixing the shim, this is what says so.
    //
    // `retry_helpers.py`, where the vendor's 56 shared retry
    // decorators are neutralised so their ladder cannot fight the Runtime's budget and backoff. That is one file rather than sixty-one precisely because it is the shared
    // helper and not a connector.
    //
    // Every site read, ids that carry
    // the site. and `notion.py` carries the fork's picker read, where a picked page brings every
    // page under it. Both are edited in-class, and both now name Moat8 in their module docstring,
    // as jira.py's did first. Three files, not one — but still not a fourth: `linear.py`,
    // `_base.py`, and every other connector under this tree stay exactly as vendored, and the
    // assertion below is what keeps it that way: the fork's own name for us appears in exactly
    // these three files and nowhere else under the Source or entity trees, so a fourth edit — to
    // any other connector — is visible here the moment it mentions who it was made for.
    //
    // ⚠⚠ **The first version of this test passed against every possible tree**, and review found
    // it: the pathspec was rooted at the `airweave` package while the cwd was the *repository*, so
    // it matched nothing — and `git status --porcelain` over a pathspec that matches nothing exits
    // 0 and prints nothing, which is indistinguishable from a clean tree. Hence the first
    // assertion: a check that cannot say what it looked at is not a check.
    const repository = resolve(BACKEND, "..");
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const tree = ["--", "backend/airweave/platform/sources", "backend/airweave/platform/entities"];

    expect(git("ls-files", ...tree).split("\n").length).toBeGreaterThan(50);
    expect(git("status", "--porcelain", ...tree)).toBe("");

    // The edited files, named — and every other file under the tree, silent about us.
    const mentionsUs = git("grep", "-l", "-i", "moat8", "HEAD", ...tree)
      .split("\n")
      .map((line) => line.replace(/^HEAD:/, ""))
      .filter((line) => line !== "");
    expect(mentionsUs).toEqual([
      "backend/airweave/platform/sources/jira.py",
      "backend/airweave/platform/sources/notion.py",
      "backend/airweave/platform/sources/retry_helpers.py",
    ]);

    // ⚠ And what this does **not** cover, stated rather than implied: in a fork an edit is a
    // commit, so a connector patched and committed reads clean here —
    // `entities/jira.py` never says our name, so
    // this grep does not list it; its commit is where it shows. What that costs is bounded by the
    // fork being a repository with a history somebody can read — which is the entire reason the
    // prototype's 5 453-line build-time patch was abandoned for one.
  });
});
