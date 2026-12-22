import { describe, expect, it } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import {
  type DirectConnDocument,
  type SessionAccess,
  QueryParameterAlreadySet,
  UnusableCredential,
  authorizerFor,
  pastedAccess,
  tokenAuthorizer,
} from "../src/modules/ingestion/credential-authorizer.js";
import type { Authorizer, HttpRequest } from "../src/modules/ingestion/transport.js";
import { everyStringReachableFrom } from "./support/reachable-strings.js";

/**
 * **A token signs a request the same way whether it was stored or just pasted**.
 *
 * A read signs with `authorizerFor` over a stored credential; a connect probe signs with
 * `tokenAuthorizer` over the string a person pasted. If the two could disagree, a Source would be
 * *probed* one way and *read* another — accepted at connect and refused at the first read. So each
 * AuthKind below is signed both ways, and both must produce the same request, byte for byte, as a
 * literal written from the behaviour before path signing existed.
 *
 * Both now answer a **session access**: a signer for an HTTP Source, an
 * opener and a target for a SQL one — and the probe's door onto the pasted value is `pastedAccess`.
 */

function signerOf(access: SessionAccess): Authorizer {
  if (access.kind !== "http") throw new Error(`expected an http access, got ${access.kind}`);
  return access.authorize;
}

const API_HOSTS = { apiHosts: ["api.test"] } as const;

const OAUTH: AuthKind = {
  kind: "oauth2-refresh",
  authorizationEndpoint: "https://accounts.test/authorize",
  tokenEndpoint: "https://accounts.test/token",
  scopes: ["things.readonly"],
  oauthClient: { from: "config", key: "test" },
  ...API_HOSTS,
};
const API_KEY_BEARER: AuthKind = { kind: "apiKey", header: "Authorization", scheme: "Bearer", ...API_HOSTS };
const API_KEY_OWN_HEADER: AuthKind = { kind: "apiKey", header: "X-Api-Key", ...API_HOSTS };
const API_KEY_OWN_SCHEME: AuthKind = { kind: "apiKey", header: "X-Things-Auth", scheme: "Token", ...API_HOSTS };
const SESSION: AuthKind = { kind: "session", loginEndpoint: "https://api.test/api/session", header: "authorization", scheme: "Bearer", ...API_HOSTS };
const TELEGRAM: AuthKind = { kind: "telegramPairing", ...API_HOSTS };

// Synthetic values only.
const BOT_TOKEN = "5550000001:AAsyntheticTokenForTestsOnly_0123-xyz";

const REQUEST: HttpRequest = {
  method: "POST",
  url: "https://api.test/getMe?limit=1",
  headers: { "content-type": "application/json" },
  body: '{"a":1}',
};

function signedBoth(authKind: AuthKind, token: string, request: HttpRequest = REQUEST): HttpRequest {
  const stored = signerOf(
    authorizerFor(authKind, sourceCredentialForTest({ kind: authKind.kind, secret: JSON.stringify({ accessToken: token }) })),
  )(request);
  const pasted = signerOf(pastedAccess(authKind, token))(request);
  expect(pasted).toEqual(stored);
  expect(tokenAuthorizer(authKind, token)(request)).toEqual(stored);
  return pasted;
}

describe("a stored credential and a pasted token sign alike", () => {
  it.each([
    ["an OAuth token", OAUTH, "ya29.synthetic", { authorization: "Bearer ya29.synthetic" }],
    ["a session token", SESSION, "session-synthetic", { authorization: "Bearer session-synthetic" }],
    ["an API key declared as a bearer", API_KEY_BEARER, "key-synthetic", { authorization: "Bearer key-synthetic" }],
    ["an API key in its own header", API_KEY_OWN_HEADER, "key-synthetic", { "x-api-key": "key-synthetic" }],
    ["an API key with its own scheme", API_KEY_OWN_SCHEME, "key-synthetic", { "x-things-auth": "Token key-synthetic" }],
  ])("signs %s with the declared header, as before, and leaves the URL alone", (_, authKind, token, header) => {
    expect(signedBoth(authKind, token)).toEqual({
      method: "POST",
      url: "https://api.test/getMe?limit=1",
      headers: { "content-type": "application/json", ...header },
      body: '{"a":1}',
    });
  });

  it("replaces every case variant of the auth header with exact Freshdesk key:X Basic", () => {
    const freshdesk: AuthKind = { kind: "apiKey", header: "Authorization", encoding: { kind: "basic-key", password: "X" }, ...API_HOSTS };
    const signed = signedBoth(freshdesk, "key", { ...REQUEST, headers: { Authorization: "Basic forged", AUTHORIZATION: "Bearer marker", authorization: "other", accept: "application/json" } });
    expect(signed.headers).toEqual({ accept: "application/json", authorization: "Basic a2V5Olg=" });
    for (const bad of ["bad:key", "bad\rkey", "bad\nkey", "bad\0key", "bad\u007fkey"]) {
      expect(() => tokenAuthorizer(freshdesk, bad)).toThrow(/invalid API key/);
    }
  });

  it("signs Zoho with its declared scheme and replaces cached worker auth", () => {
    const zoho = { ...OAUTH, scheme: "Zoho-oauthtoken" } as AuthKind;
    const signed = signedBoth(zoho, "fresh-token", { ...REQUEST, headers: { Authorization: "Bearer worker-marker" } });
    expect(signed.headers).toEqual({ authorization: "Zoho-oauthtoken fresh-token" });
  });

  it("lets no plugin header replace the signed one", () => {
    const signed = signedBoth(OAUTH, "ya29.synthetic", { ...REQUEST, headers: { authorization: "Bearer forged" } });

    expect(signed.headers).toEqual({ authorization: "Bearer ya29.synthetic" });
  });

  it("signs a Telegram bot token into the path, adds no header, and keeps the query", () => {
    expect(signedBoth(TELEGRAM, BOT_TOKEN)).toEqual({
      method: "POST",
      url: `https://api.test/bot${BOT_TOKEN}/getMe?limit=1`,
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
    });
  });

  it("leaves the caller's request untouched: the tokenless URL is still the one the rest of the system holds", () => {
    const request: HttpRequest = { method: "POST", url: "https://api.test/getWebhookInfo" };

    tokenAuthorizer(TELEGRAM, BOT_TOKEN)(request);

    expect(request).toEqual({ method: "POST", url: "https://api.test/getWebhookInfo" });
  });

  it("signs binary Telegram paths and rejects unnormalized hostile paths", () => {
    expect(signedBoth(TELEGRAM, BOT_TOKEN, { method: "GET", url: "https://api.test/file/documents/file_1.pdf" }).url)
      .toBe(`https://api.test/file/bot${BOT_TOKEN}/documents/file_1.pdf`);
    for (const path of ["../getMe", "a/../getMe", "%2e%2e/getMe", "a%2fb", "//evil.test/file", "a?token=x", "a#fragment", "a\\b", "a/./b"]) {
      expect(() => tokenAuthorizer(TELEGRAM, BOT_TOKEN)({ method: "GET", url: `https://api.test/file/${path}` })).toThrow(/not admitted/);
    }
  });

  it("refuses a Telegram token outside the safety grammar whichever way it arrives", () => {
    const bad = "5550000001:AAsynthetic/../getUpdates";

    expect(() => tokenAuthorizer(TELEGRAM, bad)).toThrow(/not shaped like a Bot API token/);
    expect(() =>
      authorizerFor(TELEGRAM, sourceCredentialForTest({ kind: "telegramPairing", secret: JSON.stringify({ accessToken: bad }) })),
    ).toThrow(/not shaped like a Bot API token/);
  });

  it("refuses an empty token whichever way it arrives", () => {
    expect(() => tokenAuthorizer(OAUTH, "")).toThrow(/carries no access token/);
    expect(() => pastedAccess(OAUTH, "")).toThrow(/carries no access token/);
    expect(() =>
      authorizerFor(OAUTH, sourceCredentialForTest({ kind: "oauth2-refresh", secret: JSON.stringify({}) })),
    ).toThrow(/carries no access token/);
  });
});

describe("an API key in a query parameter [ibkr plan §2]", () => {
  const FLEX: AuthKind = { kind: "apiKey", queryParameter: "t", ...API_HOSTS };
  const KEY = "123456789012345678901234";

  it("sets the declared parameter and leaves the rest of the query, the fragment and the headers as addressed", () => {
    const request: HttpRequest = { method: "GET", url: "https://api.test/SendRequest?q=7&v=3#frag", headers: { accept: "text/xml" } };

    expect(signedBoth(FLEX, KEY, request)).toEqual({ ...request, url: `https://api.test/SendRequest?q=7&v=3&t=${KEY}#frag` });
  });

  it("writes a key made of unreserved characters as it is, unescaped", () => {
    const key = "a.b_c~d-1";

    expect(signedBoth(FLEX, key).url).toBe(`https://api.test/getMe?limit=1&t=${key}`);
  });

  it.each(["a&b", "a=b", "a%20b", "a b", "a/b", "a?b", "a#b", "a\n"])("refuses the key %j, naming no part of it", (key) => {
    const thrown = (() => {
      try {
        tokenAuthorizer(FLEX, key);
      } catch (error) {
        return error as Error;
      }
    })();

    expect(thrown).toBeInstanceOf(UnusableCredential);
    expect(thrown?.message).not.toContain(key);
  });

  it("refuses a request that already carries the parameter with an error that is not a dead key", () => {
    const sign = () => tokenAuthorizer(FLEX, KEY)({ method: "GET", url: "https://api.test/SendRequest?t=other" });

    expect(sign).toThrow(QueryParameterAlreadySet);
    expect(sign).not.toThrow(UnusableCredential);
    expect(sign).not.toThrow(KEY);
  });
});

describe("a SQL Source's session access [postgres-connector spec §2.1]", () => {
  const SQL: AuthKind = { kind: "directConn", driver: "postgres" };
  // Synthetic values only; distinctive, so a hit is never a coincidence.
  const PASSWORD = `only-password-in-this-file 'q' \\ "dq"`;
  const DOCUMENT: DirectConnDocument = {
    host: "db.customer.test",
    port: 6432,
    database: "warehouse",
    user: "moat8_reader",
    password: PASSWORD,
    tls: { mode: "verify-full" },
  };
  const stored = (document: unknown) => sourceCredentialForTest({ kind: "directConn", secret: JSON.stringify(document) });

  it("yields a sql access: the route as a target, and an opener that holds no reachable password", () => {
    const access = authorizerFor(SQL, stored(DOCUMENT));

    expect(access.kind).toBe("sql");
    if (access.kind !== "sql") return;
    expect(access.target).toEqual({ host: "db.customer.test", port: 6432, database: "warehouse", user: "moat8_reader", ssh: null });
    expect(typeof access.open).toBe("function");
    const reachable = everyStringReachableFrom(access);
    expect(reachable.filter((one) => one.includes("only-password"))).toEqual([]);
    expect(reachable.filter((one) => /password|connectionParameters/i.test(one))).toEqual([]);
  });

  it("carries the bastion's route on the target, and never its keys", () => {
    const access = authorizerFor(
      SQL,
      stored({ ...DOCUMENT, host: "10.0.0.5", ssh: { host: "bastion.customer.test", port: 22, user: "tunnel", hostKeys: [] } }),
    );
    expect(access.kind === "sql" && access.target).toEqual({
      host: "10.0.0.5",
      port: 6432,
      database: "warehouse",
      user: "moat8_reader",
      ssh: { host: "bastion.customer.test", port: 22, user: "tunnel" },
    });
  });

  it("yields the same access from a pasted document, as the probe's door", () => {
    const pasted = pastedAccess(SQL, DOCUMENT, { onHostKeys: () => undefined });
    const fromStore = authorizerFor(SQL, stored(DOCUMENT));
    expect(pasted.kind === "sql" && pasted.target).toEqual(fromStore.kind === "sql" && fromStore.target);
    expect(everyStringReachableFrom(pasted).filter((one) => one.includes("only-password"))).toEqual([]);
  });

  it("signs no HTTP request, and takes no token string", () => {
    expect(() => tokenAuthorizer(SQL, "postgres://synthetic")).toThrow(/signs no HTTP request/);
    expect(() => pastedAccess(SQL, "postgres://synthetic")).toThrow(UnusableCredential);
    expect(() => pastedAccess(OAUTH, DOCUMENT)).toThrow(UnusableCredential);
  });

  it.each([
    ["no host", { ...DOCUMENT, host: "" }, /host/],
    ["a port out of range", { ...DOCUMENT, port: 70_000 }, /port/],
    ["no password", { ...DOCUMENT, password: "" }, /password/],
    ["an unknown TLS mode", { ...DOCUMENT, tls: { mode: "require" } }, /tls/],
    ["a DSN, the retired shape", { dsn: "postgres://moat8_reader:only-password-in-this-file@db.customer.test/warehouse" }, /host/],
  ])("refuses a stored document with %s, naming the field and never a value", (_, document, field) => {
    let thrown: unknown;
    try {
      authorizerFor(SQL, stored(document));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UnusableCredential);
    expect((thrown as Error).message).toMatch(field);
    expect(everyStringReachableFrom(thrown).filter((one) => one.includes("only-password"))).toEqual([]);
  });
});
