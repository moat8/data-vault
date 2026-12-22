import { z } from "zod";
import { sourcePermissionCatalogSchema } from "./source-operations.js";
import { sourceAdmissionWordsSchema } from "./admissions.js";
import { isoTimestamp } from "./dashboard-primitives.js";
import { sourcePairingWordsSchema } from "./pairing.js";

/**
 * **The connect path's wire contract**.
 *
 * So this is the shape, in
 * the server's own `snake_case`, and the server's own tests parse its real responses through these
 * schemas [`apps/api/test/integration/connect-path.test.ts`]. A field that drifts fails there
 * rather than in someone else's browser.
 *
 * ## These schemas are strict
 *
 * The tolerant ones this heading used to contrast against described a **prototype** server that
 * predated the client and was expected to grow fields; they left with the adapter that read them, so the whole package is strict now. These describe a server
 * and a client being written in the same repository in the same week, so tolerance would buy
 * nothing and cost the one thing it is for — a field renamed on one side and silently `null` on the
 * other. `z.object` here, not `z.looseObject`.
 *
 * ## Who does what, stated once
 *
 * - **The server mints the URL, the browser travels.** `POST /api/dashboard/connections` answers
 *   `authorize_url` and does **not** redirect: the caller is an XHR, and a 302 would be followed by
 *   `fetch`, which would hand the SPA Google's consent HTML as a response body. The SPA assigns
 *   `window.location = authorize_url`.
 * - **The callback redirects, and the server builds where to.** `GET /api/oauth/callback` is the one
 *   unauthenticated write; it answers a `302` to a path built from `PUBLIC_ORIGIN`
 *   and **never** from request input — there is no `return_to`, deliberately.
 * - **The SPA writes every sentence.** The reasons below are codes, not copy; the suggested wording
 *   is in the table on `connectFailureReasonSchema` so the two worktrees say the same thing.
 */

/** Where the callback sends the browser, as the SPA reads it off its own URL. */
export const CONNECT_OUTCOME_QUERY_PARAMETER = "connect";

/** The Vault the flow was started in, when the landing names a Connection. */
export const CONNECT_VAULT_QUERY_PARAMETER = "vault";

/**
 * **Why a connect did not complete**  — a closed union, spelled like every other
 * error code. It arrives as `?connect=failed&reason=<code>` on the SPA's own
 * `/connections` or `/connections/{id}` screen.
 *
 * | `reason` | Cause | What the SPA says |
 * |---|---|---|
 * | `link_expired` | the `state` was unknown, expired **or** already used — one code for all three, deliberately, because a public route that distinguished them would answer whether a given `state` exists | *That connect link is no longer valid. Start again.* |
 * | `wrong_browser` | the browser that came back is not the browser that started the flow  | *Finish connecting in the same browser you started in — this one didn't start this connection. Open Moat8 there and start again.* |
 * | `denied` | Google returned `error=access_denied` | *You didn't grant access. Nothing was connected.* |
 * | `insufficient_scopes` | granular consent: the token's `scope` does not cover what was asked  | *Moat8 needs …; you granted …. Nothing was connected — try again and leave every box checked.* |
 * | `different_account` | the authorization landed on another provider account  | *This Connection is linked to `a@b.com`; you signed in as `c@d.com`. Connect the other account as a new Connection.* |
 * | `already_connected` | a **live** Connection in this Vault already holds that account for that Source  | *That account is already set up here. Open it from your sources and reconnect it, rather than adding it again.* |
 * | `provider_error` | the token exchange failed for any other reason, **including a grant that carried no refresh token** | *Google could not complete the connection. Try again.* |
 * | `oauth_client_rejected` | the token endpoint answered `invalid_client` for the person's **own** OAuth client  | *The provider rejected the client ID or secret. Check them and connect again.* |
 *
 * ⚠ **`wrong_browser` is a separate code from `link_expired`, and the separation is deliberate in
 * both directions.** It is decided **before** the `state` record is looked up, from the per-flow
 * cookie alone, so it answers nothing about whether a given `state` exists — which is the property
 * that made `link_expired` one code for three causes. And it is not folded into `link_expired`
 * because the two need different advice: *start again* is useless to somebody sitting in the wrong
 * browser, who would start again there and fail identically. The honest instruction names the
 * browser.
 *
 * It lands on `/connections` rather than on a Connection screen, because refusing before the record
 * is read means there is no Connection id to name — which is the same reason `link_expired` does.
 *
 * ⚠ **The `different_account` wording above cannot be written, and the SPA says half of it.** The
 * table suggests naming both addresses — *"linked to `a@b.com`; you signed in as `c@d.com`"* — and
 * the second one is **not on the wire**. That is deliberate rather than an omission: the return
 * carries a reason and nothing else, and putting the address a
 * failed authorization landed on into a query string would publish, on the SPA's own URL, which
 * mailbox somebody has. So `apps/web`'s sentence names only the **expected** account, which it reads
 * from `connection.provider_account_id` — a value the person themselves authorized and which the
 * screen already holds. Recorded here so that neither side later "fixes" the copy by adding a field
 * to the redirect.
 *
 * ⚠ **`already_connected` is the seventh member, added by, and it means *live* and
 * nothing looser.** The uniqueness rule is `(vault_id, source_type, provider_account_id)`, and a
 * `disconnected` row still occupies that triple even though its files are purged and its credential
 * is deleted  — so *disconnect, then connect the same account again* used
 * to raise a bare Postgres `23505` on a URL carrying an authorization code. It does not fail now:
 * the dead row's `provider_account_id` is **released** and the new Connection binds, because a
 * `disconnected` row has no card  and refusing would leave a person with no route back to that account at all. This
 * code is therefore only ever produced when the row holding the account is `connecting`, `active`
 * or `needs_reconnect` — one the SPA is showing, and one the person can reauthorize. That is why
 * the sentence may say *open it from your sources*: the screen it names provably exists.
 *
 * Like `different_account`, it names no second address. The account that authorized is not on the
 * wire and must not be put there.
 *
 * The query string carries **no code, no token and no `state`** — only the Connection id, which is
 * the user's own and which the SPA needs anyway.
 */
export const connectFailureReasonSchema = z.enum([
  "connection_tariff_paused",
  "connection_limit_reached",
  "link_expired",
  "wrong_browser",
  "denied",
  "insufficient_scopes",
  "different_account",
  "already_connected",
  "provider_error",
  "oauth_client_rejected",
]);

export type ConnectFailureReason = z.infer<typeof connectFailureReasonSchema>;

/** Completion refusal; action paths are fixed application destinations, never arbitrary redirects. */
export const connectionLimitReachedDetailsSchema = z.object({
  plan: z.literal("free"),
  connection_limit: z.literal(3),
  connection_usage: z.number().int().min(3),
  connections_path: z.literal("/app/"),
  billing_path: z.literal("/app/billing"),
});

/** `ok` or `failed`, as `?connect=` spells it. `expired` reads as `failed`. */
export const connectOutcomeSchema = z.enum(["ok", "failed"]);

export type ConnectOutcome = z.infer<typeof connectOutcomeSchema>;

/**
 * **The whole of what the callback puts in the address bar**, as the SPA reads it back off its own
 * URL.
 *
 * The landing is `/sources/<id>?connect=ok`, `…?connect=failed&reason=<code>`, or
 * `/?connect=failed&reason=<code>` when there was no usable `state` and therefore no Connection to
 * name. Nothing else travels: no code, no token, no `state`, and no provider text.
 *
 * ⚠ **Every field falls back to `undefined` rather than refusing.** This schema is the SPA's
 * `validateSearch`, which runs before a route renders — so a value neither half of this repo wrote
 * (an old link, a hand-edited URL, a newer server with a seventh reason) must mean *no banner* and
 * never a screen that will not render. The strictness argument at the top of this file is about
 * fields the server *sends*; this one is parsing an address bar, which is user input.
 */
export const connectReturnSearchSchema = z
  .object({
    connect: connectOutcomeSchema.optional().catch(undefined),
    reason: connectFailureReasonSchema.optional().catch(undefined),
    vault: z.uuid().optional().catch(undefined),
  })
  .catch({ connect: undefined, reason: undefined, vault: undefined });

export type ConnectReturnSearch = z.infer<typeof connectReturnSearchSchema>;

/**
 * **Why a write against a Connection was refused**, carried in the error envelope's `details.reason`
 * beside a `409`. It is `details` and not a sibling of `error` because the envelope's
 * `error` union is the transport-level vocabulary and these are domain facts.
 *
 * - `invalid_transition` — the Connection is not in a state this operation can start from.
 * - `source_not_available` — the catalog marked this Source `available: false` and the SPA offered
 *   the button anyway.
 *
 * ## The five the pasted-token routes added
 *
 * A Source whose credential is a string the person already holds is created at
 * `POST /api/dashboard/connections/token` and repaired at `POST /api/dashboard/connections/:id/token`.
 * Both refuse synchronously, so what the redirect flow says in a query string these say in a `409`.
 *
 * - `wrong_connect_path` — a `pasted_token` Source arrived at the OAuth create, or an
 *   `oauth_redirect` Source at either token route. `details.connect_via` names the **right** one, so
 *   the SPA can send the person to the screen that works rather than only saying no. It is what
 *   stops a Source the catalog advertises a button for answering a framework `500` three calls later.
 * - `token_rejected` — the probe reached the provider and the Source's own classifier called the
 *   answer `credentialStale`. The token is wrong, revoked, or of a kind this Source cannot use.
 * - `token_missing_scopes` — the classifier called it `forbidden`: the credential is genuine and the
 *   install did not grant everything the Source reads. `details.missing` carries the Source's own
 *   sentence about *what*, because only the Source knows the names — the route never learns them.
 * - `different_account` — **reconnect only.** The pasted credential belongs to another provider
 *   account, or to another principal inside the same one. Nothing is written and no
 *   read is run: a credential narrower than the one installed would make containers it cannot see
 *   indistinguishable from containers that were deleted.
 * - `already_connected` — a **live** Connection in this Vault already holds that provider account
 *   for this Source. The same event `connectFailureReasonSchema` names, arriving synchronously.
 * - `horizon_narrowing_requires_confirmation` — **the config write, and the only member that is not
 *   about connecting**. A `PUT …/config` that *narrows* a Source's
 *   history horizon is refused **before the write**, so nothing changes, and is cleared by
 *   re-sending the same document with `confirm_narrowing`. It is the one refusal whose sentence the
 *   client renders verbatim, from `horizonNarrowingDetailsSchema`'s declared key: narrowing deletes
 *   files that cannot be brought back, and the route that enforces that is the only honest author of
 *   the warning.
 *
 * - `webhook_in_use_requires_confirmation` — **a push Source only**. The account's provider delivers to another service right now, and connecting here
 *   would take every delivery away from it. Refused before anything is written or set at the
 *   provider. `details` is `webhookTakeoverDetailsSchema`: that service's host alone, or `null` when
 *   its address cannot be parsed, and the route's own warning, which the client renders verbatim.
 *   Re-sending the create with `confirm_webhook_takeover` releases it.
 * - `connected_in_another_vault` — **a push Source only**. A live
 *   Connection in **another** Vault already holds this account, and the provider delivers to one
 *   place only. `details` carries nothing about that Vault, by construction.
 *
 * - `not_repairable` — **the token reconnect only**. The Source declares
 *   `repairable: false` on its catalog row, because the account stored against the Connection is a
 *   fingerprint of the credential rather than an identity the provider gave. A replacement could then
 *   only succeed with the very key that died — a fresh one hashes to another account and meets
 *   `different_account` — so the repair is refused **before the probe**, and nothing is asked of the
 *   provider. The SPA offers no *Reconnect* for such a Source at all; this is what stops the API
 *   being the way around that screen. The Source's `repair_note` says what to do instead.
 *
 * `different_account` and `already_connected` deliberately reuse the redirect flow's own words, so
 * the SPA says the same thing about the same event however it arrived.
 *
 * ## The ones a database login adds
 *
 * `POST /api/dashboard/connections/database` probes the route before anything is written and refuses
 * one fixable mistake per member: `host_refused` (the host resolves to a private, local or reserved
 * address, judged before any socket), `host_not_found`, `host_unreachable`, `tls_unavailable` (the
 * server offers no TLS), `tls_untrusted` (its certificate chains to no CA the login trusts),
 * `tls_name_mismatch` (the certificate is not issued for the typed host), `login_rejected` (wrong
 * user name or password), `login_refused_by_pooler`, `login_not_allowed` (`pg_hba` or a network rule),
 * `login_timed_out` (the socket was up and the login never finished), `database_not_found`,
 * `database_not_allowed` (no `CONNECT`), `server_too_old` (below {@link POSTGRES_MINIMUM_MAJOR_VERSION})
 * and `nothing_readable` (the role can read no relation). `details` carries nothing but the reason: the
 * database panel composes its sentence from the host, the port and the TLS mode it holds.
 *
 * Through a bastion [§6.5, §6.6]: `ssh_unreachable` (the bastion refused TCP, or the login did not end
 * in time), `ssh_penalised` (it hangs up before its banner: OpenSSH ≥ 9.8 after failed logins),
 * `ssh_host_key_unconfirmed` (the bastion's host key is not one the person confirmed; `details` is
 * {@link sshHostKeyUnconfirmedDetailsSchema}, the key to show and whether a pinned one changed),
 * `ssh_key_refused` (the bastion refused the Vault's key), `ssh_forward_denied` (reason 1: `permitopen`,
 * `AllowTcpForwarding`, or on OpenSSH 7.x a database host it cannot resolve) and
 * `ssh_target_unreachable` (reason 2, or no answer in time: the bastion could not reach the database).
 *
 * ⚠ **A probe the classifier called `retry` or `fatal` is not in this list and must not be added to
 * it.** The provider is down, or answered something nobody has mapped; the token may well be fine,
 * and *"we rejected your token"* would be a lie. It answers `503 request_failed` with **no reason**,
 * following `browse`'s precedent of taking a status of its own rather than minting a domain code
 * nothing branches on.
 *
 * ## Three, and the fourth was a comment rather than a contract
 *
 * `provider_account_mismatch` **was** a member and is struck. A reconnect landing on another
 * provider account is decided at `/api/oauth/callback`, which redirects and never answers a `409`, so
 * the SPA reads it as `connectFailureReasonSchema`'s `different_account` and could never have read
 * it here. A value on a wire nobody can produce is a value somebody will one day handle, and the
 * handler will be dead code that looks like coverage.
 *
 * It could stay unenforced because nothing imported this schema: `ConnectService.refusal` took a
 * bare `string`. It now takes `ConnectionRefusalReason`, so a reason the union does not contain is a
 * **compile** error and an unemitted member is a failing test
 * [`apps/api/test/connection-refusal-reasons.test.ts`, which reads the service's own source].
 */
export const connectionRefusalReasonSchema = z.enum([
  "invalid_transition",
  "source_not_available",
  "wrong_connect_path",
  "token_rejected",
  "token_missing_scopes",
  "different_account",
  "already_connected",
  // Mid-list, not at the tail: `feat/tldv` appends there (§14's merge note).
  "host_refused",
  "host_not_found",
  "host_unreachable",
  "tls_unavailable",
  "tls_untrusted",
  "tls_name_mismatch",
  "ssh_unreachable",
  "ssh_penalised",
  "ssh_host_key_unconfirmed",
  "ssh_key_refused",
  "ssh_forward_denied",
  "ssh_target_unreachable",
  "login_rejected",
  "login_refused_by_pooler",
  "login_not_allowed",
  "login_timed_out",
  "database_not_found",
  "database_not_allowed",
  "server_too_old",
  "nothing_readable",
  "horizon_narrowing_requires_confirmation",
  "webhook_in_use_requires_confirmation",
  "connected_in_another_vault",
  "not_repairable",
  // A `typed_name` for a Source whose catalog row says
  // `account_nameless: false` — refused at the edge rather than silently stripped by the create
  // schemas, which are `z.object` and would otherwise drop it without a word.
  "name_not_allowed",
  // Its mirror: no `typed_name` for a Source
  // whose catalog row says `account_nameless: true`. Its provider names nothing, so the person's name
  // is the only thing its folder can be called.
  "name_required",
]);

export type ConnectionRefusalReason = z.infer<typeof connectionRefusalReasonSchema>;

/** The four Connection states. The server's own vocabulary, unchanged on the wire. */
export const connectionStateSchema = z.enum(["connecting", "active", "needs_reconnect", "disconnected"]);

export type ConnectionState = z.infer<typeof connectionStateSchema>;

/**
 * Why the next read will be a full one, when it will. `null` means *incremental, nothing to say*.
 *
 * - `census` — the Source re-lists its whole corpus on every sync **by design and cheaply**
 *. Answered first, ahead of everything below it, and the
 *   one sentence the UI owes is *"your whole mailbox is re-listed on every sync — a listing costs
 *   about a thousandth of a read, so nothing here is degraded and nothing is missing."* A census
 *   Connection **cannot** be in the state the other four describe: it keeps a stored position, but
 *   that position is a *quiescence token* — a note that nothing had changed last time — rather than
 *   a place to resume from, so losing it costs one extra listing and nothing else. Reporting that
 *   loss as `cursor_lost` would be a lie an operator acts on.
 * - `not_supported` — the Source's plugin declares `alwaysFull`, so every sync reads it in full. **Not a degradation**, and the UI must not present it as one: the one
 *   sentence it owes is *"This source is read in full on every sync. Nothing is degraded and nothing
 *   is missing."* — Source-neutral, and with no *"was lost"* in it.
 *
 *   ⚠ **The member's name is the wire's and does not change; what it names is the *declaration*, not
 *   a missing capability.** This entry used to define the value as a capability the Source lacks,
 *   which is false of the Source that made it load-bearing: Google Calendar **has** an incremental
 *   read — `syncToken` — and declines it, because a full read of a calendar costs the same as a
 *   delta of it and a full read cannot go stale. Renaming the member was refused:
 *   it is a value on the wire that a shipped Device and the SPA both read, and the sentence a person
 *   is shown is the thing that was wrong.
 * - `never_read` — no read has completed yet, so there is no position to resume from.
 * - `cursor_lost` — the saved position was discarded. Costs quota, loses nothing,
 *   and the UI should say exactly that rather than presenting it as an error.
 * - `selection_changed` — a config write set `force_full_next_read`. The dropped
 *   files are still on the user's disk until that read completes, and the UI should say *"these will
 *   be removed on your next sync"* rather than implying the write already did it.
 *
 * ⚠ **`not_supported` was dropped by the build and is restored here.** Without it an `alwaysFull`
 * Connection that has completed fifty successful reads answered `never_read` — which this file
 * documents as *"no read has completed yet"* and which is simply false. It is answered **first**,
 * ahead of the other three: those three say *why this Connection's incremental read degraded*, and a
 * Source that has no incremental read has not degraded. `apps/api/src/modules/connections/
 * connections-view.ts` is where the order lives, and `connection-view.test.ts` is what holds it.
 */
export const syncModeReasonSchema = z.enum([
  "census",
  "not_supported",
  "never_read",
  "cursor_lost",
  "selection_changed",
]);

export type SyncModeReason = z.infer<typeof syncModeReasonSchema>;

/** `{at, reason}` — display only, never a predicate [`connections.table.ts`'s `CursorReset`]. */
export const cursorResetSchema = z.object({
  at: z.string(),
  reason: z.string(),
});

/**
 * **One notice: something the person should fix outside Moat8 while the Connection keeps working**
 *  — Telegram's `privacy_mode_on`: the bot connected and
 * reads, and sees only commands until privacy mode is off.
 *
 * `key` is the Source's own, stable, for a client that needs to tell two apart; `title` and `body` are
 * the plugin's words, resolved by the server when the Connection is read, so `apps/web` renders them
 * and types none. A notice carries no action and is not a state: it disappears by itself once a read no
 * longer raises it.
 */
export const connectionNoticeSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
});

export type ConnectionNoticeWire = z.infer<typeof connectionNoticeSchema>;

/**
 * One Connection, as `GET /api/dashboard/connections/:id/config` returns it.
 *
 * **No credential and no fragment of one, at any state** — not the access token, not its expiry, not
 * the refresh token. `granted_scopes` is what the provider agreed to and is public knowledge;
 * `provider_account_id` is the mailbox the user themselves authorized.
 */
export const connectionSchema = z.object({
  oauth_destination: z.object({ origin: z.string(), region: z.string().optional(), environment: z.string().optional() }).optional(),
  id: z.string(),
  source_type: z.string(),
  state: connectionStateSchema,
  tariff_paused: z.boolean().describe("Effective plan pause; false while billing enforcement is disabled. Stored selection is retained."),
  /** `null` until a flow has been to the provider. For Google it is the primary email, lowercased. */
  provider_account_id: z.string().nullable(),
  connected_at: z.string().nullable(),
  /** The Source's own configuration, validated by that plugin's `configSchema` and by nothing else. */
  config: z.record(z.string(), z.unknown()),
  /** What the provider actually granted. `null` until a flow has completed. */
  granted_scopes: z.array(z.string()).nullable(),
  /**
   * Decided here and recorded rather than left to
   * drift.** The union has two members, so `incremental`'s absence already says *each time*; the
   * suffix restates it, and it restates it in a field whose neighbour `sync_mode_reason` is the one
   * that actually carries *why*. The wire is what the parallel UI worktree reads. so the wire wins and the
   * ticket's spelling is the one struck. Likewise `never_read` stands over §6's `never_completed`.
   */
  sync_mode: z.enum(["full", "incremental"]),
  sync_mode_reason: syncModeReasonSchema.nullable(),
  last_full_read_at: z.string().nullable(),
  cursor_reset: cursorResetSchema.nullable(),
  /** Whether `GET /api/dashboard/connections/:id/browse` answers for this Source. */
  supports_browse: z.boolean(),
  /**
   * What the Source asks the person to fix outside Moat8 [{@link connectionNoticeSchema}]. `[]` for
   * every Source that raises none; `.default([])` so a body from before the field parses as *none*.
   */
  notices: z.array(connectionNoticeSchema).default([]),
  /**
   * The line served under the picker, in the plugin's own words.
   * `undefined` for every Source but Notion — its consent screen, not this tree, is where the grant
   * was actually narrowed.
   */
  selection_note: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type ConnectionWire = z.infer<typeof connectionSchema>;

// ⚠ **There is no `connectionsResponseSchema`.** The collection is `GET /api/dashboard/connections`,
// whose wire is `dashboard-connections.ts` — shaped like the screen that renders it.
// `connectionSchema` above is one Connection's *configuration* view, answered by
// `GET /api/dashboard/connections/:id/config` for the editor that needs it, and a list of those had
// no reader and no screen.

/**
 * **How a Source is connected — derived from its AuthKind on the server, never declared by a plugin
 * and never named by the SPA**.
 *
 * `oauth_redirect` is *leave for the provider's consent screen and come back*; `pasted_token` is
 * *the person brings a credential they already hold*. `null` is a Source with **no creation path
 * this build has written** — which is what `unavailable_reason: "not_connectable"` says out loud.
 *
 * ⚠ **Three members and a `null`, rather than the `auth_kind` string the row already carries.**
 * `auth_kind` is the AuthKind *vocabulary*, and branching on it in `apps/web` would make adding a
 * Source an edit to the web app. A closed three-member enum derived by one server-side function keeps
 * the vocabulary where it belongs; `catalog-connect-via.test.ts` in `apps/web` pins that no AuthKind
 * name reaches the SPA's code.
 *
 * `direct_connection` is the third: *the
 * person fills in a database login* — host, port, database, user, password, TLS — and the server
 * reaches the database itself. Its routes are `POST /api/dashboard/connections/database` and
 * `POST …/:id/database`, siblings of the token pair.
 */
export const connectViaSchema = z.enum(["oauth_redirect", "pasted_token", "direct_connection"]);

export type ConnectVia = z.infer<typeof connectViaSchema>;

/**
 * Why a catalog entry cannot be connected right now. `null` when `available` is `true`.
 *
 * ⚠ **`not_connectable` is ordered first, and the order is the precedence the server evaluates
 * them in**. A Source this build has written no creation path for is not *"not
 * configured"* — configuring something would not help — because it could not be connected even
 * in an empty Vault. It is also the reason four AuthKinds stopped advertising a button that
 * answered `500`.
 *
 * `switched_off` is the fourth: an experimental Source an operator
 * named in `EXPERIMENTAL_SOURCES_OFF`, or whose fork class failed to import at boot. Its existing
 * Connections keep their files and simply stop reading; the only new fact for a person is the
 * catalog card's one sentence, *"Temporarily unavailable."*
 */
export const sourceUnavailableReasonSchema = z.enum(["not_connectable", "not_configured", "switched_off"]);

export type SourceUnavailableReason = z.infer<typeof sourceUnavailableReasonSchema>;

/**
 * **How a person obtains the credential a `pasted_token` Source is connected with — the provider's
 * own words, served**.
 *
 * `oauth_redirect` Sources declare none: the provider's consent screen *is* the instruction, and the
 * connect screen has nothing to teach. A `pasted_token` Source has the opposite problem — the person
 * has to go and make the credential themselves, in a console this product does not own — so the
 * screen has to say how, in the provider's own nouns.
 *
 * ## ⚠ Why every one of these sentences is served rather than typed into `apps/web`
 *
 * Two reasons, and the second is the one that decides it.
 *
 * 1. And the
 *    instructions cannot avoid them, because they are quoting **buttons and labels a person is
 *    looking at on somebody else's screen**. A step that renamed *Install to Workspace* to obey our
 *    house style would be a step that does not match what the person is reading. The ban is about
 *    *our* vocabulary leaking into a person's screen, not about forbidding a provider's own label,
 *    so the sentences that must quote one live on the side of the wire where that distinction is
 *    made by the plugin that owns the provider.
 *
 * `catalog-blurbs.test.ts` scans a plugin's `name` and `blurb` against that same list and
 * deliberately does **not** scan this guide, for the reason above.
 */
export const sourceInstallStepSchema = z.object({
  /**
   * One step, one instruction. Not compressed: see the plugin that declares them. A label on the
   * provider's screen — a button, a menu item — is wrapped in `**…**`, and the screen draws it as one.
   */
  text: z.string(),
  /** The words in `text` that link to the guide's `app_url`, or `null`. */
  link: z.string().nullable(),
  /**
   * A boxed warning under the step, or `null`. Reserved for the failure a person cannot diagnose on
   * their own — the one that looks like our fault and is not — and it is a box rather than a
   * sentence for exactly that reason.
   */
  warning: z.object({ title: z.string(), body: z.string() }).nullable(),
  /**
   * A conditional aside under the step, or `null`, optionally ending in something copyable. Placed
   * at the step it is about and never as a banner at the top of the screen: a warning about a
   * setting most people do not have belongs where it would bite.
   */
  note: z.object({ text: z.string(), copyable: z.string().nullable() }).nullable(),
  /**
   * Text the step tells the person to paste into the provider's console, or `null` — Slack's full
   * app manifest, for one. Rendered verbatim and whitespace-preserving, because it is pasted, not read.
   */
  copyable: z.string().nullable(),
});

export type SourceInstallStepWire = z.infer<typeof sourceInstallStepSchema>;

/** See {@link sourceInstallStepSchema} for why all of this is served rather than typed. */
export const sourceInstallGuideSchema = z.object({
  heading: z.string(),
  /** What the whole thing costs, said before anybody starts, and why there is work to do at all. */
  lede: z.string(),
  /**
   * The prefilled-app link, drawn inside the step whose `link` names it. **Built by the plugin**,
   * never pasted as a literal: whatever permissions it or a step's `copyable` carries come from the
   * same list the connect-time pre-check enforces.
   *
   * `null` for a Source with no app to open: a database has none, so the
   * screen draws no button, and every step's `link` is `null` too.
   */
  app_url: z.url().nullable(),
  steps: z.array(sourceInstallStepSchema),
  /**
   * How to fix an install the connect-time pre-check found short of a permission, shown under the
   * `token_missing_scopes` refusal. Served, because the repair happens in the provider's console.
   * Marks the provider's labels with `**…**`, as a step's `text` does.
   */
  missing_grants_repair: z.string(),
  /** What the credential is called on the provider's page, and it is the field's label verbatim. */
  credential_label: z.string(),
  /** One line under that field: where to find the credential. */
  credential_hint: z.string(),
  /**
   * What this Source can and cannot do inside the account, **in the plugin's own words**.
   *
   * ⚠ It replaces the derived `read_only` sentence on the catalog card, and that is a repair rather
   * than an override. The connect form itself says nothing about it. `read_only` is `isReadOnlyGrant` over the AuthKind's *declared* scopes, and a
   * `pasted_token` Source declares none there — the grant lives in a manifest the person installs —
   * so the boolean answers `false` and the screen would say *this one can change things inside the
   * account*, which is the opposite of true for a read-only permission list.
   */
  read_only_note: z.string(),
});

export type SourceInstallGuideWire = z.infer<typeof sourceInstallGuideSchema>;

/**
 * One catalog entry.
 *
 * `config_schema` is **generated** from the plugin's Zod object and never hand-written  — the same schema that validates `POST /api/dashboard/connections` drives the form.
 * `scopes` is returned so the connect screen can say *what will be asked for* before the user leaves for
 * Google; it is public knowledge and no secret.
 *
 * `authorization_endpoint`, `token_endpoint` and `api_hosts` are deliberately **absent**: the SPA
 * never contacts a provider directly, and a wire field nobody reads is a wire field somebody will
 * one day trust.
 *
 * **An unconfigured Source is marked, not hidden**.
 * Hiding it makes a misconfigured deploy look like a smaller product, and the absence is invisible
 * in a screenshot and in a bug report.
 *
 * ## `display_name`, `blurb` and `read_only` — the words a connect screen renders
 *
 * The human name and the one-line blurb come **from the plugin**, through this route.
 * The rule they buy is checkable in a diff. *adding a Source must require zero edits to
 * `apps/web`*. `apps/web`
 * keeps **icons only**, keyed by `source_type` and degrading to a generic one.
 *
 * `read_only`, per catalog entry, is derived from the AuthKind's declared scopes by `isReadOnlyGrant` and **never typed
 * by hand**. A Source whose grant is not read-only gets the honest sentence
 * instead of the reassuring one, which is the entire reason the boolean is served rather than
 * assumed.
 */
export const catalogSourceSchema = z.object({
  source_type: z.string(),
  display_name: z.string(),
  /** One line, from the plugin. What this Source puts in a Vault, in the words a person would use. */
  blurb: z.string(),
  auth_kind: z.string(),
  /**
   * **How this Source is connected, or `null` for one that cannot be** — derived from the AuthKind. The SPA branches on this and never on `auth_kind`; see {@link connectViaSchema}.
   */
  connect_via: connectViaSchema.nullable(),
  /**
   * **Provider-specific setup steps**, or `null` when no guide is declared. Redirect Sources may
   * explain shared-app consent or own-app registration; pasted-token Sources explain obtaining
   * the key. See {@link sourceInstallGuideSchema}: the screen renders
   * the plugin's guide without learning a provider's vocabulary, so adding one stays zero edits
   * to `apps/web`. A guide alone does not require client fields or a redirect URI.
   */
  install: sourceInstallGuideSchema.nullable(),
  /**
   * **What disconnecting costs, in the plugin's words — `null` for every Source that can be read
   * again**. Non-null exactly for a
   * Source that keeps only what its provider pushed, whose archive a disconnect ends for good.
   *
   * The disconnect dialog keeps its generic first sentence and renders this in place of the two
   * clauses that are false for such a Source: *nothing changes inside the account* and *connecting
   * the same account again downloads everything from the start*. Served rather than typed, because
   * the sentence names the provider's nouns and `apps/web` may not; and a string rather than a
   * "re-readable" flag, because a flag only one Source sets is that Source's copy in the web client by
   * another name.
   */
  disconnect_note: z.string().nullable(),
  /**
   * **What *reconnect needed* costs while it lasts, in the plugin's words — or `null`**. The card draws it under its *reconnect
   * needed* line and the repair panel under its explainer, so a Source whose provider drops what it
   * cannot deliver can say so — *messages are being lost until you paste the new token* — without the
   * SPA typing a provider's noun.
   */
  repair_note: z.string().nullable(),
  /**
   * **What to send an administrator, or `null`**  — the plugin's words and a
   * ready-to-send absolute link, shown beside a redirect Source's connect button.
   */
  connect_note: z.object({ text: z.string(), copyable: z.string() }).nullable(),
  /**
   * **The pairing panel's words, or `null` for a Source with nothing to pair**. The bot's page draws the panel only when this is non-null — see
   * {@link sourcePairingWordsSchema}.
   */
  pairing: sourcePairingWordsSchema.nullable(),
  /**
   * **The group list's words, or `null` for a Source with no group list**. The bot's page draws the list only when this is non-null — see
   * {@link sourceAdmissionWordsSchema}.
   */
  admissions: sourceAdmissionWordsSchema.nullable(),
  scopes: z.array(z.string()),
  /** Whether every scope above only reads. The consent screen's claim rests on this and nothing else. */
  read_only: z.boolean(),
  operation_permissions: sourcePermissionCatalogSchema.optional(),
  config_schema: z.record(z.string(), z.unknown()),
  available: z.boolean(),
  unavailable_reason: sourceUnavailableReasonSchema.nullable(),
  /**
   * **Whether this Source can name no account, so the connect form must ask**.
   *
   * `true` for exactly two Sources — Fathom and tl;dv, whose account is a bare id or a fingerprint of
   * the credential, and neither provider has a call that names it. The connect form draws its one
   * name field exactly when this is `true`, prefilled `<Source name> N`, and sends it as `typed_name`.
   * Every other Source is named by its provider, or names nothing a person is shown — either way this
   * is `false` and the form asks for nothing. The server decides; the SPA learns no source type.
   *
   * ⚠ **Not `account_readable`, which this field replaces.** That name answered a different question
   * — may `provider_account_id` be shown when there is no `account_label`? — and the connect form was
   * reading it backwards: it gated the name field on the *readable* declaration, which put a name
   * field on Slack, Telegram, Linear and PostgreSQL and none on Fathom or tl;dv. `account_readable`
   * had no other reader on this wire, so it is gone rather than kept beside this one.
   */
  account_nameless: z.boolean(),
  /**
   * **Whether a dead credential for this Source can be replaced in place**.
   *
   * `true` for every Source shipped today: a key that expired is pasted again, a consent that lapsed
   * is given again, and the Connection keeps its archive. `false` for a Source whose provider has no
   * identity of its own, so the account stored against the Connection is a fingerprint of the
   * credential itself — tl;dv's. A repair could then only succeed with the very key that died, and a
   * fresh key is refused as another account, which is a trap for the person who just made one. So the
   * SPA draws no *Reconnect* on the card and no repair panel on the page, and the token reconnect
   * route refuses such a Source `not_repairable` before it asks the provider anything.
   *
   * The Source's `repair_note` is unaffected and still says what to do instead.
   */
  repairable: z.boolean(),
  /**
   * **Whether this Source ships without a live pass**. The catalog screen
   * groups these under *Experimental*, after the verified ones, and tags each; the connect screen
   * repeats the tag. It works — it has been proved only against fixtures built from the provider's docs.
   */
  experimental: z.boolean(),
  /**
   * **Whether the person connects this Source with their own OAuth app**. When `true`, the create and the reauthorize must carry {@link oauthClientSchema}.
   */
  needs_own_oauth_client: z.boolean(),
  /**
   * **Whether the person supplies this Source's instance address**  — a self-hosted Source such as Metabase. When `true`, the paste form draws an address
   * field and the token create must carry `instance_address`; settings never show it.
   */
  needs_instance_address: z.boolean(),
  /** Whether this Source exchanges the pasted secret with a separately supplied client id. */
  needs_client_id: z.boolean(),
  /**
   * **The redirect URI the person registers with that app** — our one shared callback, the same for
   * every Source (`state` tells flows apart). Non-null exactly when `needs_own_oauth_client` is and
   * this server has a public origin.
   */
  oauth_redirect_uri: z.string().nullable(),
});

export type CatalogSourceWire = z.infer<typeof catalogSourceSchema>;

export const catalogResponseSchema = z.object({
  sources: z.array(catalogSourceSchema),
});

export type CatalogResponseWire = z.infer<typeof catalogResponseSchema>;

/**
 * **The ceiling on a Connection's name**, and the one place it is written.
 *
 * Both create routes carry {@link createConnectionRequestSchema.shape.typed_name}. and the connect form puts it on the input as
 * `maxLength`, so the only refusal a person can reach is a blank one. Three readers of one number is
 * how two of them quietly drift apart, which is why this is a constant rather than a `200` typed in
 * each, exactly as {@link MAX_PASTED_TOKEN_LENGTH} is.
 */
export const MAX_CONNECTION_NAME_LENGTH = 200;

/**
 * **The name a person typed on a connect form, or absent**.
 *
 * One schema, shared by both create routes, because it is one field with one rule: it is what a
 * person typed and it is **the last candidate** for `connections.account_label` — the provider's own
 * name for the account wins over it wherever a provider has one (a Slack workspace's name, a Notion
 * workspace's), and only two Sources have no such name and therefore ask (Fathom, tl;dv).
 *
 * ⚠ **It was `display_name` and required on the redirect create**, which is how the SPA came to send
 * *the catalog's own name for the Source type* — the string `Gmail` — as a Connection's name. The
 * type is the registry's and is now on every card from there, so nothing sends it and nothing stores
 * it: absent is the ordinary case, and the field travels only where the form asked for a name.
 *
 * Trimmed like {@link pastedTokenSchema}, for the same reason and with a stricter consequence: a name
 * of spaces would be a card's second line with nothing in it.
 */
const typedNameSchema = z.string().trim().min(1).max(MAX_CONNECTION_NAME_LENGTH).optional();

/** The longest instance address accepted — a URL, far past any real origin. */
export const MAX_INSTANCE_ADDRESS_LENGTH = 2048;

/** The longest client ID or secret accepted — far past any provider's, short of a pasted document. */
export const MAX_OAUTH_CLIENT_FIELD_LENGTH = 1024;

/**
 * **A person's own OAuth client**: both halves, both non-empty — one
 * without the other is a `400`. **Write-only**: sealed at connect, never returned by any route. It is
 * required for a Source whose catalog entry says `needs_own_oauth_client`, and refused for any other.
 */
export const oauthClientSchema = z.object({
  client_id: z.string().trim().min(1).max(MAX_OAUTH_CLIENT_FIELD_LENGTH),
  client_secret: z.string().trim().min(1).max(MAX_OAUTH_CLIENT_FIELD_LENGTH),
});

export type OauthClientWire = z.infer<typeof oauthClientSchema>;

/**
 * Body of `POST /api/dashboard/connections`. `config` is the plugin's own bag and is validated
 * against that plugin's `configSchema` — send `{}` for a Source whose configuration is entirely defaulted.
 */
export const createConnectionRequestSchema = z.object({
  source_type: z.string().min(1),
  typed_name: typedNameSchema,
  config: z.record(z.string(), z.unknown()),
  oauth_client: oauthClientSchema.optional(),
  instance_address: z.string().min(1).max(MAX_INSTANCE_ADDRESS_LENGTH).optional(),
});

export type CreateConnectionRequestWire = z.infer<typeof createConnectionRequestSchema>;

/**
 * `POST /api/dashboard/connections` answers a URL **and does not redirect** — see the header. The
 * Connection row already exists, in `connecting`, so the SPA can navigate to its own `/connections/{id}` screen and
 * the callback has somewhere to land.
 */
export const createConnectionResponseSchema = z.object({
  connection_id: z.string(),
  authorize_url: z.string(),
});

export type CreateConnectionResponseWire = z.infer<typeof createConnectionResponseSchema>;

/**
 * Body of `POST /api/dashboard/connections/:id/reauthorize` — empty, or the person's own client pasted
 * again: a reconnect never carries the old one over.
 */
export const reauthorizeRequestSchema = z.object({
  oauth_client: oauthClientSchema.optional(),
});

export type ReauthorizeRequestWire = z.infer<typeof reauthorizeRequestSchema>;

export const reauthorizeResponseSchema = z.object({
  authorize_url: z.string(),
});

export type ReauthorizeResponseWire = z.infer<typeof reauthorizeResponseSchema>;

/**
 * **The bound on a pasted credential, at the edge**.
 *
 * 4 096 characters, which is an order of magnitude above the longest credential in the catalogue and
 * far below anything a body limit would notice. It bounds a *shape*, not a syntax: a provider's own
 * prefix grammar is deliberately not checked here, because §4 refuses the **fact** one call later —
 * the probe asks the provider who this credential is — and refusing a fact is stronger than refusing
 * a string, at the cost of one wasted request on a wrong paste.
 */
export const MAX_PASTED_TOKEN_LENGTH = 4096;

/**
 * ⚠ **The field is named `token`, and the name is not negotiable**.
 *
 * `apps/api/src/platform/http/log-redaction.ts` redacts by fixed parameter name, `\b`-anchored, and
 * `token` is on that list — so `token=…` and `"token":"…"` are masked wherever they appear: in a
 * serialised request body inside a stack trace, in the framework's own logging, in a transport
 * failure. `user_token`, `bot_token`, `api_key`, `secret` and `pat` are **not** covered.
 *
 * **This name therefore buys the whole redaction net for zero edits to the redaction list**, which is
 * the entire argument for it and the only one needed. Renaming this field later is a security change
 * wearing a cosmetic diff.
 *
 * ## Two absolutes, both enforceable by reading the routes
 *
 * - **It travels in a body and nowhere else** — never a query parameter, never a path segment.
 *   Neither route lives under the OAuth prefix, so whole-URL redaction does not cover these URLs and
 *   does not need to, because these URLs carry nothing.
 * - **It is never read back.** No route returns it, and `GET /api/dashboard/connections/:id/config`
 *   — which serves `connections.config` verbatim — is safe by construction, because `SourceRegistry`
 *   refuses at boot a `configSchema` that could hold a secret.
 */
export const pastedTokenSchema = z
  .string()
  // Outer whitespace is trimmed rather than refused: a trailing newline is the most common paste
  // artefact there is, and refusing it would be a lesson in our validation rather than an answer.
  .trim()
  .min(1)
  .max(MAX_PASTED_TOKEN_LENGTH)
  // Inner whitespace and control characters are refused: no credential in the catalogue contains
  // either, and a value carrying one is a paste that took the surrounding prose with it. A
  // `.regex()` rather than a `.refine()`, so the rule survives into the generated OpenAPI as a
  // `pattern` instead of vanishing into a predicate no document can describe.
  .regex(/^[^\s\u0000-\u001f\u007f]+$/, "A token contains no spaces, line breaks or control characters");

/**
 * Body of `POST /api/dashboard/connections/token` — the create half of the second creation path. `config` is the plugin's own bag, exactly as the OAuth create's is, and it **cannot**
 * carry the secret: the secret is the sibling field, and a `configSchema` that could hold one stops
 * the boot.
 */
export const connectWithTokenRequestSchema = z.object({
  source_type: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  token: pastedTokenSchema,
  client_id: z.string().trim().min(1).max(MAX_OAUTH_CLIENT_FIELD_LENGTH).optional(),
  /**
   * **What to call this Connection's account, when the provider cannot** — see {@link typedNameSchema}.
   *
   * Absent for most Sources connected this way: the probe answers the account's own name (a Slack
   * workspace's) and that is what the card says. tl;dv's account is a fingerprint of the key and
   * names nothing, so its connect form asks and sends it here.
   *
   * The **repair** route takes no name: it keeps the Connection's row, and for a Source whose Vault
   * paths carry the name that name is frozen at connect.
   */
  typed_name: typedNameSchema,
  /**
   * **The instance address, for a Source whose person supplies it**. Required when the catalog entry says `needs_instance_address`, refused otherwise
   * (`400 validation_failed`), like {@link oauthClientSchema}. Sealed with the token, never read back;
   * the **repair** takes no address and re-seals the stored one.
   */
  instance_address: z.string().trim().min(1).max(MAX_INSTANCE_ADDRESS_LENGTH).optional(),
  /**
   * **The webhook takeover's release**. Absent and
   * `false` are one thing: a push Source whose provider delivers to another service right now is
   * refused `409 webhook_in_use_requires_confirmation` before anything is written, and re-sending the
   * same body with this flag is what lets it through. Every other refusal still stands.
   *
   * ⚠ **It confirms this request and is never stored**, like `confirm_narrowing`: the fact it confirms
   * — that service, holding this account's delivery now — is true of this request only.
   */
  confirm_webhook_takeover: z.boolean().optional(),
});

export type ConnectWithTokenRequestWire = z.infer<typeof connectWithTokenRequestSchema>;

/** Body of `POST /api/dashboard/connections/:id/token` — the repair. The Connection already exists. */
export const reconnectWithTokenRequestSchema = z.object({
  token: pastedTokenSchema,
  /**
   * **The same release as the create's, on the repair**.
   * A push Source's replacement asks the same question about another service's delivery before it
   * writes anything, and re-sending the same body with this flag answers it. Absent and `false` are one
   * thing; it confirms this request and is never stored.
   */
  confirm_webhook_takeover: z.boolean().optional(),
});

export type ReconnectWithTokenRequestWire = z.infer<typeof reconnectWithTokenRequestSchema>;

/**
 * **`connection_id` and nothing else**, for both token routes.
 *
 * No account name, no last-four, no rendered card — so the body is *provably* free of anything
 * derived from the secret, rather than merely believed to be. The Connection is read back through
 * the detail route that already exists.
 */
export const connectWithTokenResponseSchema = z.object({
  connection_id: z.string(),
});

export type ConnectWithTokenResponseWire = z.infer<typeof connectWithTokenResponseSchema>;

/* ── A database login: the third connect path  ──────────────────────── */

/**
 * **The oldest PostgreSQL the Source connects to** — the major version. The probe refuses an older server `server_too_old`, and the web's sentence reads the number
 * from here, so the promise has one author.
 */
export const POSTGRES_MINIMUM_MAJOR_VERSION = 12;

/** The default port of each hop, filled in when the field is left out. */
export const POSTGRES_DEFAULT_PORT = 5432;
export const SSH_DEFAULT_PORT = 22;

/**
 * **A host as typed**: a host name (a trailing dot allowed) or an IP literal, IPv6 without
 * brackets. No scheme, `/`, `@`, whitespace or port — so a leading `/` (a Unix socket, premise 6) and
 * a pasted connection string are refused by shape. A value with a colon must also be an IPv6 literal,
 * which the server checks (`net.isIP`); this pattern only admits the characters one can hold.
 */
export const databaseHostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.?|[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*)$/,
    "A host name or an IP address, with no scheme, port, path or spaces",
  );

export const databasePortSchema = z.number().int().min(1).max(65_535);

/** UTF-8 bytes, which is how PostgreSQL bounds an identifier (`NAMEDATALEN - 1`). */
const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

/** A database or role name: 1–63 bytes, verbatim — names are case-sensitive and never trimmed. */
export const postgresNameSchema = z
  .string()
  .min(1)
  .refine((value) => utf8Bytes(value) <= 63, "At most 63 bytes")
  .regex(/^[^\u0000]+$/, "No NUL character");

/**
 * The database password: 1–1 024 characters, **never trimmed** — a space, a quote or a backslash is
 * part of it — and anything but NUL. The field is named `password`, which `log-redaction.ts` masks by
 * name in both of its forms and by key in a structured log object.
 */
export const MAX_DATABASE_PASSWORD_LENGTH = 1024;
export const databasePasswordSchema = z
  .string()
  .min(1)
  .max(MAX_DATABASE_PASSWORD_LENGTH)
  .regex(/^[^\u0000]+$/, "No NUL character");

/**
 * The four TLS modes  — never an `sslmode` string. `verify-full` is the default. Which
 * pairs of mode and `ca` are allowed, and where `off` is, the server decides before any socket.
 */
export const databaseTlsModeSchema = z.enum(["verify-full", "verify-ca", "encrypt", "off"]);

export type DatabaseTlsModeWire = z.infer<typeof databaseTlsModeSchema>;

/** A pasted CA: PEM certificates, at most 256 KiB (AWS's whole bundle pastes as is, §5.3). */
export const MAX_DATABASE_CA_BYTES = 256 * 1024;

/**
 * **Why a pasted CA is not a CA**  — the server's validator (`apps/api`'s `sql-tls.ts`) and
 * the web's field check (`apps/web`'s `pasted-ca.ts`) name the same four, so each says the same thing
 * about the same paste. Not on the wire: the route answers any of them `400 validation_failed`.
 */
export type DatabaseCaRefusal = "too_large" | "no_certificate" | "private_key" | "not_a_certificate";

export const databaseTlsSchema = z.object({
  mode: databaseTlsModeSchema.default("verify-full"),
  ca: z
    .string()
    .min(1)
    .refine((value) => utf8Bytes(value) <= MAX_DATABASE_CA_BYTES, "At most 256 KiB")
    .optional(),
});

/** A bastion host key the person confirmed: `SHA256:` and 43 base64 characters (§6.5). */
export const sshHostKeyFingerprintSchema = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);

/** The bastion's user: 1–64 characters, no whitespace. */
export const sshUserSchema = z.string().min(1).max(64).regex(/^\S+$/, "No spaces");

export const databaseSshSchema = z.object({
  host: databaseHostSchema,
  port: databasePortSchema.default(SSH_DEFAULT_PORT),
  user: sshUserSchema,
  host_key: sshHostKeyFingerprintSchema.optional(),
});

/**
 * **The database login, field by field**. Every field lands in the sealed Credential
 * document; `config` keeps only what is read. The route — host, port, database, and the bastion — is
 * the Connection's identity, so another route is another Connection.
 */
export const databaseLoginSchema = z.object({
  host: databaseHostSchema,
  port: databasePortSchema.default(POSTGRES_DEFAULT_PORT),
  name: postgresNameSchema,
  user: postgresNameSchema,
  password: databasePasswordSchema,
  tls: databaseTlsSchema.default({ mode: "verify-full" }),
  ssh: databaseSshSchema.nullable().default(null),
});

export type DatabaseLoginWire = z.input<typeof databaseLoginSchema>;

/**
 * Body of `POST /api/dashboard/connections/database`  — the create half of the third
 * connect path. It answers `201 {connection_id}` and nothing else, like the token create: the
 * Connection is named after the route (`<database> @ <host>`) and read back through the detail route.
 *
 * ⚠ **A JSON body of up to 512 KiB** on this path and its edit sibling, where every other route keeps
 * the global 100 kB — a pasted CA bundle is 165 KB (§5.3, §17 C1). The probe behind it is limited per
 * Account: `429 rate_limited` with `retry_after_seconds`.
 */
export const connectDatabaseRequestSchema = z.object({
  source_type: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  database: databaseLoginSchema,
});

export type ConnectDatabaseRequestWire = z.input<typeof connectDatabaseRequestSchema>;

/** `201 {connection_id}`, and nothing derived from the login. */
export const connectDatabaseResponseSchema = connectWithTokenResponseSchema;

export type ConnectDatabaseResponseWire = z.infer<typeof connectDatabaseResponseSchema>;

/**
 * **Body of `POST /api/dashboard/connections/:id/database` — the edit and the repair, one route**. The Connection already exists; its route — host, port,
 * database, user, bastion — is its identity and is not here: another route is a new source.
 *
 * **Absent means keep, and nothing about the stored login is served back.** `password` replaces the
 * stored one; `tls` replaces the whole `{ mode, ca? }` — a stored CA does not survive a new mode that
 * leaves it out; `ssh_user` and `ssh_host_key` are for a Connection reached through a bastion and are
 * `400` on a direct one. **An empty body is valid**: it checks the stored login again, which is how a
 * person on *reconnect needed* learns what is wrong — the refusal names it, as at connect.
 *
 * The server overlays the body on the stored login, judges the whole of it (§5.1's pairs), probes it,
 * and swaps it in place — the same files, the same read position. `active` and `needs_reconnect` are
 * accepted; `connecting` and `disconnected` answer `409 invalid_transition` (a disconnected database
 * holds no login to edit, and is connected anew). Strict: a field it does not name is a `400`, so a
 * host sent here is refused rather than silently ignored. Up to 512 KiB, like the create; the probe
 * counts against the same per-Account window (`429 rate_limited`).
 */
export const editDatabaseRequestSchema = z.strictObject({
  password: databasePasswordSchema.optional(),
  tls: databaseTlsSchema.optional(),
  ssh_user: sshUserSchema.optional(),
  ssh_host_key: sshHostKeyFingerprintSchema.optional(),
});

export type EditDatabaseRequestWire = z.input<typeof editDatabaseRequestSchema>;

/** `200 {connection_id}`, and nothing derived from the login. */
export const editDatabaseResponseSchema = connectWithTokenResponseSchema;

export type EditDatabaseResponseWire = z.infer<typeof editDatabaseResponseSchema>;

/**
 * **The `details` of a `409 ssh_host_key_unconfirmed`** — the bastion's host-key box. The key the bastion showed: its `SHA256:` fingerprint and its SSH type as the bastion
 * names it (`ssh-ed25519`, `ecdsa-sha2-nistp256`, `ssh-rsa`), from which the box names the file to check
 * it against. `changed` is `true` when a pinned set did not hold it — the bastion was re-keyed, or
 * something else answers at its address — and `false` at first contact. Confirming it re-sends the
 * request with the fingerprint (`database.ssh.host_key` on the create, `ssh_host_key` on the edit).
 *
 * Loose, so a later field is not a parse failure.
 */
export const sshHostKeyUnconfirmedDetailsSchema = z.looseObject({
  fingerprint: sshHostKeyFingerprintSchema,
  key_type: z.string().min(1),
  changed: z.boolean(),
});

export type SshHostKeyUnconfirmedDetails = z.infer<typeof sshHostKeyUnconfirmedDetailsSchema>;

/**
 * **`permitopen`'s target, as OpenSSH reads it** [§6.4, §17 C20]: `host:port`, an IPv6 literal in
 * brackets. The host is the one typed, verbatim — `permitopen` is an exact string match on what the
 * tunnel sends to `forwardOut`, and both come from the same field.
 */
export function permitOpenTarget(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * **The `authorized_keys` line suggested for the Vault's key** [§6.4] — forwarding to the database only,
 * with options every OpenSSH from 7.2 knows (one unknown option voids the whole line). `restrict` shuts
 * everything, `port-forwarding` opens `-L` back, `permitopen` narrows it to the database, and
 * `command="/bin/false"` closes the commands and SFTP `restrict` leaves open; the tunnel never opens a
 * session channel. A second database behind the same bastion is one more `permitopen`.
 */
export function bastionAuthorizedKeysLine(
  publicKey: string,
  databases: readonly { readonly host: string; readonly port: number }[],
): string {
  const permitOpen = databases.map((database) => `permitopen="${permitOpenTarget(database.host, database.port)}"`);
  return `${["restrict", "port-forwarding", ...permitOpen, 'command="/bin/false"'].join(",")} ${publicKey.trim()}`;
}

/**
 * `POST /api/dashboard/connections/:id/disconnect`.
 *
 * `deleted_files` and `manifest_version` are the purge's own numbers — the version is bumped even
 * when nothing was deleted, because that bump is what makes the resulting empty Manifest
 * *legitimately* empty.
 *
 * ⚠ **`provider_grant_remains` is a product promise, and the SPA must say it out loud.** It is
 * `true` for every Google Source, because Google's revocation is **project-wide** — *"Revocation
 * removes all OAuth 2.0 scopes previously granted to a project, invalidating any issued access or
 * refresh tokens for all clients registered under that project"* — so revoking on disconnect of one
 * would destroy the user's other four Google Credentials. We therefore call nothing, and the grant stays live at
 * Google: unusable by us, since we hold nothing, but present in the user's list.
 *
 * The confirmation must therefore say: *"Moat8 has deleted its copy of your files and its access
 * token. To remove Moat8's access at Google, visit `provider_permissions_url` — note that this
 * removes access for every Google source at once."* Hiding that would be the dishonest half of an
 * honest decision.
 */
export const disconnectResponseSchema = z.object({
  connection: connectionSchema,
  deleted_files: z.number(),
  manifest_version: z.string(),
  provider_grant_remains: z.boolean(),
  provider_permissions_url: z.string().nullable(),
});

export type DisconnectResponseWire = z.infer<typeof disconnectResponseSchema>;

/**
 * The user half of our key's comment, `moat8-data-vault@<this site's host>`  — the
 * server writes it into the key, and the disconnect dialog tells a person to look for it.
 */
export const VAULT_SSH_KEY_COMMENT_USER = "moat8-data-vault";

/**
 * **One of a Vault's SSH keys, as the key panel shows it**.
 *
 * The public half only: the `authorized_keys` body with our comment (`moat8-data-vault@<host>`), and
 * the `SHA256:` fingerprint the customer's sshd logs. No route serves the private half.
 */
export const sshKeySchema = z.object({
  public_key: z.string().min(1),
  fingerprint: sshHostKeyFingerprintSchema,
  created_at: isoTimestamp,
});

export type SshKeyWire = z.infer<typeof sshKeySchema>;

/**
 * `GET /api/dashboard/vault/ssh-key` — **the Vault's keys: `current`, and `previous` during a
 * rotation**. Both `null` until a connect form first turns SSH on.
 *
 * - `POST /api/dashboard/vault/ssh-key` (ensure) answers {@link ensuredVaultSshKeysResponseSchema}: it
 *   makes the key if there is none and returns the one there is either way.
 * - `POST …/regenerate` answers the same: a new pair becomes `current` and the old one `previous`.
 *   Refused `409 previous_key_exists` while `previous` exists (two slots, no queue); with no key at all
 *   it acts as ensure.
 * - `DELETE …/previous` (retire) answers `204`: the old key is gone, and a bastion that still has only
 *   its line stops letting us in.
 *
 * None is step-up gated.
 */
export const vaultSshKeysResponseSchema = z.object({
  current: sshKeySchema.nullable(),
  previous: sshKeySchema.nullable(),
});

export type VaultSshKeysResponseWire = z.infer<typeof vaultSshKeysResponseSchema>;

/** Ensure's and regenerate's answer: after either there is always a `current` key. */
export const ensuredVaultSshKeysResponseSchema = z.object({
  current: sshKeySchema,
  previous: sshKeySchema.nullable(),
});

export type EnsuredVaultSshKeysResponseWire = z.infer<typeof ensuredVaultSshKeysResponseSchema>;

/**
 * `DELETE /api/dashboard/vault/ssh-key/previous` answers `204` with no body. `z.undefined()`, as
 * logout's, so a server that starts answering a body here fails at the edge.
 */
export const retireVaultSshKeyResponseSchema = z.undefined();

/**
 * Body of `PUT /api/dashboard/connections/:id/config`.
 *
 * `PUT` and not `PATCH`: a partial merge into a `jsonb` bag whose shape the server does not know is
 * ambiguity nobody can resolve later, so the client sends the **whole** config and the plugin's
 * schema is what accepts or refuses it.
 *
 * **The write deletes nothing.** It sets `force_full_next_read`; the next read enumerates the
 * narrowed selection and reconciliation removes what did not come back — so removing a user's files
 * never gains a second code path. The response's `sync_mode_reason` is `selection_changed`
 * afterwards, which is the SPA's cue for *"these will be removed on your next sync"*.
 */
export const updateConnectionConfigRequestSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  /**
   * **The horizon narrowing gate's release**. Absent and
   * `false` are one thing: a write that narrows a Source's history horizon is refused
   * `409 horizon_narrowing_requires_confirmation` **before the write**, and re-sending the same
   * document with this flag is what lets it through.
   *
   * ⚠ **It is not a preference and it is not remembered.** It clears one write, because the fact it
   * is a confirmation *of* — this document, narrowing this Connection's horizon by this much — is
   * true only of that write.
   */
  confirm_narrowing: z.boolean().optional(),
});

export type UpdateConnectionConfigRequestWire = z.infer<typeof updateConnectionConfigRequestSchema>;

export const updateConnectionConfigResponseSchema = z.object({
  connection: connectionSchema,
});

export type UpdateConnectionConfigResponseWire = z.infer<typeof updateConnectionConfigResponseSchema>;

/**
 * **One per-node choice, enum only**. `value` is the route's overlay
 * of what `config.node_settings` holds for this node and key, or the Source's default.
 *
 * ⚠ **A `value` that is not among `options` is gone** (§17 C38) — a sort column dropped since it was
 * picked. It is served as it is stored, with no extra field, and the SPA says so beside the select.
 */
export const nodeSettingSchema = z.object({
  key: z.string(),
  label: z.string(),
  options: z.array(z.object({ value: z.string(), label: z.string() })),
  value: z.string(),
});

export type NodeSettingWire = z.infer<typeof nodeSettingSchema>;

/**
 * One node of a Source's own tree.
 *
 * `id` is the **provider's own object id, unwrapped**. The prototype base64url-JSON-encoded a
 * `moat8_gdrive:` envelope; that is dropped, because a Drive id is already opaque and wrapping it
 * invents a structure the client can decode and will eventually depend on.
 *
 * `selected` is *this exact id is in the set*; `selected_via_ancestor` is *an ancestor is, so this
 * is included and cannot be individually unpicked*. Two booleans because the UI genuinely needs to
 * render them differently — collapsing them would make an inherited node look unpickable for no
 * stated reason. Both are the **route's** overlay: the plugin answers only *what is under this
 * node*, because it cannot see the selection.
 */
export const browseNodeSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["root", "folder", "file"]),
  has_children: z.boolean(),
  selected: z.boolean(),
  selected_via_ancestor: z.boolean(),
  /** Always served: `[]` on every node of a Source that serves none, which is every Source but PostgreSQL. */
  settings: z.array(nodeSettingSchema),
});

export type BrowseNodeWire = z.infer<typeof browseNodeSchema>;

/**
 * **The reserved config key a node's settings are kept under**, read
 * generically like `selection`. Only a Source whose tree serves settings declares it.
 *
 * ⚠ **A list, never a map keyed by node id** (§17 C13): the wire edge renames every object key
 * between `snake_case` and `camelCase`, recursively, so a map keyed by `public.order_items` would
 * be stored as `public.orderItems` and never match again. Values pass untouched. When two entries
 * share a `(node, key)` the last wins; a save writes the list without duplicates.
 */
export const NODE_SETTINGS_CONFIG_KEY = "node_settings";

/** One entry of `config.node_settings`: `value` chosen for setting `key` on browse node `node`. */
export const nodeSettingEntrySchema = z.object({
  node: z.string(),
  key: z.string(),
  value: z.string(),
});

export type NodeSettingEntryWire = z.infer<typeof nodeSettingEntrySchema>;

/**
 * `GET /api/dashboard/connections/:id/browse?node=<id>&page_token=<t>` — lazy, one node's children
 * per call. Omitting `node` asks for the roots (for Drive: a synthetic *My Drive* plus one per shared drive).
 * `next_page_token` is the provider's, passed back verbatim.
 *
 * ## `unresolvable` — a selected id the provider no longer answers for
 *
 * > *"A selected id that no longer resolves is **kept and reported, never silently dropped**. …the
 * > browse response and `GET /api/dashboard/connections/:id/config` both carry it as
 * > `unresolvable`, and the UI can say
 * > 'I selected folder is no longer available'."*
 *
 * Dropping it would mean a folder restored from Drive's trash never comes back. So the id stays in
 * `config.selection` and the browse response names it here — `[]` on every ordinary page, and one
 * entry on the page for a node the provider refused as gone or forbidden. Drive cannot tell deletion
 * from un-sharing apart, so neither does this: both are *no longer available*.
 *
 * ⚠ **A request for an unresolvable node answers `200` with an empty page and this list, not a
 * `404`.** The node is still in the user's selection and the screen still has to render it; a `404`
 * would say *there is no such connection or route*, which is a different and untrue thing.
 */
export const browseResponseSchema = z.object({
  nodes: z.array(browseNodeSchema),
  next_page_token: z.string().nullable(),
  unresolvable: z.array(z.string()),
});

export type BrowseResponseWire = z.infer<typeof browseResponseSchema>;
