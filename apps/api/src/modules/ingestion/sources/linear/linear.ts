import { vendoredInstructions } from "../../vendored/instructions.js";
import { type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { vendoredErrorClassifier } from "../../vendored/vendored-errors.js";
import { vendoredExtractor } from "../../vendored/vendored-extractor.js";
import { type VendoredRaw, vendoredNormalizer } from "../../vendored/vendored-normalizer.js";
import type { VendoredForkLocation } from "../../vendored/vendored-read.js";
import {
  LINEAR_API_HOST,
  LINEAR_GRAPHQL_URL,
  LINEAR_SOURCE_TYPE,
  LINEAR_TABLE,
  linearConfigSchema,
} from "./config.js";

/**
 * **Linear: thirteen slots, and nothing about it says it is vendored**.
 *
 * The first Source in this catalog whose Extractor is not ours. From the outside that is not a
 * property of the Source at all: it fills the same thirteen slots as Gmail, it is read by the same
 * runtime through the same transport under the same budget, its failures arrive in the same
 * vocabulary, and its files land under the same rules. The one file that knows the difference is
 * `vendored/vendored-extractor.ts`, and what it knows is *which process the walk runs in*.
 *
 * ⚠ **That invisibility is a requirement rather than an aesthetic** [spec — the person "is never
 * told which Sources are ours and which are vendored, because the difference is not theirs to care
 * about"]. `linear-plugin.test.ts` reads the catalog row and the display slot for the words that
 * would break it.
 *
 * ## What it is registered behind, and what that is not
 *
 * A development-only flag, exactly as the Fixture Source is [`source-catalog.ts`,
 * `VENDORED_SOURCES_ENABLED`] — because a vendored read needs a Python interpreter and the packaged Airweave library.
 *
 * ⚠ **The flag is not a barrier to promotion, and the catalog is where that is visible.** An
 * unconfigured Source is *marked* `available: false, unavailable_reason: "not_configured"` rather
 * than hidden, so making `linear` supported later is a
 * row in `OAUTH_CLIENT_CONFIG_KEYS`, two configuration variables and the fork in the image — a
 * configuration change and not a rewrite.
 *
 * ## Its two declarations, and neither is a compromise
 *
 * **`alwaysFull`** and **`wholeConnection`**: the vendor exposes a whole-corpus generator and no
 * per-object fetch, and `extractor.fetchObject` is required only by a census — so the port already
 * has the arm this Source needs and nothing is extended to hold it. The full re-read
 * is a declared property the budget can see in advance, paid in requests rather than in correctness:
 * the Manifest still computes the difference and only changed files are written.
 *
 * ⚠ The consequence worth knowing before somebody reads the request count as a defect: **a Buffer
 * miss escalates to the whole Connection**, because `wholeConnection` is what a Source with no
 * addressed read can honestly say.
 */

/**
 * **Linear's ceiling, expressed per minute and deliberately the lower of the two documented
 * numbers.**
 *
 * - **`quota: "linear"`** — the vendor is the quota here, because Linear meters one API per user
 *   rather than per product surface. One host, one bucket, and it is the *same* bucket a native
 *   Source reading Linear would spend from.
 * - **`refillPerMinute. the four teeth `SourceRegistry` enforces, re-run
 *   rather than trusted. `costPerCall (1) ≤ capacity (5)` ✅; `capacity ≥ PROVIDER_CONCURRENCY ×
 *   costPerCall = 4` ✅; `capacity × 4 = 20 ≤ refillPerMinute = 20` ✅; one budgeted host, and it is
 *   the one host the AuthKind lists ✅.
 *
 * ⚠ The house rule every Google declaration is written to — *capacity is four seconds of refill,
 * floored at ten calls* — **cannot be met here and is not fudged**: ten calls' worth of an hourly
 * ceiling is half a minute's allowance, which the fourth tooth refuses outright. A provider whose
 * ceiling is 20 requests a minute does not have a ten-call burst to give, and pretending otherwise
 * would reproduce the prototype's burst-then-wall by construction.
 */
const LINEAR_BUDGET = { quota: "linear", capacity: 5, refillPerMinute: 20, costPerCall: 1 } as const;

/** Thrown when Linear will not say who the token belongs to. See `providerAccount` below. */
export class LinearAccountUnidentifiable extends Error {
  constructor() {
    super(
      "Linear's viewer query returned no user id — a Connection cannot be identified, and an empty identity would " +
        "make the same-account check match every other unidentified Linear Connection",
    );
    this.name = "LinearAccountUnidentifiable";
  }
}

export { LINEAR_SOURCE_TYPE, LINEAR_GRAPHQL_URL, LINEAR_TABLE, linearConfigSchema } from "./config.js";

/**
 * The plugin, built against a fork location.
 *
 * A factory rather than a value, for the reason `defineGoogleCalendarSource` is one: the thing that
 * varies is configuration, and the alternative is a plugin reading the environment behind the
 * runtime's back. `SourceCatalog` supplies `AIRWEAVE_BACKEND_DIR` from `AppConfig`, which is the
 * only place in `apps/api` that reads an environment variable.
 */
export function defineLinearSource(fork: VendoredForkLocation): SourcePlugin<typeof linearConfigSchema, VendoredRaw> {
  return defineSourcePlugin({
    sourceType: LINEAR_SOURCE_TYPE,
    instructions: vendoredInstructions(LINEAR_TABLE, "Linear"),

    /**
     * **What a person reads before they connect it** — the provider's own name for itself, and one
     * line about what lands in the Vault.
     *
     * Checked against `test/catalog-blurbs.test.ts`'s banned list on this side of the wire, and
     * against `linear-plugin.test.ts` for the words that would give the implementation away.
     *
     * *Rejected: "Your Linear workspace, synced"* — `workspace` is on the banned list and `synced`
     * describes our machinery rather than what the person gets.
     */
    display: {
      name: "Linear",
      blurb: "Your Linear issues, projects and comments, saved as text files.",
      // A vendored path is rooted at `linear/<the viewer's name>__<viewer id>/…`.
      accountNameInPaths: true,
    },

    /**
     * ⚠⚠ **`oauth2-access-only`, and it is the first Source to declare it** [`auth-kind.ts`].
     *
     * Linear issues an access token and **no refresh token**. `isRenewable` answers `false`, so a token that
     * stops working moves the Connection to `needs_reconnect` instead of being retried against a
     * grant that cannot be renewed. Declaring `oauth2-refresh` would have been a lie the runtime
     * acts on.
     *
     * ⚠ **`tokenEndpoint` on this member arrives with this Source, which is what `auth-kind.ts`
     * said would happen**: the field was left off until the first access-only Source needed it,
     * *"adding the field is that Source's ticket"*. It is one field and one `oauthFlowOf` arm; the
     * flow itself already distinguishes the two kinds where it matters — the refusal of a grant with
     * no refresh token is guarded on `oauth2-refresh` and by its own comment applies to nothing else.
     *
     * `scopes: ["read"]` — Linear's read-only scope, which `isReadOnlyGrant` recognises, so the
     * consent screen's read-only claim is derived from this declaration rather than typed.
     *
     * `oauthClient` key `"linear"` — its own client, because verification and revocation at Linear are
     * per application. No row exists for that key in `OAUTH_CLIENT_CONFIG_KEYS`, which is precisely
     * why the catalog marks this Source `not_configured` today and why promoting it is configuration.
     *
     * `revocationEndpoint` — Linear's documented revoke endpoint, declared for the record. ⚠ The
     * declaration is not honoured: `connect.service.ts`'s `disconnect` calls no revocation endpoint
     * for any Source, declared or not — it only logs a loud warning that a plugin asked for a call
     * this build does not make [`connect.service.ts`'s own header]. Unverified against a live account
     * either way. like every other provider fact here.
     *
     * **No `permissionsUrl`, and the absence is a declaration**: the
     * pair answers one question between them — *what happens to the grant, and what can the person
     * do about it* — and this Source answers the first half, which is the half that needs no page.
     * Where a person reviews their own Linear authorisations is a URL nobody here has confirmed, and
     * `auth-kind-declarations.test.ts` is satisfied by the revocation rather than by a guess put
     * behind a link on a disconnect screen.
     */
    authKind: {
      kind: "oauth2-access-only",
      authorizationEndpoint: "https://linear.app/oauth/authorize",
      tokenEndpoint: "https://api.linear.app/oauth/token",
      scopes: ["read"],
      oauthClient: { from: "config", key: "linear" },
      revocationEndpoint: "https://api.linear.app/oauth/revoke",
      apiHosts: [LINEAR_API_HOST],
    },

    configSchema: linearConfigSchema,
    extractor: vendoredExtractor(LINEAR_TABLE, fork),
    normalizer: vendoredNormalizer(LINEAR_TABLE),

    /** See this file's header: the arm the port already had, not an extension made to fit. */
    enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection",

    errorClassifier: vendoredErrorClassifier("Linear"),
    budget: { [LINEAR_API_HOST]: LINEAR_BUDGET },

    /**
     * **The viewer's own id at Linear**.
     *
     * ⚠ **Asked on *our* side of the wire, with one GraphQL query, and not by starting a worker.**
     * This slot runs at `/api/oauth/callback`, before a credential exists, and its answer decides
     * whether a reconnect is the same account — spending a process, an interpreter and a fork
     * checkout on a question that is one HTTP request is the wrong trade, and it would make the
     * connect flow depend on a Python tree.
     *
     * The **id** rather than the email, which is where this differs from the Google Sources: a
     * Linear `viewer.id` is stable across a person renaming themselves or changing their address,
     * and unlike Gmail's the value is not a path segment here — `paths` are rooted at `linear/`
     * because a Vault holding two Linear accounts is allowed. An email would buy legibility and cost
     * a Connection at the first address change — which is exactly why the account stays the id even
     * though `accountName` below is no longer null: the guard, the budget key
     * and the path segment's id half must not move just because the viewer can now be named.
     *
     * `credentialOwner` is `null`: the grant acts as the viewer, and the viewer *is* the account —
     * there is no principal below it for a reconnect to swap. `accountName` is the viewer's name,
     * falling back to their email when Linear answers no name, and `null` only when neither is
     * given — blank is not a name.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const response = await session.http().send({
        method: "POST",
        url: LINEAR_GRAPHQL_URL,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ viewer { id name email } }" }),
      });
      const viewer = response.json<{ data?: { viewer?: { id?: unknown; name?: unknown; email?: unknown } } }>().data
        ?.viewer;
      const id = typeof viewer?.id === "string" ? viewer.id.trim() : "";
      if (id === "") throw new LinearAccountUnidentifiable();
      return { account: id, credentialOwner: null, accountName: nonEmpty(viewer?.name) ?? nonEmpty(viewer?.email) ?? null };
    },

    /**
     * `null`: the vendor's Source walks every team, project, user and issue the token can see, and
     * takes no selection. Offering a browse tree we could not honour is the *screen inviting a
     * choice we do not act on* failure the Google Sources' selection modules name.
     */
    selection: null,
    /**
     * **A flat fifteen minutes, no multiple**  — the same
     * position tl;dv and Fathom hold, whose docblocks this one now matches: every pass here walks the
     * whole listing too, but the corpora are small and the passes short, so `floorMs` is the only
     * number that ever applies and `passMultiple` would only charge a steady state that never grows.
     */
    minReadInterval: { floorMs: 900_000, passMultiple: 0 },
    longReads: false,
    experimental: false,
  });
}

/** Blank is not a name. */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}
