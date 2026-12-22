import { AccountPlanService } from "../billing/access.service.js";
import { Optional } from "@nestjs/common";
import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { type ManifestLine, ManifestFilesRepository } from "./manifest-files.repository.js";
import { ManifestVersionRepository } from "./manifest-version.repository.js";

/**
 * **Serving the Manifest** — one page of it, and the version that page was true at.
 *
 * The handler is HTTP, and everything below it has to be reachable without an HTTP request
 * for L4's Fixture Source to exercise the same code path.
 *
 * ## Cursor only — no offset and no total
 *
 * `OFFSET` skips rows when the data changes mid-scan, and a Manifest changes mid-scan by design:
 * reconciliation replaces a Connection's slice while a Device is halfway through reading it. Keyset
 * pagination on `path` cannot skip a row it has not passed. A total count would cost a second query
 * over the table this endpoint exists to avoid reading, and nothing consumes one — the Device reads
 * until `next_cursor` is `null`.
 */

/** The default page. Big enough that a 1 800-file Vault is four requests, small enough to stream. */
export const DEFAULT_MANIFEST_PAGE_SIZE = 500;
/** The ceiling a caller may ask for. Above it the request is refused rather than quietly clamped. */
export const MAX_MANIFEST_PAGE_SIZE = 1000;

export interface ManifestPageQuery {
  /** Opaque to the caller: whatever `nextCursor` said last time, or nothing for the first page. */
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

export interface ManifestPage {
  /** Exactly four fields per line. The projection is in the repository. */
  readonly items: readonly ManifestLine[];
  /** `null` at the end of the listing, and only there. */
  readonly nextCursor: string | null;
  /**
   * A `bigint` on the row, a **string** on the wire, because the contract types it that way and
   * because JSON's number type cannot hold one honestly. The client compares it for equality only.
   */
  readonly manifestVersion: string;
}

/**
 * **The cursor is a keyset, wearing an envelope.** It carries the last `path` of the page just
 * served — that is the whole state — but a Device is not invited to construct one: base64url makes
 * it opaque enough that nobody builds a "cursor" out of a path they made up, and a malformed one is
 * a `400` rather than a silently different listing.
 *
 * It is deliberately **not** signed. A cursor selects rows inside a scope the token already
 * granted, so forging one buys a caller a page of their own Manifest starting at a place of their
 * choosing, which is what the endpoint does anyway.
 */
export function encodeManifestCursor(path: string): string {
  return Buffer.from(path, "utf8").toString("base64url");
}

export function decodeManifestCursor(cursor: string): string {
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  // Round-tripping is the check: base64url decoding accepts a great deal of rubbish and yields
  // mojibake rather than an error, and a cursor that is not one this server issued must not silently
  // become a `path >` comparison against a string of replacement characters.
  if (decoded.length === 0 || encodeManifestCursor(decoded) !== cursor) {
    throw new ApiError(400, "validation_failed", "That cursor is not one this server issued");
  }
  return decoded;
}

@Injectable()
export class ManifestService {
  readonly #database: DatabaseService;

  constructor(database: DatabaseService, @Optional() private readonly access?: AccountPlanService) {
    this.#database = database;
  }

  async page(
    scope: VaultScope,
    connections: ConnectionScope,
    fileFilters: FileFilters,
    query: ManifestPageQuery,
    resolvedVersion?: string,
  ): Promise<ManifestPage> {
    await this.access?.assertVault(scope.vaultId);
    const limit = query.limit ?? DEFAULT_MANIFEST_PAGE_SIZE;
    const afterPath = query.cursor === undefined ? undefined : decodeManifestCursor(query.cursor);

    // Real Device requests carry the version resolved atomically with their rights, before this read.
    // **The version is read first, and the page second.** Both orders are wrong in one direction,
    // and this is the direction that is safe: a reconciliation committing between the two makes the
    // version *older* than the rows, so a Device that already holds that version re-reads a page it
    // has — wasteful, and correct. The other order hands out a version newer than the rows served
    // under it, and a Device compares versions for equality only, so it would conclude "nothing
    // changed" about a Manifest it has never fully seen.
    const manifestVersion = resolvedVersion ?? await new ManifestVersionRepository(this.#database.db).current(scope);
    if (manifestVersion === undefined) {
      throw new Error(`no such vault (${scope.vaultId}) — a scope resolved to a vault that is not there`);
    }

    // One row more than asked for, thrown away before it is served: it is the difference between
    // "there is another page" and "there might be", and it is what lets the listing end on a full
    // page rather than on an empty one nobody needed to fetch.
    const rows = await new ManifestFilesRepository(this.#database.db).page(
      scope,
      connections,
      { limit: limit + 1, ...(afterPath === undefined ? {} : { afterPath }) },
      fileFilters,
    );

    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor: rows.length > limit && last ? encodeManifestCursor(last.path) : null,
      manifestVersion: manifestVersion.toString(),
    };
  }
}
