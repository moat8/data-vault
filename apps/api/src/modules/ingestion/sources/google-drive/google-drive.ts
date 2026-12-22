import { googleDriveInstructions } from "./instructions.js";
import { type Converter, ConverterUnavailable } from "../../../../platform/converter/index.js";
import type { RequestBudgetDeclarations } from "../../request-budget.js";
import { type BrowsePage, type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { GOOGLE_DRIVE_SOURCE_TYPE, driveConfigSchema } from "./config.js";
import { DriveApi, type DriveEndpoints, GOOGLE_DRIVE_ENDPOINTS } from "./drive-api.js";
import { classifyDriveError } from "./errors.js";
import { driveExtractor } from "./extractor.js";
import { type DriveObjectRaw, normalizeDriveEntity } from "./normalizer.js";
import { browseDrive } from "./selection.js";
import { googleDriveOperations } from "./operations.js";
import { sheetsReadOperations } from "./sheets-read.js";
import { docsWriteOperations } from "./docs-write.js";
import { driveFilesWriteOperations } from "./files-write.js";
import { driveFilesReadOperations } from "./files-read.js";
import { sheetsValuesOperations } from "./sheets-values.js";
import { sheetsWriteOperations } from "./sheets-write.js";

/**
 * **Google Drive: twelve slots, and every one of them is somebody's decision**.
 *
 * The eleven tickets before it exist so that this object could be written with nothing left to
 * choose. What each slot *is* lives in the module beside it; what is written here is the declaration
 * and the reason it takes that value.
 *
 * ## What Drive enumerates, and what is invisible in it
 *
 * Native Docs, native Sheets one `.csv` per tab, and uploaded text. Google Docs and
 * Google Sheets are never built as Sources of their own, so Drive is the only route any of this
 * reaches a Vault by. Binaries, Slides, Forms and Drawings are **not enumerated at all** rather than
 * skipped, because a `forbidden` skip downgrades a full read's coverage and would disable deletion
 * for anyone who keeps a photo in Drive.
 *
 * ## Two debts against a live account, still undischarged
 *
 * And neither is dischargeable offline. They are named here
 * because this is the file somebody will read when the bug report arrives:
 *
 * 1. **Whether `files.export` on a multi-tab Doc returns every tab**, or repeats `documents.get`'s
 *    first-tab-only truncation. If it truncates, a Doc's `.md` is silently half a document, and
 *    `extractor.ts`'s document arm needs the same treatment its spreadsheet arm already has.
 * 2. **What Drive actually answers when an export exceeds 10 MB.** The cap is prose-only, there is
 *    no `maxExportSize` anywhere in the API, and the reason string is documented nowhere — so
 *    `errors.ts` maps the reasons that *are* documented and lets the rest fall to `fatal`, rather
 *    than coding a branch against a remembered string.
 */

// Re-exported so that everything about this Source is reachable from the file that names it, and
// callers outside the directory never have to know which module a constant happens to live in.
export { GOOGLE_DRIVE_ENDPOINTS } from "./drive-api.js";
export { GOOGLE_DRIVE_SOURCE_TYPE, driveConfigSchema } from "./config.js";

/**
 * **The Drive API's numbers**.
 *
 * `costPerCall: 200` is pessimistic and stays that way. Drive prices per *method* — 5 for a get, 100
 * for a list, 200 for a download — and `RequestBudget.spend` takes one number per declaration.
 * Rather than change that interface too, the declaration pays the download price for everything: it
 * under-spends the budget, never over-spends it, and it costs nothing real, because even at 200 the
 * per-user ceiling is ~1 625 calls a minute and no crawl approaches it. Per-call-site costs are a
 * refinement to make when a live deploy is actually throttled, not before.
 *
 * ⚠ **`capacity` is a burst, and the burst is four seconds**.
 * It read `325_000` — a whole minute's allowance, spendable instantly — and `#refill` seeds a missing
 * bucket at exactly `capacity` (`request-budget.ts:220-223`), so every deploy, crash-loop and OOM
 * restart handed the next read a full minute's worth at once. That is the prototype's observed
 * opening shape reproduced *by construction*: ~40 threads/second and thousands of requests through
 * before the first refusal, then a wall. One
 * rule now covers every declaration in this build, so a plugin copied from this one inherits it:
 *
 * > **`capacity` is roughly four seconds of refill, floored at ten calls.**
 *
 * 325 000 / 15 ≈ 21 700, taken down to a round **20 000** — 100 calls, ~3.7 seconds. Leaving Drive
 * alone as a documented tolerance was refused: its Extractor is serial today
 * (`extractor.ts` — two plain `for await` loops), so the 1 625-call burst is unreachable *by
 * accident* rather than by design, and it becomes reachable the moment anything here runs in
 * parallel. `SourceRegistry.#assertBudgetIsSpendable` refuses `capacity * 4 > refillPerMinute` at
 * boot, so the rule cannot drift back out.
 */
const DRIVE_BUDGET = { quota: "google-drive", capacity: 20_000, refillPerMinute: 325_000, costPerCall: 200 } as const;

/**
 * ⚠ **The Sheets API's ceiling is a visible product fact, not a footnote**.
 *
 * **60 requests per user per minute** — counted in *whole requests*, not quota units, which is why
 * one `budget` declaration could never have covered both APIs: Drive's ceiling is 5 400× larger in
 * an incompatible currency, and one bucket would have throttled a Drive crawl because a Sheets call
 * was busy.
 *
 * What that means for somebody's Drive, stated in the units they would feel it in: **a Drive holding
 * 600 spreadsheets is paced at twenty minutes of wall clock per full read**, for the Sheets calls
 * alone. The tab list, then every tab's values in one `batchGet`
 * [`drive-api.ts`]. The correction
 * is recorded here rather than absorbed silently.)
 *
 * And it used to be a second reason `fullEveryMs` could not be small. That field is
 * deleted  and Drive now declares a census, which **splits that twenty minutes in
 * two**: the 600 `values:batchGet` requests are made only for the workbooks whose version moved, so
 * ten of the twenty minutes leave the steady state. The other ten, the tab lists, are paid only for
 * a spreadsheet whose `modifiedTime` moved: an unchanged one is named from the tab list its stored
 * version carries. The refusal stands; the price is visible rather than discovered.
 *
 * ⚠ **`capacity` was 60 and is 10**, under the same rule `DRIVE_BUDGET` states:
 * *capacity is roughly four seconds of refill, floored at ten calls.* Four seconds of 60/minute is
 * four requests, which is below the floor, so the floor is what decides here: **10** whole requests
 * — ten calls at `costPerCall: 1`. The floor exists because a bucket that holds fewer requests than
 * the runtime is willing to have in flight becomes a *second, tighter* pacing mechanism than the
 * concurrency bound, and two pacing mechanisms is how a Source ends up paced by neither.
 */
//
// ⚠ **`refillPerMinute` was 60 and is 40, and there is a `project` bucket**. A
// full bucket plus a minute's refill lets `capacity + refillPerMinute` requests into one minute
// (`request-budget.ts`), so 10 + 60 = 70 against Google's 60 per user, and a Drive with a few hundred
// spreadsheets met `429` on its first read. 10 + 40 = 50 leaves a sixth of the limit as margin,
// because Google enforces it approximately. The project's 300 a minute (seen in the GCP console the
// same day) is paced the same way: 10 + 240 = 250.
const SHEETS_BUDGET = {
  quota: "google-sheets",
  capacity: 10,
  refillPerMinute: 40,
  costPerCall: 1,
  project: { capacity: 10, refillPerMinute: 240 },
} as const;

// Shared Docs lane conservatively prices every call at the write ceiling (60/user,600/project).
const DOCS_BUDGET = {quota: "google-docs-read", capacity: 20, refillPerMinute: 240, costPerCall: 5, project: {capacity: 200, refillPerMinute: 2400}} as const;

/**
 * **The plugin, built against a pair of endpoints.**
 *
 * The endpoints are a parameter with Google's as the default. *a branch that has
 * never executed is not built*. An Extractor nailed to `www.googleapis.com` cannot be driven by
 * anything short of a live Google account, so its pagination, its census walk, its version diff, its
 * ancestry walk and its `incompleteSearch` handling would all ship unexercised — and the prototype's
 * dead Gmail retry is the standing proof of what that looks like from the outside.
 *
 * `apiHosts` and the `budget` keys are **derived from the same value**, so the transport's allowlist,
 * the quota buckets and the URLs the Extractor builds cannot be pointed at three different places.
 * `SourceRegistry` then holds the two lists against each other in both directions at boot.
 */
export function defineGoogleDriveSource(
  endpoints: DriveEndpoints = GOOGLE_DRIVE_ENDPOINTS,
  converter: Converter = { convert: async () => { throw new ConverterUnavailable("no_socket"); } },
  docsApiBaseUrl = "https://docs.googleapis.com/v1",
): SourcePlugin<typeof driveConfigSchema, DriveObjectRaw> {
  const driveHost = new URL(endpoints.driveApiBaseUrl).host;
  const sheetsHost = new URL(endpoints.sheetsApiBaseUrl).host;
  const docsHost = new URL(docsApiBaseUrl).host;

  // Written as a map build rather than an object literal so that two endpoints on one host — which
  // only a test would do — collapse to one budgeted host rather than to a duplicate key.
  const budget: Record<string, RequestBudgetDeclarations[string]> = {};
  budget[driveHost] = DRIVE_BUDGET;
  budget[sheetsHost] = SHEETS_BUDGET;
  budget[docsHost] = DOCS_BUDGET;

  return defineSourcePlugin({
    sourceType: GOOGLE_DRIVE_SOURCE_TYPE,

    /**
     * **The words a person reads before they connect this**.
     *
     * The blurb says what lands in the Vault rather than what Drive is. photos, PDFs, Slides, Forms and Drawings are not
     * enumerated at all, so promising *your Drive* would promise a folder that comes back half
     * empty and reads as a bug.
     *
     * It carries no banned word. `test/catalog-blurbs.test.ts` is that list, executable, on this side.
     */
    display: {
      name: "Google Drive",
      blurb: "Your Google documents and spreadsheets, saved as text files.",
      // The account is the Google account's email address, readable by the person whose it is.
      accountReadable: true,
    },

    /**
     * **One scope, and it serves both content types Drive itself renders**.
     *
     * `drive.readonly` is itself accepted by `documents.get` and `spreadsheets.get`, so the tab list
     * this Source reads costs no second grant. `drive.file` was considered and refused in one line: no published mechanism grants folder-wide read of pre-existing content outside a
     * restricted scope.
     *
     * **No `revocationEndpoint`, and the absence is the declaration**. Google's revocation *"removes all OAuth 2.0 scopes previously granted to a
     * project … for all clients registered under that project"* — so revoking on disconnect of Drive
     * would destroy this Account's Gmail and Calendar Connections in the same call.
     * The disconnect response says `provider_grant_remains` instead, because hiding it would be the
     * dishonest half of an honest decision.
     *
     * ⚠ **And `permissionsUrl` is the other half of that honesty, which the plugin owed and did not
     * pay.** *We* do not revoke, so the confirmation must tell the person where **they** can — and
     * the two fields answer one question between them. Without this
     * line `POST /api/dashboard/connections/:id/disconnect` answered `provider_permissions_url: null` and said
     * *the grant survives* without saying where to remove it, which is the half of the decision that
     * makes the other half defensible. Nothing failed while it was missing: it is a declaration a
     * plugin makes, and the runtime forwards whatever it is given. `test/auth-kind-declarations.test.ts` is what fails now — for this Source and for the two Google Sources still to come.
     */
    authKind: {
      kind: "oauth2-refresh",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      scopes: ["https://www.googleapis.com/auth/drive.readonly"],
      // `google`, not `google_drive`: one Source client for all three Google Sources, because
      // verification and revocation are both scoped to the Cloud **project**.
      oauthClient: { from: "config", key: "google" },
      // Google's own page, identical for all three Google Sources. Not configuration: a deployment
      // cannot have a different one, and a variable for it would be a variable that can be wrong.
      permissionsUrl: "https://myaccount.google.com/permissions",
      // ⚠ **`prompt=consent` is not decoration**.
      // Without it Google returns **no refresh token** on a re-authorization of an account that has
      // already granted, and an `oauth2-refresh` credential with none dies at its first expiry;
      // `access_type=offline` alone is not enough for a repeat grant. Declared here rather than
      // hard-coded in the flow, because it is Google's quirk and not every provider's.
      // ⚠ **`select_account` is the other half**. Google's own `prompt` accepts a
      // space-separated list, one parameter: without it, a browser already signed into several
      // Google accounts may silently authorize the account Google considers current, and the person
      // never sees a choice. No `login_hint` on reconnect — the chooser is enough, and a wrong pick
      // is caught by the existing `different_account` refusal.
      extraAuthorizeParameters: { access_type: "offline", prompt: "consent select_account" },
      apiHosts: [...new Set([driveHost, sheetsHost, docsHost])],
    },

    configSchema: driveConfigSchema,
    operations: {...googleDriveOperations(endpoints, docsApiBaseUrl), ...docsWriteOperations(endpoints, docsApiBaseUrl), ...sheetsReadOperations(endpoints), ...driveFilesReadOperations(endpoints), ...sheetsValuesOperations(endpoints), ...driveFilesWriteOperations(endpoints), ...sheetsWriteOperations(endpoints)},
    extractor: driveExtractor(endpoints, converter),
    instructions: googleDriveInstructions,
    normalizer: normalizeDriveEntity,

    /**
     * ⚠⚠ **A census, and this is what it costs Drive**.
     *
     * Drive can **list** its corpus far more cheaply than it can **render** it, which is the law's
     * whole test [`EnumerationDeclaration`], so it declares a census and therefore has **no clock**:
     * `fullEveryMs: 24h` is gone with the field itself, and the `enumerate` this Source used to have
     * is gone with the change feed, the `driveId → token` cursor and `changes.list` [`extractor.ts`].
     * Every read now lists the whole corpus, diffs each object's `version` against
     * `manifest_files.source_version`, and fetches only what is new or different.
     *
     * ## What a read spends, per pulse, for an ordinary corpus
     *
     * Take a Drive of 5 000 files in 500 folders with 20 spreadsheets, unchanged since the last
     * pulse. The census pays, on the Drive host: 1 `drives.list`, ~1 folder page and ~5 object pages
     * per stream at 100 units each — **~700 quota units of the 325 000 a user gets per minute**,
     * about a fifth of one second's allowance. On the Sheets host it pays **nothing**: each
     * spreadsheet's tab list is read back out of its stored tab version, because its `modifiedTime`
     * has not moved. Then it fetches nothing at all, because nothing
     * changed.
     *
     * The read it replaces exported all 5 000 objects, every time it ran in full: ~5 000 `files.export`
     * or `alt=media` calls and 40 Sheets requests. **The census is the listing tenth of that, and it
     * is why the deletion clock could be deleted rather than retuned.**
     *
     * ## What deletion latency becomes: the pulse interval
     *
     * The window between a file leaving Google and leaving somebody's laptop  was
     * `fullEveryMs` — at best 24 hours — and then, between the field's deletion and this wave, *until
     * a full read was asked for*, which for most Connections was never. It is now **the interval
     * between two pulses**, minutes, because presence in a completed census is the deletion permit
     * and every read produces one. The same sentence covers a narrowed selection, a
     * file moved out of a selected folder, a shared drive the account has left and a trashed file:
     * all four are absences from the next census.
     *
     * ## ⚠ The tab list, once per changed spreadsheet
     *
     * A spreadsheet's objects are its *tabs*  and their sheet ids exist only behind
     * the Sheets API, so a census that is to name the objects the Manifest holds needs
     * `spreadsheets.get` for each spreadsheet — and the Sheets bucket is the tightest quota in the
     * system at 60 requests per user per minute. It asks only for a spreadsheet whose `modifiedTime`
     * differs from the one its stored tab version carries, or that has no stored tab row yet. A first read of a Drive
     * holding **600 spreadsheets is still paced at ~10 minutes** for the tab lists alone; an unchanged
     * read pays none of it (it used to pay all of it, on every pulse). The version format changed
     * once, so the first read after that deploy paid the first-read price again.
     *
     * The same goes for the `values:batchGet` requests behind those spreadsheets [`SHEETS_BUDGET`]:
     * made only for the workbooks whose `modifiedTime` moved, and the Drive-host export of every one
     * of their 5 000 documents is gone from the steady state entirely. A first read still costs the
     * corpus; every read after it costs the listing plus the diff.
     *
     * The residue nobody else takes: **a change to a renderer nulls `manifest_files.source_version`
     * for this `source_type`, in the migration that ships the change**. That is what
     * pays for a re-render when one is genuinely owed, attached to the commit that caused it instead
     * of to a clock.
     */
    enumeration: { kind: "census" },

    /**
     * **`byObject`**. *one `ObjectRef` producing several files*. dissolved
     * when each spreadsheet tab became its own object at `<fileId>~<sheetId>`. It also never reaches
     * `backend-core`'s inherited gap, where `wholeConnection` queues one job per object.
     */
    prepare: "byObject",
    errorClassifier: classifyDriveError,
    budget,

    /**
     * **The account's primary email, lowercased**  — the one identity all three Google
     * Sources can produce under their own minimal scope. `sub` from an `id_token` would need
     * `openid`, which is Limited Use surface bought for our own bookkeeping; Drive's `permissionId`
     * is stable, opaque and **Drive-only**, and a rule that held for one of three is not a rule.
     *
     * Reached through the `SourceSession` the flow built exactly as `SourceRuntime` does, so this
     * slot gets the same authorized, host-restricted, budgeted transport an Extractor gets and no
     * more — which is what stops the tenth slot being the hole the other nine were shaped to avoid.
     *
     * **Accepted cost, recorded so nobody debugs it as a fault**: a Workspace email rename reads as
     * a different account and refuses the reconnect. The repair is disconnect-and-connect, which
     * re-exports the corpus.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const email = await new DriveApi(session, endpoints).primaryEmail();
      if (email === undefined || email.trim().length === 0) throw new DriveAccountUnidentifiable();
      // `credentialOwner: null` — a Google credential **is** the account, so there is no principal
      // below it for a reconnect guard to compare.
      return { account: email.trim().toLowerCase(), credentialOwner: null, accountName: null };
    },

    /**
     * **The browse tree**. It answers *what is under this node* and cannot say whether
     * a node is selected, because it is handed a session and not the Connection's config — so
     * `selected` and `selected_via_ancestor` are the route's overlay and the route stays generic.
     */
    selection: {
      browse: (session: SourceSession, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> =>
        browseDrive(new DriveApi(session, endpoints), nodeId, pageToken),
    },

    /**
     * **A flat fifteen minutes, no multiple**.
     * Fifteen minutes is the system-wide latency answer for new content, not a Drive-specific one —
     * it is already what Slack, Postgres, tl;dv and Fathom declare. `passMultiple` is `0` because the
     * expensive pass is the *first* one: every pass after it is a listing plus a diff that fetches
     * only what changed, so scaling the wait by a three-hour first backfill would buy a six-hour
     * silence for a follow-up pass that is cheap.
     */
    minReadInterval: { floorMs: 900_000, passMultiple: 0 },
    longReads: false,
    experimental: false,
  });
}

/**
 * Thrown when `about.get` answers without an email — which no documented Drive response does, and
 * which must not be allowed to become an empty `provider_account_id`.
 *
 * An empty identity would make `(vault_id. provider_account_id)` match *every* other
 * broken Connection.
 */
export class DriveAccountUnidentifiable extends Error {
  constructor() {
    super(
      "Drive's about.get returned no primary email address — a Connection cannot be identified, and an empty " +
        "identity would make the same-account check match every other unidentified Connection",
    );
    this.name = "DriveAccountUnidentifiable";
  }
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const googleDriveSource = defineGoogleDriveSource();
