import type { VaultFile } from "../../../export/vault-file.js";
import type { Unretrievable } from "../../../vault/enumeration.js";
import type { Entity } from "../../entity.js";
import { driveContentOf } from "./enumerable.js";
import { type DriveObject, type DriveResidence, driveVaultPath } from "./paths.js";

/**
 * **`Entity.raw` — the Drive file resource, narrowed to what the Normalizer reads**,
 * and the Normalizer that turns it into the one file it lands as.
 *
 * The layout is **transcription rather than design**. Which
 * `DriveContent` an object is (`enumerable.ts`'s law) and which `DriveResidence` it sits in.
 *
 * And why each had to be added.
 *
 * The ticket's shape is *"the Drive file resource"*, and a Normalizer cannot be written from the
 * file resource alone. Each addition is a fact only the Extractor can establish:
 *
 * - **`driveName`** — `paths.ts` puts a shared drive's *name* in the path and the file resource
 *   carries only its `driveId`. The name comes from `drives.list`, which is the Extractor's call.
 * - **`ancestryResolved`**. Without the flag, a
 *   My Drive file whose parents we could not read would land at the top of My Drive, which is a
 *   claim about where it lives rather than an admission that we do not know.
 * - **`content`** — a Normalizer produces bytes, and `EntityCore.body` is a `string`. Re-encoding a
 *   decoded body would round-trip every uploaded `text/*` file through UTF-8, which is lossy for one
 *   that was not UTF-8 to begin with. `body` is still populated, because it is what `EntityCore`
 *   means by *the plain-text body*; the bytes on disk are the provider's own.
 *
 * ## The content is what Drive returned, and nothing is prepended
 *
 * No rendered header, unlike the Fixture Source's. A Doc's `.md` is exactly `files.export`'s
 * `text/markdown`, which is *"the prototype's behaviour reproduced exactly"* [the map's *What lands
 * in the Vault*], and a tab's `.csv` has to **parse**. A provenance header would break the second and quietly
 * change the first.
 */
export interface DriveObjectRaw {
  /** A refusal or addressed repair keeps the identity at its saved path. */
  readonly storedPath?: string;
  /**
   * The Connection's Google account, from `ExtractorContext.providerAccountId` — the path's second
   * segment. On the raw pocket because the Normalizer only
   * ever sees the Entity.
   */
  readonly account: string;
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly modifiedTime: string | undefined;
  readonly trashed: boolean;
  /** One id, or absent for an item with no readable parent. */
  readonly parents: readonly string[] | undefined;
  /** Present for an item on a shared drive; absent on My Drive. */
  readonly driveId: string | undefined;
  /** The shared drive's own name, resolved from `drives.list` — see the header. */
  readonly driveName: string | undefined;
  /**
   * Drive's own statement, and the signal for `Shared with me/`.
   *
   * A **boolean**, and deliberately not the wire's shape: v3 answers this with a `sharedWithMeTime`
   * timestamp, which `drive-api.ts`'s `isSharedWithMe` turns into the answer once. The question every
   * reader below here asks is *did this arrive by a share*, and an absent time is a `false` rather
   * than a missing fact — so it is not `boolean | undefined` either.
   */
  readonly sharedWithMe: boolean;
  /** Whether the parent chain was walked to a root. `false` lands the object flat — see the header. */
  readonly ancestryResolved: boolean;
  /** The dedupe key is `shortcutDetails.targetId ?? id`. */
  readonly shortcutDetails: { readonly targetId?: string; readonly targetMimeType?: string } | undefined;
  /** A string, and absent for every native Google file — which is why the 10 MB cap has no number to list. */
  readonly size: string | undefined;
  readonly webViewLink: string | undefined;
  /** Present only on a spreadsheet tab object. */
  readonly tab: { readonly sheetId: number | string; readonly title: string; readonly index: number } | undefined;
  /**
   * Prepared uploaded text/binary bytes or native export bytes, **or the reason it would not return
   * them at all**.
   *
   * A union rather than an optional `Uint8Array` beside an optional reason, so that "no bytes" and
   * "no explanation" cannot be true at once: the Manifest's own check constraint says the same
   * thing about the row this becomes, and one of the two places is not enough.
   *
   * The Extractor reaches the second arm when a per-object fetch fails with something its own
   * classifier calls `unretrievable` — a Doc past Drive's 10 MB export cap, a file past this
   * Source's transport ceiling. Everything else about the object is still true and still known,
   * which is exactly why it is worth carrying: `residenceOf` and `driveVaultPath` below read
   * metadata alone, so the file's place in the Vault is decided as confidently as any other's.
   */
  readonly content: Uint8Array | DriveContentWithheld;
}

/** Why Drive would not hand over an object's content [`vault/enumeration.ts`, `Unretrievable`]. */
export interface DriveContentWithheld {
  readonly withheld: Unretrievable;
}

/** Whether this raw pocket carries bytes. The one branch the Normalizer and the Extractor share. */
export function isWithheld(content: Uint8Array | DriveContentWithheld): content is DriveContentWithheld {
  return !(content instanceof Uint8Array);
}

/**
 * ⚠ **Everything a path is a function of, and nothing else**.
 *
 * It is `DriveObjectRaw` minus the bytes, minus the size, minus the parents, minus the timestamps —
 * and it exists because Drive's **census** has to compute a path for an object it has deliberately
 * not fetched. A census entry is an address and a version; it holds no `content`, so it cannot build
 * a `DriveObjectRaw` without inventing one, and inventing an empty `Uint8Array` to satisfy a
 * parameter would be a lie the type would then propagate into `isWithheld`.
 *
 * `DriveObjectRaw` satisfies this structurally, so the Normalizer's call site is unchanged and there
 * is still exactly **one** computation of where an object lands. What the narrowing states out loud
 * is the fact the census depends on: *a path never needed a body.*
 */
export type DrivePlacementFacts = Pick<
  DriveObjectRaw,
  "account" | "id" | "name" | "mimeType" | "driveId" | "driveName" | "sharedWithMe" | "ancestryResolved" | "tab"
>;

/**
 * **The one computation of where an object lands**, called by the Normalizer, by the Extractor when
 * it builds `Entity.stableId`, and by the **census** when it names an object it will not fetch.
 *
 * One function rather than three, for the reason `paths.ts` gives about `driveSourceObjectId`: the
 * Exporter fails the read if the leaf's id and the Entity's id disagree, and one computation is what
 * stops them disagreeing. The census adds a third reason of its own — its `version` is a promise
 * about *the file the Normalizer would produce* [`CensusEntry`], and a path computed by a second
 * rule would be a promise about a different file.
 *
 * `breadcrumbs` rather than a field on `raw`: `EntityCore.breadcrumbs` **is** *"the provider-side
 * hierarchy this object sits in"*, so the resolved chain has a home in the canon already and putting
 * a copy in the raw pocket would be two places to keep in step.
 */
export function driveObjectOf(raw: DrivePlacementFacts, breadcrumbs: readonly string[]): DriveObject {
  return {
    account: raw.account,
    fileId: raw.id,
    title: raw.name,
    content: driveContentOf({ mimeType: raw.mimeType, name: raw.name, tab: raw.tab }),
    residence: residenceOf(raw, breadcrumbs),
  };
}

/**
 * Which of Drive's three roots the object sits under.
 *
 * The order of the tests is the decision. A `404` means *no access **or** gone*, which is ambiguous evidence, while `sharedWithMe` is the
 * provider stating the case.
 *
 * **A shared-drive file whose chain did not resolve stays on its shared drive**, at the drive's top
 * level, rather than falling to *Shared with me*. Which drive it is on is a fact Drive gave us
 * outright, and discarding it would be trading a known location for an unknown one.
 *
 * ⚠ That ordering is also what makes a documented gap harmless: **Drive does not populate
 * `sharedWithMeTime` on a shared drive at all** [`drive-api.ts`, `isSharedWithMe`], so `sharedWithMe`
 * is `false` for every item on one — and it is never consulted for one, because `driveId` has already
 * answered. Reordering these two tests would put shared-drive files somewhere new *and* start relying
 * on a field Drive leaves empty there.
 */
function residenceOf(raw: DrivePlacementFacts, breadcrumbs: readonly string[]): DriveResidence {
  if (raw.driveId !== undefined) {
    return { kind: "shared-drive", driveName: raw.driveName ?? raw.driveId, folders: breadcrumbs };
  }
  if (raw.sharedWithMe || !raw.ancestryResolved) return { kind: "shared-with-me" };
  return { kind: "my-drive", folders: breadcrumbs };
}

/**
 * **The Normalizer** — `Entity` → the file it lands as, path and content **fused**.
 *
 * One file per Entity, always. Twelve tabs of a spreadsheet are twelve *Entities*, not twelve files
 * of one, because the Exporter stamps one `sourceObjectId` per Entity and only `kind` varies between
 * its files — so twelve tabs would be twelve Manifest rows with one identity.
 *
 * Note what does **not** leave here: `title`, `breadcrumbs` and `sourceUrl` are rendered into the
 * user's file or into nothing at all, and never into a Manifest column.
 */
export function normalizeDriveEntity(entity: Entity<DriveObjectRaw>): readonly VaultFile[] {
  const placement = driveVaultPath(driveObjectOf(entity.raw, entity.breadcrumbs));
  const content = entity.raw.content;
  const segments = entity.raw.storedPath?.split("/") ?? placement.segments;
  // Refusal and addressed repair retain the stored path; an ordinary successful read follows placement.
  return [
    isWithheld(content)
      ? { segments, unretrievable: content.withheld, kind: entity.kind }
      : { segments, content, kind: entity.kind },
  ];
}
