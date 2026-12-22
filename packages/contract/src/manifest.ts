import { z } from "zod";

/**
 * **`GET /api/device/manifest`, as `apps/api` serves it**.
 *
 * Two things changed and neither is spelling. The path lost its `{vaultId}` segment — the Vault
 * comes from the token and from nowhere else — and the line lost eleven of its fifteen fields.
 */

/**
 * One file in a Vault's Manifest. **Four fields, and there is no fifth to tolerate.**
 *
 * `source_type`, `source_connection_id` and `source_object_id` are the server's: they route
 * preparation and they are what reconciliation deletes against, and a Device never acted on them.
 * `title` and `source_url` were a second. and they
 * now reach the user inside the rendered file instead of out of our database. `deleted` is gone
 * because a tombstone is transient server-side and never reaches a Device: deletion
 * arrives as **absence**, which is what makes the client's safety floor load-bearing.
 *
 * The diff key is `path` + `content_hash`. Both are required, as are the other two — this schema
 * describes one server, and a field it always sends is not optional.
 */
export const manifestLineSchema = z.object({
  path: z.string().min(1),
  content_hash: z.string().min(1),
  size_bytes: z.number().int().nonnegative(),
  kind: z.string().min(1),
});

export type ManifestLineWire = z.infer<typeof manifestLineSchema>;

/**
 * One page of the Manifest: `?cursor=&limit=`, `next_cursor` in the answer, read until it is
 * `null`. No offset, no total, and no second spelling of the cursor.
 *
 * `manifest_version` is **required** and is a string because a `bigint` cannot cross JSON
 * honestly. It is compared for equality only — and it is the marker the client's safety floor
 * needed and never had: `"0"` means never reconciled, so a Device may delete nothing, while `≥ "1"`
 * with zero items is a legitimately empty Vault.
 */
export const manifestPageSchema = z.object({
  items: z.array(manifestLineSchema),
  next_cursor: z.string().min(1).nullable(),
  manifest_version: z.string().min(1),
});

export type ManifestPageWire = z.infer<typeof manifestPageSchema>;
