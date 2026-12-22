import { z } from "zod";

/**
 * **The catalog key and the connect form**, in one file because both halves of the plugin need them
 * and neither may import the other — `gmail/config.ts`, the shape this mirrors.
 */

/**
 * `manifest_files.source_type`, and the key `SourceRegistry` is keyed on.
 *
 * ⚠ **Never re-used as the path segment**, even though the two strings coincide today exactly as
 * Gmail's do. `paths.ts` declares `GOOGLE_CALENDAR_CORPUS_SEGMENT` separately and says why: a corpus
 * segment is a statement about the *tree* while a source type is a **catalog key**, and one constant
 * serving both would silently rename a person's whole Vault the day a catalog key changed.
 */
export const GOOGLE_CALENDAR_SOURCE_TYPE = "google_calendar";

/**
 * **One field, and every part of the line is load-bearing**.
 *
 * This is also the connect form  and the body of `PUT /api/dashboard/connections/:id/config`,
 * generated from this object and never hand-written — so the form and the validation cannot disagree.
 *
 * It is literally named `selection` so `SourceRegistry`'s `#assertSelectionHasSomewhereToLive`
 * passes; it is `z.array(z.string())` so the boot tooth that refuses a bare `z.string()` is satisfied
 * (a non-array reads as *"no selection"*, `selectionWidened` then answers `false` for every config
 * write, and the newly visible part of the corpus is never enumerated); and `.default([])` makes a
 * `PUT` of `{}` a well-formed *everything*.
 *
 * **The values are `CalendarListEntry.id` strings and never `summary`**. Two
 * reasons, and the second is Calendar's own rather than Gmail's inherited: `BrowseNode.id` is what
 * lands in `config.selection`, and a calendar can be renamed at any time while **`calendarList`'s own
 * incremental sync never reports a rename at all** — *"if only read-only fields such as calendar
 * properties or ACLs have changed, the entry won't be returned"*. A selection keyed on
 * names would break against a title the API declines to tell us has changed. The human-readable
 * string goes in `BrowseNode.name`, which is what it is for.
 *
 * ⚠ **There is no second field, and the two that were considered are refused rather than deferred**.
 *
 * **One consequence stated rather than hidden**: an empty selection means *every calendar in this
 * person's `calendarList`*, minus the ones a present entry says are `freeBusyReader`. *Empty means the whole corpus* is a convention no schema can decide
 * (`source-registry.ts`'s own note on the tooth), so it is stated here, in the field's own comment,
 * exactly as `gmail/config.ts` states it.
 */
export const calendarConfigSchema = z.object({
  /** Calendar ids, never names. Empty means the whole `calendarList`. */
  selection: z.array(z.string()).default([]),
});

export type CalendarConfig = z.infer<typeof calendarConfigSchema>;
