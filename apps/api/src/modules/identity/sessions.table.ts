import { foreignKey, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns } from "../../platform/db/columns.js";
import { accounts } from "./accounts.table.js";
import { vaults } from "./vaults.table.js";

/**
 * The session, as a row. **Identity comes from this row.** Nothing is signed, there
 * are no claims, and the cookie carries 48 random bytes of which only the SHA-256 is stored here —
 * so the database never holds a value that could be replayed as a credential, and deleting the row
 * denies the very next request.
 *
 * This is why most session-management requirements are cheap for us: the rule that unrevokable
 * stateless tokens must live ≤ 24 h does not apply to a session that is neither stateless nor unrevokable.
 *
 * ## The columns that exist before anything reads them
 *
 * - `ip`, `user_agent`, `created_at` are carried **from day one**  so the
 *   "your sessions" list is buildable without a migration. Nothing in this ticket reads them.
 * - `authenticated_at` is **not** a duplicate of `created_at`. It is the moment the last OIDC flow
 *   completed  — the recent-authentication clock a gated operation compares against.
 *   At sign-in the two are equal. as `created_at + 14 days`. **No sliding renewal and
 *   no idle timeout**  — this column is never updated, and that absence is the
 *   ceiling on a stolen cookie.
 *
 * `updated_at` comes from the shared convention  rather than from the spec's column
 * list. which does not name it. the convention is "every table".
 *
 * **`vault_id` is the Vault this session currently shows**. A session is still looked up by its token hash *before* any tenant has been resolved
 * — it is what resolves one — which is why this table's repository lives under `unscoped/`. The
 * composite foreign key to `vaults(id, account_id)` means it can only ever name a Vault of its own
 * Account. Migration 0058 makes the Vault required.
 */
export const sessions = pgTable(
  "sessions",
  {
    id: idColumn(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    /** SHA-256 of the cookie's 48 random bytes, hex. The plaintext token is never stored. */
    tokenSha256: text("token_sha256").notNull(),
    authenticatedAt: timestamp("authenticated_at", { withTimezone: true }).notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    /**
     * **How this session was signed in** — `google` or `email`. Set
     * once, by `SessionService.issue`, and never moved: a step-up confirms the session, it does not
     * sign it in again. Read only to choose which door *confirm it is you* offers first. `null` for a
     * row from before the column, which falls back to whether the Account has a Google identity.
     */
    signInMethod: text("sign_in_method").$type<SignInMethod>(),
    vaultId: uuid("vault_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestampColumns(),
  },
  (table) => [
    // Unique because it is the lookup key of the whole authentication path, and because two rows
    // sharing a hash would mean two sessions one cookie can open.
    uniqueIndex("sessions_token_sha256_key").on(table.tokenSha256),
    foreignKey({
      name: "sessions_vault_owned_fk",
      columns: [table.vaultId, table.accountId],
      foreignColumns: [vaults.id, vaults.accountId],
    }).onDelete("cascade"),
  ],
);

export type SessionRow = typeof sessions.$inferSelect;

/** The two doors a session can have come in through. */
export type SignInMethod = "google" | "email";
