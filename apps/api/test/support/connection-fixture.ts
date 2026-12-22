import { type ConnectionNameAtConnect, ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import type { ConnectionState } from "../../src/modules/connections/connection-state.js";
import type { ConnectionEnumeration } from "../../src/modules/vault/enumeration.js";
import type {
  ReadPosition,
  ReconciliationOutcome,
  ReconciliationService,
} from "../../src/modules/vault/reconciliation.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import type { IntegrationSchema } from "./database.js";

/**
 * **One Connection row, because `manifest_files.connection_id` is a real foreign key now**.
 *
 * Until L4 the column was `uuid NOT NULL` with no `REFERENCES`, so a test could write a Manifest
 * row against `newUuidV7()` and Postgres accepted it. It no longer does, and that is the point of
 * the constraint: a Manifest row whose Connection does not exist is a row nothing can ever
 * reconcile, purge or route a `prepare` through. Every test that writes a Manifest row therefore
 * needs a Connection to write it against, and this is the one line that gives it one.
 *
 * It goes through `ConnectionsRepository` rather than a raw `insert`, so the fixture exercises the
 * same code path production does — the same rule `account-fixture.ts` follows for Accounts, and for
 * the same reason: a fixture that reached around the code under test would prove the suite ran.
 *
 * The default state is `active`, because that is what a Connection with Manifest rows is. A test
 * about the state machine passes its own.
 *
 * ⚠ **A row that holds a credential also holds a `connected_at`, and both entry points write one**. In production every path to `active` stamps that column and every path out of it
 * nulls it, so an `active` row with a null `connected_at` is a row the product cannot produce. `connecting` and `disconnected` keep their null,
 * because that is what those two states mean.
 *
 * ⚠ **It is a JS `Date` and never `now()`**, which is not a style choice: `now()` writes Postgres's
 * microseconds, `pg` parses a `timestamptz` back into a millisecond `Date`, and the value read back
 * would then never equal the value stored — every guarded reconcile refusing for a reason that
 * exists nowhere in the product. Production only ever writes this column from `new Date()`
 * [`ConnectionsRepository.updateState`], so the fixture writes what production writes.
 *
 * Two entry points, because tests need the id at two different moments:
 *
 * - `aConnection` mints the row **and** its id, through the repository. Prefer it.
 * - `ensureConnection` is for a test that already chose an id — typically because the same id is
 *   also in a Device's `sources` list, which is written before any Manifest row exists. It is a raw
 *   `insert … on conflict do nothing`, and that is the whole reason it is a second function rather
 *   than an option: writing a row at an id somebody else picked is not something production ever
 *   does, so it does not get to look like the production path.
 */
export async function ensureConnection(
  schema: IntegrationSchema,
  scope: VaultScope,
  connectionId: string,
  sourceType = "fixture",
): Promise<string> {
  await schema.query(
    `insert into connections (id, vault_id, source_type, path_name, account_label, config, state, connected_at)
     values ($1, $2, $3, $4, $4, '{}'::jsonb, 'active', $5)
     on conflict (id) do nothing`,
    [connectionId, scope.vaultId, sourceType, "fixture connection", new Date()],
  );
  return connectionId;
}

/**
 * **Which attachment episode a Connection is in right now** — `connections.connected_at`, read back
 * as a landing read's `reconcile` needs it.
 *
 * A test that reconciles is standing in for `RefreshService.#land`, which passes the value off the
 * `ConnectionRow` its read started from. Reading it here rather than remembering it from the fixture
 * is what makes {@link reconcileLive} exact after a `reconnect`, which writes a **new** one.
 */
export async function episodeOf(schema: IntegrationSchema, connectionId: string): Promise<Date | null> {
  const { rows } = await schema.query<{ connected_at: Date | null }>(
    "select connected_at from connections where id = $1",
    [connectionId],
  );
  return rows[0]?.connected_at ?? null;
}

/**
 * **`reconcile` as the episode the Connection is in at this moment**.
 *
 * `reconcile`'s third parameter is required and deliberately not skippable, so a test that wants the
 * unremarkable behaviour has to say which episode it means. This says *the current one*, in one
 * place, and a test that means a **stale** one calls `reconcile` directly with the value it captured
 * earlier — which is precisely what a read caught by a disconnect does.
 */
export async function reconcileLive(
  reconciliation: ReconciliationService,
  schema: IntegrationSchema,
  scope: VaultScope,
  enumeration: ConnectionEnumeration,
  position?: ReadPosition,
): Promise<ReconciliationOutcome> {
  const episode = await episodeOf(schema, enumeration.connectionId);
  return reconciliation.reconcile(scope, enumeration, episode, position);
}

export async function aConnection(
  schema: IntegrationSchema,
  scope: VaultScope,
  options: {
    readonly sourceType?: string;
    /** The account's readable name — `connections.account_label`. `null` writes none. */
    readonly accountLabel?: string | null;
    /** The Source's paths carry that name too, so it is frozen into the folder column as well. */
    readonly nameEntersPath?: ConnectionNameAtConnect["entersPath"];
    readonly config?: Record<string, unknown>;
    readonly state?: ConnectionState;
    readonly providerAccountId?: string;
  } = {},
): Promise<string> {
  const row = await new ConnectionsRepository(schema.db).create(scope, {
    sourceType: options.sourceType ?? "fixture",
    name: { label: options.accountLabel === undefined ? "fixture connection" : options.accountLabel, entersPath: options.nameEntersPath ?? false },
    config: options.config ?? {},
    state: options.state ?? "active",
    ...(options.providerAccountId === undefined ? {} : { providerAccountId: options.providerAccountId }),
  });
  // `create` cannot write it — the column is the state machine's, and `completeConnect` stamps it in
  // the same transaction as the transition to `active`. This is the fixture standing in for that
  // transaction; the two states that never hold a credential keep their null.
  if (row.state === "active" || row.state === "needs_reconnect") {
    await schema.query("update connections set connected_at = $2 where id = $1", [row.id, new Date()]);
  }
  return row.id;
}
