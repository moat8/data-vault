import { sql } from "drizzle-orm";
import { bigint, check, index, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns, vaultIdColumn } from "../../platform/db/columns.js";
import { connections } from "../connections/connections.table.js";
import { vaults } from "../identity/vaults.table.js";

/**
 * The **Manifest** — the durable index of a Vault's files. One row per
 * file a Device may hold on disk, and nothing else: no title, no permalink, no source timestamps.
 * *"A field lives in the Manifest only if sync or repair requires it"*.
 *
 * Four of these fields ever reach a Device: `path`, `content_hash`, `size_bytes`, `kind`.
 * `connection_id` / `source_type` / `source_object_id` are the **server's** — they route
 * preparation and they are what reconciliation deletes against.
 *
 * ## The two unique constraints say different things, and both are load-bearing
 *
 * - **`(vault_id, path)`** — the address on the user's disk. Two rows claiming one path is a
 *   Device being told to write two different files to the same place, so the second write is a
 *   *database error* rather than a silent overwrite. The prototype's upsert reached for
 *   `ON CONFLICT (vault_id, path)` as a fallback (`store.js:1310`) and thereby made exactly that
 *   collision quiet; here there is no such fallback and the constraint is the alarm.
 * - **`(vault_id, connection_id, source_type, source_object_id, kind)`** — the object's
 *   **identity**. This is the conflict target the upsert names, which is why a retitled object
 *   *moves*: the insert collides on identity, sees a different `path`, and updates the row it
 *   found instead of inserting a second one (`store.js:1584-1600`, kept deliberately). Drop this
 *   index and a renamed email becomes delete-plus-create on somebody's disk.
 *
 * ## `connection_id` has no foreign key, and that is temporary
 *
 *  The column is `uuid NOT NULL` today and
 * carries no `REFERENCES`. and
 * a cascade would delete rows without bumping it). Until then nothing constrains the value, which
 * is visible here rather than discovered later.
 *
 * The build spec's L3 table list has neither. and the spec is the authority for what to type.
 * Neither is reachable from this build: the high-water mark was replaced by `manifest_version`, and the download's `content-type` is `application/octet-stream` *always*, "never the
 * type that arrived from the Source", so a stored `content_type` would have no reader.
 */
export const manifestFiles = pgTable(
  "manifest_files",
  {
    id: idColumn(),
    vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
    /**
     * Which Connection produced this file. The unit reconciliation replaces, and the purge unit.
     *
     * A Device would see a
     * shorter Manifest at an unchanged version and could not tell it from a truncated page. Removing
     * a Connection's files goes through `ReconciliationService.purgeConnection`, which deletes the
     * slice, expires the orphaned Buffer objects and bumps the version in one transaction.
     */
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id),
    /** The path on the Device's disk, relative to the Vault folder. Unique within the Vault. */
    path: text("path").notNull(),
    /**
     * The sync diff key, with `path`. Also the link to `buffer_objects` — by value.
     *
     * ⚠ **Nullable, and only for the row that has no content to identify**. A Google Doc past Drive's 10 MB export cap is
     * enumerated like any other file and none of its bytes is ever handed over, so there is no hash
     * and no size — and native Google files carry no `size` in Drive's file resource either, so not
     * even the provider can supply one.
     *
     * `null` rather than a sentinel is the decision. A placeholder would be compared against a real
     * hash on the next read, would key a `buffer_objects` row nothing can store, and would reach a
     * Device as the diff key for content that does not exist. `unretrievable_reason` below carries
     * the null's meaning, and the check constraint in `0009_manifest_unretrievable.sql` makes the
     * two inseparable: a row is either fully delivered or fully explained, never half of each.
     */
    contentHash: text("content_hash"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    /**
     * Why this object's content will never arrive, in the provider's own words — `null` for every
     * ordinary row.
     *
     * A **reason string rather than a boolean**, for the same purpose `SourceOutcome.reason` serves:
     * an operator who can see that a file is undeliverable and not why has been told that something
     * went wrong and nothing else. It is also where a refusal nobody has classified yet is found —
     * the classifier marks an unnamed one in this text, and `select distinct` finds it long after a
     * log line has rotated away. The next read clears it the moment the object is retrievable again.
     *
     * ⚠ **It is the provider's text and it never reaches a Device.** See the column beside it.
     */
    unretrievableReason: text("unretrievable_reason"),
    /**
     * The **verdict** — one of `@moat8/contract`'s `unretrievableReasonSchema` values, and the only
     * half of the explanation a Device is given.
     *
     * A second column rather than a value derived from the text beside it, because deriving it would
     * mean pattern-matching a provider's prose at read time — re-implementing the classifier in a
     * second place, against strings Google is free to reword. The classifier is the only thing that
     * knows whether a refusal was about size or about permission, and this is where it writes that
     * down.
     *
     * `text` and not a `pgEnum`: the set is the wire contract's, and a database enum would make
     * adding a value a migration that has to land before the release that sends it. The values are
     * written by one call site, checked by the compiler against the contract's own type.
     */
    unretrievableCode: text("unretrievable_code"),
    /** What the file is (`thread`, `message`, `table`, …) — the Source's vocabulary, served as-is. */
    kind: text("kind").notNull(),
    /** The plugin that produced it (`gmail`, `tldv`, `fixture`), for routing Prepare. */
    sourceType: text("source_type").notNull(),
    /**
     * The provider-side object id. **Provider-derived or the Source declares `wholeConnection`**: the prototype's `crypto.randomUUID()` fallback made the identity index below
     * unmatchable, which silently degraded identity to path-keyed and turned every rename into a
     * delete-plus-create. There is no fallback here; a caller with no id has nothing to write.
     */
    sourceObjectId: text("source_object_id").notNull(),
    /**
     * ⚠ **The provider's version of this object when its bytes were last read — the census's whole
     * change detection**.
     *
     * A census Source lists its corpus without fetching any of it and decides what to fetch by
     * comparing each `CensusEntry.version` against this column. There is no other place the
     * comparison could read from: the Manifest is the only durable record of *what we last landed*,
     * and a version stored anywhere else would be a second authority for the same fact.
     *
     * **Nullable, and `null` means *never censused*** — which is what every row written before this
     * column existed is, and what every row an ordinary enumerating read writes still is. A missing
     * version compares unequal to every version, so the object is *changed* and is fetched, which is
     * the safe direction: the law on `CensusEntry` is that a version may over-report change and must
     * never under-report it.
     *
     * ⚠ **It is also what stops an unfetchable object being re-fetched forever**. An `unretrievable` row carries a version like any other, so the next census sees it
     * unchanged and does not re-attempt the 32 MiB transfer that failed; a row with no version is one
     * every census calls changed, on every pulse, for good.
     *
     * **It never reaches a Device** and it is never parsed here: the runtime's only operation on two
     * versions is a string inequality [`ingestion/source-plugin.ts`, `CensusEntry`]. `text` for the
     * same reason `connections.cursor` is — a `modifiedTime`, an `etag` and a digest are all
     * legitimate values and none of them commits this column to a shape.
     *
     * **How our own renderer changes are repaired** — ⚠ **two statements, and this column is only
     * one of them**:
     *
     * ```sql
     * update manifest_files set source_version = null where source_type = '<source>';
     * update connections set cursor = null where source_type = '<source>';
     * ```
     *
     * Nulling this column alone repairs nothing, because a census Source's `connections.cursor` is a
     * **quiescence token**: a read whose stored token still equals the provider's current one
     * declines to census at all — one call, zero writes [`gmail/extractor.ts` step 2] — so these
     * nulls are never compared against anything and no file is re-rendered. The first statement is
     * what the diff compares; the second is whether the diff runs. Dropping the token costs one
     * extra listing pass and nothing else, since the read re-captures it before the walk.
     *
     * That is the whole of what `fullEveryMs` was doing, attached to the commit that caused it
     * instead of to a clock. `EnumerationDeclaration` in `ingestion/source-plugin.ts` carries the
     * same prescription with its rejected alternatives and with what a Source that has **no** census
     * does instead — for one of those, this column is already `null` everywhere and only the second
     * statement does any work.
     */
    sourceVersion: text("source_version"),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("manifest_files_vault_id_path_key").on(table.vaultId, table.path),
    uniqueIndex("manifest_files_identity_key").on(
      table.vaultId,
      table.connectionId,
      table.sourceType,
      table.sourceObjectId,
      table.kind,
    ),
    index("manifest_files_pending_parent_idx").on(table.vaultId, table.connectionId, table.sourceType, table.kind, table.sourceObjectId)
      .where(sql`${table.sourceVersion} is null`),
    index("manifest_files_object_prefix_idx").on(table.vaultId, table.connectionId, table.sourceType, table.sourceObjectId.op("text_pattern_ops")),
    /**
     * ⚠ **Every row is delivered, explained, or both — and the database is what says so.**
     *
     * Two clauses, and each answers a different way the widening above could go wrong.
     *
     * **`size_bytes` moves with `content_hash`**, because they are two halves of one fact: both are
     * computed from bytes that either arrived or did not. A row with a hash and no size is nothing
     * anybody designed.
     *
     * **A row with no hash must carry a reason.** That is the accretive lie the Manifest exists to
     * refuse, in its newest form: a file listed on a person's Manifest with no content identity and
     * no account of why is a row that can never be delivered and never be explained.
     *
     * The implication runs one way only, and the third state is the one worth naming: **a row may
     * carry a hash *and* a reason**. That is a document which synced for a year and then outgrew
     * Drive's export cap — the last version we really did produce, kept, beside the statement that
     * no newer one is coming. Requiring the reason and the hash to be mutually exclusive would
     * force that row to throw away real content identity, and a Device's cleanup would then delete
     * the user's copy of a file that still exists at the provider.
     */
    check(
      "manifest_files_delivered_or_explained",
      sql`(${table.contentHash} is null) = (${table.sizeBytes} is null)
          and (${table.contentHash} is not null or ${table.unretrievableReason} is not null)
          and (${table.unretrievableReason} is null) = (${table.unretrievableCode} is null)`,
    ),
  ],
);

export type ManifestFileRow = typeof manifestFiles.$inferSelect;
