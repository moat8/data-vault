import { Controller, Get, Query, Req } from "@nestjs/common";
import { DEVICE_API_BASE_PATH } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import type { ManifestLine } from "./manifest-files.repository.js";
import { requireDeviceCaller } from "./device-request.js";
import { PulseService } from "./pulse.service.js";
import { MAX_MANIFEST_PAGE_SIZE, ManifestService } from "./manifest.service.js";

/**
 * **`GET /api/device/manifest`** — the durable index a Device syncs against.
 *
 * **No `{vaultId}` in the path**: the Vault comes from the token and from nowhere
 * else, so there is no identifier here for the route inventory to list and no mismatch to 404 on.
 *
 * **Four fields per line and not a fifth.** `source_type`, `source_object_id` and `connection_id`
 * are the server's — they route Prepare and they are what reconciliation deletes against — and the
 * way they stay the server's is that the repository's `select` never lists them. The prototype's
 * `manifestLine` had fifteen fields including a `title` holding an email subject verbatim; there is no filter here removing them, because there is nothing to remove.
 */

/**
 * `?cursor=&limit=`, and nothing else. `page`, `offset` and `per_page` are not
 * accepted under another name: an unknown query key is ignored, so a client that sends `?offset=200`
 * gets the first page rather than a silently wrong one — the only wrong answer available is the one
 * where a stranger's paginator appears to work.
 *
 * `limit` is coerced because a query string carries strings, and it is bounded on both sides: `0`
 * is a request for nothing, and anything past the ceiling is refused rather than clamped, so a
 * client asking for 10 000 lines learns that it did.
 */
export const manifestPageQuerySchema = z.object({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_MANIFEST_PAGE_SIZE).optional(),
});

export class ManifestPageQueryDto extends createZodDto(manifestPageQuerySchema) {}

@Controller(DEVICE_API_BASE_PATH)
export class ManifestController {
  readonly #manifest: ManifestService;

  constructor(manifest: ManifestService, private readonly pulses: PulseService) {
    this.#manifest = manifest;
  }

  /**
   * A page of the listing, plus the version it was true at. Serialised to `snake_case` by the one
   * global interceptor, so the wire reads
   * `{items: [{path, content_hash, size_bytes, kind}], next_cursor, manifest_version}` — which is
   * what `packages/contract`'s `manifestPageSchema` already accepts.
   *
   * No business writes or queue jobs. A successful page can extend an existing ephemeral sync window.
   */
  @Get("manifest")
  async page(
    @Req() request: object,
    @Query() query: ManifestPageQueryDto,
  ): Promise<{ items: readonly ManifestLine[]; nextCursor: string | null; manifestVersion: string }> {
    const { scope, connections, fileFilters, manifestVersion } = requireDeviceCaller(request);
    const page = await this.#manifest.page(scope, connections, fileFilters, { cursor: query.cursor, limit: query.limit }, manifestVersion);
    this.pulses.continueSync(scope);
    return page;
  }
}
