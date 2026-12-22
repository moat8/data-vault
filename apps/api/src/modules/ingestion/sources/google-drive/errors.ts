import { ConverterRefused, ConverterUnavailable } from "../../../../platform/converter/index.js";
import type { UnretrievableReasonWire } from "@moat8/contract";
import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";

/**
 * **Drive's errors, mapped into the runtime's closed vocabulary**.
 *
 * ## Branch on `reason`, never on status
 *
 * Google documents `rateLimitExceeded` under **both** `403` and `429`, with bodies identical except
 * for `code`. Drive is
 * also still on the **legacy** Google JSON envelope: verified to carry no `error.status`
 * (`RESOURCE_EXHAUSTED` and friends never appear) and no `error.details[]`, so the contract a
 * classifier may rely on is `error.errors[0].reason` beside `error.code`, and anything else falls
 * through to `fatal`.
 *
 * ```json
 * { "error": { "errors": [ { "domain": "…", "reason": "…", "message": "…" } ], "code": 403, "message": "…" } }
 * ```
 *
 * ## Two rows that are not what they look like
 *
 * Both carry their warning below rather than in a note somewhere, because both read as ordinary
 * table entries and a later reader would take a guess for documentation.
 *
 * ## The prototype's warning, and the test that answers it
 *
 * Its Gmail retry passed a bare callable as tenacity's `retry=` condition, which tenacity invoked
 * with a `RetryCallState` instead of the exception — *"so it always returned `False` and nothing ever
 * retried"*. **A retry policy that is never exercised looks exactly like one that works.**
 * `test/google-drive-plugin.test.ts`, "retries a 429 rather than merely declaring that it would",
 * is what stops that happening here.
 */

/** The legacy envelope, as much of it as a classifier may rely on. */
interface GoogleErrorBody {
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
    readonly errors?: readonly { readonly domain?: string; readonly reason?: string; readonly message?: string }[];
    /** Sheets v4's envelope (AIP-193) — see {@link reasonOf}. */
    readonly status?: string;
    readonly details?: readonly { readonly "@type"?: string; readonly reason?: string }[];
    /** The **token endpoint**'s shape, which is a different envelope on a different host — see below. */
  };
  /** `{"error":"invalid_grant","error_description":"…"}` — OAuth's flat form, not Drive's. */
  readonly error_description?: string;
}

/**
 * Throttling: the same condition under two statuses, which is why only `reason` is read.
 *
 * The last two are Sheets v4's words for it, from the AIP-193 envelope {@link reasonOf} reads. A Sheets `429` whose message was *"Quota exceeded for quota metric 'Read
 * requests' and limit 'Read requests per minute per user'"* carried no legacy `errors[]`, so the
 * classifier found no reason and failed the whole Drive read as `fatal` on the 394th file.
 */
const THROTTLED = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
  "sharingRateLimitExceeded",
  "RATE_LIMIT_EXCEEDED",
  "RESOURCE_EXHAUSTED",
]);

/**
 * ⚠⚠ **Where a Drive request sits, which is what decides a `403`** — the rule this classifier is
 * built on.
 *
 * ## Why the place and not the reason string
 *
 * The ninth outcome was first wired to a list of names, and the first live Drive it met answered
 * `403 exportSizeLimitExceeded` on one document — which the list then covered — and `403
 * cannotExportFile — This file cannot be exported by the user.` on the very next one, which it did
 * not. **Catching reasons one at a time means shipping a fix per new user, and until the fix ships
 * that user's Vault is dead.** Neither string appears on any Drive page, so the list could not have
 * been completed by reading either.
 *
 * The owner's rule is positional and it is the honest generalisation of both observations: **a
 * `403` refusing one object's *content* is a statement about that object**, whatever Google chose
 * to call it, because the request asked for one file's bytes and nothing else. A `403` refusing a
 * *listing* is a statement about the Connection.
 *
 * ## The three places, and none of them may be confused with another
 *
 * - **`object-content`** — `files.export`, `files.get?alt=media`, `spreadsheets.values:batchGet`.
 *   One object's bytes. A `403` here is `unretrievable`: list the object, drop the body.
 * - **`object-metadata`** — `files.get` without `alt=media`, `spreadsheets.get`. One object's
 *   *record*. A `403` here is `fatal` unless it names a loss of access, which is `itemGone`
 *   [{@link LOST_ACCESS}] — what `DriveAncestry.#folder` relies on to step over a folder it cannot
 *   read without failing a crawl.
 * - **`connection`** — `files.list`, `drives.list`, `about.get`. **A `403` here is fatal and stays
 *   fatal.** A refusal in a *listing* is not a fact
 *   about any object, and letting it become one would be the worst possible confusion: an
 *   enumeration we were refused would produce a Manifest full of objects marked undeliverable, or
 *   an empty one that reconciliation is entitled to delete against.
 *
 * An unparseable or unrecognised URL answers `connection`, which is the loud end.
 *
 * ## A named loss of access outranks the place
 *
 * Until 2026-09-23 a `403 insufficientFilePermissions` on an export read as *the file is
 * undeliverable*, because the alternative then was `forbidden`, which suspends deletion for the whole
 * Connection. Loss of access now answers like `itemGone` wherever it lands on one object: the person can no longer see the
 * file, so the Vault does not keep it, and the read keeps its deletion permit.
 */
export type DriveRequestScope = "object-content" | "object-metadata" | "connection";

export function driveRequestScope(rawUrl: string): DriveRequestScope {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "connection";
  }
  const path = url.pathname;

  // Sheets v4. `…/spreadsheets/{id}/values:batchGet` is a tab's cells; `…/spreadsheets/{id}` is the
  // tab *list*, which is metadata — and that distinction is load-bearing beyond tidiness, because a
  // failure that is about the Sheets **API** rather than about one spreadsheet (a project with the
  // API disabled, a revoked grant) always fails the tab list first: `DriveRead.#fetch` calls
  // `spreadsheetTabs` before `spreadsheetValues`, and `one()` does the same. So such a refusal lands
  // on `object-metadata` and falls through to `fatal`, and never reaches the `object-content` rule
  // that would file it as a property of somebody's spreadsheet. `google-drive-read.test.ts`'s
  // *"fails the whole read when the Sheets API itself is refused"* is what holds that ordering.
  if (path.includes("/spreadsheets/")) return path.includes("/values") ? "object-content" : "object-metadata";

  if (path.endsWith("/export")) return "object-content";
  // `…/files/{id}` — one file. `encodeURIComponent` leaves no raw `/` in an id, so a trailing
  // segment after `/files/` is always exactly one id, and `…/files` (the listing) does not match.
  if (/\/files\/[^/]+$/.test(path)) {
    return url.searchParams.get("alt") === "media" ? "object-content" : "object-metadata";
  }

  return "connection";
}

/**
 * **Drive saying *you no longer have access to this object*** — answered `itemGone` on any request
 * about one object, content or record. A genuine **scope**
 * failure arrives as the `401 authError` above instead, which is what makes this mapping safe. On a listing a `403` is still the Connection's problem, and `fatal`.
 *
 * It was `forbidden` until 2026-09-23: skip, keep the row, and lose the deletion permit — keeping
 * what the person can no longer see, at the price of every deletion on the Connection.
 *
 * ⚠⚠ **`domainPolicy` left this set on 2026-08-07, and it left because being in it was a live
 * defect**. It now
 * has its own `fatal` arm below, placed *before* the positional rule. **Every member left here is a
 * statement about one object**; a domain that has disabled Drive apps is a statement about the
 * Connection, and because this set is gated on `object-metadata` and nothing else, the same refusal
 * answered differently depending on which call happened to catch it. **Only a condition about an
 * object may be added back.**
 */
const LOST_ACCESS = new Set(["insufficientFilePermissions", "appNotAuthorizedToFile"]);

/**
 * **Sheets refusing a file it will not open as a spreadsheet** — `400 INVALID_ARGUMENT` on a
 * non-Sheets file or a range it will not read, `400 FAILED_PRECONDITION` on an Office file.
 * `unretrievable` at every Sheets call, the tab list included. Tested live 2026-09-23: Sheets answers both **even with a revoked token** — it checks
 * the file before the token — so neither is ever evidence about the credential or the read.
 */
const SHEETS_REFUSALS = new Set(["INVALID_ARGUMENT", "FAILED_PRECONDITION"]);

function isSheetsRequest(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).pathname.includes("/spreadsheets/");
  } catch {
    return false;
  }
}

/**
 * ⚠ **The names, kept for the *words* and no longer for the reaction**.
 *
 * Since a `403` on a content request is `unretrievable` whatever it is called, this set changes no
 * outcome. It earns its place by changing what a person is told: a reason in here is one this
 * Source **recognises**, and one that is not is marked in the reason string as unnamed, so it can be
 * found later and named. That marker is the durable half of *"log the unknown reason"* — it lands in
 * `manifest_files.unretrievable_reason`, per object, where `select distinct` finds it long after a
 * log line has rotated away.
 *
 * Two of the four are **empirical**, from live Drive responses, and are labelled so that a later
 * reader does not promote them to provider contract. Neither appears in the official Resolve errors reference. The rule here is: *"Do not code an `errorClassifier` branch against a remembered
 * reason string; capture a real response first."*
 *
 * Captured 2026-08-07, on the very next object of the same Connection. *"This file cannot be exported by the user."* It is the observation that ended the list-of-names
 *   design and produced the positional rule above.
 * - **`fileNotExportable`**. documented; Drive's only message for it is *"Google Vids does not
 *   support files.export"*, a file type with no export target at all.
 * - **`fileNotDownloadable`**. *"Only files with binary content can be downloaded. Use
 *   Export with Docs Editors files."*
 *
 *   ⚠ **This one was argued into `forbidden` a day ago and the argument is withdrawn.** It read: the
 *   message is a claim about *our request* — we called `files.get?alt=media` on something that
 *   needed `files.export` — so it can only mean `enumerable.ts`'s routing is wrong, and
 *   `forbidden`'s coverage downgrade is the right alarm. The first clause is still true; the
 *   conclusion was wrong twice. The refusal is also a statement about the object (*this object has
 *   no binary content*), and the "alarm" was a **silent** coverage downgrade that nobody sees and
 *   that costs the Connection its deletions for as long as the bug lives. As `unretrievable` the
 *   file gets a Manifest row carrying Drive's own sentence, per object, durably — which is a
 *   strictly better alarm and does not stop the Vault from deleting while somebody reads it.
 *
 * **Still not here: the abuse refusal.** Drive documents in prose that a file flagged as harmful is
 * *"restricted to owner-only downloads"* unless `acknowledgeAbuse=true` [*Manage downloads*], and
 * this Source never sets that parameter — but no page names the reason string, and
 * `cannotDownloadAbusiveFile` and `abuse` are names that merely *sound* right. It needs no guess
 * now: it arrives on a download, so the positional rule classifies it correctly and marks it
 * unnamed. **That is the clearest thing the new rule bought** — the case that was an open,
 * Connection-killing hole yesterday is handled today without anybody having seen it.
 */
const UNRETRIEVABLE_BY_NAME = new Map<string, UnretrievableReasonWire>([
  // A size the export could not fit under — actionable by the person: split the document.
  ["exportSizeLimitExceeded", "too_large"],
  // The rest are refusals no shrinking cures.
  ["cannotExportFile", "refused_by_source"],
  ["fileNotExportable", "refused_by_source"],
  ["fileNotDownloadable", "refused_by_source"],
]);

/**
 * ⚠⚠ **The cast to {@link GoogleErrorBody} is a *hope*, and this function is what makes it safe**.
 *
 * `error.response.json()` answers `unknown`; the interface above describes what Drive's pages print,
 * not what arrived. A body is the one input to this file a **stranger** can shape, and a classifier
 * is called from inside the runtime's `catch` — so a `TypeError` here does not fail one read, it
 * escapes `read()` and kills the whole refresh job without stamping `last_read_failed_at`
 * (`sources/gmail/errors.ts` states the full cost; Gmail is where it was live, because only Gmail's
 * classifier calls a string method on a body field).
 *
 * Drive's arms only ever *compare* these values, so no body could throw here today. It is guarded
 * anyway, for one reason: **the next arm that needs the message will be written by somebody reading
 * the sibling plugin**, and the type it is handed must be the type it says it is.
 */
function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Reads the reason out of whichever of the three envelopes arrived, or `undefined`.
 *
 * ⚠ **Drive speaks the legacy envelope and Sheets v4 does not.** Sheets answers in AIP-193's:
 * `error.status` (`RESOURCE_EXHAUSTED`) and an `ErrorInfo` in `error.details[]` whose `reason`
 * is the specific one (`RATE_LIMIT_EXCEEDED`), with no `errors[]` at all. The `ErrorInfo` reason
 * is preferred as the more specific, `status` is the fallback. Neither can match `LOST_ACCESS`,
 * `UNRETRIEVABLE_BY_NAME`, `authError` or `domainPolicy`, so on Sheets only the `THROTTLED` and
 * `SHEETS_REFUSALS` arms read it; every other Sheets refusal falls through as if no reason was read.
 */
function reasonOf(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const shaped = body as GoogleErrorBody & { readonly error?: unknown };
  // The token endpoint's flat form: `error` is a *string*, not an object.
  if (typeof shaped.error === "string") return shaped.error;
  const error = (shaped as GoogleErrorBody).error;
  // ⚠ `Array.isArray` and not `errors?.[0]`: a JSON `"errors": "quota"` indexes to the *character*
  // `"q"`, and a reason nobody sent would then be looked up in `THROTTLED` and `LOST_ACCESS`.
  if (Array.isArray(error?.errors)) return stringOf(error.errors[0]?.reason);
  const info = Array.isArray(error?.details)
    ? error.details.find((detail) => detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo")
    : undefined;
  return stringOf(info?.reason) ?? stringOf(error?.status);
}

function messageOf(body: unknown, fallback: string): string {
  if (body === null || typeof body !== "object") return fallback;
  const shaped = body as GoogleErrorBody;
  return stringOf(shaped.error?.message) ?? stringOf(shaped.error_description) ?? fallback;
}

/**
 * ⚠⚠ **Positive, finite seconds only — never `0`** [fixed on both Google classifiers 2026-08-07].
 *
 * `Number("") === 0`, so `seconds >= 0` admitted an empty or literally zero header as
 * `retryAfterMs: 0` — the one value that turns a provider's *stop* into a **hot retry**:
 * `#pauseThrottled` pauses the bucket until `now`, and `retry-policy.ts` prefers the provider's own
 * number outright and answers `delayMs: 0`. Drive is verified never to send this header at all, so for Drive the whole extraction is opportunistic — but the malformed-header shape
 * is the transport's and not the provider's, and the two classifiers must not disagree about it.
 *
 * Absent and malformed are the same answer, `undefined`, so the runtime's
 * `DEFAULT_THROTTLE_PAUSE_MS = 60_000` takes it — which is the only schedule Drive ever gives us.
 */
function retryAfterMsOf(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/** A common content-policy refusal is about this file, never its disappearance. */
export class DriveContentRefused extends Error {}

/**
 * ⚠⚠ **This classifier can no longer answer `cursorInvalid`, and that is a fact about Drive rather
 * than an omission**.
 *
 * Three arms used to produce it and all three are gone with the change feed and the cursor:
 * `DriveCursorUnreadable` (a stored `driveId → token` map we could not parse), a `400 badRequest` on
 * `changes.list`, and `DriveSubtreeMembershipChanged` (a folder move, which asked for one full read
 * by discarding the position). **A census Source stores no position to invalidate**: it re-derives
 * the corpus from the provider on every read, so *"start again from the top"* is what it already
 * does, every time.
 *
 * The folder move is the one worth naming, because it looks like a capability that was lost. It was
 * not: a moved folder changes the **path** of every file beneath it, and under a census that is a
 * changed `version` — the version is a digest of the path beside `modifiedTime`
 * [`extractor.ts`, `driveObjectVersion`] — so the affected files re-render on the next pulse and
 * nothing else does. The escalation existed to buy that with a whole corpus re-export; the version
 * diff buys it with the files that actually moved.
 *
 * `cursorInvalid` stays in the runtime's vocabulary for Sources that have a real cursor
 * [`source-outcome.ts`]; it is simply unreachable from this Source, which is the honest state and is
 * written down so nobody re-adds a branch for it by analogy.
 */
export function classifyDriveError(error: unknown): SourceOutcome {
  // ⚠⚠ **An `ObjectReadFailure` is classified by what is inside it, and this line is what lets the
  // Extractor wrap at all**.
  //
  // `DriveRead.one` wraps every per-object failure so a skip can name the file it stepped over, and
  // the two runtimes that call `fetchObject` disagree about the wrapper: `#censusOnce` unwraps before
  // classifying, and `#fetchObjects` — the addressed read a Device's Buffer miss reaches — hands the
  // wrapper straight to this function. Without this line the second path would answer `fatal` for
  // every wrapped error, so a `404` on one missing file would fail a whole addressed read instead of
  // skipping one object; with it the two paths agree, and the wrapper costs nothing but a name.
  //
  // Idempotent by construction, so unwrapping twice — which `#censusOnce` effectively does — is a
  // no-op rather than a second meaning.
  if (error instanceof ObjectReadFailure) return classifyDriveError(error.failure);

  // ⚠ **One file too large to fetch is a listed file, not a dead Connection and not a deletion** —
  // see `DriveObjectTooLarge` below for the whole argument, and `ResponseTooLarge` beside it because
  // the pre-check cannot fire for an object Drive declares no `size` for (every native Doc and
  // Sheet). Both are `unretrievable` and neither is `itemGone`: the object exists, its content will
  // not fit through this Source at any point in the future, and its absence from a read is not
  // evidence anybody may delete on. They were `forbidden` until the ninth outcome existed, which
  // was right in meaning and wrong in cost — one such file suspended deletion for the whole
  // Connection, permanently.
  if (error instanceof DriveTabGone) return { kind: "itemGone", reason: error.message };
  if (error instanceof DriveContentRefused) return { kind: "unretrievable", code: "refused_by_source", reason: error.message };
  if (error instanceof ConverterRefused) return { kind: "unretrievable", code: "refused_by_source", reason: error.message };
  if (error instanceof ConverterUnavailable) return { kind: "retry", reason: error.message };
  if (error instanceof DriveObjectTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  // ⚠ `ResponseTooLarge` carries no URL, so it cannot be placed the way a `403` is placed below.
  // It does not need to be: a listing is bounded by `pageSize` ≤ 1 000 over a narrow `fields` mask
  // and cannot approach the transport's 32 MiB ceiling, so a response that does is a *content*
  // response by construction [`drive-api.ts`, `FILE_FIELDS`].
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };

  // A request that got no answer — a timeout, a reset — is asked again, not the end of the read.
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: error.message };
  if (!(error instanceof HttpResponseError)) {
    return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
  }

  const { status } = error.response;
  let body: unknown;
  try {
    body = error.response.json();
  } catch {
    body = undefined;
  }
  const reason = reasonOf(body);
  const detail = messageOf(body, error.message);
  const said = (outcome: string): string => `Drive answered ${status} ${reason ?? "(no reason)"} — ${detail} [${outcome}]`;

  // **`invalid_grant`, from `oauth2.googleapis.com` and not from Drive**. The runtime
  // classifies renewal failures itself (`SourceRuntime`'s `credentialStale` arm calls
  // `CredentialRenewal` and reacts to *its* error type), so this branch is reached only if a token
  // endpoint body ever arrives through a transport call. And because a classifier that recognised every Drive error and not the one
  // unambiguously terminal for the Connection would be a strange thing to leave behind.
  if (reason === "invalid_grant") return { kind: "needsReconnect", reason: said("needsReconnect") };

  // 401 `authError` covers *"expired or invalid"* **and** *"missing authorization for the requested
  // scopes"* — one status for two conditions. `credentialStale` is right for both: the runtime
  // renews once and escalates a second occurrence to `needsReconnect`, which is exactly what a scope
  // problem needs, since no refresh will cure it.
  //
  // ⚠ **`UNAUTHENTICATED` is the same condition in Sheets v4's envelope, and leaving it out cost a
  // Drive its read**. A census of 5 339 files ran for an hour across three
  // restarts, Google's access token expired under it — deliberately, since nothing renews
  // proactively [`credential-renewal.ts`] — and Sheets said `401 UNAUTHENTICATED` where Drive says
  // `401 authError`. The word was unknown, so the read ended `fatal` at 4 904 files instead of
  // renewing and carrying on. Every arm that names a legacy reason has this exposure; this one is
  // here because it is the one a long read meets by construction, every hour, on any Drive with
  // spreadsheets.
  if (reason === "authError" || reason === "UNAUTHENTICATED") {
    return { kind: "credentialStale", reason: said("credentialStale") };
  }

  if (reason !== undefined && THROTTLED.has(reason)) {
    // ⚠ **`retryAfterMs` is unreachable for Drive, and this omission is the declaration.**
    //
    // `Retry-After` is verified absent from both the Resolve-errors and the Usage-limits pages, and every documented remedy is client-side exponential backoff. So one of the
    // two fields the outcome vocabulary carries for throttling can never be populated here, and
    // **neither the plugin nor the runtime may depend on it** — the runtime's own backoff is the
    // only schedule Drive gives us. It is extracted opportunistically below in case Google ever
    // starts sending one; the point of the comment is that its absence is a fact rather than an
    // oversight, so nobody later "fixes" this by inventing a number.
    //
    // ⚠ **And a zero or malformed header is an absent one** — see {@link retryAfterMsOf}, because
    // `0` is the one extracted value that would be *worse* than extracting nothing.
    const retryAfterMs = retryAfterMsOf(error.response.headers["retry-after"]);
    return {
      kind: "throttled",
      reason: said("throttled"),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }

  // ⚠⚠ **The domain's refusal of this *application*, excluded before position**.
  //
  // *"The domain administrators have disabled Drive apps"* is a statement about the Connection
  // whatever call happens to catch it — the resolution is a conversation with an admin, which no
  // retry, no renewal and no per-object skip reaches. Position is a property of the request **we**
  // made, not of the answer we got, so a statement about the access must be excluded *before*
  // position is consulted rather than *by* it. That is `source-outcome.ts`'s `READ_WIDE_OUTCOMES`
  // reasoning one layer earlier: at classification, because by the time isolation sees the outcome
  // the damage is already named.
  //
  // ⚠ **It was in `FORBIDDEN` (now `LOST_ACCESS`) until 2026-08-07, and that was a defect.**
  // `FORBIDDEN` was consulted at an `object-metadata` arm and nowhere else, so the same
  // `403 domainPolicy` answered three different things by call site: `fatal` on a listing,
  // `forbidden` on a `files.get`, and — falling past that gate into the positional rule below —
  // **`unretrievable` on a content request**, which tells a person their own file is permanently
  // undeliverable. `read()` never showed it, because every enumeration lists first and a domain
  // refusal fails there loudly. **`readObjects()` has no listing at all**: `DriveRead.one` goes
  // straight at the object, so a Device's Buffer miss against a domain-disabled Connection was
  // answered by a silent skip inside a read that reported success. Ordering is not a substitute for
  // an exclusion — where an exclusion is available, use it.
  //
  // ⚠ **The bound on this arm, and it is the tooth**: the set of `403`s excluded before position
  // may only ever grow with conditions about the **access** — a rate, a domain policy — and never
  // with one about an **object**. Without that prohibition this becomes the fix-per-reason
  // treadmill the positional rule below exists to end.
  // `test/google-drive-plugin.test.ts` and `test/google-drive-read.test.ts` hold both halves.
  if (reason === "domainPolicy") {
    return { kind: "fatal", reason: said("fatal — the account's domain has disabled Drive apps") };
  }

  // A named loss of access to one object, and a Sheets refusal of one file, both outrank the place.
  const scope = driveRequestScope(error.request.url);
  if (reason !== undefined && LOST_ACCESS.has(reason) && scope !== "connection") {
    return { kind: "itemGone", reason: said("itemGone — access to this object is lost") };
  }
  if (status === 400 && reason !== undefined && SHEETS_REFUSALS.has(reason) && isSheetsRequest(error.request.url)) {
    return { kind: "unretrievable", reason: said("unretrievable"), code: "refused_by_source" };
  }

  // A `403` refusing one object's *content* is a statement
  // about that object, whatever Google chose to call the reason — so it is `unretrievable`: the
  // Extractor lists the object without a body, the Manifest keeps a row a person can see, the read
  // keeps its deletion permit, and `POST /api/device/prepare` answers `gone`.
  //
  // **This is the line that stops the fix-per-user treadmill.** The named-reason version of this
  // branch met a live Drive, handled `exportSizeLimitExceeded`, and died on the very next object
  // with `cannotExportFile` — a reason no Drive page names, which no amount of reading would have
  // produced. Under the eight outcomes each such reason cost a user their whole Vault until a
  // release shipped; under this rule the next one costs a row and a marker.
  //
  // It is deliberately **not** reached by a `403` on a listing (`driveRequestScope` answers
  // `connection`, and the fall-through below makes it `fatal`) and not by one on an object's
  // *metadata* (`fatal` below, unless a loss of access above made it `itemGone`).
  //
  // ⚠⚠ **It reads `4xx` and not `403`, and the widening is the same ruling applied honestly**.
  // A census that had finally run clean died on
  // `400 INVALID_ARGUMENT — Invalid range: 'Q1 — Übersicht'` — one workbook's tab, refused by name,
  // killing a Drive of 5 339 files and landing none of them. `403` was never the load-bearing part
  // of the rule: *a refusal of one object's bytes is a statement about that object* holds whatever
  // status the provider picked, and pinning it to one status left the fix-per-code treadmill the
  // rule exists to end — four of them in one day, each costing a person their whole Drive.
  //
  // `404` is excluded because it has a **better** answer below (`itemGone`, which skips without
  // downgrading coverage), and the access-wide conditions — `401`, a throttle, `domainPolicy` —
  // are excluded above, by arms that run before this one. What is left is exactly *this object's
  // bytes were refused*.
  if (status >= 400 && status < 500 && status !== 404 && scope === "object-content") {
    // The name changes the *words* and never the outcome. A reason this Source recognises is
    // reported plainly; one it does not is marked, and that marker is durable — it lands in
    // `manifest_files.unretrievable_reason`, per object, where it can be found and named later.
    const byName = reason === undefined ? undefined : UNRETRIEVABLE_BY_NAME.get(reason);
    return {
      kind: "unretrievable",
      reason: said(byName !== undefined ? "unretrievable" : "unretrievable — unnamed reason, classify it"),
      // ⚠ **The verdict a Device is given, and `refused_by_source` is deliberately the default.**
      // Only a reason we recognise as a *size* refusal may claim `too_large`, because that verdict
      // tells a person to go and split a document — advice that is wrong and wastes their time if
      // the real cause was a permission. The wide value is the safe one: it says the provider would
      // not hand the file over, which is true of every branch that reaches this line.
      code: byName ?? "refused_by_source",
    };
  }

  if (reason === "notFound") {
    // ⚠ `404` cannot distinguish *deleted* from *no longer shared with us* — Drive says so in one
    // sentence  — and a missing `supportsAllDrives=true` counterfeits it perfectly,
    // which is why every call this plugin makes sets it. `itemGone` skips and does **not** downgrade
    // coverage; it is still not a deletion, because only the absence of an object from a
    // `full-connection` read removes a Manifest row.
    return { kind: "itemGone", reason: said("itemGone") };
  }

  // ⚠ **`400 badRequest` is `fatal`, and it used to have a `cursorInvalid` arm**. That arm fired on `changes.list` alone, was labelled *defensive* because Drive
  // states flatly that *"the page token doesn't expire"* and documents no invalid-cursor condition at
  // all — and it is now unreachable twice over, since this Source neither polls a change log nor
  // stores a position. A malformed `q`, a mask naming a field that does not exist
  // [`test/support/fake-drive.ts`] and a cross-account id all land here, and all three are conditions
  // a retry cannot cure and a person has to see.

  if (status >= 500 && status <= 599) return { kind: "retry", reason: said("retry") };

  // Everything else, including `insufficientPermissions` without the *File* — real in the wild and
  // **undocumented for Drive**, so it is not treated as contractual.
  return { kind: "fatal", reason: said("fatal") };
}

/**
 * The problem it solved is real and has not gone anywhere: a folder that moves or is renamed changes
 * the **membership** and the **path** of every file beneath it without any of those files changing.
 * A change feed reports the folder's own record and says nothing about what is under it, so the only
 * honest answer available to an incremental read was *re-read the whole corpus* — which this error
 * asked for, by classifying `cursorInvalid`.
 *
 * A census does not need to ask. It walks the whole corpus every read, so **membership is
 * recomputed from scratch on every pulse** — a file that left the selection is simply absent from
 * the census and reconciliation removes it — and the path is an input to `driveObjectVersion`
 * [`extractor.ts`], so a moved subtree's files come back with versions that no longer match and are
 * re-fetched. What used to cost a full corpus **re-export** now costs a re-export of exactly the
 * files whose paths moved.
 *
 * Recorded rather than silently dropped because the thing it protected against is subtle enough that
 * somebody will otherwise re-derive it, and because the answer is the census's *design* rather than
 * an accident of it: if Drive's version ever stopped including the path, this hole would reopen with
 * nothing to mark where it was.
 */

/**
 * ⚠⚠ **An object Drive says is bigger than the transport will ever carry** — and the reason this is
 * a named error rather than a `ResponseTooLarge` somebody let happen.
 *
 * `FetchHttpTransport` caps a body at 32 MiB and abandons it mid-stream. That cap is right; what was
 * wrong is what the refusal *meant*. `ResponseTooLarge` is a plain `Error`, so it fell through this
 * classifier to `fatal`, the runtime failed the whole read — and it failed again on the next read,
 * and the next, because the file is still there. Nothing reconciled, `manifest_version` never moved,
 * and **every other file on the Connection stopped updating**, permanently.
 *
 * The second way in is why it was worth a sweep rather than a note: **any Google account can put
 * such a file in the victim's *Shared with me*** by sharing a >32 MiB `text/plain` file at their
 * Gmail address. The victim accepts nothing, the file is enumerated like any other, and the Vault's
 * sync is dead until somebody reads the logs.
 *
 * `DriveFile.size`, already in `FILE_FIELDS`, already carried onto
 * `DriveObjectRaw.size`, and read by nothing. is what the Extractor now reads. A file too large to
 * fetch is **listed without a body**, as `unretrievable`:
 *
 * - `itemGone` would be a lie twice over. The object is not gone, and `itemGone` does not downgrade
 *   coverage — so the honest-looking skip would let the next full read delete the user's copy of a
 *   file that is sitting in their Drive.
 * - `forbidden` was the answer while it was the best one available, and it said the right thing —
 *   *the object exists and we cannot render it* — at a price that turned out to be the sharpest on
 *   this map: it downgrades a full read to `incremental`, so one permanently oversized object
 *   suspended deletion for the whole Connection, forever.
 * - `unretrievable`  says the same thing *and* costs nothing, because the object stops
 *   being absent: the Extractor lists it with its path, its kind and no content hash, so the
 *   Manifest keeps a row a person can see, reconciliation goes on deleting everything that really
 *   did leave Drive, and `POST /api/device/prepare` answers `gone` rather than queueing a job that fails on
 *   every pulse until the heat death of the account.
 */
export class DriveObjectTooLarge extends Error {
  constructor(fileId: string, name: string, sizeBytes: number, limitBytes: number) {
    super(
      `the Drive object ${fileId} (${name}) is ${sizeBytes} bytes, over the ${limitBytes}-byte ceiling this Source ` +
        "will fetch — it is skipped, and skipping one object is what stops it ending every read of this Connection",
    );
    this.name = "DriveObjectTooLarge";
  }
}

export class DriveTabGone extends Error {
  constructor(fileId: string, sheetId: number | string) {
    super(`the spreadsheet ${fileId} no longer has a tab with sheetId ${sheetId}`);
    this.name = "DriveTabGone";
  }
}
