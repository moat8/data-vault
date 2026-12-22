import type { Converter } from "../src/platform/converter/index.js";
import { defineGmailSource } from "../src/modules/ingestion/sources/gmail/gmail.js";
import { defineSlackSource } from "../src/modules/ingestion/sources/slack/slack.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { describe, expect, it } from "vitest";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { type CatalogContext, type CatalogDeclarations, catalogEntryOf } from "../src/modules/ingestion/source-catalog.js";
import { fixtureSource } from "../src/modules/ingestion/sources/fixture-source.js";
import { googleDriveSource } from "../src/modules/ingestion/sources/google-drive/google-drive.js";
import { postgresSource } from "../src/modules/ingestion/sources/postgres/postgres.js";
import { telegramSource } from "../src/modules/ingestion/sources/telegram/telegram.js";
import { EXPERIMENTAL_SOURCES, defineExperimentalSource } from "../src/modules/ingestion/vendored/experimental-source.js";

/**
 * **Everything a connect screen renders comes from the plugin**.
 *
 * The ruling is a *boundary* claim rather than a field. That is
 * what these tests hold, and they hold it against the two plugins the registry actually serves
 * rather than against a probe — because a probe can be given whatever `display` the assertion wants,
 * and the failure this guards against is a real Source shipping with `sourceType` as its name.
 *
 * `catalogEntryOf` is the whole of `SourceCatalog.describe`'s per-Source work, exported so this file
 * needs no Nest container and no loaded environment.
 */

/**
 * A Vault with nothing connected, every OAuth client configured, and a public origin a push Source's
 * provider will deliver to — the plain case.
 */
const AVAILABLE: CatalogContext = {
  hasOauthClient: () => true,
  publicOrigin: new URL("https://vault.example"),
};

/** A `session` Source on a person-supplied origin: connectable by paste, asking for an address and a client ID. */
const SESSION = {
  kind: "session",
  loginEndpoint: "/oauth/token",
  header: "authorization",
  scheme: "Bearer",
  apiHosts: [],
  personSuppliedOrigin: true,
  originHostSuffix: ".example.test",
} as const satisfies AuthKind;

/** The Fixture's declarations with one AuthKind swapped in — the catalog reads five slots and no more. */
function aPlugin(authKind: AuthKind): CatalogDeclarations {
  return { ...fixtureSource, authKind };
}

describe("read_only is derived from the declared grant [spec §7.3, §12.1]", () => {
  it("says Drive only reads, because every scope it asks for is a .readonly one", () => {
    const entry = catalogEntryOf(googleDriveSource, AVAILABLE);

    expect(entry.scopes).toEqual(["https://www.googleapis.com/auth/drive.readonly"]);
    expect(entry.readOnly).toBe(true);
  });

  it("refuses the claim for a Source that declares no scopes at all", () => {
    // `isReadOnlyGrant` refuses an empty declaration outright. The Fixture is the
    // live instance: an `apiKey` AuthKind with no scopes and no hosts.
    expect(catalogEntryOf(fixtureSource, AVAILABLE).readOnly).toBe(false);
  });
});

describe("account_nameless comes from the display slot", () => {
  it("⚠ is false for a Source that says nothing, because a name asked for when it need not be is a field with no reader", () => {
    // Neither Drive nor the Fixture declares `accountNameless`: Drive is named by its provider, and
    // the Fixture's directory is not an account. Both mean *the connect form asks for nothing*.
    expect(catalogEntryOf(googleDriveSource, AVAILABLE).accountNameless).toBe(false);
    expect(catalogEntryOf(fixtureSource, AVAILABLE).accountNameless).toBe(false);
  });

  it("is true for a Source that declares it can name no account", () => {
    const entry = catalogEntryOf(
      { ...fixtureSource, display: { ...fixtureSource.display, accountNameless: true } },
      AVAILABLE,
    );

    expect(entry.accountNameless).toBe(true);
  });
});

describe("repairable comes from the display slot", () => {
  it("is true for a Source that says nothing, which is every shipped Source", () => {
    // Optional with a default of `true`: a pasted key that died is replaced in place, and the
    // shipped Sources did not have to be edited to keep saying so.
    expect(catalogEntryOf(googleDriveSource, AVAILABLE).repairable).toBe(true);
    expect(catalogEntryOf(fixtureSource, AVAILABLE).repairable).toBe(true);
  });

  it("is false for a Source that declares a dead credential cannot be replaced", () => {
    const entry = catalogEntryOf(
      { ...googleDriveSource, display: { ...googleDriveSource.display, repairable: false } },
      AVAILABLE,
    );

    expect(entry.repairable).toBe(false);
  });
});

describe("connect_note comes from the display slot", () => {
  it("serves connect_note with the absolute link for a Source that declares one, null otherwise", () => {
    const withNote = {
      ...fixtureSource,
      display: { ...fixtureSource.display, connectNote: { text: "Send this to your admin.", copyablePath: "/api/admin/start" } },
    };

    expect(catalogEntryOf(withNote, AVAILABLE).connectNote).toEqual({
      text: "Send this to your admin.",
      copyable: "https://vault.example/api/admin/start",
    });
    expect(catalogEntryOf(fixtureSource, AVAILABLE).connectNote).toBeNull();
  });

  it("serves no connect_note when no public origin is configured, even for a Source that declares one", () => {
    const withNote = {
      ...fixtureSource,
      display: { ...fixtureSource.display, connectNote: { text: "Send this to your admin.", copyablePath: "/api/admin/start" } },
    };

    expect(catalogEntryOf(withNote, { ...AVAILABLE, publicOrigin: undefined }).connectNote).toBeNull();
  });
});

describe("availability is marked, never hidden", () => {
  it("marks a Source with no OAuth client configured", () => {
    const entry = catalogEntryOf(googleDriveSource, { ...AVAILABLE, hasOauthClient: () => false });

    expect(entry.available).toBe(false);
    expect(entry.unavailableReason).toBe("not_configured");
  });

  it("makes a `session` Source connectable by paste, asking for its address and its client ID", () => {
    const entry = catalogEntryOf(aPlugin(SESSION), AVAILABLE);

    expect(entry.connectVia).toBe("pasted_token");
    expect(entry.needsInstanceAddress).toBe(true);
    expect(entry.needsClientId).toBe(true);
    expect(entry.available).toBe(true);
    expect(catalogEntryOf(fixtureSource, AVAILABLE).needsClientId).toBe(false);
  });

  it("⚠ makes the Fixture connectable, which is what `pasted_token` buys as a by-product", () => {
    // Its AuthKind is `apiKey`, so it has a creation path now and stops being the live instance of
    // the 500 above.
    const entry = catalogEntryOf(fixtureSource, AVAILABLE);

    expect(entry.connectVia).toBe("pasted_token");
    expect(entry.available).toBe(true);
    expect(entry.unavailableReason).toBeNull();
  });

  it("says `direct_connection` for a Source reached through a database login [postgres-connector spec §8.2]", () => {
    const entry = catalogEntryOf(postgresSource, AVAILABLE);

    expect(entry.connectVia).toBe("direct_connection");
    expect(entry.available).toBe(true);
    expect(entry.unavailableReason).toBeNull();
    // `isReadOnlyGrant` over an AuthKind with no scopes, as for every scope-less Source (§8.6, §17 C18).
    expect(entry.readOnly).toBe(false);
    expect(entry.install?.app_url).toBeNull();
  });

  it("says `oauth_redirect` for a Source that leaves for a consent screen", () => {
    expect(catalogEntryOf(googleDriveSource, AVAILABLE).connectVia).toBe("oauth_redirect");
  });

  it("keeps the words and the form on an entry nobody can connect", () => {
    // A card with no button still has to say what it is and why. Hiding the row — or emptying it —
    // makes a misconfigured deploy look like a smaller product.
    const entry = catalogEntryOf(googleDriveSource, { ...AVAILABLE, hasOauthClient: () => false });

    expect(entry.displayName).toBe("Google Drive");
    expect(entry.configSchema).toMatchObject({ type: "object" });
  });
});

describe("a push Source is available only where its provider can deliver", () => {
  /** Telegram's `setWebhook` delivers over HTTPS, to port 443, 80, 88 or 8443, and nowhere else. */
  it("connects Telegram by a paste, on a server with an HTTPS public origin on a port Telegram accepts", () => {
    for (const origin of ["https://vault.example", "https://vault.example:443", "https://vault.example:8443", "https://vault.example:88", "https://vault.example:80"]) {
      const entry = catalogEntryOf(telegramSource, { ...AVAILABLE, publicOrigin: new URL(origin) });

      expect(entry.connectVia, origin).toBe("pasted_token");
      expect(entry.available, origin).toBe(true);
      expect(entry.unavailableReason, origin).toBeNull();
    }
  });

  it("marks Telegram not_configured with no public origin, an http one, or a port Telegram refuses", () => {
    const origins = [undefined, new URL("http://vault.example"), new URL("https://vault.example:8080"), new URL("http://localhost:3000")];
    for (const publicOrigin of origins) {
      const entry = catalogEntryOf(telegramSource, { ...AVAILABLE, publicOrigin });

      expect(entry.available, String(publicOrigin)).toBe(false);
      expect(entry.unavailableReason, String(publicOrigin)).toBe("not_configured");
      // Marked, never hidden: the words and the guide are still on the row.
      expect(entry.displayName).toBe("Telegram");
      expect(entry.install).not.toBeNull();
    }
  });

  it("asks a Source with no push delivery nothing about the origin", () => {
    expect(catalogEntryOf(fixtureSource, { ...AVAILABLE, publicOrigin: undefined }).available).toBe(true);
  });
});

describe("the experimental mark is served from the plugin [airweave-all-sources spec §1]", () => {
  it("marks every Source in EXPERIMENTAL_SOURCES experimental, and it is available with nothing configured", () => {
    expect(EXPERIMENTAL_SOURCES.map((row) => row.sourceType)).toContain("slab");
    const none: CatalogContext = { hasOauthClient: () => false, publicOrigin: undefined };
    for (const row of EXPERIMENTAL_SOURCES) {
      const entry = catalogEntryOf(defineExperimentalSource(row, { backendDir: "" }), none);
      expect(entry, row.sourceType).toMatchObject({ experimental: true, available: true });
    }
  });

  it("does not mark a verified Source", () => {
    expect(catalogEntryOf(googleDriveSource, AVAILABLE).experimental).toBe(false);
    expect(catalogEntryOf(fixtureSource, AVAILABLE).experimental).toBe(false);
  });
});


describe("the shared Converter factory seam", () => {
  it("accepts a fake Converter for Gmail and Slack while preserving their default declarations", () => {
    const converter: Converter = { convert: async () => { throw new Error("no attachment read was requested"); } };
    const gmail = defineGmailSource(undefined, converter);
    const slack = defineSlackSource(undefined, () => 123, converter);
    const registry = new SourceRegistry();
    registry.register(gmail);
    registry.register(slack);
    expect(registry.list().map((plugin) => plugin.sourceType)).toEqual(["gmail", "slack"]);
    expect(gmail.authKind).toEqual(defineGmailSource().authKind);
    expect(slack.budget).toEqual(defineSlackSource().budget);
  });
});
