import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import type { Entity } from "../ingestion/entity.js";
import { requireProviderObjectId } from "../ingestion/provider-object-id.js";
import type { DeliveredObject, UnretrievableObject } from "../vault/enumeration.js";
import { leafCarriesStableId, sanitiseLeaf, sanitiseSegment, stableIdToken } from "./path-rules.js";
import type { Normalizer, VaultFile } from "./vault-file.js";

/**
 * **The Exporter — the one place that decides how a file looks on disk**.
 *
 * It consumes only `Entity` — never a raw Source shape — and the Source Runtime knows nothing about
 * it. That direction is the point: the runtime owns *reading*, the Exporter owns *landing*, and
 * neither has an opinion about the other. The prototype had neither seam, which is how one
 * `exporter.js` ended up guessing an id across twelve field names and a body across seven.
 *
 * ## What it enforces, and what it refuses
 *
 * **Enforces**, mechanically, on every Normalizer's output [`path-rules.ts`]: the sanitiser, and
 * the 120-**byte** per-segment cap with a hash suffix on overflow — the **leaf**'s cap placed
 * around the stable id rather than at the end of the name, so a long title cannot push the id out
 * of the name that has to carry it.
 *
 * **Refuses**, by failing the read:
 *
 * 1. **An Entity whose stable id is not provider-derived.** There is no random fallback, and the
 *    reason is exact: the fallback disables the move-on-retitle branch entirely, so a changed title
 *    becomes delete-plus-create on the user's disk. `ProviderObjectId` makes writing
 *    one a deliberate cast; this check is what catches the cast.
 * 2. **A leaf that does not carry the stable object id.** That is what makes a collision
 *    *unconstructable* rather than *handled*. The Exporter validates rather than appends: a
 *    Normalizer that ignored the rule gets an error, not a path it did not design.
 * 3. **A Normalizer that produced nothing**, or a file with no segments. An Entity that normalises
 *    to zero files is an Entity that will be deleted from the Manifest by the next reconciliation
 *    while still existing at the provider — silent data loss wearing an empty array.
 * 4. **Two files of one Entity sharing a `kind`.** One `sourceObjectId` is stamped per Entity, so
 *    `kind` is the only part of Manifest identity that varies between them. Two files of one kind are two rows with one identity: the upsert would find
 *    the first and overwrite its path, and the file the user never gets is the one that landed
 *    first. Refused here rather than left to the database, which has no error to give — the second
 *    write is a legal update, not a violation.
 *
 * A refusal throws. The Source Runtime catches it and returns a **failed** `EnumerationResult`,
 * which deletes nothing and stamps nothing — so a broken Normalizer costs one read, and never half
 * a Manifest. What the read stored before the refusal lands upsert-only, as its tail.
 *
 * ## `Entity` is never persisted
 *
 * What leaves this class is an `EnumeratedObject` and a byte array. The Entity's `title`,
 * `sourceUrl`, `breadcrumbs` and `raw` do not survive the call, which is why `manifest_files` has no
 * column for any of them.
 */

/** Thrown for every refusal above. One error type, because they all have the same consequence. */
export class EntityRejected extends Error {
  readonly sourceType: string;

  constructor(sourceType: string, reason: string) {
    super(`the ${sourceType} Source produced an Entity the Exporter refuses: ${reason}`);
    this.name = "EntityRejected";
    this.sourceType = sourceType;
  }
}

/**
 * One file, ready for the Delivery Buffer and the Manifest.
 *
 * **A union rather than a nullable `content`**: the object that has
 * no bytes is exactly the object that has no `contentHash`, so tying the two arms together is what
 * lets `RefreshService.#store` narrow instead of assert. There is no reachable state in which a
 * caller holds a hash and no bytes, or bytes and no hash.
 */
export type ExportedFile =
  | {
      /** The Manifest's view of it — exactly the six fields `manifest_files` stores. */
      readonly object: DeliveredObject;
      /** The bytes, for `DeliveryBufferService.store`. Not part of `object`; the Manifest holds a hash. */
      readonly content: Uint8Array;
    }
  | {
      /** Listed, and undeliverable. Nothing reaches the Buffer, and nothing should try. */
      readonly object: UnretrievableObject;
      readonly content?: undefined;
    };

@Injectable()
export class Exporter {
  /**
   * Turns one Entity into the files it lands as.
   *
   * The Normalizer is a **parameter** rather than a lookup. The
   * runtime resolves the plugin and hands the fused function in.
   */
  export<TRaw>(entity: Entity<TRaw>, normalizer: Normalizer<TRaw>): ExportedFile[] {
    // First, and before a path is built: the id, or the read fails. `requireProviderObjectId`
    // re-checks at runtime what `ProviderObjectId` asserts at compile time — the boundary where a
    // deliberate `as` would otherwise have got through.
    const stableId = requireProviderObjectId(entity.stableId);

    const files = normalizer(entity);
    if (files.length === 0) {
      throw new EntityRejected(
        entity.sourceType,
        `its Normalizer produced no files for object ${stableId} — an Entity that lands as nothing would be ` +
          "reconciled away while still existing at the Source",
      );
    }

    this.#refuseRepeatedKind(entity.sourceType, stableId, files);

    return files.map((file) => this.#exportOne(entity, stableId, file));
  }

  /**
   * **Several files per Entity are several Manifest rows only when their `kind`s differ**. An email and its attachment qualify; twelve tabs of one spreadsheet do not,
   * which is why each tab is its own object with `<fileId>~<sheetId>` for an id rather than one
   * Entity landing as twelve `.csv`s.
   *
   * Checked before any path is built, so the error names the `kind` and not the second file's
   * path — the path is not what is wrong with it, and both files' paths may be perfectly good.
   */
  #refuseRepeatedKind(sourceType: string, stableId: string, files: readonly VaultFile[]): void {
    const seen = new Set<string>();
    for (const file of files) {
      if (seen.has(file.kind)) {
        throw new EntityRejected(
          sourceType,
          `two of its files for object ${stableId} share the kind ${JSON.stringify(file.kind)} — Manifest identity ` +
            "is (vault, connection, source_type, source_object_id, kind), so the second would overwrite the first's " +
            "row rather than land beside it",
        );
      }
      seen.add(file.kind);
    }
  }

  #exportOne<TRaw>(entity: Entity<TRaw>, stableId: string, file: VaultFile): ExportedFile {
    const path = this.placement(entity.sourceType, stableId, file.segments);
    const identity = {
      sourceType: entity.sourceType,
      sourceObjectId: stableId,
      kind: file.kind,
      path,
      version: undefined,
    };
    if (file.content === undefined) return { object: { ...identity, unretrievable: file.unretrievable } };
    return {
      object: { ...identity, contentHash: createHash("sha256").update(file.content).digest("hex"), sizeBytes: file.content.byteLength },
      content: file.content,
    };
  }

  /** Alias placement obeys the same identity, sanitisation and stable-leaf rules as bytes. */
  placement(sourceType: string, sourceObjectId: string, rawSegments: readonly string[]): string {
    const stableId = requireProviderObjectId(sourceObjectId);
    const entity = { sourceType };
    const file = { segments: rawSegments };
    if (file.segments.length === 0) {
      throw new EntityRejected(entity.sourceType, `a file for object ${stableId} has no path segments`);
    }

    // The leaf is sanitised by a different rule from its directories: it is the segment that has to
    // carry the id, so its cap is spent around the id rather than at the end of the name. Directories carry no id and lose nothing by a blind cut.
    const directories = file.segments.slice(0, -1).map((segment) => sanitiseSegment(segment));
    const leaf = sanitiseLeaf(file.segments[file.segments.length - 1] as string, stableId);
    const segments = [...directories, leaf];

    if (!leafCarriesStableId(leaf, stableId)) {
      throw new EntityRejected(
        entity.sourceType,
        `the leaf ${JSON.stringify(leaf)} does not carry the stable object id — a leaf must contain ` +
          `${JSON.stringify(stableIdToken(stableId))}, which is what makes two objects unable to claim one path`,
      );
    }

    return segments.join("/");
  }
}
