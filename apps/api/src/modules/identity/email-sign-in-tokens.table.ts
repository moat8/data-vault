import { index, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns } from "../../platform/db/columns.js";

/**
 * **The spent half of a magic link**.
 *
 * The token itself is *stateless* — a sealed payload carrying `{purpose, email, jti, exp}` and
 * nothing this database has ever seen [`email-sign-in-token.ts`]. `POST /api/auth/email/request`
 * therefore writes no row at all, which is what lets it answer `200` to every address without
 * becoming an oracle for who has an Account, and what keeps a mail bomb from filling a table.
 *
 * What a stateless token cannot do on its own is be *single use*, and this table is exactly that one
 * missing property: `confirm` inserts the token's `jti` and the unique index below is the check. A
 * second click on the same link is a `23505` and a `409 link_used` — never a `select` followed by an
 * `insert`, which two clicks arriving together would both pass.
 *
 * ## Why a `jti` and not the token's hash
 *
 * Both would work; the `jti` is smaller, is minted by us, and — unlike the sealed value — reveals
 * nothing about the address it was minted for even to somebody holding the table. Nothing here is a
 * credential: a row is the statement *"this one was spent"*, and a stranger who could write one
 * could at most refuse somebody else's link, which they can already do by clicking it.
 *
 * ## `expires_at`, and the sweep that owns it
 *
 * A spent row is worth keeping exactly as long as the token could still be replayed — fifteen
 * minutes — and is dead weight after that. The column and its index are the sweep's, in the shape
 * `oauth_states` already established (`expires_at <= now()`, across every Vault, so the index is
 * deliberately not prefixed by anything). The sweep is cron's fifth chore,
 * `expired-email-sign-in-tokens`  — hourly,
 * because nothing is waiting on the delete.
 *
 * No `vault_id` and no `account_id`: at the moment a link is spent there is not yet an Account
 * resolved, and a Vault is two steps away. That is the same reason `sessions` has no tenant either.
 */
export const emailSignInTokens = pgTable(
  "email_sign_in_tokens",
  {
    id: idColumn(),
    /** The token's own random id, from the sealed payload. Unique — that *is* the single-use check. */
    jti: text("jti").notNull(),
    /** The `exp` the token was sealed with. What a sweep deletes by; never re-checked from here. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("email_sign_in_tokens_jti_key").on(table.jti),
    index("email_sign_in_tokens_expires_at_idx").on(table.expiresAt),
  ],
);

export type EmailSignInTokenRow = typeof emailSignInTokens.$inferSelect;
