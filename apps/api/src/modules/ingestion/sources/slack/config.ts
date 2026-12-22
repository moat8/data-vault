import { z } from "zod";

/**
 * **The catalog key and the connect form**, in one file because both halves of the plugin need them
 * and neither may import the other: `extractor.ts` stamps the `sourceType` onto every Entity and
 * `slack.ts` puts the same string in the registry [`sources/gmail/config.ts`, the shape this
 * mirrors].
 */

/**
 * `manifest_files.source_type`, and the key `SourceRegistry` is keyed on.
 *
 * It is deliberately **not** re-exported as the Vault's first path segment, though today the two
 * strings coincide: `SLACK_CORPUS_SEGMENT` says that separately in `paths.ts`, because a catalog key
 * and a name for a *tree* are two facts that happen to spell the same [`sources/gmail/paths.ts`].
 */
export const SLACK_SOURCE_TYPE = "slack";

/**
 * **Two fields, and *"nothing else, ever"* is the interesting part**.
 *
 * This object is also the connect form  and the body of
 * `PUT /api/dashboard/connections/:id/config`, generated from here and never hand-written — so the
 * form and the validation cannot disagree.
 *
 * ⚠⚠ **`config` is closed to secrets at boot**. Slack is the first Source a person hands a credential
 * to directly, and the shortest path from that fact to a leaked token is a plugin routing the token
 * through `config` — which is plaintext `jsonb` that `GET …/config` hands straight back. The token
 * has a route of its own that seals it into `credentials` under the cipher; **this schema has two
 * fields and grows by none.**
 *
 * `selection` is spelled exactly as `SourceRegistry.#assertSelectionHasSomewhereToLive` demands —
 * literally named `selection`, `z.array(z.string())` so `selectionIdsOf` reads it, `.default([])` so
 * a `PUT` of `{}` is a well-formed *everything* — and it means **channel ids, never channel names**:
 * a name holds whitespace and would be refused by `FORBIDDEN_IN_A_PROVIDER_ID` at the browse route
 * before the plugin ever saw it.
 *
 * ⚠ **The picker that fills `selection`. and the read law that reads it. The field is declared here because a schema change is a migration for every
 * stored config and is therefore cheaper made once; the walk in `extractor.ts` reads **every** listed
 * channel today and says so where a reader would look for the filter.
 */
export const slackConfigSchema = z.object({
  /** Channel ids. Empty means every channel the listing returns. */
  selection: z.array(z.string()).default([]),
  /** Ordinary UTC refresh window; archive depth is an internal server setting. */
  horizonDays: z
    .number()
    .int()
    .min(1)
    .max(30)
    .default(30)
    .meta({ title: "Refresh window" })
    .describe("Days refreshed regularly, from 1 to 30. Older history stays in the archive until its storage boundary."),
});

export type SlackConfig = z.infer<typeof slackConfigSchema>;
