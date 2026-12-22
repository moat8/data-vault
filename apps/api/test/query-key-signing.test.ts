import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { FetchHttpTransport, HttpResponseError } from "../src/modules/ingestion/transport.js";

/**
 * **A key in a query parameter stays inside the transport**. The signer writes it into
 * the URL `fetch` is handed; everything else addresses the tokenless URL. Same net as the Bot API's
 * path signing in `transport-log-safety.test.ts`, one signer over.
 */
describe("a query-signing request keeps its key inside the transport", () => {
  const KEY = "123456789012345678901234"; // synthetic
  const FLEX: AuthKind = { kind: "apiKey", queryParameter: "t", apiHosts: ["api.test"] };
  const UNSIGNED = "https://api.test/SendRequest?q=7&v=3";

  const transportWith = (fetchImpl: typeof fetch) =>
    new FetchHttpTransport({
      allowedHosts: ["api.test"],
      authorize: tokenAuthorizer(FLEX, KEY),
      fetchImpl,
      resolveImpl: async () => [{ address: "203.0.113.9", family: 4 }],
    });

  const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => {
        throw new Error("expected the request to fail");
      },
      (error: unknown) => error,
    );

  const expectNoKey = (thrown: unknown): void => {
    const printed = [inspect(thrown, { depth: 8 }), String(thrown), (thrown as Error).stack ?? ""];
    expect(printed.filter((line) => line.includes(KEY))).toEqual([]);
  };

  it("sends the key as the declared parameter and no authorization header", async () => {
    const seen: { url: string; headers: unknown }[] = [];
    const transport = transportWith(async (input, init) => {
      seen.push({ url: String(input), headers: init?.headers });
      return new Response("{}", { status: 200 });
    });

    await transport.send({ method: "GET", url: UNSIGNED });

    expect(seen).toEqual([{ url: `${UNSIGNED}&t=${KEY}`, headers: undefined }]);
  });

  it("answers an HTTP failure with an error that carries the tokenless URL", async () => {
    const transport = transportWith(async () => new Response("<Error/>", { status: 500 }));

    const thrown = await rejectionOf(transport.send({ method: "GET", url: UNSIGNED }));

    expect(thrown).toBeInstanceOf(HttpResponseError);
    expect((thrown as HttpResponseError).request.url).toBe(UNSIGNED);
    expectNoKey(thrown);
  });

  it("rethrows a fetch rejection that quotes the URL as a failure that does not", async () => {
    const transport = transportWith(async (input) => {
      throw new TypeError(`Failed to parse URL from ${String(input)}`, { cause: new Error(`Invalid URL: ${String(input)}`) });
    });

    const thrown = await rejectionOf(transport.send({ method: "GET", url: UNSIGNED }));

    expect(thrown).toMatchObject({ name: "TransportFailure", message: "GET https://api.test failed: TypeError" });
    expect((thrown as Error).cause).toBeUndefined();
    expectNoKey(thrown);
  });
});

describe("an apiKey declares one placement, never two", () => {
  it("does not compile a query parameter beside a header, a scheme or a basic-key encoding", () => {
    const declarations: AuthKind[] = [
      { kind: "apiKey", queryParameter: "t", apiHosts: ["api.test"] },
      // @ts-expect-error a key travels in a header or a query parameter, not both
      { kind: "apiKey", queryParameter: "t", header: "X-Key", apiHosts: ["api.test"] },
      // @ts-expect-error a scheme belongs to a header
      { kind: "apiKey", queryParameter: "t", scheme: "Bearer", apiHosts: ["api.test"] },
      // @ts-expect-error basic-key is a header encoding
      { kind: "apiKey", queryParameter: "t", encoding: { kind: "basic-key", password: "X" }, apiHosts: ["api.test"] },
    ];
    expect(declarations).toHaveLength(4);
  });
});
