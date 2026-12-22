import { z } from "zod";
import type { VendoredSourceTable } from "../../vendored/vendored-normalizer.js";

/**
 * **What a Linear Connection is configured with, and the endpoints it reads from**.
 *
 * The catalog key is `linear`, and it is the same string the worker's own registry resolves
 * (`python/moat8_source_worker/sources/vendored.py`) — one name for one Source, on both sides of
 * the wire, so a typo is a lookup miss rather than a mystery.
 */

/** `manifest_files.source_type`, the registry's key, and the name the worker resolves. */
export const LINEAR_SOURCE_TYPE = "linear";

/**
 * The first segment of every path this Source writes. Declared separately from `LINEAR_SOURCE_TYPE`
 * even though the two strings coincide, exactly as Gmail's and Calendar's are: a catalog key is an
 * identity and a path segment is a person's folder, and the day one changes the other must not.
 */
export const LINEAR_CORPUS_SEGMENT = "linear";

/** The one host this Source may reach; the budget and the AuthKind are both derived from it. */
export const LINEAR_API_HOST = "api.linear.app";

/** Linear's single GraphQL endpoint — the same URL the vendor's own Source has hard-coded. */
export const LINEAR_GRAPHQL_URL = `https://${LINEAR_API_HOST}/graphql`;

/**
 * **Empty, and that is the vendor's own declaration read rather than copied** — their `LinearConfig`
 * is `pass` [`platform/configs/config.py`].
 *
 * A `z.object({})` still earns its place: it is what `SourceRegistry` requires (a config is a bag of
 * named fields), what generates the connect form, and what a `PUT …/config` body is validated
 * against — a Connection to this Source has nothing to configure, and saying so is a declaration.
 *
 * ⚠ No `selection` field, because `selection` is `null` on the plugin: the vendor's Source walks
 * every team, project, user and issue it can see, and a browse tree that could not narrow anything
 * would be a screen inviting a choice we do not honour.
 */
export const linearConfigSchema = z.object({});

export type LinearConfig = z.infer<typeof linearConfigSchema>;

/**
 * **The whole of what `linear` supplies to the Vendored Normalizer**.
 *
 * It replaces `entity.ts` and `normalizer.ts`, which were the smallest honest hand-written pair for
 * one Source and are now four lines of table. ⚠ **The three field names below are facts about
 * Linear, read once rather than sniffed**: all five of their entity classes carry `web_url_value`
 * (`platform/entities/linear.py`), and an issue's prose is its `description`. The prototype's
 * `exporter.js` guessed a body across seven field names and an id across thirteen, which is the
 * whole reason a Source names its own [`entity.ts`].
 *
 * - **Every kind lands**, as today — `team`, `project`, `user`, `issue`, `comment` — which is why
 *   there is no `kinds` list: a list is a thing that can be wrong, and a kind missing from one is a
 *   person's objects silently not arriving. A Source that files less than it yields names its own.
 * - **No `title` rule**: a Linear entity's `name` is its title for every one of them (a comment's is
 *   the vendor's own 50-character preview of its body).
 * - **Only `issue` has a body.** A comment's `body` is short and stays in the list beside its
 *   author; a team's and a project's `description` are a line each. ⚠ The day that reads wrong for a
 *   person, it is a line in this table and a golden diff, not a Normalizer.
 */
export const LINEAR_TABLE: VendoredSourceTable = {
  sourceType: LINEAR_SOURCE_TYPE,
  corpusSegment: LINEAR_CORPUS_SEGMENT,
  permalinkField: "web_url_value",
  bodyFields: { issue: "description" },
};
