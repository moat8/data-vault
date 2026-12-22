import { pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { bytea, idColumn, timestampColumns } from "../../platform/db/columns.js";
import { connections } from "./connections.table.js";

/**
 * A **Credential** — an attachment to exactly one Connection, replaceable in place.
 *
 * The whole point of it being its own row rather than three columns on `connections` is the
 * lifecycle difference: reconnecting **replaces this row** and touches nothing on the Connection
 * except `connected_at`, so a dead token cannot take a person's file paths with it.
 *
 * ## `secret_encrypted` is opaque bytes, and nothing here can read them
 *
 * The column is `bytea` and holds whatever [`credential-cipher.ts`](./credential-cipher.ts)
 * produced — a version byte, a nonce, the ciphertext and its tag. This table knows no key, no
 * algorithm and no plaintext shape, which is what makes swapping the implementation for KMS a
 * substitution rather than a migration.
 *
 * The plaintext is a JSON document whose shape belongs to the `AuthKind` — an access token plus a
 * refresh token for OAuth2, the database's fields and password for `directConn`, an API key for `apiKey`. It is deliberately not
 * split into columns: a schema over a secret means the database knows which half is the refresh
 * token, and every future kind of credential becomes a migration.
 *
 * ## `expires_at` gates a second renewal, and is not a state
 *
 * It records what the provider said about the access token. Whether a token is dead is still the
 * provider's answer, which the plugin's error classifier turns into `CredentialStale`:
 * a token can die long before it expires (the user revoked it). What `expires_at` decides is whether
 * that refused token is renewed: refused before it, the read
 * ends and nothing is POSTed; past it, or with none stored, the renewal runs
 * [`ingestion/credential-renewal.ts`, rule 3].
 *
 * ## No `vault_id`, and the repository is scoped anyway
 *
 * The spec's column list has none, and adding one would be a second copy of a fact
 * `connections.vault_id` already holds — the two could then disagree, and the disagreement would be
 * invisible. [`credentials.repository.ts`](./credentials.repository.ts) therefore scopes every
 * method through the Connection it hangs off, taking a `VaultScope` first like every other
 * Vault-owned repository, and never landing in `unscoped/`: this data has a tenant, it just reaches
 * it through one join.
 */

export const credentials = pgTable(
  "credentials",
  {
    id: idColumn(),
    /**
     * One credential per Connection, enforced by the unique index below — §3's attachment, as a
     * constraint. `on delete cascade` is correct here and only here: a Connection row that is gone
     * has no attachment to keep, and unlike `manifest_files` there is no version to bump and no
     * file on anybody's disk.
     */
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    /** Which `AuthKind` produced it. The runtime derives renewal behaviour from this. */
    kind: text("kind").notNull(),
    /** OAuth client that issued this attachment; null legacy evidence never authorizes direct demand. */
    oauthClientId: text("oauth_client_id"),
    /** The sealed secret. Opaque to this module, to Drizzle and to any query anyone writes. */
    secretEncrypted: bytea("secret_encrypted").notNull(),
    /** What the provider said about the access token's lifetime. A hint; see above. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [uniqueIndex("credentials_connection_id_key").on(table.connectionId)],
);

export type CredentialRow = typeof credentials.$inferSelect;
