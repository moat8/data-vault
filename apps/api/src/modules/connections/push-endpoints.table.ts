import { pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns } from "../../platform/db/columns.js";
import { connections } from "./connections.table.js";

/**
 * **Where a push Source's provider delivers to us — one row per Connection, for any `pushOnly`
 * Source**.
 *
 * Source-agnostic on purpose: the connection lifecycle writes it inside the connect transaction for
 * any plugin whose enumeration is `pushOnly`, and it never learns the word *telegram*. Two facts live
 * here and nowhere else:
 *
 * - ⚠⚠ **One provider account, one Connection, server-wide.** The unique index on
 *   `(source_type, provider_account_id)` is the rule premise 12 asks for: a provider that delivers to
 *   one place cannot have two archives fighting over it, so a bot live in another Vault is refused
 *   `connected_in_another_vault`. It is a **database** rule, so two concurrent connects of one bot
 *   serialise on the index before either reaches the provider. The per-Vault index on `connections`
 *   still runs first, so a collision here is always another Vault.
 * - ⚠ **The webhook secret, only as its SHA-256** — hex, unique, re-minted at every registration. The
 *   secret itself is temporarily sealed in a pending registration row during uncertain recovery.
 *
 * The account pair is copied from `connections` deliberately: it is written once in the same
 * transaction that binds it, and it never changes, because a reconnect refuses a different account.
 * **Disconnect deletes the row**, so the account is free again at once
 * and no tombstone in another Vault ever needs releasing.
 *
 * No `vault_id`: the Vault is the Connection's, reached through the one join, as `credentials` does.
 */

/** ⚠ The server-wide rule's index, by the name a `23505` carries — see {@link PUSH_ACCOUNT_UNIQUE_INDEX_NAMES}. */
export const PUSH_ACCOUNT_UNIQUE_INDEX = "push_endpoints_source_type_provider_account_id_key";

/**
 * ⚠ **The same index under both names Postgres can know it by**, for `PROVIDER_ACCOUNT_UNIQUE_INDEX_NAMES`'s
 * reason: a migrated database calls it what the migration calls it, and the integration harness's
 * cloned schema lets Postgres regenerate the name (`…_key` becomes `…_idx`). A `23505` is matched
 * against these two and nothing else, so the next constraint this table grows fails loudly.
 */
export const PUSH_ACCOUNT_UNIQUE_INDEX_NAMES: readonly string[] = [
  PUSH_ACCOUNT_UNIQUE_INDEX,
  "push_endpoints_source_type_provider_account_id_idx",
];

export const pushEndpoints = pgTable(
  "push_endpoints",
  {
    id: idColumn(),
    /**
     * The Connection this delivery belongs to — unique, so one row per Connection. The house rule is that every table's key is its own UUIDv7 (`idColumn`). and a
     * unique index says the same thing without breaking it.
     */
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    sourceType: text("source_type").notNull(),
    /** The provider's identity for the account — a bot id. Copied from `connections`, see above. */
    providerAccountId: text("provider_account_id").notNull(),
    /** SHA-256 of the webhook secret. Temporary recovery secrets live only in authenticated ciphertext. */
    secretSha256: text("secret_sha256").notNull(),
    /** When the provider was last pointed here with this secret. */
    registeredAt: timestamp("registered_at", { withTimezone: true }).notNull(),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("push_endpoints_connection_id_key").on(table.connectionId),
    uniqueIndex(PUSH_ACCOUNT_UNIQUE_INDEX).on(table.sourceType, table.providerAccountId),
    uniqueIndex("push_endpoints_secret_sha256_key").on(table.secretSha256),
  ],
);

export type PushEndpointRow = typeof pushEndpoints.$inferSelect;
