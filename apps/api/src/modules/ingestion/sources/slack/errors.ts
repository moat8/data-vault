import { ExactParentGone } from "../../exact-parent-gone.js";
import { ConverterRefused, ConverterUnavailable } from "../../../../platform/converter/index.js";
import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { SlackInstallMissingScopes } from "./install.js";

/**
 * **Slack's errors, mapped into the runtime's closed vocabulary**.
 *
 * ## Slack inverts the Google plugins
 *
 * `classifyDriveError` and `classifyGmailError` each branch on HTTP `status` at several places and
 * consult a body only when a `4xx`/`5xx` already told them something failed. Slack does the
 * opposite: *"All Web API responses contain a JSON object … For failure results, the `error`
 * property will contain a short machine-readable error code"* — and that is true whether the
 * transport status was 200 or not. **Only two non-200s are documented at all**: a `429`, and a `500`
 * on `users.list` called without a page size (an entirely avoidable mistake this Source never
 * makes, since every listing call sends an explicit `limit`). So this classifier branches on
 * `status` exactly once — inside `HttpResponseError` — and on an error **slug** everywhere else.
 *
 * Because a `{ok: false}` body arrives as an ordinary `200`, it never becomes an `HttpResponseError`
 * — `transport.ts`'s adapter only throws at `status >= 300`. Something upstream of this file has to
 * turn Slack's own envelope into a thrown value before a `catch` can ever reach this function, which
 * is what {@link SlackApiError} and {@link slackApiErrorFrom} are for: the wire-error carrier and
 * the one place that decides whether a body is a failure at all. A future Slack API client is the caller that actually makes the request and throws what this function reads.
 *
 * ## `ok: true` is success, full stop
 *
 * *"In the case of problematic calls that could still be completed successfully, `ok` will be `true`
 * and the `warning` property will contain a short machine-readable warning code."* The warning list
 * is open and undocumented. So the rule is not a warning allowlist, it is
 * the absence of one: {@link slackApiErrorFrom} looks at `ok` alone, and a body whose `ok` is not
 * exactly `false` never becomes a `SlackApiError` and therefore never reaches
 * {@link classifySlackError} — a warning is not a degree of failure, it is not failure.
 *
 * ## Branch order: read-wide first, then per-channel, then the loud fall-through
 *
 * A statement
 * about the *access*. a dead credential, a throttle, an account-wide refusal. must be excluded
 * **before** anything that reads like it is about one channel, never *by* what the call happened to
 * be. Unlike Gmail and Drive, nothing here branches on the request's URL: no row in §10.1 depends on
 * *which* of the five methods produced a slug, only on the slug itself, so there is no `slackRequestScope` and none is missing by
 * omission.
 */

/**
 * **The wire error a Slack API call raises for `{ok: false}`** — Slack's analogue of
 * `HttpResponseError`, needed because the transport never sees a `{ok: false}` body as a failure.
 *
 * `method` is the Slack method name (`"conversations.history"`, not a URL) and exists for the log
 * line only — §10.1's table shows no row that classifies differently by method. `status` is carried
 * for completeness and is `200` for every documented `{ok: false}` body; a `429` or the page-size-less
 * `users.list` `500` never reach here at all, because the transport throws `HttpResponseError` for
 * them before a body is ever parsed as an envelope.
 */
export class SlackApiError extends Error {
  readonly method: string;
  readonly status: number;
  readonly slug: string;
  /** The parsed body, verbatim, for a classifier that wants `needed`/`provided` off a `missing_scope`. */
  readonly body: unknown;

  constructor(method: string, status: number, slug: string, body?: unknown) {
    super(`Slack answered ${method}: ok:false, error:"${slug}"`);
    this.name = "SlackApiError";
    this.method = method;
    this.status = status;
    this.slug = slug;
    this.body = body;
  }
}

/** The shape of Slack's envelope, as much of it as a classifier may rely on — the rest is a stranger's JSON. */
interface SlackEnvelope {
  readonly ok?: unknown;
  readonly error?: unknown;
  readonly needed?: unknown;
  readonly provided?: unknown;
}

/**
 * **The one place that decides whether a Slack body is a failure at all.**
 *
 * ⚠⚠ **`ok` must be exactly `false`.** Anything else — `true`, missing, or a body Slack never sent —
 * answers `undefined`, which is what keeps a success carrying a `warning` field (`ok: true`) from
 * ever becoming a `SlackApiError`, and therefore from ever reaching {@link classifySlackError}. A
 * body this file cannot read (a stranger's JSON, per the defensive posture `sources/gmail/errors.ts`
 * documents at length) is treated the same way — silently not-a-failure — because inventing a slug
 * for a shape we do not understand would be worse than treating it as this call's business, not
 * ours, and letting whatever called us decide what an unparseable 200 means.
 *
 * `slug` falls back to `"unknown_error"` rather than throwing on a non-string `error` field, for the
 * same reason `classifyGmailError` never lets a stranger's `message: 42` become a `TypeError`: a
 * misshapen failure body must still become *some* `SlackApiError`, because `ok: false` with an
 * unreadable slug is still `ok: false`.
 */
export function slackApiErrorFrom(method: string, status: number, body: unknown): SlackApiError | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const envelope = body as SlackEnvelope;
  if (envelope.ok !== false) return undefined;
  const slug = typeof envelope.error === "string" ? envelope.error : "unknown_error";
  return new SlackApiError(method, status, slug, body);
}

/**
 * ⚠⚠ **Is this the one permanent failure — a scope the token does not hold?**
 *
 * The **one** reading of a missing scope, shared by the three call sites that must react to it before
 * {@link classifySlackError} ever sees it, and deliberately not a second copy of the slug in each:
 *
 * - a **corpus** call wraps it into {@link SlackCorpusUnknowable}, because a census over an
 *   unknowable corpus is a deletion permit over a guess. Two calls are corpus-defining and both wrap:
 *   the channel listing (`channels:read` / `groups:read`) and the history walk (`channels:history` /
 *   `groups:history`), the second because a scope is granted on the **token** and so its absence is
 *   never one channel's problem;
 * - a **decoration** sweep (`users:read`, `usergroups:read`) swallows it and renders the raw id,
 *   because a missing scope is **permanent** — a Connection installed before the scope was requested
 *   would otherwise read *nothing, for ever*, recovering only on a reinstall.
 *
 * It answers the scope Slack named, or the empty string where it named none — `undefined` means *not
 * a missing scope at all*, which is the only distinction either caller branches on. *(Measured: the
 * body carries `needed` and `provided`, so one failed call is a complete scope diagnostic, and it
 * arrives as an HTTP `200` like every other Slack failure.)*
 */
export function slackMissingScopeOf(error: unknown): string | undefined {
  if (!(error instanceof SlackApiError) || error.slug !== "missing_scope") return undefined;
  const envelope = error.body === null || typeof error.body !== "object" ? {} : (error.body as SlackEnvelope);
  return stringOf(envelope.needed) ?? "";
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** `missing_scope`'s own diagnostic — Slack answers `needed`/`provided` alongside the slug, when it has them. */
function scopeDetailOf(body: unknown): string {
  if (body === null || typeof body !== "object") return "";
  const envelope = body as SlackEnvelope;
  const needed = stringOf(envelope.needed);
  const provided = stringOf(envelope.provided);
  if (needed === undefined && provided === undefined) return "";
  return ` (needed ${needed ?? "?"}, provided ${provided ?? "?"})`;
}

/**
 * ⚠⚠ **`Retry-After` is admitted only as a *positive, finite* number of seconds**, copied from
 * `sources/gmail/errors.ts` and `sources/google-drive/errors.ts` verbatim rather than imported,
 * because each Source's classifier keeps all of its own provider knowledge.
 *
 * The reason it applies with **more force here than for either Google plugin**: Slack sends no
 * `X-RateLimit-*` header family at all — `Retry-After` on a `429`
 * is *the only pacing signal that exists for this provider*. `Number("") === 0`, so an empty,
 * blank or literally zero header would answer Slack's *stop* with an immediate re-request, which is
 * the prototype's 429 storm rewritten into our own code. A malformed header is therefore treated
 * exactly as an absent one: `undefined`, so the outcome carries no `retryAfterMs` and the runtime's
 * own default pause takes it — strictly the safer of the two answers.
 */
function retryAfterMsOf(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/** Non-renewable AuthKind: `SourceRuntime.#renewOrEnd` ends the Connection at `needs_reconnect` on the first occurrence, so no special casing is needed here. */
const CREDENTIAL_SLUGS = new Set(["invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed"]);

/** [§10.1 row 3] Seen in a `200` body in the wild, both spellings; carries no retry hint, unlike the `429`. */
const THROTTLE_SLUGS = new Set(["ratelimited", "rate_limited"]);

/**
 * [§10.1 row 5] The transient server family, *`fatal_error` excepted* — that one gets its own branch
 * below because it is the row this whole file exists to get right.
 */
const RETRY_SLUGS = new Set(["internal_error", "service_unavailable", "request_timeout", "list_record_comment_fetch_failed"]);

/**
 * [§10.1 rows 6–9] **The channel is lost to this token** — answered `itemGone`: the channel's days leave the Vault and the read keeps its deletion permit.
 *
 * ⚠ **`channel_not_found` is here on purpose, and it was `forbidden` until 2026-09-23.** Slack's
 * wording. *"Value passed for `channel` was invalid"*. conflates a deleted channel, a private one the
 * owner was removed from, and an id from another workspace. The old argument was that the second is
 * reversible by a re-invite, so the archive should be kept at the price of the deletion permit —
 * which was paid on every pass, for every file on the Connection, for as long as the removal lasted.
 * The owner's rule: we do not keep what the person can no longer see. A re-invite brings the channel
 * back with the next census.
 */
const LOST_ACCESS_SLUGS = new Set(["not_in_channel", "channel_not_found", "channel_is_limited_access", "access_denied"]);

/**
 * [§10.1 row 10] The per-channel refusals that are **not** a loss of access: a call this channel's
 * type does not support, and a missing scope. Both cost the read its deletion permit — neither is in
 * `PERMISSIVE_SKIPS` — which is correct: *"there is an object here we did not render … so this read's
 * absences are not evidence"* [`source-outcome.ts`].
 *
 * ⚠ **`missing_scope` is defensible as `forbidden` only because every call that could mean something
 * larger is wrapped before it gets here**. **Three paths never reach this row at
 * all**.
 *
 * 1. The **corpus listing** (`channels:read` / `groups:read`) is wrapped by the directory sweep into
 *    {@link SlackCorpusUnknowable}, because a census over an unknowable corpus is a deletion permit
 *    over a guess.
 * 2. A **decoration** sweep (`users:read`, `usergroups:read`) catches its own and degrades instead of
 *    throwing, because a missing scope is permanent and a Connection installed before the scope was
 *    requested would otherwise read nothing, for ever.
 * 3. ⚠⚠ The **history walk** (`channels:history` / `groups:history`) is wrapped the same way as (1),
 *    at the census's own per-channel catch. A Slack scope is granted on the **token**, so this one is
 *    never about one channel: it fails all of them, identically, permanently. As `forbidden` it
 *    became N skips plus a `markIncomplete` and the read then **completed** — card green,
 *    `last_read_at` fresh, Vault frozen for ever — which is the silently-dead sync, and exactly what
 *    `READ_WIDE_OUTCOMES`'s own header warns against.
 *
 * What is left for this row is what it was written for: the browse probe, and any method added later
 * that genuinely reads under a per-object scope. The `X-OAuth-Scopes` header on one `auth.test` is
 * checked before a Connection is created, so any `missing_scope` at read time means someone edited
 * the app's scopes afterwards — rare, real, and answered by skipping only where a skip is honest.
 */
const FORBIDDEN_SLUGS = new Set(["method_not_supported_for_channel_type", "missing_scope"]);

/**
 * [§10.1 row 11] Statements about the **access**, excluded the same way Gmail's `domainPolicy` is —
 * a refusal that reaches every channel is a fact about the Connection, and filing it as N per-channel
 * skips is exactly what `READ_WIDE_OUTCOMES`'s header in `source-outcome.ts` warns against.
 *
 * Three of these are transient over hours or days — a migration (`org_login_required`,
 * `team_added_to_org`), an admin action (`ekm_access_denied`) — and are still `fatal`: nothing a
 * retry or a per-channel skip can do differently inside one read. `fatal` fails the read cleanly,
 * stamps `last_read_failed_at`, deletes nothing, and the next pulse *is* the retry — the same
 * argument `sources/gmail/errors.ts` makes about a daily quota exhaustion, on a longer clock.
 */
const FATAL_READ_WIDE_SLUGS = new Set([
  "accesslimited",
  "no_permission",
  "not_allowed_token_type",
  "enterprise_is_restricted",
  "ekm_access_denied",
  "org_login_required",
  "team_added_to_org",
  "team_access_not_granted",
  "deprecated_endpoint",
  "method_deprecated",
  "two_factor_setup_required",
]);

/**
 * **The classifier — one row per §10.1**.
 *
 * ⚠⚠ **This function may not throw** — it is called inside the runtime's own `catch`
 * (`source-runtime.ts`), so a throw here does not fail one read: it escapes `read()` entirely,
 * `RefreshService` files it as an infrastructure failure and rethrows after the loop, and the whole
 * Vault refresh job dies without ever stamping `last_read_failed_at` — every pulse, forever, with the
 * dashboard still reporting the Connection healthy. See `sources/gmail/errors.ts`'s header for the
 * full argument; the two guards that make it true here are the same shape as Gmail's: every body
 * field this file reads passes through {@link stringOf} rather than being trusted at its declared
 * type, and the fall-through for anything unrecognised is `fatal` rather than a throw.
 */
export function classifySlackError(error: unknown, downloadOrigin = "https://files.slack.com"): SourceOutcome {
  // ⚠ **An `ObjectReadFailure` is classified by what is inside it**, exactly as
  // `classifyGmailError` and `classifyDriveError` do. Idempotent, so unwrapping twice is a no-op.
  if (error instanceof ObjectReadFailure) return classifySlackError(error.failure, downloadOrigin);

  if (error instanceof ExactParentGone) return { kind: "itemGone", reason: error.message };
  if (error instanceof SlackFileUnavailable) return { kind: "unretrievable", code: error.code === "too_large" ? "too_large" : "refused_by_source", reason: error.message };
  if (error instanceof ConverterRefused) return { kind: "unretrievable", code: "refused_by_source", reason: error.message };
  if (error instanceof ConverterUnavailable) return { kind: "retry", reason: error.message };
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: "Slack transport temporarily unavailable" };
  // Keep the original HTTP error: Runtime's 429 pause uses its request's quota.
  if (error instanceof HttpResponseError && downloadRequest(error.request.url, downloadOrigin)) {
    const status = error.response.status;
    const reason = `Slack file download answered ${status}`;
    if (status === 429) {
      const retryAfterMs = retryAfterMsOf(error.response.headers["retry-after"]);
      return { kind: "throttled", reason, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
    }
    if (status >= 500 && status <= 599) return { kind: "retry", reason };
    if ((status >= 300 && status < 400) || [401, 403, 404].includes(status)) return { kind: "unretrievable", code: "refused_by_source", reason };
    return { kind: "fatal", reason };
  }
  if (error instanceof SlackApiError && error.method === "files.info") {
    if (error.slug === "missing_scope") return { kind: "fatal", reason: "Slack file access requires files:read" };
    if (["file_not_found", "file_deleted", "access_denied", "not_in_channel", "channel_not_found"].includes(error.slug)) {
      return { kind: "unretrievable", code: "refused_by_source", reason: "Slack file metadata is unavailable to this token" };
    }
  }

  // A channel's disappearance from `conversations.list` — the only place the deletion permit for a
  // channel may be spent. See {@link SlackChannelGone}.
  if (error instanceof SlackChannelGone) return { kind: "itemGone", reason: error.message };

  // A day that answered with no message at all — the free-plan curtain's own arm, and the second of
  // the two places `itemGone` is correct on this Source. See {@link SlackDayEmpty}.
  if (error instanceof SlackDayEmpty) return { kind: "itemGone", reason: error.message };

  // A thread that answered with no message at all. See {@link SlackThreadEmpty} — the shape Slack
  // is actually expected to answer for a dead thread is the `thread_not_found` slug below, and this
  // is the belt to that brace.
  if (error instanceof SlackThreadEmpty) return { kind: "itemGone", reason: error.message };

  // A corpus-defining scope is missing — see {@link SlackCorpusUnknowable}. The pass produces no
  // census rather than a census over a guessed subset of the workspace.
  if (error instanceof SlackCorpusUnknowable) return { kind: "fatal", reason: error.message };

  // ⚠⚠ **A bot token, refused on Slack's own answer**. It reaches a
  // classifier from `providerAccount` alone — a read never runs it — and `credentialStale` is what
  // `ConnectService` turns into `409 token_rejected`, which is the row the spec's table puts it on.
  // Left off this ladder it fell through to the honest default arm, `fatal`, and the connect screen
  // answered **`503 request_failed`** — *"the provider could not be reached"* — about a provider that
  // answered perfectly and about a mistake the person can fix in ten seconds by copying the string
  // above the one they copied. `credentialStale` and not `forbidden`: nothing was refused, and the
  // repair is a different token rather than a wider grant.
  if (error instanceof SlackTokenIsABot) return { kind: "credentialStale", reason: error.message };

  // ⚠ **The connect-time pre-check's refusal**. It is
  // reachable from `providerAccount` alone — a read never runs it — and `forbidden` is what
  // `ConnectService` turns into `409 token_missing_scopes`, whose `details.missing` is this
  // `reason`. Deliberately not `credentialStale`: the token is genuine, and telling somebody to
  // re-copy a token that was never the problem is the worst available outcome on this screen.
  if (error instanceof SlackInstallMissingScopes) return { kind: "forbidden", reason: error.message };

  // ⚠⚠ **The oversized-response arm** — the boot probe (`source-registry.ts`) refuses to register any
  // plugin whose classifier answers anything but `unretrievable` here, because `fatal` on our own
  // transport's 32 MiB ceiling would end every read of the Connection the first time one history page
  // or one large channel listing crossed it, rather than costing one page. `too_large` and not
  // `refused_by_source`: this is *our* ceiling, not Slack's refusal, and `too_large` is the code that
  // tells a person the object is bigger than it can be fetched at, which is the honest statement about
  // our own transport limit rather than about anything Slack said.
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };

  // The two documented non-200s, both escaping the envelope entirely as `HttpResponseError`.
  if (error instanceof HttpResponseError) {
    const { status } = error.response;
    if (status === 429) {
      const retryAfterMs = retryAfterMsOf(error.response.headers["retry-after"]);
      return {
        kind: "throttled",
        reason: `Slack answered ${error.request.method} ${error.request.url} 429 [throttled]`,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      };
    }
    // The page-size-less `users.list` `500`, and any other 5xx from Slack's edge — HTML bodies,
    // proxy interference, an incident. Slack's own SDK files these as infrastructure rather than API
    // semantics, and `retry` is the cheap answer either way.
    if (status >= 500 && status <= 599) {
      return { kind: "retry", reason: `Slack answered ${error.request.method} ${error.request.url} ${status} [retry]` };
    }
    // An undocumented status this classifier does not recognise — the honest default, loudly.
    return { kind: "fatal", reason: `Slack answered ${error.request.method} ${error.request.url} ${status} [fatal]` };
  }

  if (error instanceof SlackApiError) {
    const { method, slug, body } = error;
    const said = (outcome: string, detail = ""): string => `Slack answered ${method}: ok:false, error:"${slug}"${detail} [${outcome}]`;

    // Row 1. No special casing for a non-renewable AuthKind — see {@link CREDENTIAL_SLUGS}.
    if (CREDENTIAL_SLUGS.has(slug)) return { kind: "credentialStale", reason: said("credentialStale") };

    // Row 3. `ratelimited` / `rate_limited` — a `200` body, so no `Retry-After` to read.
    if (THROTTLE_SLUGS.has(slug)) return { kind: "throttled", reason: said("throttled") };

    // ⚠⚠ **Row 4 — the row this file exists for.** Slack's *fatal* is not our `fatal`. Its own
    // documentation puts the catastrophe on **Slack's** server — *"could not complete your
    // operation(s) without encountering a catastrophic error"* — and its documented sibling
    // `internal_error`, one sentence away on the same page, is explicitly *"likely due to a
    // transient issue"*. Reading Slack's adjective as ours and answering `abort, surface` would fail
    // every read of a workspace on a slug that clears itself in seconds. Do not "fix" this into
    // `fatal` — the name collision is the trap, not a hint.
    if (slug === "fatal_error") return { kind: "retry", reason: said("retry — Slack's fatal_error is transient, not ours") };

    // Row 5. The rest of the transient server family.
    if (RETRY_SLUGS.has(slug)) return { kind: "retry", reason: said("retry") };

    // Row 8. `thread_not_found` — unusually for Slack, this one is honest: a thread is visible to
    // anyone who can read its channel, so the only way to be told it is missing is that it is gone.
    // No "your token may not see this" reading exists for it.
    if (slug === "thread_not_found") return { kind: "itemGone", reason: said("itemGone") };

    // Row 9. Slack is the first Source in this repository that can genuinely emit `cursorInvalid` —
    // `source-outcome.ts`'s header records it as provider-reachable and plugin-unreachable across the
    // whole built catalogue until now. Our cursors are within-pass only, never persisted between
    // reads, so the runtime's reaction — discard and re-invoke the Extractor in full mode — costs at
    // most one pass rather than a stored position that could be dead forever.
    if (slug === "invalid_cursor") return { kind: "cursorInvalid", reason: said("cursorInvalid") };

    // Rows 6–9 — the channel is lost to this token. See {@link LOST_ACCESS_SLUGS}.
    if (LOST_ACCESS_SLUGS.has(slug)) return { kind: "itemGone", reason: said("itemGone — access to this channel is lost") };

    // Row 10 — the per-channel refusals that are not a loss of access. See {@link FORBIDDEN_SLUGS}.
    if (FORBIDDEN_SLUGS.has(slug)) return { kind: "forbidden", reason: said("forbidden", scopeDetailOf(body)) };

    // Row 11. Read-wide refusals about the access, never about one channel.
    if (FATAL_READ_WIDE_SLUGS.has(slug)) return { kind: "fatal", reason: said("fatal") };

    // Rows 12–13 and the fall-through. Every `invalid_*` / `missing_*` argument slug and
    // `limit_required` are our own bug — a release fixes them, not a retry — and land here exactly
    // as an unrecognised slug does: `fatal`, loudly, which is the one answer that must stay loud.
    return { kind: "fatal", reason: said("fatal") };
  }

  // Anything that reached this function as neither of the two wire-error shapes above: a bare
  // `Error`, a string, or whatever a stranger threw. The honest default, and the one the boot probe
  // checks for every unrecognised input.
  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}

/**
 * **A channel the workspace no longer has**, answered `itemGone` above.
 *
 * **An addressed read learns a channel is gone from its absence from `conversations.list`.** This
 * class exists so an addressed single-object read (an Extractor asked for one specific
 * channel by id) can say *the listing does not contain this id* without fabricating a `channel_not_
 * found`-shaped error against a call that was never made — the same reasoning `GmailLabelGone`'s own
 * docblock gives for not synthesising a `404` against a `users.labels.get` Gmail never calls. The
 * listing is the one authority on what exists, and this class — and only this class — is where the
 * deletion permit for a channel is actually spent.
 */
export class SlackChannelGone extends Error {
  constructor(channelId: string) {
    super(`the workspace has no channel ${channelId}`);
    this.name = "SlackChannelGone";
  }
}

/**
 * **A day that came back with no message at all**, answered `itemGone` above.
 *
 * Raised by the Extractor's addressed read, for a compound id the census named moments — or a pass —
 * ago. Two causes produce it and **both are the same sentence**: every message in the day was deleted
 * between the census and the fetch (the race `GmailThreadOutsideTheCorpus` names, with Slack's
 * nouns), or **the free-plan curtain has moved past the day** since the census that named it, which
 * answers `ok: true` with zero messages *(measured)* rather than an error.
 *
 * ⚠⚠ **`itemGone`, and this is the one place on this Source where it is correct for an object.**
 * *If it is gone at the Source, it is gone here*: the alternative is `unretrievable`,
 * which keeps the Manifest row for ever and makes a promise no Prepare can serve — a person's Device
 * would be told *the file exists and its content will not be handed over*, permanently, about a day
 * that simply no longer exists. `forbidden` is wrong for a different reason: nothing was refused.
 * One failed read per race, on the reasoning
 * `GmailThreadOutsideTheCorpus` still keeps. The curtain is what made an arm worth writing: on a
 * curtained workspace the case is not a race window of seconds, it is every day the curtain takes,
 * for ever.
 */
export class SlackDayEmpty extends Error {
  constructor(sourceObjectId: string) {
    super(`the Slack day ${sourceObjectId} holds no message, so it is not an object`);
    this.name = "SlackDayEmpty";
  }
}

/**
 * **A thread that came back with no message at all**, answered `itemGone` above.
 *
 * ⚠ **It is deliberately not the shape a dead thread is expected to arrive in.** A thread that has
 * gone answers the slug `thread_not_found` *(measured, when a tombstoned parent vanished after its
 * last surviving reply was deleted)*, and that slug already has its own `itemGone` row. This class
 * covers the residue: an `ok: true` carrying an empty `messages` array, which no measurement has
 * produced and which has to mean the same thing if it ever does.
 *
 * ⚠⚠ **It may never be raised for a *one-message* answer**, which is the trap this class sits next
 * to. `conversations.replies` on a `ts` that is not a thread parent answers `ok: true` with that
 * single message *(measured)* — a success, not a failure — so a caller reading a short answer as a
 * dead thread would spend the deletion permit on a live conversation. The bound is *zero*.
 */
export class SlackThreadEmpty extends Error {
  constructor(sourceObjectId: string) {
    super(`the Slack thread ${sourceObjectId} holds no message, so it is not an object`);
    this.name = "SlackThreadEmpty";
  }
}

/**
 * **A corpus-defining scope the token does not hold**, answered `fatal` above.
 *
 * Slack's scopes split into two kinds and a missing one needs an opposite reaction for each: a scope that buys **the corpus** — what may be enumerated at all
 * (`channels:read`, `channels:history`, `groups:read`, `groups:history`) — makes the corpus
 * unknowable when it is missing, and a census over an unknowable corpus is a deletion permit over a
 * guess, so the pass must produce **no census at all** rather than one over a guessed subset of the
 * workspace. A scope that buys only **a decoration** — how something renders (`users:read`,
 * `usergroups:read`) — is the opposite case and is not this class: it degrades, rendering the raw id
 * and counting the miss, and never reaches a classifier at all (the directory sweep catches its own
 * `missing_scope` before it can be thrown).
 *
 * The corpus-defining calls are wrapped so that their own `missing_scope` becomes this class instead
 * of an ordinary {@link SlackApiError} — which is what keeps `missing_scope` defensible as `forbidden`
 * everywhere else in this file (§10.1's row): the calls where a missing scope would mean *the corpus
 * is unknowable* rather than *this one channel is unreadable* never reach the per-channel row at all.
 * **Two places do that wrapping**, and both are in `extractor.ts`: the channel-listing sweep, for the
 * two `*:read` scopes, and the census's per-channel catch around the history walk, for
 * the two `*:history` ones — the second because a token-wide refusal filed as N
 * per-channel skips is a read that completes while reading nothing. This class and its `fatal`
 * mapping are what both throw into.
 */
export class SlackCorpusUnknowable extends Error {
  constructor(scope: string) {
    super(`the corpus is unknowable: the token is missing ${scope}`);
    this.name = "SlackCorpusUnknowable";
  }
}

/**
 * ⚠⚠ **Thrown when `auth.test` says the token is a bot's**.
 *
 * A bot token authenticates perfectly and reads *a different corpus*: the channels the **app** was
 * invited to, which is usually a handful and never the person's Slack. Accepting one would build a
 * Vault that is silently not what the person asked for and that no error anywhere would explain — so
 * the refusal is at the one call that can see Slack's own answer, and before a Connection or a
 * credential exists.
 *
 * ⚠ **It lives here rather than in `slack.ts`, where it was first written, so that the classifier can
 * name it.** `slack.ts` imports this module for `classifySlackError`, so a class defined there and
 * read here would be an import cycle; and this is where this Source's own error classes live. It is
 * re-exported from `slack.ts`, which is the file a caller outside this directory reaches for.
 */
export class SlackTokenIsABot extends Error {
  constructor(botId: string) {
    super(
      `this token belongs to a bot (${botId}), and a bot reads only the channels its app was invited to — ` +
        "a Slack Connection needs a user token so that the archive is the person's own channels",
    );
    this.name = "SlackTokenIsABot";
  }
}


function downloadRequest(value: string, origin: string): boolean {
  try { return new URL(value).origin === origin; } catch { return false; }
}

export class SlackFileUnavailable extends Error {
  constructor(message = "Slack file metadata is unresolved", readonly code = "metadata_unavailable") {
    super(message); this.name = "SlackFileUnavailable";
  }
}


export class SlackPagerUnbounded extends Error {
  constructor(subject: string, because: string) {
    super(`${subject} could not be read whole: ${because}, so the file would have been written short`);
    this.name = "SlackPagerUnbounded";
  }
}
