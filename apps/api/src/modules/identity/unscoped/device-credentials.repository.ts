import { and, eq } from "drizzle-orm";
import { applicationAuthorizations, platformApplications } from "../../platform/platform.table.js";
import type { DbExecutor } from "../../../platform/db/database.js";
import type { DeviceClientReport } from "../../../platform/http/principal.js";
import { vaults } from "../vaults.table.js";
import { devices } from "../devices.table.js";

/**
 * ⚠ **`unscoped/` — see [`accounts.repository.ts`](./accounts.repository.ts) for what this
 * directory means.** This file is the Device's exact analogue of
 * [`sessions.repository.ts`](./sessions.repository.ts), and it is here for the same stated reason:
 *
 * A Device token is looked up by its hash **before** any tenant has been resolved — it is the thing
 * that resolves one. The argument that reaches `findByTokenHash` is not a tenant selector a caller
 * chose: it is the SHA-256 of a credential this server minted, and presenting it *is* the
 * authentication.
 *
 * Everything else about a Device — creating one, revoking one — is Vault-owned and lives in
 * [`../devices.repository.ts`](../devices.repository.ts) behind a `VaultScope`.
 */

/** What one presented bearer token resolves to. Never includes a token, in any form. */
export interface DeviceCredential {
  readonly manifestVersion: bigint;
  readonly scopeRevision: bigint;
  readonly kind: "standard" | "application";
  readonly applicationAuthorizationId: string | null;
  readonly applicationId: string | null;
  readonly authorizationRevokedAt: Date | null;
  readonly applicationDisabledAt: Date | null;
  readonly deviceId: string;
  readonly vaultId: string;
  /** Raw as stored: the guard parses it fail-closed rather than trusting the column's shape. */
  readonly sources: unknown;
  /** Raw as stored, parsed fail-closed like `sources`. */
  readonly fileFilters: unknown;
  /** `null` while the Device is live. Read on every request — there is no cache. */
  readonly revokedAt: Date | null;
  readonly dataDeletionRequestedAt: Date | null;
  readonly lastSeenAt: Date | null;
}

export class DeviceCredentialsRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * The authentication lookup. **Revocation is not filtered here** — it comes back as a column and
   * the caller decides, so "unknown token" and "revoked token" stay distinguishable in the code even
   * though both deny on the wire.
   */
  async findByTokenHash(tokenSha256: string): Promise<DeviceCredential | undefined> {
    const rows = await this.#db
      .select({
        manifestVersion: vaults.manifestVersion,
        scopeRevision: devices.scopeRevision,
        kind: devices.kind,
        applicationAuthorizationId: devices.applicationAuthorizationId,
        applicationId: platformApplications.id,
        authorizationRevokedAt: applicationAuthorizations.revokedAt,
        applicationDisabledAt: platformApplications.disabledAt,
        deviceId: devices.id,
        vaultId: devices.vaultId,
        sources: devices.sources,
        fileFilters: devices.fileFilters,
        revokedAt: devices.revokedAt,
        dataDeletionRequestedAt: devices.dataDeletionRequestedAt,
        lastSeenAt: devices.lastSeenAt,
      })
      .from(devices)
      .innerJoin(vaults, eq(devices.vaultId, vaults.id))
      .leftJoin(applicationAuthorizations, and(eq(devices.applicationAuthorizationId, applicationAuthorizations.id), eq(devices.vaultId, applicationAuthorizations.vaultId)))
      .leftJoin(platformApplications, eq(applicationAuthorizations.applicationId, platformApplications.id))
      .where(eq(devices.tokenSha256, tokenSha256))
      .limit(1);
    return rows[0];
  }

  /**
   * Stamps "this Device is alive" on an authentication that already succeeded.
   *
   * Called only when the stored value is older than the throttle in
   * [`device-token.authenticator.ts`](../device-token.authenticator.ts), so an active Device costs
   * one extra statement a minute rather than one per request. It is display data for the Device
   * list; client kind/version also gate scope-edit compatibility, never ordinary Sync.
   *
   * `client` is "last known", not "last reported": a request missing one of the
   * `x-moat8-client-*` headers (a third-party agent, an older client) leaves that column as it
   * was rather than nulling it out. Explicit invalid compatibility facts clear their column;
   * only fields actually reported this time move.
   */
  async touchLastSeen(deviceId: string, at: Date, client?: DeviceClientReport): Promise<void> {
    const reported: Partial<typeof devices.$inferInsert> = {};
    if (client?.dataDeletionSupported !== undefined) reported.dataDeletionSupported = client.dataDeletionSupported;
    if (client?.clientName != null) reported.clientName = client.clientName;
    if (client?.clientVersion !== undefined) reported.clientVersion = client.clientVersion;
    if (client?.clientKind !== undefined) reported.clientKind = client.clientKind;
    if (client?.platform != null) reported.platform = client.platform;
    if (client?.ip != null) reported.ip = client.ip;
    await this.#db
      .update(devices)
      .set({ lastSeenAt: at, updatedAt: at, ...reported })
      .where(eq(devices.id, deviceId));
  }
}
