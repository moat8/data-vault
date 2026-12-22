import type { ProviderObjectId } from "./provider-object-id.js";

/**
 * The **canonical `Entity`**  — a thin shared core plus a *typed* source-specific pocket.
 *
 * It is the linchpin of connector extensibility: the prototype had no such contract, so
 * `exporter.js` guessed the id across twelve field names and the body across seven, because every
 * Source threw its own shape and the bottom of the pipeline gambled. Here the guessing is replaced
 * by one contract the compiler checks — the Extractor computes the stable id, because only it knows
 * its Source, and the Normalizer and the Manifest run against one type.
 *
 * ## `Entity` is never persisted
 *
 * It exists only in flight between Extractor and Normalizer. There is no `entities` table, no
 * repository takes one, and no `.table.ts` imports this file — asserted by
 * `test/entity-is-never-persisted.test.ts` rather than left as an intention. What survives an Entity
 * is a `manifest_files` row (`path`, `content_hash`, `size_bytes`, `kind`, and the routing triple)
 * and bytes in the Delivery Buffer.
 *
 * ## The raw pocket is typed, not a bag of `any`
 *
 * Source-specific structure a bespoke Normalizer needs — Gmail's per-message thread, a Postgres
 * table's rows — does not go into the core; that would bloat the canon with every Source's fields.
 * It goes in `raw`, and `Entity<TRaw>` keeps it typed, so a Gmail Normalizer typed
 * `(e: Entity<GmailThread>) => VaultFile[]` gets `e.raw.messages` compiler-checked. A long-tail
 * Source with no special structure is `Entity<undefined>` and renders from `body`.
 */
export interface EntityCore {
  /**
   * **The provider's own id.** Branded, so an Extractor cannot reach the Manifest with a value it
   * generated. This is the field that makes a retitle a
   * *move* rather than a delete-plus-create.
   */
  readonly stableId: ProviderObjectId;
  /** The plugin that produced it. Half of the Manifest's identity tuple, with `stableId` and `kind`. */
  readonly sourceType: string;
  /** What a human would call it. Used to build a leaf; **never stored**. */
  readonly title: string;
  /** What the object is (`thread`, `message`, `table`, `note`) — the Source's own vocabulary. */
  readonly kind: string;
  /** When the *content* is from, as opposed to when we read it. Drives month folders. */
  readonly contentAt: Date | undefined;
  /** The provider-side hierarchy this object sits in — a label path, a folder chain, a database. */
  readonly breadcrumbs: readonly string[];
  /** A permalink back to the object at the provider, when it has one. */
  readonly sourceUrl: string | undefined;
  /** The plain-text body, for Sources whose object *is* prose. `undefined` where it is not. */
  readonly body: string | undefined;
}

export type Entity<TRaw = undefined> = EntityCore & { readonly raw: TRaw };
