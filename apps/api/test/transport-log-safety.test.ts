import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { type Authorizer, FetchHttpTransport, HttpResponseError } from "../src/modules/ingestion/transport.js";

/**
 * **A provider URL is user data, and `message` is a log line**.
 *
 * `HttpResponseError.message` is what every classifier falls back to when a provider body carries
 * no message of its own, and from there it reaches the aggregator. A Google path names the object:
 * `/drive/v3/files/<fileId>`, `/messages/<messageId>`, `/calendars/<address>` — the last of which
 * is the person's own email. The whole URL stays on `request.url`, which the classifiers read and
 * none of them print.
 */
describe("HttpResponseError.message names the origin, never the path", () => {
  const response = { status: 404, headers: {}, body: null } as never;

  it("keeps the file id of a Drive URL out of the message, and on the request", () => {
    const url = "https://www.googleapis.com/drive/v3/files/1AbCdEfGhIjK/export?mimeType=application/pdf";

    const error = new HttpResponseError({ method: "GET", url }, response);

    expect(error.message).toBe("GET https://www.googleapis.com answered 404");
    expect(error.message).not.toContain("1AbCdEfGhIjK");
    expect(error.message).not.toContain("mimeType");
    // The classifiers read this and never print it — losing it would blind them.
    expect(error.request.url).toBe(url);
  });

  it("keeps a calendar address out of the message — a calendarId is an email", () => {
    const error = new HttpResponseError(
      { method: "GET", url: "https://www.googleapis.com/calendar/v3/calendars/alice%40example.com/events" },
      response,
    );

    expect(error.message).not.toContain("alice");
    expect(error.message).not.toContain("example.com/calendar");
  });

  it("says so rather than throwing when the URL will not parse", () => {
    // Unreachable through the adapter, which builds the URL — but an error constructor that throws
    // would replace the failure being reported with a second one.
    const error = new HttpResponseError({ method: "GET", url: "not a url" }, response);

    expect(error.message).toBe("GET (unparseable url) answered 404");
  });
});

/**
 * **A signer that rewrites the path**.
 *
 * The Bot API wants its credential in the path — `https://api.telegram.org/bot<token>/<method>` —
 * so `telegramPairing` is the first AuthKind whose signing changes the URL rather than adding a
 * header. Everything outside the transport addresses the tokenless URL; these cases are what keeps
 * the token inside the one closure that holds it, whatever the far end or `fetch` does.
 *
 * Every assertion walks `message`, `stack` and the whole `cause` chain, because a thrown value is a
 * log line in waiting and a `cause` is printed by Node's inspector.
 */
describe("a path-signing Telegram request keeps its token inside the transport", () => {
  // Synthetic, and shaped like a Bot API token so the signer admits it.
  const BOT_ID = "5550000001";
  const SECRET_HALF = "AAsyntheticTokenForTestsOnly_0123-xyz";
  const TOKEN = `${BOT_ID}:${SECRET_HALF}`;
  const TELEGRAM: AuthKind = { kind: "telegramPairing", apiHosts: ["api.test"] };
  const UNSIGNED = "https://api.test/getMe";

  function transportWith(fetchImpl: typeof fetch, authorize: Authorizer = tokenAuthorizer(TELEGRAM, TOKEN)) {
    // A stubbed `fetch` is not a network, so the resolver is stubbed beside it: `api.test` is registered nowhere, and a wildcard resolver answers
    // it with something the address policy refuses.
    return new FetchHttpTransport({ allowedHosts: ["api.test"], authorize, fetchImpl, resolveImpl: async () => [{ address: "203.0.113.9", family: 4 }] });
  }

  /**
   * Every string a log line could be built from: what Node's inspector prints for the error (which
   * is what a logger handed it prints, `cause` chain included), and every string reachable through
   * its own properties — `message`, `stack`, `cause` and anything else — however deep.
   */
  function everyPrintableOf(thrown: unknown): string[] {
    const found: string[] = [inspect(thrown, { depth: 8 }), String(thrown)];
    const seen = new Set<object>();
    const visit = (value: unknown, depth: number): void => {
      if (typeof value === "string") found.push(value);
      if (value === null || typeof value !== "object" || depth > 8 || seen.has(value)) return;
      seen.add(value);
      for (const key of Object.getOwnPropertyNames(value)) {
        visit((value as Record<string, unknown>)[key], depth + 1);
      }
    };
    visit(thrown, 0);
    return found;
  }

  function expectNoneOf(thrown: unknown, secrets: readonly string[]): void {
    const leaking = everyPrintableOf(thrown).filter((line) => secrets.some((secret) => line.includes(secret)));
    expect(leaking).toEqual([]);
  }

  const expectNoToken = (thrown: unknown): void => expectNoneOf(thrown, [TOKEN, SECRET_HALF]);

  const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => {
        throw new Error("expected the request to fail");
      },
      (error: unknown) => error,
    );

  it("sends the token in the path and no authorization header", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const transport = transportWith(async (input, init) => {
      seen.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    });

    await transport.send({ method: "POST", url: UNSIGNED, headers: { "content-type": "application/json" }, body: "{}" });

    expect(seen).toEqual([
      { url: `https://api.test/bot${TOKEN}/getMe`, headers: { "content-type": "application/json" } },
    ]);
  });

  it("answers a 3xx with an error that names the origin and carries the tokenless URL", async () => {
    const transport = transportWith(async () => new Response(null, { status: 302 }));

    const thrown = await rejectionOf(transport.send({ method: "POST", url: UNSIGNED }));

    expect(thrown).toBeInstanceOf(HttpResponseError);
    expect((thrown as HttpResponseError).message).toBe("POST https://api.test answered 302");
    // What the budget, its 429 line and every classifier see: the URL the caller addressed.
    expect((thrown as HttpResponseError).request.url).toBe(UNSIGNED);
    expectNoToken(thrown);
  });

  it.each([
    ["moves the host", `https://elsewhere.test/bot${TOKEN}/getMe`, "elsewhere.test"],
    ["moves the port", `https://api.test:8443/bot${TOKEN}/getMe`, "api.test:8443"],
    ["downgrades the protocol", `http://api.test/bot${TOKEN}/getMe`, "api.test"],
  ])("refuses a signer that %s as a disallowed destination, before a socket opens", async (_, signedUrl, host) => {
    let fetched = 0;
    const transport = transportWith(
      async () => {
        fetched += 1;
        return new Response("{}", { status: 200 });
      },
      (request) => ({ ...request, url: signedUrl }),
    );

    const thrown = await rejectionOf(transport.send({ method: "POST", url: UNSIGNED }));

    expect(thrown).toMatchObject({ name: "DestinationNotAllowed" });
    expect((thrown as Error).message).toContain(host);
    expect((thrown as Error).message).not.toContain("/getMe");
    expectNoToken(thrown);
    expect(fetched).toBe(0);
  });

  it("rethrows a fetch rejection that quotes the URL it was handed as a transport failure that does not", async () => {
    // Node's own fetch does exactly this for a URL it cannot parse: `Failed to parse URL from <url>`.
    const transport = transportWith(async (input) => {
      throw new TypeError(`Failed to parse URL from ${String(input)}`, {
        cause: new Error(`Invalid URL: ${String(input)}`),
      });
    });

    const thrown = await rejectionOf(transport.send({ method: "POST", url: UNSIGNED }));

    expect(thrown).toMatchObject({ name: "TransportFailure", message: "POST https://api.test failed: TypeError" });
    expect((thrown as Error).cause).toBeUndefined();
    expectNoToken(thrown);
  });

  it("keeps undici's error code on a dropped socket, and nothing else it said", async () => {
    const transport = transportWith(async (input) => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error(`other side closed while writing ${String(input)}`), { code: "UND_ERR_SOCKET" }),
      });
    });

    const thrown = await rejectionOf(transport.send({ method: "POST", url: UNSIGNED }));

    expect(thrown).toMatchObject({
      name: "TransportFailure",
      message: "POST https://api.test failed: TypeError",
      failedWith: "TypeError",
      code: "UND_ERR_SOCKET",
    });
    expectNoToken(thrown);
  });

  it("scrubs a rejection from the body stream the same way", async () => {
    const transport = transportWith(
      async (input) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError(`terminated while reading ${String(input)}`));
            },
          }),
          { status: 200 },
        ),
    );

    const thrown = await rejectionOf(transport.send({ method: "POST", url: UNSIGNED }));

    expect(thrown).toMatchObject({ name: "TransportFailure", message: "POST https://api.test failed: TypeError" });
    expectNoToken(thrown);
  });

  it("leaves a response that is too large as it is, for the boot tooth and the classifiers", async () => {
    const transport = new FetchHttpTransport({
      allowedHosts: ["api.test"],
      authorize: tokenAuthorizer(TELEGRAM, TOKEN),
      maxResponseBytes: 4,
      resolveImpl: async () => [{ address: "203.0.113.9", family: 4 }],
      fetchImpl: async () => new Response("more than four bytes", { status: 200 }),
    });

    const thrown = await rejectionOf(transport.send({ method: "POST", url: UNSIGNED }));

    expect(thrown).toMatchObject({ name: "ResponseTooLarge" });
  });

  it("leaves a header signer's rejection untouched: only a path-signer's is rewritten", async () => {
    // Drive, Gmail, Calendar and Slack fail exactly as they did before path signing existed.
    const original = new TypeError("fetch failed");
    const transport = transportWith(
      async () => {
        throw original;
      },
      tokenAuthorizer({ kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: ["api.test"] }, "a-key"),
    );

    const thrown = await rejectionOf(transport.send({ method: "GET", url: UNSIGNED }));

    expect(thrown).toBe(original);
  });

  it.each([
    ["a slash", `${BOT_ID}:AAsecret/../../elsewhere`, "AAsecret"],
    ["a query", `${BOT_ID}:AAsecret?x=1`, "AAsecret"],
    ["a fragment", `${BOT_ID}:AAsecret#frag`, "AAsecret"],
    ["a percent-escape", `${BOT_ID}:AAsecret%2Fx`, "AAsecret"],
    ["dots", `${BOT_ID}:AA.secret`, "AA.secret"],
    ["whitespace", `${BOT_ID}:AA secret`, "AA secret"],
    ["a trailing newline", `${BOT_ID}:AAsecret\n`, "AAsecret"],
    ["an empty secret half", `${BOT_ID}:`, BOT_ID],
    ["an empty id half", ":AAsecret", "AAsecret"],
    ["no colon", `${BOT_ID}AAsecret`, "AAsecret"],
    ["a non-digit id", `55a:AAsecret`, "AAsecret"],
  ])("refuses a token with %s when the signer is built, naming no part of it", (_, token, part) => {
    // Refused while the signer is being built — so no transport can be built with it, and there is
    // nothing that could send a request at all.
    let thrown: unknown;
    try {
      tokenAuthorizer(TELEGRAM, token);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ name: "UnusableCredential" });
    expectNoneOf(thrown, [token, part]);
  });

  it("refuses a signer whose URL does not parse, without quoting it", async () => {
    const transport = transportWith(
      async () => new Response("{}", { status: 200 }),
      (request) => ({ ...request, url: `bot${TOKEN} is not a url` }),
    );

    const thrown = await rejectionOf(transport.send({ method: "POST", url: UNSIGNED }));

    expect(thrown).toMatchObject({ name: "DestinationNotAllowed" });
    expectNoToken(thrown);
  });
});
