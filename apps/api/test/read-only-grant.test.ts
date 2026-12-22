import { describe, expect, it } from "vitest";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { declaredScopesOf, isReadOnlyGrant } from "../src/modules/ingestion/auth-kind.js";
import { fixtureSource } from "../src/modules/ingestion/sources/fixture-source.js";

/**
 * **"We can only read your data" is derived, never typed**.
 *
 * Because a string somebody typed keeps saying what it says after the fact
 * underneath it changes. Two surfaces make this particular claim (the consent step and the Account
 * screen), and `isReadOnlyGrant` is the one place either of them may get it from.
 *
 * What this file is really guarding is the **direction of the failure**. Every case below that
 * expects `false` is a case where being wrong the other way would put a sentence on somebody's
 * screen that the system cannot back up.
 */

const HOSTS = { apiHosts: ["api.example.test"] } as const;
/** Which configured client authorises the fixture — required of both OAuth kinds. */
const CLIENT = { oauthClient: { from: "config", key: "example" } } as const;

function oauth(scopes: readonly string[]): AuthKind {
  return {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://accounts.example.test/authorize",
    tokenEndpoint: "https://oauth2.example.test/token",
    scopes,
    ...CLIENT,
    ...HOSTS,
  };
}

describe("declaredScopesOf", () => {
  it("is the scope list for the two OAuth kinds and empty for every other", () => {
    expect(declaredScopesOf(oauth(["a", "b"]))).toEqual(["a", "b"]);
    expect(
      declaredScopesOf({
        kind: "oauth2-access-only",
        authorizationEndpoint: "https://accounts.example.test/authorize",
        // Required since `linear` became the first Source to declare this kind.
        tokenEndpoint: "https://accounts.example.test/token",
        scopes: ["c"],
        ...CLIENT,
        ...HOSTS,
      }),
    ).toEqual(["c"]);

    // An API key, a `session` login, a DSN and a Telegram pairing have no scope vocabulary at all:
    // what they grant is whatever the secret happens to be allowed to do, which is a fact about
    // somebody else's console and not something a plugin declared.
    expect(declaredScopesOf({ kind: "apiKey", header: "authorization", ...HOSTS })).toEqual([]);
    expect(declaredScopesOf({ kind: "session", loginEndpoint: "https://m.example.test/api/session", header: "authorization", scheme: "Bearer", ...HOSTS })).toEqual(
      [],
    );
    expect(declaredScopesOf({ kind: "directConn", driver: "postgres" })).toEqual([]);
    expect(declaredScopesOf({ kind: "telegramPairing", ...HOSTS })).toEqual([]);
  });
});

describe("isReadOnlyGrant — the vocabulary it recognises", () => {
  it("reads Google's `.readonly`, whether it arrives bare or as a full URL", () => {
    expect(isReadOnlyGrant(oauth(["https://www.googleapis.com/auth/gmail.readonly"]))).toBe(true);
    expect(isReadOnlyGrant(oauth(["drive.readonly"]))).toBe(true);
    // Matching the last path segment rather than whole strings is what keeps this from becoming one
    // entry per provider per scope — a list that decays the moment somebody adds a Source.
    expect(isReadOnlyGrant(oauth(["https://www.googleapis.com/auth/calendar.readonly", "DRIVE.READONLY"]))).toBe(true);
  });

  it("reads the other four spellings the closed vocabulary names", () => {
    expect(isReadOnlyGrant(oauth(["Files.Read"]))).toBe(true);
    expect(isReadOnlyGrant(oauth(["read:jira-work"]))).toBe(true);
    expect(isReadOnlyGrant(oauth(["jira-work:read"]))).toBe(true);
    expect(isReadOnlyGrant(oauth(["read"]))).toBe(true);
  });

  it("recognises GitLab's two read scopes without accepting an arbitrary read_ prefix", () => {
    expect(isReadOnlyGrant(oauth(["read_api", "read_user"]))).toBe(true);
    for (const scope of ["api", "write_repository", "read_api_extra", "read_user_write", "read_unknown"]) {
      expect(isReadOnlyGrant(oauth(["read_api", "read_user", scope]))).toBe(false);
    }
  });

  it.each(["User.ReadBasic.All", "Team.ReadBasic.All", "Channel.ReadBasic.All", "ChannelMessage.Read.All"])(
    "recognises the Microsoft read-only permission %s, bare or Graph-qualified",
    scope => {
      expect(isReadOnlyGrant(oauth(["offline_access", scope]))).toBe(true);
      expect(isReadOnlyGrant(oauth([`https://graph.microsoft.com/${scope.toUpperCase()}`]))).toBe(true);
    },
  );

  it("lets the OIDC identity claims ride along, because they reach no content", () => {
    expect(
      isReadOnlyGrant(
        oauth([
          "openid",
          "https://www.googleapis.com/auth/userinfo.email",
          "profile",
          "https://www.googleapis.com/auth/gmail.readonly",
        ]),
      ),
    ).toBe(true);
    // But they are not, on their own, a *read-only grant over the person's data* — they are simply
    // the least this can be. Left as `true`: the sentence "we can only read" is honest about a
    // Source that reads nothing at all, and the catalog decides whether such a Source exists.
    expect(isReadOnlyGrant(oauth(["openid", "email"]))).toBe(true);
  });

  it("lets `offline_access` ride along too: it asks for a refresh token, and reaches no content [spec Part 2 §4]", () => {
    expect(isReadOnlyGrant(oauth(["offline_access", "read:jira-work", "read:me"]))).toBe(true);
  });
});

describe("isReadOnlyGrant — where it fails closed, which is the point", () => {
  it("refuses a Source that declares no scopes at all", () => {
    // Whatever the key can actually do, we hold no declaration, so we may not make the promise.
    expect(isReadOnlyGrant({ kind: "apiKey", header: "authorization", scheme: "Bearer", ...HOSTS })).toBe(false);
    expect(isReadOnlyGrant({ kind: "directConn", driver: "postgres" })).toBe(false);
  });

  it("refuses an empty scope list rather than reading it as harmless", () => {
    // `[].every(...)` is `true`.
    expect(isReadOnlyGrant(oauth([]))).toBe(false);
  });

  it("refuses one write scope beside any number of read ones", () => {
    expect(isReadOnlyGrant(oauth(["gmail.readonly", "https://www.googleapis.com/auth/gmail.send"]))).toBe(false);
    expect(isReadOnlyGrant(oauth(["read:jira-work", "write:jira-work"]))).toBe(false);
  });

  it.each(["Chat.ReadWrite", "User.ReadWrite.All", "ChannelMessage.Send", "ChannelMessage.Read.All.Write", "ChannelMessage.Read.AllExtra"])(
    "does not mistake %s for a Microsoft read-only permission",
    scope => expect(isReadOnlyGrant(oauth(["ChannelMessage.Read.All", scope]))).toBe(false),
  );

  it("refuses a spelling the vocabulary does not recognise", () => {
    // Treating an unknown scope as harmless would be a promise made by a default. A provider that
    // invents a sixth spelling adds a rule to `auth-kind.ts`, in one place, with a case here.
    expect(isReadOnlyGrant(oauth(["viewer"]))).toBe(false);
    expect(isReadOnlyGrant(oauth(["readwrite"]))).toBe(false);
    expect(isReadOnlyGrant(oauth(["reads"]))).toBe(false);
    expect(isReadOnlyGrant(oauth([""]))).toBe(false);
    // `read` is a whole token, not a prefix: `readonly-but-also-delete` is not this vocabulary's.
    expect(isReadOnlyGrant(oauth(["read-everything"]))).toBe(false);
  });
});

describe("the one Source this build registers", () => {
  it("is not read-only, and that is the derivation working rather than failing", () => {
    // The Fixture carries an `apiKey` credential its Extractor never sees, with an empty host
    // allowlist [`fixture-source.ts`]. It declares no scopes, so no declaration backs the promise —
    // and a `readOnly: true` slot on the plugin is exactly the hand-typed boolean §12.1 forbids.
    expect(declaredScopesOf(fixtureSource.authKind)).toEqual([]);
    expect(isReadOnlyGrant(fixtureSource.authKind)).toBe(false);
  });
});
