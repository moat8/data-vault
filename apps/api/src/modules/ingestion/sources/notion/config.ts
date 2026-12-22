import { z } from "zod";
import type { VendoredEntityDump } from "../../vendored/vendored-entity.js";
import type { VendoredSourceTable } from "../../vendored/vendored-normalizer.js";

/**
 * **What a Notion Connection is configured with, and where it reads**.
 *
 * `notion` is the existing catalog/Manifest key. The native reader uses the same saved config.
 */

/** `manifest_files.source_type`, the registry's key, and the name the worker resolves. */
export const NOTION_SOURCE_TYPE = "notion";

/** The first path segment. Separate from the catalog key, as every Source's is. */
export const NOTION_CORPUS_SEGMENT = "notion";

/** The one host a Notion read reaches — its OAuth endpoints are on it too. */
export const NOTION_API_HOST = "api.notion.com";

/** The API version every Notion call carries, `selection.ts` included. */
export const NOTION_VERSION = "2026-03-11";

/**
 * **The person's pick of pages and databases**. Empty is everything the grant
 * shares. Native discovery interprets the existing groups and page:/database: IDs; selecting a
 * database includes all its data sources, without substituting their IDs into saved selection.
 */
export const notionConfigSchema = z.object({ selection: z.array(z.string()).default([]) });

export type NotionConfig = z.infer<typeof notionConfigSchema>;

/**
 * **Historical layout table**, retained for baseline compatibility and the shared folder guide.
 * The native extractor and normalizer do not execute the Vendored Normalizer or the worker.
 *
 * - **Kinds**: `page` and `database`. The fork yields file entities only when handed a file service,
 *   which it never is, and property entities only nested in a page — naming the two keeps it so.
 * - **Body**: a page's `content`, the blocks as Markdown. A database has none and ends at its list,
 *   which carries its schema (`Properties Text`). A database row keeps its property values in its own
 *   list, beside its body.
 * - **Title**: the vendor's `name`, and `Untitled` for a page with an empty title — the vendor gives
 *   `""`, and a kind would otherwise name the file.
 */
export const NOTION_TABLE: VendoredSourceTable = {
  sourceType: NOTION_SOURCE_TYPE,
  corpusSegment: NOTION_CORPUS_SEGMENT,
  kinds: ["page", "database"],
  permalinkField: "url",
  bodyFields: { page: "content" },
  title: (dump: VendoredEntityDump) =>
    typeof dump.name === "string" && dump.name.trim() !== "" ? undefined : "Untitled",
};
