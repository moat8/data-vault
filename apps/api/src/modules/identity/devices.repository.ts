import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import type { DeviceClientReport } from "../../platform/http/principal.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { type DeviceRow, devices } from "./devices.table.js";
import { applicationAuthorizations, platformApplications } from "../platform/platform.table.js";

/**
 * The Vault-owned half of `devices` — **every method takes the scope first**, so a Device cannot be created, listed or revoked without naming
 * the tenant it belongs to, and the tenant cannot arrive as an ordinary argument.
 *
 * Its counterpart is [`unscoped/device-credentials.repository.ts`](./unscoped/device-credentials.repository.ts),
 * which resolves a presented token *before* any tenant is known — the same exception `sessions` has,
 * for the same reason, and the directory name is where that is declared.
 *
 * Losing a token means revoke + re-enroll.
 */

export interface CreateDeviceInput {
  readonly kind?: DeviceRow["kind"];
  readonly applicationAuthorizationId?: string | null;
  readonly name: string;
  /** SHA-256 (hex) of the bearer token. The plaintext never reaches this layer. */
  readonly tokenSha256: string;
  /** Inherited from the Setup code, already parsed fail-closed. */
  readonly sources: ConnectionScope;
  /** Inherited with `sources`, already parsed fail-closed; `null` when none. */
  readonly fileFilters: FileFilters | null;
  /** The redeeming request's report, so a fresh Device has details before its first sync. */
  readonly client: DeviceClientReport;
}

/**
 * One row of the `/devices` screen. Still absent:
 * `token_sha256`. `id` is here because
 * `POST /api/dashboard/devices/:deviceId/revoke` needs a target — carrying an id is not rendering one.
 */
export interface DeviceListing {
  readonly kind: DeviceRow["kind"];
  readonly application: {clientId: string; name: string} | null;
  readonly id: string;
  readonly name: string;
  readonly sources: ConnectionScope;
  readonly fileFilters: FileFilters | null;
  readonly lastSeenAt: Date | null;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
  readonly lastPulseAt: Date | null;
  readonly clientName: string | null;
  readonly clientVersion: string | null;
  readonly clientKind: DeviceRow["clientKind"];
  readonly dataDeletionSupported: boolean;
  readonly dataDeletionRequestedAt: Date | null;
  readonly platform: string | null;
  readonly ip: string | null;
}

export class DevicesRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /** The tenant column is filled from the scope; a caller cannot pass a vault id of its own. */
  async create(scope: VaultScope, input: CreateDeviceInput): Promise<DeviceRow> {
    const rows = await this.#db
      .insert(devices)
      .values({
        id: newUuidV7(),
        vaultId: vaultIdFor(scope),
        kind: input.kind ?? "standard",
        applicationAuthorizationId: input.applicationAuthorizationId ?? null,
        name: input.name,
        tokenSha256: input.tokenSha256,
        sources: input.sources,
        fileFilters: input.fileFilters,
        ...input.client,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error("devices.create inserted no row");
    return row;
  }

  /**
   * **Every Device of this Vault, revoked ones included**. Filtering them out here
   * would make that decision unreachable from the screen, and it is the table's own reasoning: the
   * row is not a soft delete, it is the record.
   *
   * **The projection is the privacy boundary**, exactly as it is in
   * `manifest-files.repository.ts#page`: `token_sha256` is absent from this `select` rather than
   * deleted from a row above it, so there is no object in this method that ever held it and no later
   * refactor can leak one by forgetting a `delete`. `test/integration/devices.test.ts` walks every
   * registered route to prove the same thing from the outside; this is the half that makes it cheap
   * to keep true.
   *
   * Ordered by `created_at`, which is stable. `last_seen_at` was rejected as the order for exactly that reason: it moves
   * every pulse, so the list would shuffle while somebody was reaching for a Revoke button.
   */
  async list(scope: VaultScope): Promise<DeviceListing[]> {
    return this.#db
      .select({
        kind: devices.kind,
        application: {clientId: platformApplications.id, name: platformApplications.name},
        id: devices.id,
        name: devices.name,
        sources: devices.sources,
        fileFilters: devices.fileFilters,
        lastSeenAt: devices.lastSeenAt,
        revokedAt: devices.revokedAt,
        createdAt: devices.createdAt,
        lastPulseAt: devices.lastPulseAt,
        clientName: devices.clientName,
        clientVersion: devices.clientVersion,
        clientKind: devices.clientKind,
        dataDeletionSupported: devices.dataDeletionSupported,
        dataDeletionRequestedAt: devices.dataDeletionRequestedAt,
        platform: devices.platform,
        ip: devices.ip,
      })
      .from(devices)
      .leftJoin(applicationAuthorizations, eq(devices.applicationAuthorizationId, applicationAuthorizations.id))
      .leftJoin(platformApplications, eq(applicationAuthorizations.applicationId, platformApplications.id))
      .where(ownedByVault(devices, scope))
      .orderBy(asc(devices.createdAt));
  }

  /** Serialize full replacements with revoke and other edits on this Device row. */
  async lockEditable(scope: VaultScope, deviceId: string): Promise<DeviceRow | undefined> {
    const rows = await this.#db.select().from(devices)
      .where(and(ownedByVault(devices, scope), eq(devices.id, deviceId), eq(devices.kind, "standard"), isNull(devices.revokedAt)))
      .for("update");
    return rows[0];
  }

  async lockForDataDeletion(scope: VaultScope, deviceId: string): Promise<DeviceRow | undefined> {
    const rows = await this.#db.select().from(devices)
      .where(and(ownedByVault(devices, scope), eq(devices.id, deviceId), eq(devices.kind, "standard"))).for("update");
    return rows[0];
  }

  async replaceScope(scope: VaultScope, deviceId: string, sources: ConnectionScope, fileFilters: FileFilters | null, at: Date): Promise<void> {
    await this.#db.update(devices).set({sources, fileFilters, scopeRevision: sql`${devices.scopeRevision} + 1`, updatedAt: at})
      .where(and(ownedByVault(devices, scope), eq(devices.id, deviceId), eq(devices.kind, "standard"), isNull(devices.revokedAt)));
  }

  /** Display only, like `last_seen_at`: one small write per pulse, the same rate `vaults.last_pulse_at` takes. */
  async stampPulse(scope: VaultScope, deviceId: string, at: Date): Promise<void> {
    await this.#db
      .update(devices)
      .set({ lastPulseAt: at })
      .where(and(ownedByVault(devices, scope), eq(devices.id, deviceId)));
  }

  /**
   * Renames one Device. Display only: `name` is never an authorization input, so this is the one
   * write to a Device row that changes nothing it can read. A turned-off Device is renamed too — its
   * row stays on the screen as the record that it existed.
   *
   * Returns the stored name, or `null` when no such Device exists **in this Vault** — the caller
   * turns that into a `404`, the same answer another tenant's Device id gets, because the scope is
   * in the `where`.
   */
  async rename(scope: VaultScope, deviceId: string, name: string, at: Date): Promise<string | null> {
    const rows = await this.#db
      .update(devices)
      .set({ name, updatedAt: at })
      .where(and(ownedByVault(devices, scope), eq(devices.id, deviceId)))
      .returning({ name: devices.name });
    return rows[0]?.name ?? null;
  }

  /**
   * **Revocation**  — the one control that has to work when everything else has gone
   * wrong, which is why it is never gated by step-up and why it is a single `update`.
   *
   * Idempotent, and the first revocation time wins: `coalesce` keeps the original `revoked_at`, so
   * calling this twice does not rewrite the moment the credential stopped being trusted. Returns
   * `false` only when no such Device exists **in this Vault** — the caller turns that into a `404`,
   * which is also the answer another tenant's Device id gets, because the scope is in the `where`.
   */
  async revoke(scope: VaultScope, deviceId: string, at: Date, deleteData = false): Promise<boolean> {
    const rows = await this.#db
      .update(devices)
      .set({ revokedAt: sql`coalesce(${devices.revokedAt}, ${at})`, updatedAt: at,
        ...(deleteData ? {dataDeletionRequestedAt: sql`coalesce(${devices.dataDeletionRequestedAt}, ${at})`} : {}) })
      .where(and(ownedByVault(devices, scope), eq(devices.id, deviceId)))
      .returning({ id: devices.id });
    return rows.length > 0;
  }

  /**
   * Revokes **every Device of this Vault** the way `revoke` revokes one — the same soft revoke, the first
   * revocation time kept — for a Vault about to be deleted. A revoked Device cannot
   * sync, so the files already on its computer stay there when the Sources are disconnected next.
   */
  async revokeAll(scope: VaultScope, at: Date): Promise<void> {
    await this.#db
      .update(devices)
      .set({ revokedAt: sql`coalesce(${devices.revokedAt}, ${at})`, updatedAt: at })
      .where(ownedByVault(devices, scope));
  }
}
