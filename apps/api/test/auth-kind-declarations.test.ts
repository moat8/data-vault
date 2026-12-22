import { describe, expect, it } from "vitest";
import type { ConfigService } from "../src/platform/config/config.service.js";
import {
  type AuthKind,
  type AuthKindName,
  RESERVED_AUTHORIZE_PARAMETERS,
  extraAuthorizeParametersOf,
  permissionsUrlOf,
  revocationEndpointOf,
  tokenEndpointClientAuthOf,
} from "../src/modules/ingestion/auth-kind.js";
import { SourceCatalog } from "../src/modules/ingestion/source-catalog.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { fixtureSource } from "../src/modules/ingestion/sources/fixture-source.js";

/**
 * **What a Source's `AuthKind` promises about its OAuth flow and about disconnecting, held against
 * every Source this image ships**.
 *
 * Google Drive shipped with `revocationEndpoint` absent — a deliberate declaration — and
 * `permissionsUrl` simply forgotten, and **nothing failed**. It could not: both fields are optional
 * by design, `permissionsUrlOf` answers `undefined` for a plugin that declares neither, and
 * `POST /connections/:id/disconnect` faithfully forwarded `provider_permissions_url: null`. The
 * result was a confirmation screen that said *the grant survives at the provider* and then said
 * nothing about where to remove it.
 *
 * So the pair is checked **together**, because between them they answer one question: *what happens
 * to the grant when this Connection goes away, and what can the person do about it?* One of the two
 * must always be answered — and, `permissionsUrl: null` **is** an
 * answer (*"this provider has no such page"*), while a field simply left out is still the forgetting
 * this test was written to catch.
 *
 * The same check refuses an authorize extra that names one of the flow's own parameters. The flow sets its own after the extras, so such a declaration could
 * never take effect — and a declaration that silently does nothing is a plugin author believing
 * something false.
 *
 * ## Why the plugins come from the composition root
 *
 * `SourceCatalog.onModuleInit` is the one file that says which Sources exist, so the test
 * asks *it* rather than importing a list of its own. A list here would be a second copy of that
 * decision, and the failure it exists to catch — Gmail, Calendar and every Source since arriving one
 * at a time, each a plugin — is exactly the failure a copied list sleeps through.
 */

/** The registry the composition root builds, without Nest and without a real environment. */
function shippedSources(fixtureSourceEnabled: boolean): SourceRegistry {
  const registry = new SourceRegistry();
  const config = { config: { fixtureSourceEnabled, shopifySourceEnabled: true, ibkrSourceEnabled: true } } as ConfigService;
  new SourceCatalog(config, registry).onModuleInit();
  return registry;
}

/**
 * The AuthKinds whose disconnect leaves something standing at the provider — an OAuth grant, or a
 * Telegram bot whose token is managed in @BotFather. One list, so the
 * next such kind is one entry here rather than another clause in the loop below.
 */
const HAS_A_GRANT_AT_A_PROVIDER: ReadonlySet<AuthKindName> = new Set(["oauth2-refresh", "oauth2-access-only", "telegramPairing"]);

/**
 * **Everything wrong with one declaration, as sentences** — `[]` is a declaration this test accepts.
 *
 * A function rather than a loop of `expect`s so the refusals themselves are testable: *"the test
 * fails on X"* is proved by handing it X, not by breaking a shipped plugin to watch it go red.
 */
function declarationFaults(sourceType: string, authKind: AuthKind): readonly string[] {
  // Only these AuthKinds have a grant at a provider at all, and only the OAuth two an authorize URL.
  if (!HAS_A_GRANT_AT_A_PROVIDER.has(authKind.kind)) return [];
  const faults: string[] = [];

  const revocation = revocationEndpointOf(authKind);
  const permissions = permissionsUrlOf(authKind);
  // ⚠ The invariant, and the reason it is one condition rather than two: declaring no
  // `revocationEndpoint` is a claim about what disconnect *cannot* do, and a Source making that claim
  // owes the user the page where they can do it themselves — or an explicit `null` saying there is
  // none. `undefined` is neither: it is the field left out.
  if (revocation === undefined && permissions === undefined) {
    faults.push(
      `${sourceType} revokes nothing and names no permissions page (not even \`permissionsUrl: null\`), so ` +
        "disconnecting it tells a person their grant survives and nothing about where to remove it",
    );
  }
  // A page the SPA will put behind a link, so it must be one a browser can open.
  if (typeof permissions === "string" && !permissions.startsWith("https://")) {
    faults.push(`${sourceType} names a permissions page that is not an https URL: ${permissions}`);
  }

  const reserved: ReadonlySet<string> = new Set(RESERVED_AUTHORIZE_PARAMETERS);
  for (const name of Object.keys(extraAuthorizeParametersOf(authKind))) {
    if (reserved.has(name)) {
      faults.push(
        `${sourceType} declares the authorize parameter ${JSON.stringify(name)}, which the flow sets itself — ` +
          "the flow's own value wins, so the declaration can never take effect",
      );
    }
  }
  return faults;
}

/** An `oauth2-refresh` declaration nobody ships, for handing the check the case it must refuse. */
function anOauthDeclaration(overrides: Partial<Extract<AuthKind, { kind: "oauth2-refresh" }>> = {}): AuthKind {
  return {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://provider.test/authorize",
    tokenEndpoint: "https://provider.test/token",
    scopes: ["read"],
    oauthClient: { from: "config", key: "provider" },
    apiHosts: ["api.provider.test"],
    ...overrides,
  };
}

describe("what every registered Source declares about its grant", () => {
  it("either revokes the grant itself, says where the user can, or says there is no such page", () => {
    for (const plugin of shippedSources(false).list()) {
      expect(declarationFaults(plugin.sourceType, plugin.authKind), plugin.sourceType).toEqual([]);
    }
  });

  it("exempts a Source with no grant at a provider, rather than inventing a page for it", () => {
    // The Fixture is `apiKey`: there is nothing at a provider to revoke and no consent screen to
    // manage, so both readers answer `undefined` and the invariant above does not apply. A page here
    // would be a lie the disconnect confirmation repeated [`auth-kind.ts`, `permissionsUrlOf`].
    expect(revocationEndpointOf(fixtureSource.authKind)).toBeUndefined();
    expect(permissionsUrlOf(fixtureSource.authKind)).toBeUndefined();
    expect(declarationFaults(fixtureSource.sourceType, fixtureSource.authKind)).toEqual([]);
  });

  it("fails an OAuth Source that declares neither revocationEndpoint nor permissionsUrl", () => {
    expect(declarationFaults("forgetful", anOauthDeclaration())).toEqual([
      expect.stringContaining("forgetful revokes nothing and names no permissions page"),
    ]);
  });

  it("passes an OAuth Source that declares permissionsUrl: null, because null is an answer", () => {
    // Fathom's case: no documented page lists the apps a person has authorised, and the disconnect
    // wire already answers `provider_permissions_url: null`. The declaration says so on purpose.
    const declaration = anOauthDeclaration({ permissionsUrl: null });
    expect(permissionsUrlOf(declaration)).toBeNull();
    expect(declarationFaults("no-page", declaration)).toEqual([]);
  });

  it("passes an OAuth Source that revokes the grant itself and names no page", () => {
    expect(declarationFaults("revoker", anOauthDeclaration({ revocationEndpoint: "https://provider.test/revoke" }))).toEqual(
      [],
    );
  });

  it("fails a permissions page a browser cannot open safely", () => {
    expect(declarationFaults("plain", anOauthDeclaration({ permissionsUrl: "http://provider.test/apps" }))).toEqual([
      expect.stringContaining("not an https URL"),
    ]);
  });
});

describe("the authorize extras a Source declares", () => {
  it("fails a declaration naming any of the flow's own parameters", () => {
    for (const name of RESERVED_AUTHORIZE_PARAMETERS) {
      const declaration = anOauthDeclaration({
        permissionsUrl: null,
        extraAuthorizeParameters: { [name]: "anything", audience: "api.provider.test" },
      });
      expect(declarationFaults("reserved", declaration), name).toEqual([
        expect.stringContaining(`declares the authorize parameter "${name}", which the flow sets itself`),
      ]);
    }
  });

  it("reserves exactly the seven parameters the flow sets itself", () => {
    // The list is what the flow's own parameters are typed against [`oauth-flow.service.ts`], so a
    // parameter the flow starts setting cannot be missing from it. This pins the list itself.
    expect([...RESERVED_AUTHORIZE_PARAMETERS].sort()).toEqual(
      ["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "response_type", "scope", "state"].sort(),
    );
  });

  it("passes a declaration naming a parameter the flow does not set", () => {
    // Atlassian's `audience`, which is why the field exists at all.
    expect(
      declarationFaults(
        "atlassian-shaped",
        anOauthDeclaration({ permissionsUrl: null, extraAuthorizeParameters: { audience: "api.atlassian.com" } }),
      ),
    ).toEqual([]);
  });

  it("answers no extras for a Source that declares none, and for a Source with no OAuth flow", () => {
    expect(extraAuthorizeParametersOf(anOauthDeclaration())).toEqual({});
    expect(extraAuthorizeParametersOf(fixtureSource.authKind)).toEqual({});
  });

  it("defaults an OAuth Source's token endpoint client authentication to the form body", () => {
    // Every Source shipped so far sends `client_id` and
    // `client_secret` in the form, and none declares `tokenEndpointClientAuth` — so the reader must
    // answer "body" without a single plugin having to say so.
    expect(tokenEndpointClientAuthOf(anOauthDeclaration())).toBe("body");
    expect(tokenEndpointClientAuthOf(fixtureSource.authKind)).toBe("body");
  });

  it("reads a declared HTTP Basic token endpoint client authentication", () => {
    // Notion's token endpoint wants the client in an `Authorization: Basic` header, not the form.
    expect(tokenEndpointClientAuthOf(anOauthDeclaration({ tokenEndpointClientAuth: "basic" }))).toBe("basic");
  });

  it("has every Google Source ask for offline access, a fresh consent and the account chooser, and nothing else", () => {
    // ⚠ Without `access_type=offline` and `prompt=consent`, Google returns no refresh token on a
    // repeat grant, and an `oauth2-refresh` credential with none dies at its first expiry. They used
    // to be hard-coded into the flow for every provider; now each Google plugin declares them, so a
    // Google Source that forgot them is this failure rather than a Connection that dies an hour after
    // it was made.
    //
    // ⚠ **`select_account` in the same `prompt` ** — Google's `prompt` takes a
    // space-separated list, one parameter, not two. Without it a browser already signed into several
    // Google accounts may authorize whichever one Google considers current, silently.
    const google = shippedSources(false)
      .list()
      .filter((plugin) => plugin.authKind.kind === "oauth2-refresh" && plugin.authKind.oauthClient.from === "config" && plugin.authKind.oauthClient.key === "google");
    expect(google.map((plugin) => plugin.sourceType).sort()).toEqual(["gmail", "google_calendar", "google_drive"]);
    for (const plugin of google) {
      expect(extraAuthorizeParametersOf(plugin.authKind), plugin.sourceType).toEqual({
        access_type: "offline",
        prompt: "consent select_account",
      });
    }
  });
});
