import { describe, expect, it } from "vitest";
import {
  isAccountNameInPaths,
  isAccountNameless,
  isAccountReadable,
} from "../src/modules/ingestion/source-plugin.js";
import { SourceCatalog } from "../src/modules/ingestion/source-catalog.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import type { AppConfig } from "../src/platform/config/config.schema.js";
import type { ConfigService } from "../src/platform/config/config.service.js";

/**
 * ⚠ **What every registered Source declares about its account, in one table**.
 *
 * Three booleans, each defaulting to `false`, each answering a different question about one
 * Connection's identity — and each of them a value a plugin gets by *saying nothing*:
 *
 * | declaration | the question | who it lets say something |
 * |---|---|---|
 * | `accountReadable` | may `provider_account_id` be shown when there is no `account_label`? | the card's second line |
 * | `accountNameless` | can this Source name no account, so the form must ask? | the connect form |
 * | `accountNameInPaths` | does this Source's folder carry the account's name? | the two path builders |
 *
 * A default is only safe while somebody is looking at what it produced. `accountReadable` used to
 * default to `true`, and four Sources that never declared it — Slack, Telegram, Linear and
 * PostgreSQL — inherited it and put `T024BE7LD`, a bot id, a viewer id and a route URL on a person's
 * screen for as long as they shipped. Nothing failed, because there was nothing to fail. This table
 * is that thing: the whole matrix, stated once, so the next Source's silence is read by somebody.
 *
 * ## Why the plugins come from the composition root
 *
 * `SourceCatalog.onModuleInit` is the one file that says which Sources exist, so the test
 * asks *it* rather than importing a list of its own — `test/auth-kind-declarations.test.ts`'s reason,
 * and the same failure it guards against: a Source added to the catalog and to no table here would
 * be a Source whose declarations nobody ever read.
 */

/** Every Source this image can register: both development flags on, no fork on disk needed. */
function everyShippedSource(): SourceRegistry {
  const registry = new SourceRegistry();
  const config = {
    config: {
      fixtureSourceEnabled: true,
      shopifySourceEnabled: true,
      ibkrSourceEnabled: true,
      vendoredSourcesEnabled: true,
      airweaveBackendDir: "/nowhere/backend",
    } satisfies Partial<AppConfig>,
  } as ConfigService;
  new SourceCatalog(config, registry).onModuleInit();
  return registry;
}

/** `[accountReadable, accountNameless, accountNameInPaths]` for every registered Source. */
const DECLARED: Readonly<Record<string, readonly [boolean, boolean, boolean]>> = {
  // The three Google Sources, and the only readable accounts there are: a mailbox address.
  gmail: [true, false, false],
  google_drive: [true, false, false],
  google_calendar: [true, false, false],
  // Named by their provider — a team, a bot, a workspace, an Atlassian account, a viewer — so
  // nothing is asked; and their ids are machine keys, so nothing is shown. The vendored three file
  // their objects under the name they were given at connect.
  slack: [false, false, false],
  telegram: [false, false, false],
  jira: [false, false, true],
  confluence: [false, false, true],
  notion: [false, false, true],
  linear: [false, false, true],
  // Fireflies keeps the experimental Source's shape after its promotion — its `user` query names the
  // account and its folders carry the typed name. Experimental
  // Sources are vendored, so their folders carry the typed name too; Slab, Slite, Coda and Attio are
  // the same shape: each is named by an organization/workspace/login id, none of them
  // readable, none of them asked of the person.
  fireflies: [false, false, true],
  // The folder is `<store name at connect>__<store id>`.
  shopify: [false, false, true],
  // The folder is `<Connection name>__<accountId>`, and the account number is what Client Portal shows.
  ibkr: [true, false, true],
  // Graph's `/me` response names the same account for Outlook Mail and Outlook Calendar.
  outlook_mail: [false, false, true],
  outlook_calendar: [false, false, true],
  // Todoist's `/user` names the account the same way.
  todoist: [false, false, true],
  slab: [false, false, true],
  slite: [false, false, true],
  coda: [false, false, true],
  attio: [false, false, true],
  // Document360 has no `/me` at all — the account is the pasted key's own fingerprint, tl;dv's shape
  // — so the connect form asks the person to type a name.
  document360: [false, true, true],
  // Apollo names nobody for a key either — no `/me` at all — so it takes tl;dv's shape instead: named by the person, folders carrying the typed name.
  apollo: [false, true, true],
  // Cal.com and Stripe are named by their own `/v2/me` and `/v1/account`, the same shape as the four
  // above.
  calcom: [false, false, true],
  stripe: [false, false, true],
  // Asana, ClickUp, Intercom and HubSpot are the same shape, on their own OAuth client:
  // each is named by a user, team or portal id the provider itself answers, none of them readable,
  // none of them asked of the person.
  asana: [false, false, true],
  clickup: [false, false, true],
  intercom: [false, false, true],
  hubspot: [false, false, true],
  // Airtable, Zoom and monday name their own account the same way: `/v0/meta/whoami`,
  // `/v2/users/me` and the `account` GraphQL field each answer an id the connect flow reads, so
  // nothing is asked and their folders carry the typed name too.
  airtable: [false, false, true],
  zoom: [false, false, true],
  monday: [false, false, true],
  // Teams names the account from Microsoft Graph's `/me`.
  teams: [false, false, true],
  // The remaining experimental cohort resolves an account at its reviewed identity probe.
  // Provider IDs stay unreadable; canonical folders use the supplied Connection name.
  box: [false, false, true],
  onedrive: [false, false, true],
  word: [false, false, true],
  powerpoint: [false, false, true],
  onenote: [false, false, true],
  sharepoint: [false, false, true],
  freshdesk: [false, false, true],
  zendesk: [false, false, true],
  salesforce: [false, false, true],
  zoho_crm: [false, false, true],
  servicenow: [false, false, true],
  github: [false, false, true],
  gitlab: [false, false, true],
  bitbucket: [false, false, true],
  pipedrive: [false, false, true],
  // Named by the person, because no call at either provider names the account: Fathom's is a bare
  // user id, tl;dv's a fingerprint of the key itself — and tl;dv's folders carry that typed name.
  fathom: [false, true, false],
  tldv: [false, true, true],
  // The account is `<database> @ <host>`, computed at connect into `account_label`; the stored
  // account is a route URL and a truncated `ssh://` is not an identity a person reads.
  postgres: [false, false, false],
  // The account is the instance's origin, sealed with the key; the card shows its host as the
  // `account_label`, and the stored origin is a URL a person does not read as an identity.
  metabase: [false, false, false],
  // No provider at all: the directory it reads is not an account, and the card says `Local samples`.
  "fixture-files": [false, false, false],
};

describe("what every registered Source declares about its account", () => {
  it("declares the three, and every one of them is in this table", () => {
    const plugins = everyShippedSource().list();

    expect(
      Object.fromEntries(
        plugins.map((plugin) => [
          plugin.sourceType,
          [isAccountReadable(plugin.display), isAccountNameless(plugin.display), isAccountNameInPaths(plugin.display)],
        ]),
      ),
      "a Source registered since this table was written, or one whose declarations changed",
    ).toEqual(DECLARED);
  });

  it("⚠ lets exactly the three Google Sources and IBKR show a provider account, and nobody else", () => {
    // `provider_account_id` reaches a screen only where
    // it happens to be an email address. Every other Source's is a machine key — but for IBKR it is
    // the account number Client Portal shows its owner.
    const readable = everyShippedSource()
      .list()
      .filter((plugin) => isAccountReadable(plugin.display))
      .map((plugin) => plugin.sourceType);

    expect(readable.toSorted()).toEqual(["gmail", "google_calendar", "google_drive", "ibkr"]);
  });

  it("asks a person for a name only where the provider names no account", () => {
    // Three Sources, and the boot tooth holds them to the other half: what the person typed is the
    // only label, so the account id is not readable for any of them. Document360 joins fathom and
    // tl;dv for their own reason — no call at the provider names the account.
    const nameless = everyShippedSource()
      .list()
      .filter((plugin) => isAccountNameless(plugin.display));

    expect(nameless.map((plugin) => plugin.sourceType).toSorted()).toEqual(["apollo", "document360", "fathom", "tldv"]);
    expect(nameless.every((plugin) => !isAccountReadable(plugin.display))).toBe(true);
  });
});
