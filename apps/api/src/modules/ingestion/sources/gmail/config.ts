import { z } from "zod";

/**
 * **The catalog key and the connect form**, in one file because both halves of the plugin need them
 * and neither may import the other: `extractor.ts` stamps the `sourceType` onto every Entity, and
 * `gmail.ts` puts the same string in the registry [`sources/google-drive/config.ts`, the shape this
 * mirrors].
 */

/**
 * `manifest_files.source_type`, and the key `SourceRegistry` is keyed on.
 *
 * *"a fixed English constant, lowercase, matching `google_drive`"*.
 */
export const GMAIL_SOURCE_TYPE = "gmail";

/**
 * **One field, and the refusals are the interesting part**.
 *
 * This is also the connect form  and the body of `PUT /api/dashboard/connections/:id/config`, generated from this object and never hand-written — so the form and the validation
 * cannot disagree.
 *
 * `selection` is the **only** field, and every part of that line is load-bearing: it is literally
 * named `selection` so `SourceRegistry`'s `#assertSelectionHasSomewhereToLive` passes, it is
 * `string[]` so `selectionIdsOf` reads it (`connect.service.ts`), and `.default([])` makes a `PUT`
 * of `{}` a well-formed *everything* — mirroring `driveConfigSchema` exactly. The ids are **Gmail
 * label ids and never label names** (`INBOX`, `Label_12`): a name like *"Client work"* holds
 * whitespace and would be refused by `FORBIDDEN_IN_A_PROVIDER_ID` at the browse route before the
 * plugin ever saw it.
 *
 * ⚠ **`afterDate` deliberately does not exist**. `selectionWidened` reads `config.selection` and nothing
 * else. so lowering a cut-off would widen the corpus with the cursor left intact, and the newly
 * visible years would never be enumerated. (Two further reasons stand behind that one. `after:` is a
 * `q` clause and this Source sends no `q` at all, and Gmail interprets a search date as midnight
 * **PST**, so a stored date is not a stored instant.).
 *
 * **One consequence stated rather than hidden**: an empty selection means *the whole mailbox* minus
 * spam, trash and unsent drafts  — which is what the connect card promises in as
 * many words, and the label picker is the narrowing.
 */
export const gmailConfigSchema = z.object({
  /** Gmail label ids. Empty means the whole mailbox. */
  selection: z.array(z.string()).default([]),
});

export type GmailConfig = z.infer<typeof gmailConfigSchema>;
