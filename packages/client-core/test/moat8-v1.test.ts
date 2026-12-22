import { getEventListeners } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccountAccessSuspendedError,
  BackendError,
  EnrollmentError,
  FatalBackendError,
  createMoat8V1Backend,
} from "@moat8/client-core";
import type { CoreEvent, Moat8V1Options, VaultBackend, VaultBackendFactory } from "@moat8/client-core";
import { FakeClock, restartingServer, testClient, until, within } from "./support/harness.js";

/**
 * And the first written against a
 * server in this repository.
 *
 * The wire it speaks is pinned by `@moat8/contract`, strictly, so this file is not about field
 * names. It is about the three places where the same HTTP means something different here than it
 * did on the prototype: a `503` that is an answer rather than a fault, a `413` that is permanent,
 * and paths that no longer name a Vault.
 */

/**
 * A Setup code in the shape the dashboard actually hands out: `M8-XXXX-XXXX-XXXX`, the display
 * form of the twelve canonical characters. Fixtures use it rather than a bare twelve so that what
 * this suite asserts about the wire is what a person's paste really looks like.
 */
const SETUP_CODE = "M8-4F2K-9QX7-K4TP";
/** Well-formed and simply not a code this server knows — what a mistyped paste looks like. */
const UNKNOWN_SETUP_CODE = "M8-ZZZZ-ZZZZ-ZZZZ";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function harness(responses: Array<Response | (() => Response | Promise<Response>)>) {
  const calls: Call[] = [];
  const clock = new FakeClock();
  const queue = [...responses];

  const factory: VaultBackendFactory = createMoat8V1Backend({
    baseUrl: "https://api.moat8.test",
    clock,
    random: () => 0,
    fetch: async (url, init) => {
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      );
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers,
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null,
      });
      const next = queue.shift();
      if (!next) throw new Error(`unexpected request to ${url}`);
      return typeof next === "function" ? next() : next;
    },
  });

  const events: CoreEvent[] = [];
  const backend: VaultBackend = factory.connect({
    baseUrl: "https://api.moat8.test",
    token: "moat8_device_secret",
    vaultId: "019fcd00-0000-7000-8000-00000000v1t",
    client: testClient,
    onEvent: (event) => events.push(event),
  });

  return { factory, backend, calls, clock, events };
}

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("a download that misses the Delivery Buffer", () => {
  it("makes exactly one request and does not retry it", async () => {
    // **The trap this adapter exists to avoid.** `503` is a retryable status everywhere else in the
    // client, and on this server a `503` from a download is the *normal* answer for a Buffer miss. Pointing the old adapter at this server unchanged turns every miss into six
    // exponential retries honouring `Retry-After` — minutes of silent stalling per file, on a path
    // that is expected to be taken often.
    const { backend, calls, clock } = harness([
      json({ error: "content_unavailable", message: "not in the Buffer" }, {
        status: 503,
        headers: { "retry-after": "120" },
      }),
    ]);

    const download = await backend.downloadFile("fixture/absent.md");

    expect(download).toEqual({ outcome: "missing" });
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });

  it("still treats a 503 on the pulse as the transient fault it is", async () => {
    // The status is not the meaning. On a route that has no "the content is not here" answer, a
    // `503` is exactly what it says, and backing off is right.
    const { backend, calls } = harness([
      json({ error: "request_failed", message: "restarting" }, { status: 503 }),
      json({
        status: "up_to_date",
        manifest_version: "7",
        refresh: { state: "idle", reused: false, last_refresh_at: null },
        pulse_interval_seconds: 45,
        retry_after_seconds: null,
      }),
    ]);

    const pulse = await backend.pulse({ manifestVersion: "7" });

    expect(calls).toHaveLength(2);
    expect(pulse.status).toBe("up_to_date");
  });
});

/**
 * The two refusals a retry cannot fix.
 *
 * Everything else this client meets is either an answer or a fault, and both are survivable by
 * asking again. These are neither: the server has decided it will not serve this caller until a
 * *person* does something. They are therefore branched on **the code inside the envelope**, not on
 * the bare status — a `426` is also what a proxy answers, and acting on the status alone would let
 * a middlebox switch a fleet into "you must update".
 */
describe("refusals a retry cannot fix", () => {
  it("turns 426 + client_too_old into a fatal error carrying the floor", async () => {
    const { backend, calls, clock } = harness([
      json(
        {
          error: "client_too_old",
          message: "This client is too old to talk to this server",
          details: { minimum_client_version: "1.5.0" },
        },
        { status: 426 },
      ),
    ]);

    const error = await backend.pulse({ manifestVersion: null }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FatalBackendError);
    expect(error).toMatchObject({ reason: "client-too-old", minimumVersion: "1.5.0" });
    // Not retried, and not backed off: there is nothing on the other side of a wait.
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });

  it("treats a bare 426 from a middlebox as an ordinary failure", async () => {
    // `426 Upgrade Required` is a real HTTP status with an unrelated meaning, and a proxy is
    // entitled to send it. Only the envelope's code is this server speaking.
    const { backend } = harness([new Response("<html>upgrade required</html>", { status: 426 })]);

    const error = await backend.pulse({ manifestVersion: null }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BackendError);
    expect(error).not.toBeInstanceOf(FatalBackendError);
  });

  it("turns 401 into one honest answer: this Device is not enrolled any more", async () => {
    // Revoked, mistyped and unknown tokens are one answer on the wire, deliberately, and the
    // client cannot tell them apart. So it says the only true thing and stops.
    const { backend } = harness([json({ error: "unauthorized", message: "no" }, { status: 401 })]);

    const error = await backend.fetchManifest({}).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FatalBackendError);
    expect(error).toMatchObject({ reason: "enrollment-rejected" });
  });

  it("leaves enrollment's own 401 alone — a bad Setup code is not a dead Device", async () => {
    const { factory } = harness([json({ error: "unauthorized", message: "no" }, { status: 401 })]);

    const error = await factory.enroll(UNKNOWN_SETUP_CODE, testClient).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EnrollmentError);
    expect(error).not.toBeInstanceOf(FatalBackendError);
  });

  it("gives enrollment the same version refusal as every other call, floor included", async () => {
    // The floor covers redeem too — the earliest moment to say "update first" — and a frontend
    // should not have to recognise it twice, once as a raw status and once as a refusal.
    const { factory, calls } = harness([
      json(
        { error: "client_too_old", message: "too old", details: { minimum_client_version: "1.5.0" } },
        { status: 426 },
      ),
    ]);

    const error = await factory.enroll(SETUP_CODE, testClient).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FatalBackendError);
    expect(error).toMatchObject({ reason: "client-too-old", minimumVersion: "1.5.0" });
    expect(calls).toHaveLength(1);
  });
});

describe("request shape", () => {
  it("presents the Device token and identifies this install on every call", async () => {
    const { backend, calls } = harness([json(emptyPage)]);

    await backend.fetchManifest({});

    expect(calls[0]?.headers["authorization"]).toBe("Bearer moat8_device_secret");
    expect(calls[0]?.headers["x-moat8-client-id"]).toBe(testClient.id);
    expect(calls[0]?.headers["x-moat8-client-name"]).toBe(testClient.name);
    expect(calls[0]?.headers["x-moat8-client-platform"]).toBe(testClient.platform);
    // The header the server's version floor reads — the one that turns "we asked everyone to
    // reinstall" into something enforced rather than requested.
    expect(calls[0]?.headers["x-moat8-client-version"]).toBe(testClient.version);
    expect(calls[0]?.headers["x-moat8-client-kind"]).toBe("cli");
  });

  it("names no Vault in any path — the token is what says whose Vault this is", async () => {
    const { backend, calls } = harness([
      json(emptyPage),
      json(pulseBody),
      json({ results: [], retry_after_seconds: null }),
      new Response("bytes", { status: 200 }),
      json({ revoked: true }),
    ]);

    await backend.fetchManifest({ cursor: "Zml4dHVyZQ" });
    await backend.pulse({ manifestVersion: null });
    await backend.prepare({ paths: ["fixture/a.md"] });
    await backend.downloadFile("fixture/a.md");
    await backend.revokeSelf();

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET https://api.moat8.test/api/device/manifest?cursor=Zml4dHVyZQ",
      "POST https://api.moat8.test/api/device/pulse",
      "POST https://api.moat8.test/api/device/prepare",
      "GET https://api.moat8.test/api/device/files/download?path=fixture%2Fa.md",
      "POST https://api.moat8.test/api/device/revoke",
    ]);
  });
});

describe("fetchManifest", () => {
  it("maps the four fields the wire carries and asks for no page size", async () => {
    const { backend, calls } = harness([
      json({
        items: [{ path: "fixture/a.md", content_hash: "hash-1", size_bytes: 12, kind: "note" }],
        next_cursor: "Zml4dHVyZS9hLm1k",
        manifest_version: "7",
      }),
    ]);

    const page = await backend.fetchManifest({});

    expect(page).toEqual({
      items: [{ path: "fixture/a.md", contentHash: "hash-1", sizeBytes: 12, kind: "note" }],
      nextCursor: "Zml4dHVyZS9hLm1k",
      manifestVersion: "7",
    });
    // The server refuses a `limit` above its ceiling rather than clamping it, so asking for exactly
    // today's maximum is how one lowered ceiling bricks every shipped install.
    expect(calls[0]?.url).toBe("https://api.moat8.test/api/device/manifest");
  });

  it("refuses a page in the prototype's shape rather than half-reading it", async () => {
    const { backend } = harness([json({ items: [{ path: "a.md", title: "Hello" }], nextCursor: "c2" })]);

    await expect(backend.fetchManifest({})).rejects.toBeInstanceOf(BackendError);
  });
});

describe("pulse", () => {
  it("sends the version it holds and maps the answer the loop acts on", async () => {
    const { backend, calls } = harness([
      json({
        status: "behind",
        manifest_version: "8",
        refresh: { state: "running", reused: true, last_refresh_at: "2026-07-23T12:00:00.000Z" },
        pulse_interval_seconds: 45,
        retry_after_seconds: 60,
      }),
    ]);

    const pulse = await backend.pulse({ manifestVersion: "7" });

    expect(calls[0]?.body).toEqual({
      manifest_version: "7",
      platform: testClient.platform,
      version: testClient.version,
    });
    expect(pulse).toEqual({
      supported: true,
      status: "behind",
      manifestVersion: "8",
      refresh: { state: "running", reused: true, lastRefreshAt: "2026-07-23T12:00:00.000Z" },
      pulseIntervalSeconds: 45,
      retryAfterSeconds: 60,
    });
  });

  it("never reports itself unsupported — this server has the endpoint", async () => {
    const { backend } = harness([json({ error: "not_found", message: "no" }, { status: 404 })]);

    // The legacy adapter degrades to a local timer on a `404`, because that server might predate
    // the pulse. Here a `404` is a wrong URL or a middlebox, and hiding it behind a five-minute
    // fallback would turn a misconfiguration into a Vault that merely feels slow.
    await expect(backend.pulse({ manifestVersion: null })).rejects.toBeInstanceOf(BackendError);
  });
});

describe("prepare", () => {
  it("sends the paths and returns the verdict per path", async () => {
    const { backend, calls } = harness([
      json({
        results: [
          { path: "fixture/present.md", outcome: "available" },
          { path: "fixture/absent.md", outcome: "queued", retry_after_seconds: 30 },
          { path: "fixture/never.md", outcome: "gone" },
        ],
        retry_after_seconds: 30,
      }),
    ]);

    const report = await backend.prepare({
      paths: ["fixture/present.md", "fixture/absent.md", "fixture/never.md"],
    });

    expect(calls[0]?.body).toEqual({
      paths: ["fixture/present.md", "fixture/absent.md", "fixture/never.md"],
    });
    expect(report).toEqual({
      results: [
        { path: "fixture/present.md", outcome: "available", retryAfterSeconds: null },
        { path: "fixture/absent.md", outcome: "queued", retryAfterSeconds: 30 },
        { path: "fixture/never.md", outcome: "gone", retryAfterSeconds: null },
      ],
      retryAfterSeconds: 30,
    });
  });

  it("passes a null interval through, so the caller knows there is nothing to wait for", async () => {
    const { backend } = harness([
      json({ results: [{ path: "a.md", outcome: "available" }], retry_after_seconds: null }),
    ]);

    expect((await backend.prepare({ paths: ["a.md"] })).retryAfterSeconds).toBeNull();
  });
});

describe("downloadFile", () => {
  it("streams the bytes", async () => {
    const { backend } = harness([new Response("file body", { status: 200 })]);

    const download = await backend.downloadFile("fixture/a.md");

    expect(download.outcome).toBe("streaming");
    if (download.outcome === "streaming") expect(await collect(download.stream)).toBe("file body");
  });

  it("reports a file over the limit as permanently undeliverable, with the server's number", async () => {
    const { backend, calls } = harness([
      json(
        {
          error: "file_too_large",
          message: "This file is larger than this server delivers",
          details: { size_bytes: 209_715_200, limit_bytes: 104_857_600 },
        },
        { status: 413 },
      ),
    ]);

    const download = await backend.downloadFile("fixture/huge.zip");

    // Not retried and not deferred: it is a product answer, not a wait.
    expect(download).toEqual({ outcome: "too-large", limitBytes: 104_857_600 });
    expect(calls).toHaveLength(1);
  });

  it("reports a path the Manifest does not have as gone", async () => {
    const { backend } = harness([json({ error: "not_found", message: "no such file" }, { status: 404 })]);

    expect(await backend.downloadFile("fixture/never.md")).toEqual({ outcome: "gone" });
  });

  it("still fails loudly on a status that means neither bytes nor an answer", async () => {
    const { backend, calls } = harness([json({ error: "forbidden", message: "no" }, { status: 403 })]);

    const error = await backend.downloadFile("fixture/a.md").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).status).toBe(403);
    expect((error as BackendError).retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

/**
 * **A stop reaches the network** — the precondition for a drain that meets a deadline.
 *
 * These run on the real clock and, where it matters, the real `fetch` against a local server: the
 * property is that the caller's signal gets *into* the platform's request and the transport's own
 * sleep, and a stub that merely pretended to honour it would prove nothing about either.
 */
describe("a stop", () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (!server) return;
    server.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    server = null;
  });

  /** A local server that hands every request to `handler` and answers only what it chooses to. */
  async function serve(handler: http.RequestListener): Promise<string> {
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function connect(baseUrl: string, options: Moat8V1Options = {}, onEvent?: (event: CoreEvent) => void) {
    return createMoat8V1Backend({ baseUrl, ...options }).connect({
      baseUrl,
      token: "moat8_device_secret",
      vaultId: "019fcd00-0000-7000-8000-00000000v1t",
      client: testClient,
      ...(onEvent ? { onEvent } : {}),
    });
  }

  it("cuts a request that is in flight, and neither retries it nor calls it a server error", async () => {
    const received: string[] = [];
    // Accepts the request and never answers it: a server wedged mid-deploy.
    const baseUrl = await serve((request) => received.push(request.url ?? ""));
    const controller = new AbortController();

    const pending = connect(baseUrl).fetchManifest({}, { signal: controller.signal }).catch((e: unknown) => e);
    await until(() => received.length === 1);
    controller.abort();
    const error = await within(pending);

    expect(error).not.toBeInstanceOf(BackendError);
    expect(error).toMatchObject({ name: "AbortError" });
    expect(received).toHaveLength(1);
  });

  it("cuts a download whose body stopped arriving", async () => {
    // Headers and the first bytes, then silence with the socket held open — the stall that has no
    // deadline of its own anywhere in the client.
    const baseUrl = await serve((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.write("first half");
    });
    const controller = new AbortController();

    const download = await connect(baseUrl).downloadFile("fixture/a.md", { signal: controller.signal });
    if (download.outcome !== "streaming") throw new Error(`expected a stream, got ${download.outcome}`);
    const body = download.stream[Symbol.asyncIterator]();
    expect(Buffer.from((await body.next()).value as Uint8Array).toString("utf8")).toBe("first half");
    const rest = body.next().catch((e: unknown) => e);
    controller.abort();

    expect(await within(rest)).toMatchObject({ name: "AbortError" });
  });

  it("cuts a Retry-After wait short, and does not ask again on the way out", async () => {
    // The real clock, and the longest wait the transport honours: without the stop this test sleeps
    // for two minutes and vitest kills it.
    const server = restartingServer();
    const retries: CoreEvent[] = [];
    const backend = connect("https://api.moat8.test", { fetch: server.fetch }, (event) => retries.push(event));
    const controller = new AbortController();

    const pending = backend.pulse({ manifestVersion: null }, { signal: controller.signal }).catch((e: unknown) => e);
    await until(() => retries.length === 1);
    controller.abort();
    const error = await within(pending);

    expect(retries).toEqual([expect.objectContaining({ type: "http:retry", waitMs: 120_000 })]);
    expect(error).not.toBeInstanceOf(BackendError);
    expect(error).toMatchObject({ name: "AbortError" });
    expect(server.requests).toBe(1);
  });

  it("does not leave a request behind on a stop that outlives it", async () => {
    // The loop's signal lives as long as the Device runs, and a first sync sends one request per
    // file under it. `fetch` keeps its hold on a signal until garbage collection reclaims the
    // request, so handing it the loop's own would pile one listener per request onto it — and Node
    // warns of a leak at 1 500, in the log of a run that was never stopped at all.
    const baseUrl = await serve((request, response) => {
      if (request.url?.startsWith("/api/device/files/download")) {
        response.writeHead(200, { "content-type": "application/octet-stream" }).end("file body");
      } else {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(emptyPage));
      }
    });
    const backend = connect(baseUrl);
    const { signal } = new AbortController();

    for (let i = 0; i < 5; i += 1) {
      await backend.fetchManifest({}, { signal });
      const download = await backend.downloadFile("fixture/a.md", { signal });
      if (download.outcome === "streaming") await collect(download.stream);
    }

    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("stops rather than answering, when the stop lands while a non-byte answer is still being read", async () => {
    // A `404` whose body never finishes: the answer is known from the status, but the stop landed
    // first, and a stop comes back as a stop — not as a file the pass would count as gone.
    const baseUrl = await serve((_request, response) => {
      response.writeHead(404, { "content-type": "application/json" });
      response.write('{"error":"not_found",');
    });
    const controller = new AbortController();
    // 20 ms after the server has the request is ample for the headers to cross loopback. Were they
    // late, the stop would land in flight instead and this would pass without reaching the path it
    // is about — it was red on exactly that path before the fix, which is the evidence it reaches it.
    const received = new Promise<void>((resolve) => server?.once("request", () => setTimeout(resolve, 20)));

    const pending = connect(baseUrl).downloadFile("fixture/a.md", { signal: controller.signal }).catch((e: unknown) => e);
    await received;
    controller.abort();

    expect(await within(pending)).toMatchObject({ name: "AbortError" });
  });

  it("sends nothing at all once the caller has already stopped", async () => {
    const { backend, calls } = harness([json(emptyPage)]);
    const controller = new AbortController();
    controller.abort();

    const error = await backend.fetchManifest({}, { signal: controller.signal }).catch((e: unknown) => e);

    expect(error).toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(0);
  });
});

describe("enroll", () => {
  it.each(["cli", "desktop"] as const)("reports stable %s kind and version at enrollment and on later requests", async (kind) => {
    const client = { ...testClient, kind, name: "user-chosen name", version: "1.2.3-dev.42" };
    const { factory, calls } = harness([
      json({ access_token: "moat8_device_secret", vault_id: "019fcd00-0000-7000-8000-000000000001" }),
      json(emptyPage),
    ]);
    const enrolled = await factory.enroll(SETUP_CODE, client);
    const backend = factory.connect({ baseUrl: "https://api.moat8.test", token: enrolled.deviceToken, vaultId: enrolled.vaultId, client });
    await backend.fetchManifest({});
    for (const call of calls) {
      expect(call.headers).toMatchObject({
        "x-moat8-client-kind": kind,
        "x-moat8-client-version": "1.2.3-dev.42",
      });
    }
  });

  it("redeems a Setup code, naming this install so a person can tell their Devices apart", async () => {
    const { factory, calls } = harness([
      json({ access_token: "moat8_device_secret", vault_id: "019fcd00-0000-7000-8000-00000000v1t" }),
    ]);

    const enrolled = await factory.enroll(SETUP_CODE, testClient);

    expect(calls[0]?.url).toBe("https://api.moat8.test/api/device/redeem");
    expect(calls[0]?.body).toEqual({ code: SETUP_CODE, device_name: testClient.name });
    expect(enrolled).toEqual({
      deviceToken: "moat8_device_secret",
      vaultId: "019fcd00-0000-7000-8000-00000000v1t",
    });
  });

  /**
   * **The display form goes on the wire exactly as the person pasted it**, hyphens and all.
   *
   * The dashboard hands out `M8-XXXX-XXXX-XXXX`; the canonical code underneath is the twelve
   * alphabet characters, and turning one into the other is the *server's* job — it uppercases,
   * drops everything outside `[0-9A-Z]`, and strips a leading `M8` only when fourteen characters
   * remain (`M` and `8` are themselves alphabet members, so an unconditional strip would eat two
   * characters of a legitimate code).
   *
   * A client that "helpfully" normalised here would be a second implementation of that rule, free
   * to drift from the one that decides. So the adapter trims the paste's whitespace and touches
   * nothing else — case included, because a person who typed it in lower case is right and the
   * server is the one that knows it.
   */
  it("sends the pasted code untouched apart from surrounding whitespace", async () => {
    const { factory, calls } = harness([
      json({ access_token: "moat8_device_secret", vault_id: "019fcd00-0000-7000-8000-00000000v1t" }),
    ]);

    await factory.enroll("  m8-4f2k-9qx7-k4tp\n", testClient);

    expect((calls[0]?.body as { code: string }).code).toBe("m8-4f2k-9qx7-k4tp");
  });

  it("turns the server's deliberately vague 401 into advice a person can act on", async () => {
    // Unknown, expired and already-redeemed are one answer on the wire, on purpose — an
    // unauthenticated endpoint that told them apart would be an oracle for which codes exist.
    const { factory } = harness([json({ error: "unauthorized", message: "no" }, { status: 401 })]);

    const error = await factory.enroll(UNKNOWN_SETUP_CODE, testClient).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EnrollmentError);
    expect((error as Error).message).toContain("expired, or already used");
  });

  it("refuses an empty code without troubling the server", async () => {
    const { factory, calls } = harness([]);

    await expect(factory.enroll("   ", testClient)).rejects.toBeInstanceOf(EnrollmentError);
    expect(calls).toHaveLength(0);
  });

  /**
   * **A `429` is answered once, in words, and never by knocking again**.
   *
   * `429` is in the transport's retryable set and its `Retry-After` is honoured up to two minutes,
   * so without the passthrough this one response would become six requests spread over several
   * minutes of silence — each of them another knock on a door that has just been closed, and the
   * person who typed the code watching a terminal do nothing. The single `calls` assertion is the
   * whole property.
   */
  it("treats a throttled enrollment as an answer, not as a fault to retry", async () => {
    const { factory, calls } = harness([
      json(
        { error: "rate_limited", message: "no", details: { retry_after_seconds: 42 } },
        { status: 429, headers: { "retry-after": "42" } },
      ),
    ]);

    const error = await factory.enroll(UNKNOWN_SETUP_CODE, testClient).catch((e: unknown) => e);

    expect(calls).toHaveLength(1);
    expect(error).toBeInstanceOf(EnrollmentError);
    // The seconds the server named, and — the point of `rate_limited` being its own code — no
    // suggestion that anything is wrong with the Setup code.
    expect((error as Error).message).toContain("Wait 42 seconds");
    expect((error as Error).message).toContain("still good");
    expect((error as Error).message).not.toContain("expired, or already used");
  });

  it("still says something useful when the server named no wait", async () => {
    const { factory } = harness([json({ error: "rate_limited", message: "no" }, { status: 429 })]);

    const error = await factory.enroll(UNKNOWN_SETUP_CODE, testClient).catch((e: unknown) => e);

    expect((error as Error).message).toContain("Wait a moment");
  });
});

describe("revokeSelf", () => {
  it("asks the server to destroy this Device's own token", async () => {
    const { backend, calls } = harness([json({ revoked: true })]);

    await backend.revokeSelf();

    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers["authorization"]).toBe("Bearer moat8_device_secret");
  });

  it("never throws — a server that cannot be reached must not stop a person disconnecting", async () => {
    const { backend } = harness([json({ error: "unauthorized", message: "no" }, { status: 401 })]);

    await expect(backend.revokeSelf()).resolves.toBeUndefined();
  });
});

const emptyPage = { items: [], next_cursor: null, manifest_version: "0" };

const pulseBody = {
  status: "up_to_date",
  manifest_version: "0",
  refresh: { state: "idle", reused: false, last_refresh_at: null },
  pulse_interval_seconds: 45,
  retry_after_seconds: null,
};

async function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}


describe("Platform access suspension", () => {
  it.each(["pulse", "manifest", "prepare", "download", "instructions"])("maps %s refusal to recoverable suspension without retry", async (operation) => {
    const { backend, calls, clock } = harness([json({
      error: "platform_access_required",
      message: "Platform access has ended",
      details: { reason: "trial_expired", settings_path: "/app/account", retry_after_seconds: 60 },
    }, { status: 402 })]);
    const request = operation === "pulse" ? backend.pulse({ manifestVersion: null })
      : operation === "manifest" ? backend.fetchManifest({})
      : operation === "prepare" ? backend.prepare({ paths: ["a.md"] })
      : operation === "instructions" ? backend.fetchInstructions!({})
      : backend.downloadFile("a.md");
    await expect(request).rejects.toBeInstanceOf(AccountAccessSuspendedError);
    await expect(request).rejects.toMatchObject({
      reason: "trial_expired", settingsUrl: "https://api.moat8.test/app/account", retryAfterSeconds: 60,
    });
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });
});

it("fetches a complete instructions snapshot through the authenticated Device HTTP adapter", async () => {
  const snapshot = { version: "guide-1", files: [
    { path: "AGENTS.md", content: "Vault instructions" },
    { path: "CLAUDE.md", content: "@AGENTS.md\n" },
  ] };
  const { backend, calls } = harness([json(snapshot)]);
  expect(await backend.fetchInstructions?.()).toEqual(snapshot);
  expect(calls[0]?.url).toBe("https://api.moat8.test/api/device/instructions");
  expect(calls[0]?.headers["authorization"]).toBe("Bearer moat8_device_secret");
});

it("reads the optional instruction version while accepting older pulse replies", async () => {
  const { backend } = harness([json({ ...pulseBody, instructions_version: "guide-2" }), json(pulseBody)]);
  expect((await backend.pulse({ manifestVersion: null })).instructionsVersion).toBe("guide-2");
  expect((await backend.pulse({ manifestVersion: null })).instructionsVersion).toBeUndefined();
});

it("bounds instruction response bytes before JSON parsing and cancels an oversized stream", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1)); },
    cancel() { cancelled = true; },
  });
  const { backend, calls } = harness([new Response(body)]);
  await expect(backend.fetchInstructions?.()).rejects.toBeInstanceOf(BackendError);
  expect(cancelled).toBe(true);
  expect(calls).toHaveLength(1);
});

it("does not retry transient instruction HTTP errors and retains fatal auth semantics", async () => {
  const { backend, calls } = harness([
    json({ error: "internal_error", message: "temporary" }, { status: 503 }),
    json({ error: "unauthorized", message: "revoked" }, { status: 401 }),
  ]);
  await expect(backend.fetchInstructions?.()).rejects.toBeInstanceOf(BackendError);
  await expect(backend.fetchInstructions?.()).rejects.toBeInstanceOf(FatalBackendError);
  expect(calls).toHaveLength(2);
});
