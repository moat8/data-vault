import { ApiError } from "../../platform/http/api-error.js";
import { Injectable, Logger } from "@nestjs/common";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { platformFrom } from "../../platform/analytics/device-client.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { parseConnectionScope } from "../../platform/db/scope/connection-scope.js";
import { parseFileFilters } from "../../platform/db/scope/file-filter.js";
import { mintVaultScopeForResolvedPrincipal } from "../../platform/db/scope/vault-scope.js";
import type { BearerAuthenticator, BearerPrincipal, DeviceClientReport } from "../../platform/http/principal.js";
import { sha256Hex } from "./credential-hash.js";
import { DeviceCredentialsRepository } from "./unscoped/device-credentials.repository.js";
import { captureForVault } from "./vault-account.js";

/**
 * **The bearer branch of the one guard**, replacing the denying stand-in
 * `NoDeviceTokensYetAuthenticator` that held this seam open through L1.
 *
 * It resolves `{vaultId, connections}` **from the token and nowhere else** — never from a body,
 * never from a query, never from a path segment. `PrincipalGuard` turns what comes back into the `VaultScope` every
 * repository method takes first, which is the moment L0b's machinery stops being a type exercise.
 *
 * ## Four ways to fail, one answer
 *
 * Unknown hash, revoked Device, unparseable scope, and (through the guard) no token at all are all
 * `undefined` here and `401` on the wire. A caller learns that its credential did not work and
 * nothing about which check said so.
 *
 * Explicit owner cleanup is the sole exception: a capable revoked Device receives
 * `device_cleanup_required`, still with no principal and no data access.
 *
 * ## No cache, and that is the design
 *
 * `revoked_at` is read on **every** request, straight from the row, so revoking a Device denies its
 * *next* request rather than its next request after a TTL. That is the whole of what revocation
 * means for a credential with no expiry, and a cache in front of this lookup would quietly convert
 * "revoked" into "revoked in a minute or so".
 */

/**
 * How stale `last_seen_at` may get before a successful authentication writes it forward. It is
 * display data for the Device list; refreshing it on every request would put a write on the hot path
 * of a read-only API to gain a more precise clock nothing reads.
 */
const LAST_SEEN_THROTTLE_MS = 60 * 1000;

@Injectable()
export class DeviceTokenAuthenticator implements BearerAuthenticator {
  readonly #logger = new Logger(DeviceTokenAuthenticator.name);
  readonly #database: DatabaseService;
  readonly #analytics: AnalyticsService;

  constructor(database: DatabaseService, analytics: AnalyticsService) {
    this.#database = database;
    this.#analytics = analytics;
  }

  async authenticate(token: string, client?: DeviceClientReport): Promise<BearerPrincipal | undefined> {
    const repository = new DeviceCredentialsRepository(this.#database.db);
    const credential = await repository.findByTokenHash(sha256Hex(token));
    if (!credential) return undefined;
    if (credential.revokedAt !== null) {
      if (credential.dataDeletionRequestedAt !== null && client?.dataDeletionSupported === true) {
        throw new ApiError(401, "device_cleanup_required", "This Device was disconnected. Delete its managed local data.");
      }
      return undefined;
    }
    if (credential.kind === "application" && (!credential.applicationId || credential.authorizationRevokedAt !== null || credential.applicationDisabledAt !== null)) return undefined;
    if (credential.kind === "standard" && credential.applicationAuthorizationId !== null) return undefined;

    const connections = parseConnectionScope(credential.sources);
    if (!connections) {
      // Fail closed. Logged because it means a stored row is malformed — an
      // operational fact worth seeing — while the caller still learns only that it was denied.
      this.#logger.warn(`device ${credential.deviceId} has a sources value that is not a scope — denying`);
      return undefined;
    }
    const fileFilters = parseFileFilters(credential.fileFilters);
    if (!fileFilters) {
      // Same fail-closed rule: an unreadable filter is not "no filter".
      this.#logger.warn(`device ${credential.deviceId} has a file_filters value that is not a filter — denying`);
      return undefined;
    }

    const now = new Date();
    if (
      credential.lastSeenAt === null ||
      now.getTime() - credential.lastSeenAt.getTime() > LAST_SEEN_THROTTLE_MS
    ) {
      // The client's report rides the same throttled write, so the details are at most a minute stale.
      await repository.touchLastSeen(credential.deviceId, now, client);
      // Enrollment leaves `last_seen_at` null, so null here is the Device's first authenticated
      // request — read off the lookup above, no query of its own. `captureForVault` never
      // throws, so analytics cannot fail an authentication. Two first requests racing past the null
      // may both send (different `at`, so PostHog keeps both); the funnel counts people.
      if (credential.lastSeenAt === null) {
        captureForVault(
          this.#analytics,
          this.#database.db,
          mintVaultScopeForResolvedPrincipal({ kind: "device-token", vaultId: credential.vaultId }),
          "device_first_seen",
          { platform: platformFrom(client?.platform) },
          { at: now, onceKey: credential.deviceId },
        );
      }
    }

    return { vaultId: credential.vaultId, deviceId: credential.deviceId, connections, fileFilters,
      manifestVersion: credential.manifestVersion === 0n ? "0" : String(credential.manifestVersion + credential.scopeRevision) };
  }
}
