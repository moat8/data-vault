import type { Entity } from "../ingestion/entity.js";
import type { Unretrievable } from "../vault/enumeration.js";

/**
 * One file a Normalizer produced, before the Exporter has had its say about the path.
 *
 * **Path and content are fused**: a Normalizer is a single function `(Entity) => File[]`,
 * not a `PathStrategy` beside a `ContentRenderer`. The two are coupled and both trivial to derive
 * from the Entity, the genuinely reusable parts are small helpers, and splitting them breaks on a
 * Source that emits several files per Entity whose paths follow different rules. The port allows it
 * and no shipped Source does it: a PostgreSQL table's rows (`public.orders.csv`) and summary
 * (`public.orders.md`) are two Entities of the one table, one per kind, because each is fetched on its
 * own.
 *
 * `segments` rather than a `path` string, and that is not a style choice: a `string` path means the
 * Exporter has to *parse* to find the leaf and to sanitise each level, which means guessing where a
 * separator was a separator and where it was part of a title. A Normalizer that wants a `/` in a
 * name says so by putting it in one segment, and the sanitiser turns it into `_`.
 */
interface VaultFileCore {
  /** Directory levels then the leaf. Sanitised by the Exporter, never by the Normalizer. */
  readonly segments: readonly string[];
  /**
   * What this file *is* — the Manifest's `kind`, and **the only part of its identity a Normalizer
   * controls**.
   *
   * The Exporter stamps **one `sourceObjectId` per Entity**, and Manifest identity is
   * `(vault_id, connection_id, source_type, source_object_id, kind)`. So several files from one
   * Entity are several Manifest rows **only when their `kind`s differ**. It would be true of an email
   * and its attachment, and of a PostgreSQL table's `public.orders.csv` beside its `public.orders.md`
   * — which, as built, are two Entities of one object id, one per kind. It is false of
   * twelve tabs of one spreadsheet. with `<fileId>~<sheetId>` for an id.
   *
   * What the collapse would cost, since "several files per Entity is native" is the natural reading
   * of `readonly VaultFile[]` and it is only two thirds true: the upsert is keyed on identity, so
   * the second file of a repeated kind finds the first's row and **updates its path**. No
   * constraint is violated — a moved file is exactly what that branch exists to handle — so the
   * database has nothing to complain about, and the read finishes green with one file indexed and
   * the rest prepared into the Buffer and never named. The Exporter therefore refuses it outright
   * [`exporter.ts` refusal 4]; `test/exporter.test.ts`, "refuses two files of one Entity that share
   * a kind", is what holds it.
   */
  readonly kind: string;
}

/**
 * ⚠ **A file whose path is known and whose content will never be handed over**.
 *
 * Path and content are fused, and this is the one case where the fusion has only one half. A
 * Normalizer reaches it by being handed an `Entity` whose Source could name the object but not
 * render it — a Google Doc past Drive's 10 MB export cap — and it still knows exactly where the
 * file belongs, because the placement is computed from metadata alone.
 *
 * It is a **union arm rather than an optional `content`**, so that every existing Normalizer stays
 * exactly as it was and every *reader* of a `VaultFile` is made to answer the question. An optional
 * field would have let `file.content` reach `createHash` as `undefined` and produce the sentinel
 * hash this whole shape exists to refuse.
 */
export type VaultFile = VaultFileCore &
  (
    | { readonly content: Uint8Array; readonly unretrievable?: undefined }
    /** The verdict and the provider's own sentence [`vault/enumeration.ts`, `Unretrievable`]. */
    | { readonly content?: undefined; readonly unretrievable: Unretrievable }
  );

/**
 * **A Normalizer**. `Entity` in, files out, nothing else — it does
 * not fetch, does not hash, does not decide a Manifest row, and never sees a raw Source shape.
 *
 * Typed on `TRaw`, so a Gmail Normalizer declared `Normalizer<GmailThread>` gets `entity.raw.messages` compiler-checked.
 *
 * **`GenericNormalizer` is not built**: a fused Normalizer is only
 * generic when *both* halves are, seven of the ten v1 Sources are bespoke in content, and the
 * remaining three each carry their own layout. It has zero consumers in v1, and it arrives with the
 * long tail of Sources rather than before it.
 */
export type Normalizer<TRaw> = (entity: Entity<TRaw>) => readonly VaultFile[];
