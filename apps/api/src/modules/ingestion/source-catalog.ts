import { socketConverter, type Converter } from "../../platform/converter/index.js";
import { MetricsService } from "../../platform/metrics/metrics.service.js";
import { OAUTH_CALLBACK_PATH, type SourceAdmissionWordsWire, type SourceInstallGuideWire, type SourcePairingWordsWire } from "@moat8/contract";
import { Injectable, Optional, Logger, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { ConfigService } from "../../platform/config/config.service.js";
import { permissionFamilies } from "./source-operation.js";
import { type ConnectPath, connectVia, isReadOnlyGrant, needsOwnOauthClient, oauthFlowOf, suppliesOrigin } from "./auth-kind.js";
import {
  type SourcePlugin,
  type SourcePluginSlots,
  isAccountNameless,
  isRepairable,
  pushDeliveryOf,
} from "./source-plugin.js";
import { SourceRegistry } from "./source-registry.js";
import { fathomSource } from "./sources/fathom/fathom.js";
import { firefliesSource } from "./sources/fireflies/fireflies.js";
import { ibkrSource } from "./sources/ibkr/ibkr.js";
import { shopifySource } from "./sources/shopify/shopify.js";
import { FIXTURE_SOURCE_TYPE, fixtureSource } from "./sources/fixture-source.js";
import { defineGmailSource } from "./sources/gmail/gmail.js";
import { googleCalendarSource } from "./sources/google-calendar/google-calendar.js";
import { defineGoogleDriveSource } from "./sources/google-drive/google-drive.js";
import { postgresSource } from "./sources/postgres/postgres.js";
import { metabaseSource } from "./sources/metabase/metabase.js";
import { airtableSource } from "./sources/airtable/native-source.js";
import { zoomSource } from "./sources/zoom/native-source.js";
import { teamsSource } from "./sources/teams/native-source.js";
import { jiraSource } from "./sources/jira/jira.js";
import { confluenceSource } from "./sources/confluence/confluence.js";
import { outlookCalendarSource } from "./sources/outlook-calendar/outlook-calendar.js";
import { outlookMailSource } from "./sources/outlook-mail/outlook-mail.js";
import { defineNotionSource } from "./sources/notion/notion.js";
import { LINEAR_SOURCE_TYPE, defineLinearSource } from "./sources/linear/linear.js";
import { defineSlackSource } from "./sources/slack/slack.js";
import { TELEGRAM_ENDPOINTS, defineTelegramSource } from "./sources/telegram/telegram.js";
import { tldvSource } from "./sources/tldv/tldv.js";
import { experimentalSources } from "./vendored/experimental-source.js";
import { vendoredForkOf } from "./vendored/vendored-read.js";

/**
 * **Which Sources this image ships, and which of them this process registers.**
 *
 * One file, one list, and one `register` call per Source. It is the *composition root* for plugins in the same sense
 * `app.module.ts` is for providers: `SourceRegistry` decides what a Source **is**, this decides
 * which ones **exist**, and neither branches on the other's contents.
 *
 * ## Why registration is a provider and not a line in an entrypoint
 *
 * All four entrypoints share one `AppModule`, and the read path lives in the worker
 * while the *registry* is consulted by anything holding a Connection. Registering from
 * `main.worker.ts` would give the api process a different catalog from the worker's — a Connection
 * that a pulse accepts and a refresh cannot read. `onModuleInit` runs in every entrypoint, so every
 * process agrees about what a Source type means.
 *
 * ## Validation is the registry's, at boot, and it stays there
 *
 * `register` throws for a duplicate key, a budget that is incoherent or does not cover the hosts the
 * Source may reach, a browse tree with nowhere to write what
 * it browses, or a classifier outside the vocabulary. Nothing here catches those — a plugin this file lists and the
 * registry refuses is a boot that does not happen, which is the point.
 *
 * ## And what `GET /api/dashboard/catalog` serves
 *
 * `describe()` below turns the registry into the catalog's rows. It lives here rather than in the
 * controller because *which Sources exist, and what a connect screen may know about one* is this
 * file's question — the controller's is who is asking. It answers **every registered Source**,
 * including the ones that cannot be connected right now, because hiding a misconfigured Source makes
 * a broken deploy look like a smaller product and the absence is invisible in a screenshot and in a
 * bug report.
 */

/**
 * Why a Source cannot be connected right now. `null` alongside `available: true`.
 *
 * ⚠ **Written in the order `catalogEntryOf` evaluates them, and `not_connectable` is first**. A Source this build has written no creation path for cannot be helped
 * by configuring an OAuth client and would be unconnectable in an empty Vault, so answering the
 * other one about it would send a person to fix something that is not the problem.
 *
 * `switched_off` is the fourth  and it is decided **after** the other
 * three, by `SourceCatalog.describe` rather than by `catalogEntryOf`: an operator's
 * `EXPERIMENTAL_SOURCES_OFF`, or a fork class that failed to import at boot, overrides whatever
 * `catalogEntryOf` would otherwise have said — a Source stopped by its own operator is unavailable
 * regardless of whether it would also have been `not_configured`.
 */
export type SourceUnavailableReason = "not_connectable" | "not_configured" | "switched_off";

/** One catalog row. `packages/contract`'s `catalogSourceSchema` is this, in `snake_case`. */
export interface CatalogEntry {
  readonly operationPermissions?: {enabled: boolean; families: ReturnType<typeof permissionFamilies>};
  readonly sourceType: string;
  /**
   * **The plugin's own `display.name`, not the catalog key**.
   *
   * This field used to be filled with `sourceType` and a comment saying a display slot had been
   * refused. The ruling reverses that: a human name and a blurb come from the plugin so that adding
   * a Source is **zero edits to `apps/web`**.
   */
  readonly displayName: string;
  /** The plugin's one-line `display.blurb` — what this Source puts in a Vault, in a person's words. */
  readonly blurb: string;
  readonly authKind: string;
  /**
   * **How this Source is connected, or `null` for one this build has no creation path for**
   *  — `connectVia`, derived from the AuthKind and never declared by a plugin.
   *
   * It is on the wire so that `apps/web` can tell *leave for a consent screen* from *paste a
   * credential you already hold* **without knowing the AuthKind vocabulary**. `authKind` above stays for diagnostics
   * and is branched on by nothing in the SPA — `apps/web/test/catalog-connect-via.test.ts` pins it.
   */
  readonly connectVia: ConnectPath | null;
  /**
   * **How a person gets the credential when they have to make it themselves, or `null`**
   *  — the plugin's `display.install`, forwarded verbatim.
   *
   * It is on the wire so the connect screen can draw a `pasted_token` Source's install without
   * learning one word of that provider's vocabulary: the steps, the permission table, the
   * disclosures and the field labels are all the plugin's own sentences. `null` for every
   * `oauth_redirect` Source, whose instruction is the provider's consent screen.
   */
  readonly install: SourceInstallGuideWire | null;
  /**
   * **What disconnecting costs, for a Source that cannot be read again — or `null`**  — the plugin's `display.disconnectNote`, forwarded verbatim.
   *
   * Non-null exactly for a `pushOnly` Source (the registry holds both directions), so the disconnect
   * dialog can replace its two generic clauses — *nothing changes inside the account*, *connecting
   * again downloads everything* — without learning which Source cannot be re-read or typing its words.
   */
  readonly disconnectNote: string | null;
  /**
   * **What *reconnect needed* costs while it lasts, or `null`**  — the
   * plugin's `display.repairNote`, forwarded verbatim, for the card and the repair panel.
   */
  readonly repairNote: string | null;
  /**
   * **What to send an administrator, or `null`**  — the plugin's
   * `display.connectNote` with `copyablePath` made absolute on this deployment's public origin (`null`
   * too when there is none, as a link without an origin is not one a person can send).
   */
  readonly connectNote: { readonly text: string; readonly copyable: string } | null;
  /**
   * **The pairing panel's words, or `null` for a Source with nothing to pair**  — the plugin's `display.pairing`, forwarded verbatim. The bot's page draws
   * the panel only when it is non-null.
   */
  readonly pairing: SourcePairingWordsWire | null;
  /**
   * **The group list's words, or `null` for a Source with no group list**  — the plugin's `display.admissions`, forwarded verbatim. The bot's page draws
   * the list only when it is non-null.
   */
  readonly admissions: SourceAdmissionWordsWire | null;
  /** What the user will be asked to grant, so the connect screen can say so before they leave. */
  readonly scopes: readonly string[];
  /**
   * **Whether every declared scope only reads** — `isReadOnlyGrant`, per entry [`auth-kind.ts`].
   *
   *  This is the derivation for a Source nobody has connected yet, which is exactly the
   * moment the claim is made.
   */
  readonly readOnly: boolean;
  /** Generated from the plugin's Zod object, never hand-written. */
  readonly configSchema: Record<string, unknown>;
  readonly available: boolean;
  readonly unavailableReason: SourceUnavailableReason | null;
  /**
   * **Whether this Source can name no account, so the connect form must ask** — the plugin's
   * `display.accountNameless`, defaulted to `false`.
   *
   * On the wire so the connect screen can draw its one name field exactly when the account cannot
   * tell two Connections apart — Fathom's is a bare user id, tl;dv's a fingerprint of the key —
   * without a list of source types in `apps/web`. Replaces `accountReadable` on this wire: that
   * declaration answers a different question (may `provider_account_id` be shown?) and had no reader
   * here — the connect form's one reader read it backwards, which is the bug this field fixes.
   */
  readonly accountNameless: boolean;
  /**
   * **Whether a dead credential for this Source can be replaced in place** — the plugin's
   * `display.repairable`, defaulted to `true`.
   *
   * On the wire so the card can withhold *Reconnect*, and the page its repair panel, for the one
   * kind of Source where the repair could only succeed with the credential that died — without a
   * list of source types in `apps/web`. The route refuses it too; this only keeps a person from
   * being offered it.
   */
  readonly repairable: boolean;
  /**
   * **Whether this Source ships without a live pass** — the plugin's `experimental` slot. On the wire so the catalog can group it apart and say what the mark means,
   * without a list of source types in `apps/web`.
   */
  readonly experimental: boolean;
  /**
   * **Whether the person connects with their own OAuth app** — `oauthClient: { from: "connection" }`. On the wire so the connect form knows to ask for the client.
   */
  readonly needsOwnOauthClient: boolean;
  /**
   * **Whether the person supplies the instance address** — `apiKey` with `personSuppliedOrigin`. On the wire so the paste form knows to ask for it.
   */
  readonly needsInstanceAddress: boolean;
  /** Whether the pasted-secret form also asks for a client id. */
  readonly needsClientId: boolean;
  /**
   * **The one shared callback, as the person registers it with their app**, or `null` — for every
   * Source that does not ask for an own client, and on a server with no public origin.
   */
  readonly oauthRedirectUri: string | null;
}

/**
 * ⚠ **Every field of a `CatalogEntry`, mapped to its wire name — and exhaustive by type.**
 *
 * `GET /api/dashboard/catalog` hand-writes its JSON body, correctly: it carries a generated JSON Schema, and the
 * global `CamelCaseToSnakeCaseInterceptor` would rewrite `additionalProperties` to
 * `additional_properties` and turn a valid document into a broken one [`connections.controller.ts`].
 * The cost of stepping outside the case edge was that **any field added to `CatalogEntry` silently
 * never reached the wire**, undetected until this mapping made it a compile error.
 *
 * The mapped type is the fix, and it is a compile-time one: `-?` makes every key required, so a
 * field added to the entry stops this file compiling until somebody says what it is called on the
 * wire. `catalog-wire.test.ts` closes the far end — that the names here are exactly
 * `catalogSourceSchema`'s keys. It has already earned itself twice over: `blurb` and `read_only`
 * arrived with the display ruling and could not have been quietly dropped.
 */
const CATALOG_WIRE_NAMES: { readonly [K in keyof CatalogEntry]-?: string } = {
  operationPermissions: "operation_permissions",
  sourceType: "source_type",
  displayName: "display_name",
  blurb: "blurb",
  authKind: "auth_kind",
  connectVia: "connect_via",
  install: "install",
  disconnectNote: "disconnect_note",
  repairNote: "repair_note",
  connectNote: "connect_note",
  pairing: "pairing",
  admissions: "admissions",
  scopes: "scopes",
  readOnly: "read_only",
  configSchema: "config_schema",
  available: "available",
  unavailableReason: "unavailable_reason",
  accountNameless: "account_nameless",
  repairable: "repairable",
  experimental: "experimental",
  needsOwnOauthClient: "needs_own_oauth_client",
  needsInstanceAddress: "needs_instance_address",
  needsClientId: "needs_client_id",
  oauthRedirectUri: "oauth_redirect_uri",
};

/**
 * One catalog row in the wire's own `snake_case`, built from the mapping above so that adding a
 * field is one line and forgetting one is a type error.
 *
 * Values are forwarded **verbatim** and never case-converted — `config_schema` is a foreign document
 * we generate and pass on, and rewriting keys inside it is the bug this whole route exists to avoid.
 */
export function catalogEntryToWire(entry: CatalogEntry): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(CATALOG_WIRE_NAMES).map(([field, wireName]) => [wireName, entry[field as keyof CatalogEntry]]),
  );
}

/**
 * **The six slots the catalog reads, and no seventh.**
 *
 * A `Pick` rather than the whole `SourcePlugin`, for a reason the compiler makes plain: `TRaw`
 * threads through `extractor` and `normalizer` in both directions, so a parameter typed as the whole
 * plugin is *invariant* in it and no erased spelling — `unknown`, `never` — accepts both Drive's and
 * the Fixture's. Naming the slots instead also says what the catalog is: a projection of the
 * plugin's *declarations*, never of its behaviour. Nothing here can read a file or call a provider.
 *
 * `enumeration` is the fifth: a push Source's delivery says which
 * public origins its provider will deliver to, and a server whose origin it will not deliver to
 * cannot connect one.
 */
export type CatalogDeclarations = Pick<
  SourcePluginSlots<z.ZodType, never>,
  "sourceType" | "display" | "authKind" | "configSchema" | "enumeration" | "experimental"
>;

/**
 * **One plugin, as one catalog row** — the whole of `describe`'s per-Source work, pulled out of the
 * provider so it can be driven by the *real* plugins without a Nest container or a loaded
 * environment [`test/source-catalog-entry.test.ts`]. `describe` below is the loop around it.
 *
 * Everything a connect screen renders comes from the plugin's own declarations: the name and the
 * blurb from `display`, the read-only claim from the AuthKind's scopes through `isReadOnlyGrant`,
 * the form from `configSchema`. Nothing here is keyed by `sourceType`, which is the property the
 * display ruling bought — a Source added to `SourceCatalog.onModuleInit` needs no edit here and no
 * edit in `apps/web`.
 */
export function catalogEntryOf(plugin: CatalogDeclarations, context: CatalogContext): CatalogEntry {
  const flow = oauthFlowOf(plugin.authKind);
  const via = connectVia(plugin.authKind);
  const delivery = pushDeliveryOf(plugin.enumeration);
  const ownClient = needsOwnOauthClient(plugin.authKind);
  // ⚠ **`not_connectable` is asked first, and the order is the decision**. This chain
  // used to start at the OAuth client, so a Source with **no flow at all** skipped every check and
  // was advertised `available: true` — a *Connect* button that answered `500` for the Fixture and
  // for four AuthKinds besides. Asking *can this build connect it at all* first is also the honest
  // order for a person: configuring a client would not help.
  //
  // ⚠ **A push Source is `not_configured` on a server its provider will not deliver to**, beside the
  // OAuth client and for the same reason: the missing
  // thing is this deployment's configuration, and a button would answer with a form whose last step
  // (`setWebhook`) cannot work. Telegram delivers only to `https:` on four ports, so a laptop without
  // a tunnel shows the sentence rather than the button.
  const unavailableReason: SourceUnavailableReason | null =
    via === undefined
      ? "not_connectable"
      : flow !== undefined && flow.oauthClient.from === "config" && !context.hasOauthClient(flow.oauthClient.key)
        ? "not_configured"
        : delivery !== undefined && (context.publicOrigin === undefined || !delivery.acceptsOrigin(context.publicOrigin))
          ? "not_configured"
          : null;

  return {
    sourceType: plugin.sourceType,
    displayName: plugin.display.name,
    blurb: plugin.display.blurb,
    authKind: plugin.authKind.kind,
    // Derived, never declared: a plugin says which AuthKind it uses, and `connectVia` is the one
    // function that turns that into *is there a creation path, and which one*.
    connectVia: via ?? null,
    // Verbatim from the plugin, and `null` rather than `undefined`: `catalogSourceSchema` is strict
    // and a missing key is not the same wire value as an explicit absence.
    install: plugin.display.install ?? null,
    disconnectNote: plugin.display.disconnectNote ?? null,
    repairNote: plugin.display.repairNote ?? null,
    connectNote:
      plugin.display.connectNote === undefined || context.publicOrigin === undefined
        ? null
        : { text: plugin.display.connectNote.text, copyable: `${context.publicOrigin.origin}${plugin.display.connectNote.copyablePath}` },
    pairing: plugin.display.pairing ?? null,
    admissions: plugin.display.admissions ?? null,
    // `flow?.scopes ?? []` is the *declared* grant and `readOnly` is derived from the same
    // `authKind` rather than from this list, so an AuthKind whose scopes do not travel the OAuth
    // flow — an API key, the Fixture — cannot answer `read_only: true` on an empty array.
    // `isReadOnlyGrant` refuses `[]` outright for exactly that reason.
    scopes: flow?.scopes ?? [],
    readOnly: isReadOnlyGrant(plugin.authKind),
    configSchema: z.toJSONSchema(plugin.configSchema, { io: "input" }) as Record<string, unknown>,
    available: unavailableReason === null,
    unavailableReason,
    accountNameless: isAccountNameless(plugin.display),
    repairable: isRepairable(plugin.display),
    experimental: plugin.experimental,
    needsOwnOauthClient: ownClient,
    needsInstanceAddress: suppliesOrigin(plugin.authKind),
    needsClientId: plugin.authKind.kind === "session",
    // The same string `OauthFlowService.redirectUri` builds: `PUBLIC_ORIGIN` is one bare origin.
    oauthRedirectUri: ownClient && context.publicOrigin ? `${context.publicOrigin.origin}${OAUTH_CALLBACK_PATH}` : null,
  };
}

/** What `describe` needs to know about the asking Vault, so the catalog can mark a conflict. */
export interface CatalogContext {
  /** Whether an OAuth client is configured for a key — `OauthClientRegistry.find` in one lambda. */
  readonly hasOauthClient: (key: string) => boolean;
  /**
   * This server's public origin, or `undefined` when none is configured — what a push Source's
   * provider would deliver to. Required rather than optional, so a caller
   * that forgot it cannot quietly advertise a push Source that can never be connected.
   */
  readonly publicOrigin: URL | undefined;
}

/** Thrown for an `EXPERIMENTAL_SOURCES_OFF` entry that cannot mean *switch this Source off*. */
export class InvalidExperimentalOff extends Error {
  constructor(sourceType: string, reason: string) {
    super(`EXPERIMENTAL_SOURCES_OFF names ${JSON.stringify(sourceType)}, ${reason}`);
    this.name = "InvalidExperimentalOff";
  }
}

@Injectable()
export class SourceCatalog implements OnModuleInit {
  readonly #logger = new Logger(SourceCatalog.name);
  readonly #config: ConfigService;
  readonly #registry: SourceRegistry;
  readonly #metrics: MetricsService | undefined;
  readonly #vendored: string[] = [];
  /**
   * **Every experimental Source this deployment has switched off**  —
   * `EXPERIMENTAL_SOURCES_OFF`'s names, populated at `onModuleInit`, plus any name
   * `VendoredWorkerCheck` adds later the same boot because that Source's fork class failed to
   * import. One set for both origins: `describe` cannot tell them apart and does not need to — a
   * Source an operator named and a Source whose class would not import are the identical answer to
   * a person looking at the catalog.
   */
  readonly #experimentalOff = new Set<string>();

  constructor(config: ConfigService, registry: SourceRegistry, @Optional() metrics?: MetricsService) {
    this.#metrics = metrics;
    this.#config = config;
    this.#registry = registry;
  }

  /**
   * Every registered Source, as the connect screen reads it.
   *
   * **`config_schema` is generated** from the same `z.object` that validates `POST /api/dashboard/connections`'s
   * body, so the form and the validation cannot disagree. `scopes` is
   * returned because it is public knowledge and the user should be able to see what will be asked
   * for. `authorizationEndpoint`, `tokenEndpoint` and `apiHosts` are **not**: the SPA never contacts
   * a provider directly, and a wire field nobody reads is a wire field somebody will one day trust.
   *
   * The two ways a Source can be unavailable, and both of them are *marked*:
   *
   * - `not_connectable` — this build has written **no creation path** for its AuthKind.
   *   Asked first, because configuring a client would not help and neither would disconnecting a
   *   sibling. It is what stops four AuthKinds and the Fixture advertising a button that answers a
   *   `500`; `connectVia` in `auth-kind.ts` is the whole of the derivation.
   *
   * - `not_configured` — no OAuth client for its `oauthClient` key (a `from: "connection"` Source has nothing to configure). A Google Source shows it
   *   in a development boot and on a customer's server without Google [on-prem package]; production
   *   and dev check the Google pair before they deploy. ⚠
   *   Fathom's pair is optional everywhere, so a production deploy
   *   without it shows Fathom `not_configured` — visible, and harmless. It is also a push Source on
   *   a server whose public origin its provider will not deliver to — Telegram without an `https:`
   *   origin on port 443, 80, 88 or 8443.
   */
  /**
   * **Which of the registered Sources are read by a worker rather than by us**.
   *
   * The one place that answer exists, because this is the one place that decides which Sources exist
   * at all. `VendoredWorkerCheck` reads it at boot to prove the image imports the configured ones,
   * and **nothing else may**.
   *
   * Every registered vendored Source: the unconditional ones in every boot, `linear`
   * only when the development-only flag asks for it.
   */
  get vendoredSourceTypes(): readonly string[] {
    return this.#vendored;
  }

  describe(context: CatalogContext): readonly CatalogEntry[] {
    return this.#registry.list().map((plugin) => {
      const families = permissionFamilies(plugin.operations ?? {});
      const entry: CatalogEntry = {...catalogEntryOf(plugin, context), ...(families.length ? {operationPermissions: {enabled: this.#config.config.sourceOperationsEnabled && !this.isSwitchedOff(plugin.sourceType), families}} : {})};
      // ⚠ **Overrides whatever `catalogEntryOf` decided, and that is the point**: a Source an operator switched off, or whose fork class would not import,
      // is unavailable regardless of what its OAuth client or its AuthKind would otherwise have
      // answered. Checked here rather than inside `catalogEntryOf` because the reason lives in this
      // deployment's own state (`#experimentalOff`), not in the plugin's declarations or in the
      // asking Vault's `CatalogContext` — the same reason `vendoredSourceTypes` is a property of
      // this class and not a fourth `CatalogContext` field every caller would have to thread through.
      if (this.#experimentalOff.has(plugin.sourceType)) {
        return { ...entry, available: false, unavailableReason: "switched_off" };
      }
      return entry;
    });
  }

  /**
   * **Marks an experimental Source switched off for the rest of this boot**. `VendoredWorkerCheck` is the one caller outside `onModuleInit`: a fork class that
   * fails to import lands a Source here instead of refusing the boot.
   *
   * Not validated against the registry — every caller already knows the Source is experimental,
   * because that is what put it on the list being checked in the first place.
   */
  switchOffExperimental(sourceType: string): void {
    this.#experimentalOff.add(sourceType);
  }

  /** Whether `describe` currently marks this Source `switched_off` — what a caller outside the HTTP wire asks. */
  isSwitchedOff(sourceType: string): boolean {
    return this.#experimentalOff.has(sourceType);
  }

  onModuleInit(): void {
    /**
     * The Fixture is behind a flag because it is *"a development-only Source with no provider"*.
     * Drive is the opposite: a real Source, in every image, whose only variable is whether an OAuth
     * client happens to be configured for it — and the rule for that case is **marked
     * `available: false`, never hidden**. `describe()` above turns a missing
     * `GOOGLE_SOURCE_CLIENT_*` into `unavailable_reason: "not_configured"`, which can only happen in
     * a development boot, and which is precisely where a developer needs to be told why the button
     * is missing rather than left to grep.
     *
     * A `GOOGLE_DRIVE_ENABLED` flag was the alternative and it is refused for the same sentence: a
     * flag that gates *registration* gates the catalog too, so an unconfigured deploy would answer
     * with a smaller product and the absence would be invisible in a screenshot and in a bug report.
     */
    const converter = socketConverter({
      socketPath: this.#config.config.converterSocketPath,
      ocrSocketPath: this.#config.config.converterOcrSocketPath,
      metrics: this.#metrics ?? { converterCall: () => undefined, converterUnavailable: () => undefined },
    });
    this.#registry.register(defineGoogleDriveSource(undefined, converter));

    /**
     * **Gmail registers on the same terms, and the terms are the point**.
     *
     * It shares Drive's OAuth client — one Source client for the whole Cloud project  —
     * so the *only* variable is whether `GOOGLE_SOURCE_CLIENT_ID`/`_SECRET` happen to be configured,
     * and the answer for that case is the same one Drive gets: `describe()` marks the row
     * `available: false, unavailable_reason: "not_configured"` and **never hides it**. Two Sources
     * behind one client also means the failure is shared: an unconfigured deploy loses both buttons
     * at once, and a catalog that quietly shrank by two would be twice as invisible in a screenshot.
     *
     * One import and this line. The claim was audited against the built Drive Source
     * and it holds in `apps/api/src`: no migration, no
     * configuration, no runtime edit, and nothing here branching on which Source it is registering.
     * What the audit corrected is the *other* side — two committed test fixtures fail the build when
     * a Source is added and forgotten, which is a property worth keeping rather than a defect.
     */
    this.#registry.register(defineGmailSource(undefined, converter));

    /**
     * **Google Calendar registers on the same terms, and it is the third Source through one client**.
     *
     * Unconditional, for the sentence Drive and Gmail are both registered under: an unconfigured
     * Source is marked `available: false, unavailable_reason: "not_configured"` and **never hidden**.
     * All three share `GOOGLE_SOURCE_CLIENT_ID`/`_SECRET`, so an unconfigured deploy now
     * marks three rows — and a catalog that quietly shrank by three would be three times as invisible
     * in a screenshot and in a bug report.
     *
     * ⚠ **This is the third `register`, and the *"one import and one line"* claim survived a third
     * Source with one correction to its own scope**. There is still no migration, no configuration and nothing here
     * branching on which Source it is registering. `refresh.service.ts`'s store-versus-reconfirm, which an
     * `alwaysFull` Source is the first to make expensive. That count was taken against two census
     * Sources, and the third arm is what it did not cover.
     *
     * ⚠ It is also the first registered Source to declare `alwaysFull`, so
     * `connections-view.ts`'s `sync_mode_reason: "not_supported"` has a producer for the first time. Nothing here depends on that; it is recorded because the value reaching a
     * screen for the first time is the kind of thing a catalog file is read to find out.
     */
    this.#registry.register(googleCalendarSource);

    /**
     * **Slack registers on the same terms, and it is the first Source those terms do not stretch
     * for**.
     *
     * Unconditional, for the sentence the three Google Sources are registered under — but the
     * *variable* the other three have does not exist here. Slack is `apiKey`: there is no OAuth client
     * to be configured or unconfigured, so `describe()` never marks it `not_configured` and an
     * unconfigured deploy loses nothing. What it can be marked is `not_connectable`, and only until
     * the token route exists  — `connectVia` answers `pasted_token` for this AuthKind, so
     * the row carries the honest word for *this build cannot create one of these yet* rather than a
     * button that answers a `500`.
     *
     * ⚠ **This is the fourth `register`, and it is the whole of the mandatory production diff outside
     * the plugin's own directory**  — one import and this line. Name, blurb, scopes, the
     * read-only claim, the config schema and availability are all derived from the plugin;
     * there is no migration, no configuration, no module edit and nothing here branching on which
     * Source it is registering.
     *
     * ⚠⚠ **It is placed *before* the Fixture's environment-gated early return, and that is not
     * cosmetic**: `fixtureSourceEnabled` is false outside development, so a `register` written below
     * that `if` would never run in production and **the Source would simply not exist** — no catalog
     * row, no read path, and a Connection that could not be created. The failure would be invisible in
     * every development boot, which is where it would be tested.
     */
    this.#registry.register(defineSlackSource(undefined, undefined, converter));

    /**
     * **Fathom registers on the same terms, above the Fixture's early return for Slack's reason**.
     *
     * Unconditional: its OAuth client is optional in every environment, and without it `describe()`
     * marks the row `not_configured` and never hides it. One import and this line are the whole of the
     * mandatory production diff outside the plugin's directory, beside one row in the OAuth client
     * table and the config pair.
     */
    this.#registry.register(fathomSource);
    /**
     * **Telegram registers on the same terms, and it is the first push Source**.
     *
     * Unconditional, for the sentence every Source above is registered under — but its variable is
     * neither an OAuth client nor anything else a Source declares: it is **this server's public
     * origin**, which Telegram must be able to deliver to. `describe()` marks the row
     * `not_configured` when `PUBLIC_ORIGIN` is unset or is not `https:` on a port Telegram accepts, so
     * a development laptop shows the sentence and never a form whose last step cannot work.
     *
     * ⚠ **Before the Fixture's environment-gated early return**, for Slack's reason: below it, the
     * Source would not exist in production at all.
     *
     * ⚠ **Built here with the origin, rather than imported ready-made**:
     * every read compares the webhook Telegram holds with exactly this server's webhook URL, so the
     * plugin has to know the origin it was registered under — the same value `describe()` judges
     * availability by and the connect path registers the webhook on.
     */
    this.#registry.register(defineTelegramSource(TELEGRAM_ENDPOINTS, this.#config.config.publicOrigin, converter));

    /**
     * **tl;dv registers on the same terms, and it is the first Source with *no variable at all***.
     *
     * Unconditional, like every line above it — but the sentence they are all registered under
     * (*an unconfigured Source is marked `not_configured` and never hidden*) has nothing to say here:
     * an `apiKey` Source needs no OAuth client, no environment variable and no public origin, so
     * `describe()` can never mark this row `not_configured` and tl;dv is `available: true` in every
     * environment from the first deploy. One import and this line are the whole of the mandatory
     * production diff outside the plugin's directory — no OAuth client row, no config pair, no
     * migration.
     *
     * ⚠ **Before the Fixture's environment-gated early return**, for Slack's reason: below it the
     * `register` would never run in production and the Source would simply not exist — no catalog
     * row, no read path, and a Connection that could not be created — while every development boot
     * looked fine.
     */
    this.#registry.register(tldvSource);

    /**
     * **PostgreSQL registers on the same terms**  — the first
     * Source connected through a database login (`direct_connection`). Unconditional: it declares no
     * OAuth client and no delivery, so nothing about this deployment can mark it unavailable. Above the
     * Fixture's early return, for Slack's reason.
     */
    this.#registry.register(postgresSource);
    this.#registry.register(metabaseSource);
    // Native implementation, still experimental until live acceptance. No Python import gate.
    this.#registry.register(airtableSource);
    this.#registry.register(zoomSource);
    this.#registry.register(teamsSource);

    /**
     * **Fireflies registers on tl;dv's terms**: a pasted key, no OAuth
     * client and no configuration, so it is `available: true` everywhere. It was an experimental row
     * until it was promoted; the row left `EXPERIMENTAL_SOURCES` in the same change, because a second
     * `register` of one key throws. Above the Fixture's early return, for Slack's reason.
     */
    this.#registry.register(firefliesSource);

    /**
     * **Jira registers natively**: the second Source promoted out of the
     * fork. Without its OAuth client pair it is `not_configured`, never hidden — the vendored row's terms.
     * Above the Fixture's early return, for Slack's reason.
     */
    this.#registry.register(jiraSource);
    this.#registry.register(confluenceSource);

    /**
     * **Outlook Mail and Outlook Calendar register natively**, replacing the
     * vendored rows. One OAuth client, `microsoft`: without its pair both are `not_configured`, never hidden.
     * Above the Fixture's early return, for Slack's reason.
     */
    this.#registry.register(outlookMailSource);
    this.#registry.register(outlookCalendarSource);

    /**
     * **Shopify registers on Metabase's terms**: the person supplies the
     * store's address and their own app's client, so nothing is configured here. Above the Fixture's
     * early return, for Slack's reason — and behind `SHOPIFY_SOURCE_ENABLED` [D7]: on for the dev
     * contour, off in production until Shopify answers about its API Terms.
     */
    if (this.#config.config.shopifySourceEnabled) this.#registry.register(shopifySource);

    /**
     * **IBKR registers on Shopify's terms**: a pasted Flex token and a Query ID in
     * `config`, nothing configured here; experimental until a live pass, and behind `IBKR_SOURCE_ENABLED` —
     * enabled in dev and production deployment configs at the owner's request.
     * Above the Fixture's early return, for Slack's reason.
     */
    if (this.#config.config.ibkrSourceEnabled) this.#registry.register(ibkrSource);
    // The Vendored Extractors, behind their own development-only flag. Before the Fixture's early
    // return, because the two flags are independent: a boot may ask for either, both or neither.
    this.#registerVendoredSources(converter);
    // `EXPERIMENTAL_SOURCES_OFF` names experimental Sources, which this line has just registered.
    this.#applyExperimentalOff();

    // **The Fixture ships in the production image and is registered by this line alone**.
    // `platform/config` refuses the variable outside development, so there is no environment in
    // which a real deploy reaches the `register` below — and there is no *second* code path by
    // which a test reaches it either, which is the property the flag exists to buy.
    if (!this.#config.config.fixtureSourceEnabled) return;

    this.#registry.register(fixtureSource);
    this.#logger.warn(
      `the ${FIXTURE_SOURCE_TYPE} Source is registered: it has no provider, reads local files, and exists to prove ` +
        "the read path end to end. FIXTURE_SOURCE_ENABLED is a development-only flag.",
    );
  }

  /**
   * **The Vendored Extractors this image can run**.
   *
   * Two kinds, in two places below:
   *
   * - **Unconditional** — `notion`  (`jira` was here until its promotion), on the terms
   *   every Source above is registered under: without their OAuth client pair they are
   *   `not_configured`, never hidden. The runtime image carries the fork and names it through
   *   `AIRWEAVE_BACKEND_DIR`; a laptop without it registers them all the same, and
   *   `VendoredWorkerCheck` refuses the boot only once one of them is *configured* and its class
   *   does not import.
   * - **Experimental** — every row of `EXPERIMENTAL_SOURCES`, unconditionally. Nothing to configure, so always available; the boot check leaves them out.
   * - **Behind `VENDORED_SOURCES_ENABLED`** — `linear`, which is not promoted. One
   *   flag, refused outside development, one `register` call — the Fixture's shape. Once registered
   *   it is an ordinary row: no `OAUTH_CLIENT_CONFIG_KEYS` row exists for it, so `describe()` marks it
   *   `not_configured` and never hides it.
   *
   * ⚠ **Nothing else in this file learns that a Source is vendored.** The plugin is a factory
   * because its Extractor needs a path and an interpreter, which are configuration — the same
   * liberty `defineGoogleCalendarSource` takes with its endpoints — and `#vendored` is the one list
   * that says which registered Sources those are.
   */
  #registerVendoredSources(converter: Converter): void {
    const fork = vendoredForkOf(this.#config.config);

    // Keep Notion's catalog position; native registration does not join the worker boot check.
    this.#registry.register(defineNotionSource());

    // Every experimental Source, from its one list, in every boot.
    for (const plugin of experimentalSources(fork, converter)) this.#registerVendored(plugin);

    // ── Behind the development-only flag: `linear`, and nothing else. ──
    if (!this.#config.config.vendoredSourcesEnabled) return;
    this.#registerVendored(defineLinearSource(fork));
    this.#logger.warn(
      `the ${LINEAR_SOURCE_TYPE} Source is registered: it reads through a forked Airweave Source class in a ` +
        `short-lived Python worker, from the checkout at ${fork.backendDir}. VENDORED_SOURCES_ENABLED is a ` +
        "development-only flag.",
    );
  }

  /** Register a vendored plugin and remember that it is one — the whole of `#vendored`'s upkeep. */
  #registerVendored<TSchema extends z.ZodType, TRaw>(plugin: SourcePlugin<TSchema, TRaw>): void {
    this.#registry.register(plugin);
    this.#vendored.push(plugin.sourceType);
  }

  /**
   * **The semantic half of `EXPERIMENTAL_SOURCES_OFF`**  — `platform/
   * config` only split the string and refused an empty entry; *which* names are valid is this
   * file's question, because this is the one file that imports `EXPERIMENTAL_SOURCES`.
   * An unknown name or one that names a real, non-experimental Source throws, which is how this
   * refuses the boot the way `SourceRegistry.register` already does for every other misconfigured
   * plugin  — a typo in this list must not silently leave the Source it meant to switch
   * off still reading.
   */
  #applyExperimentalOff(): void {
    // `?? []`: real config always has the array (`parseConfig`'s default), but a hand-built test
    // double often does not, the same tolerance `catalogOf` in `vendored-registration.test.ts` and
    // its siblings already rely on for every other optional field here.
    for (const sourceType of this.#config.config.experimentalSourcesOff ?? []) {
      const plugin = this.#registry.find(sourceType);
      if (plugin === undefined) {
        throw new InvalidExperimentalOff(sourceType, "which is not a registered Source");
      }
      if (!plugin.experimental) {
        throw new InvalidExperimentalOff(sourceType, "which is not an experimental Source");
      }
      this.#experimentalOff.add(sourceType);
    }
  }
}
