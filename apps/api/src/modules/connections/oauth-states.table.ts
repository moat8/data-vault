import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { bytea, idColumn, timestampColumns, vaultIdColumn } from "../../platform/db/columns.js";
import { vaults } from "../identity/vaults.table.js";
import { connections } from "./connections.table.js";
import type { OperationRequirements } from "../ingestion/source-operation.js";

/**
 * The **`state` record** of the one OAuth flow every Source shares.
 *
 * It exists because `/api/oauth/callback` is **`@Public()` — the third unauthenticated write**. A session cookie buys nothing on a
 * top-level redirect: `SameSite=Lax` attaches it by design, which is precisely why
 * `no-state-changing-get.test.ts` makes a cookie-authenticated writing GET inexpressible in the
 * first place. So **ownership comes from this row and from nowhere else** — which Vault, which
 * Connection, which scopes — and never from the query string, which is attacker-supplied in the one
 * flow that carries an authorization code.
 *
 * ## Single use is a conditional write, never check-then-write
 *
 * ```sql
 * update oauth_states set used_at = now()
 *  where state_sha256 = $1 and used_at is null and expires_at > now()
 *  returning *
 * ```
 *
 * Zero rows is the refusal. The same shape `POST /api/device/redeem` uses for a Setup code, for the same
 * reason: two callbacks racing must not both win, and a `select` followed by an `update` lets them.
 * The schema's whole job here is to make that one statement expressible — hence a **unique**
 * `state_sha256` (the lookup key, and two rows sharing a hash would be two flows one `state` could
 * burn), and `used_at` as a *timestamp* rather than a boolean, because *when* is free and is the
 * evidence that a state was used once.
 *
 * **Replayed, expired and unknown all produce the same refusal**, in the same words, with the same
 * redirect reason (`link_expired`). This is a public route; one that distinguished them would answer
 * whether a given `state` exists.
 *
 * ## What is hashed, what is sealed, and why they are different
 *
 * - `state_sha256` is a **hash**, exactly as `sessions.token_sha256` and `setup_codes.code_sha256`
 *   are: we only ever need to recognise the value coming back, so the database never holds something
 *   replayable as a credential.
 * - `code_verifier_encrypted` is **sealed**, because the PKCE verifier is a secret we must give
 *   *back* to Google at the token exchange — a hash cannot be spent. And this goes through the same `CredentialCipher`.
 *
 * ## Lifetime, and what an expired flow owes the Connection it abandoned
 *
 * **10 minutes** — `SIGN_IN_COOKIE_TTL_MS`, the constant sign-in already uses. One number for *how
 * long an OAuth round trip may take*; if it proves short it moves for both flows rather than
 * drifting apart. A longer window for a consent screen was rejected until an expiry is observed.
 *
 * Expired rows are swept by a fourth `HousekeepingCron` job, which also repairs the Connection the
 * flow abandoned — and the rule is *a flow moves a Connection's state only when the move is
 * reversible without inventing a transition*: a first connect is **hard-deleted** (it never held a
 * credential, so it never wrote a Manifest row and `purgeConnection`'s version bump would be pure
 * churn on every Device for an abandoned click), a flow from `disconnected` goes back to
 * `disconnected`, and a re-authorization of a `needs_reconnect` or `active` Connection leaves it
 * exactly where it was. That is what narrows `beginReconnect` to `disconnected` and lets `connecting`
 * mean one thing: *a Connection that has never held a credential*.
 *
 * ## The indexes, and the ones deliberately absent
 *
 * - `oauth_states_state_sha256_key` — the burn's lookup, and unique as policy.
 * - `oauth_states_expires_at_idx` — the sweep's, and **not** vault-prefixed, on the same grounds as
 *   `buffer_objects_expires_at_idx`: cron has no principal and therefore no `VaultScope`, and its
 *   query is `expires_at <= now()` across every Vault.
 * - **No index on `connection_id` or `vault_id`.** Neither is a lookup key — the callback finds its
 *   row by hash and the sweep by expiry — so the only scan either would serve is the `on delete
 *   cascade` from a hard-deleted Connection, over a table a 10-minute TTL and that sweep keep to a
 *   handful of live rows. That costs less than two indexes maintained on every insert.
 */

/**
 * Which flow a `state` belongs to, and therefore whether the callback calls `completeConnect` or
 * `reconnect`. `text` at the database and a closed union in TypeScript, like every
 * other vocabulary here.
 *
 * ⚠ **There is no Zod half, and this comment used to promise one** — *"the Zod half belongs to the
 * module that reads it"*. No module parses this value, and none should have to: unlike a
 * `ConnectionState`, a `purpose` never crosses an untrusted boundary. `OauthFlowService` writes it
 * when it mints the row and reads it back off the row it just burned; nothing on the wire carries
 * it, so there is nothing to validate.
 *
 * That leaves the array itself doing one job — deriving `OAuthStatePurpose` below. The *type* is
 * used across this module; the **runtime value is exported and read by nothing**. Kept as a `const`
 * rather than collapsed into a bare union type so that a future `z.enum(OAUTH_STATE_PURPOSES)` is
 * one line if this value ever does arrive from outside; delete it if it does not.
 */
export const OAUTH_STATE_PURPOSES = ["connect", "reauthorize"] as const;

export type OAuthStatePurpose = (typeof OAUTH_STATE_PURPOSES)[number];
export interface OAuthAttachmentSnapshot {
  readonly credentialId: string;
  readonly connectedAt: string;
  readonly providerAccountId: string;
  readonly credentialOwnerId: string | null;
  readonly oauthClientId: string | null;
}

export const oauthStates = pgTable(
  "oauth_states",
  {
    id: idColumn(),
    vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
    /**
     * The Connection this flow belongs to — **the only source of that fact**, never the query
     * string. `on delete cascade`: a flow whose Connection is gone has nothing left to complete, and
     * unlike `manifest_files` there is no version to bump and no file on anybody's disk.
     */
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    /** SHA-256 (hex) of the random `state`. The plaintext is never stored. */
    stateSha256: text("state_sha256").notNull(),
    /** The PKCE verifier, sealed by `CredentialCipher`. Opaque here — see above. */
    codeVerifierEncrypted: bytea("code_verifier_encrypted").notNull(),
    /**
     * **The person's own OAuth client, sealed** — `{clientId, clientSecret}` as JSON, under purpose
     * `oauth-client`. Carried from connect start to callback, where it is
     * folded into the new Credential's document. Null for every Source whose client is ours.
     */
    clientEncrypted: bytea("client_encrypted"),
    /**
     * What we **asked** for, captured when the flow started. Item 8 compares the token response's
     * granted `scope` against this, and it is not re-read from the plugin at callback time: a deploy
     * between start and callback would change the answer, and the check would then be against a
     * question nobody asked.
     */
    requestedScopes: jsonb("requested_scopes").$type<string[]>().notNull(),
    attachmentSnapshot: jsonb("attachment_snapshot").$type<OAuthAttachmentSnapshot>(),
    operationUpgrade: jsonb("operation_upgrade").$type<{choices: {family: string; profile: string}[]; requirements: OperationRequirements[]}>(),
    purpose: text("purpose").$type<OAuthStatePurpose>().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** When the flow was burned. Null is the only state in which a callback may spend this row. */
    usedAt: timestamp("used_at", { withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("oauth_states_state_sha256_key").on(table.stateSha256),
    index("oauth_states_expires_at_idx").on(table.expiresAt),
  ],
);

export type OAuthStateRow = typeof oauthStates.$inferSelect;
