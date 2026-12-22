import { type Server, createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TokenEndpointRefused,
  TokenEndpointUnavailable,
  exchangeAuthorizationCode,
  refreshAccessToken,
} from "../src/modules/connections/oauth-token-endpoint.js";
import { createOutboundAddressGuard } from "../src/platform/net/outbound-address-guard.js";
import { listenOnEphemeralPort } from "./support/ephemeral-server.js";

/**
 * **The token parser, where it lives**.
 *
 * Fathom has no `/me`: the one place it names the caller is an undocumented `user_id` in its token
 * response. The parser used to keep the four standard fields and drop the rest before any plugin saw
 * them. It now keeps the rest, untouched, as `otherFields` — and still refuses a 200 that carries no
 * `access_token`, because a provider that answers that is one we do not understand.
 *
 * Driven over a real loopback socket rather than a stubbed `fetch`, so the body goes through the same
 * `response.json()` a provider's does.
 */

describe("the token parser", () => {
  let server: Server;
  let url: string;
  /** What the next `/token` answers, as JSON. */
  let answer: { status: number; body: unknown } = { status: 200, body: {} };
  /** The most recent request's method, headers and raw body — what a provider actually received. */
  let received: { readonly headers: Record<string, string | undefined>; readonly body: string } | undefined;

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      request.on("end", () => {
        received = { headers: request.headers as Record<string, string | undefined>, body };
        response.writeHead(answer.status, { "content-type": "application/json" });
        response.end(JSON.stringify(answer.body));
      });
    });
    url = (await listenOnEphemeralPort(server, "the token parser's endpoint")).url;
  });

  afterAll(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );

  const guard = createOutboundAddressGuard({ allow: ["127.0.0.1/32"] });
  const client = { key: "test", clientId: "client-id", clientSecret: "client-secret" };

  const exchange = () =>
    exchangeAuthorizationCode({
      tokenEndpoint: `${url}/token`,
      client, guard,
      code: "code",
      codeVerifier: "verifier",
      redirectUri: "https://vault.test/api/oauth/callback",
    });

  it("refuses a 200 without an access_token, however much else it carries", async () => {
    answer = { status: 200, body: { refresh_token: "refresh", user_id: 987654, token_type: "Bearer" } };

    await expect(exchange()).rejects.toBeInstanceOf(TokenEndpointUnavailable);
  });

  it("refuses a 200 whose access_token is empty", async () => {
    answer = { status: 200, body: { access_token: "", user_id: 987654 } };

    await expect(exchange()).rejects.toBeInstanceOf(TokenEndpointUnavailable);
  });

  it("passes every field beyond the standard four through untouched", async () => {
    // Fathom's shape: Doorkeeper's `user_id`, `token_id` and `created_at` beside
    // the four. The nested object and the `null` are not Fathom's; they are here so *untouched*
    // means untouched — no stringifying, no flattening, no dropping a falsy value.
    answer = {
      status: 200,
      body: {
        access_token: "access",
        refresh_token: "refresh",
        expires_in: 86_400,
        scope: "public_api",
        token_type: "Bearer",
        user_id: 987654,
        token_id: 123,
        created_at: 1_757_500_000,
        team: { id: 7, name: "Acme", members: [1, 2] },
        nothing: null,
        flag: false,
      },
    };

    const token = await exchange();

    expect(token.otherFields).toStrictEqual({
      token_type: "Bearer",
      user_id: 987654,
      token_id: 123,
      created_at: 1_757_500_000,
      team: { id: 7, name: "Acme", members: [1, 2] },
      nothing: null,
      flag: false,
    });
    // The four are read into their own fields and are not repeated in the record — the access and
    // refresh tokens above all, which the record is handed to a plugin and they must never be.
    expect(token.accessToken).toBe("access");
    expect(token.refreshToken).toBe("refresh");
    expect(token.grantedScopes).toEqual(["public_api"]);
    expect(token.expiresAt).toBeInstanceOf(Date);
  });

  it("answers an empty record when the body carries only the standard fields", async () => {
    answer = { status: 200, body: { access_token: "access" } };

    const token = await exchange();

    expect(token.otherFields).toStrictEqual({});
  });

  it("keeps the other fields on a renewal too, where nothing reads them", async () => {
    // One parser serves both grants. Renewal ignores the record; it is the same shape so
    // that nothing about a renewal's answer depends on which POST produced it.
    answer = { status: 200, body: { access_token: "access", refresh_token: "rotated", user_id: 987654 } };

    const token = await refreshAccessToken({ tokenEndpoint: `${url}/token`, client, guard, refreshToken: "refresh" });

    expect(token.otherFields).toStrictEqual({ user_id: 987654 });
  });

  it("refuses malformed JSON objects, scopes and nonpositive/nonfinite lifetimes", async () => {
    for (const body of [null, [], "token", { access_token: "access", scope: [] },
      ...[0, -1, "3600", 1e300].map((expires_in) => ({ access_token: "access", expires_in }))]) {
      answer = { status: 200, body };
      await expect(exchange()).rejects.toBeInstanceOf(TokenEndpointUnavailable);
    }
  });

  /**
   * **The client secret never survives into a refusal**. A person's own secret is pasted into a text field; a provider that quotes the
   * request back in an unreadable body must not carry it into our error, and from there into a log.
   */
  it("drops unknown refusal bodies carrying reflected client secrets", async () => {
    const secret = "own/secret+value";
    // No `error` member, so the body is kept for the operator — the case that could quote us.
    answer = { status: 400, body: { message: `bad client ${secret} in client_secret=${encodeURIComponent(secret)}` } };

    const refused = await refreshAccessToken({
      tokenEndpoint: `${url}/token`,
      guard,
      client: { clientId: "client-id", clientSecret: secret },
      refreshToken: "refresh",
    }).then(
      () => undefined,
      (error: unknown) => error as TokenEndpointRefused,
    );

    expect(refused).toBeInstanceOf(TokenEndpointRefused);
    expect(refused?.body).toBeUndefined();
    expect(JSON.stringify(refused)).not.toContain("own/secret");
  });

  /**
   * **The client at the token endpoint, form body or HTTP Basic**. Notion
   * wants the client as `Authorization: Basic base64(id:secret)`, with neither form field; every other
   * Source keeps sending `client_id` and `client_secret` in the body, unchanged.
   */
  describe("the declared token endpoint authentication method", () => {
    beforeAll(() => {
      answer = { status: 200, body: { access_token: "access" } };
    });

    it("sends client_id and client_secret in the form body by default, byte for byte as before", async () => {
      await exchange();

      expect(received?.body).toBe(
        "grant_type=authorization_code&code=code&code_verifier=verifier&" +
          "redirect_uri=https%3A%2F%2Fvault.test%2Fapi%2Foauth%2Fcallback&client_id=client-id&client_secret=client-secret",
      );
      expect(received?.headers.authorization).toBeUndefined();
    });

    it("sends the client in an Authorization: Basic header, and neither form field, when declared", async () => {
      await exchangeAuthorizationCode({
        tokenEndpoint: `${url}/token`,
        client, guard,
        code: "code",
        codeVerifier: "verifier",
        redirectUri: "https://vault.test/api/oauth/callback",
        clientAuth: "basic",
      });

      expect(received?.headers.authorization).toBe(`Basic ${Buffer.from("client-id:client-secret").toString("base64")}`);
      expect(received?.body).toBe(
        "grant_type=authorization_code&code=code&code_verifier=verifier&redirect_uri=https%3A%2F%2Fvault.test%2Fapi%2Foauth%2Fcallback",
      );
      expect(received?.body).not.toContain("client_id");
      expect(received?.body).not.toContain("client_secret");
    });

    it("carries the same Basic header, and no form fields, on a renewal too", async () => {
      await refreshAccessToken({ tokenEndpoint: `${url}/token`, client, guard, refreshToken: "refresh", clientAuth: "basic" });

      expect(received?.headers.authorization).toBe(`Basic ${Buffer.from("client-id:client-secret").toString("base64")}`);
      expect(received?.body).toBe("grant_type=refresh_token&refresh_token=refresh");
    });

    it("renews with the form body by default, byte for byte as before", async () => {
      await refreshAccessToken({ tokenEndpoint: `${url}/token`, client, guard, refreshToken: "refresh" });

      expect(received?.body).toBe("grant_type=refresh_token&refresh_token=refresh&client_id=client-id&client_secret=client-secret");
      expect(received?.headers.authorization).toBeUndefined();
    });
  });
});
