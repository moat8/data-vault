import { deviceScopeKey } from "@moat8/contract";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import { isUuid } from "../../platform/db/uuid.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { supportsDeviceScopeEditing } from "../identity/device-scope-compatibility.js";
import { DevicesRepository } from "../identity/devices.repository.js";
import { SetupCodesRepository } from "../identity/setup-codes.repository.js";
import { DeliveriesRepository } from "../vault/deliveries.repository.js";

/**
 * **The Devices screen** — `GET /api/dashboard/devices`, and the writes it offers.
 *
 * One call answers it: the Devices that receive this Vault's files, then the Setup codes waiting to
 * be used. A Setup code is *the middle of
 * adding a Device*, not a peer of one.
 *
 * ## What a row may carry, and what it may not
 *
 * The projections are `DevicesRepository.list`'s and `SetupCodesRepository.listPending`'s, and both
 * name their columns by hand so that `token_sha256` and `code_sha256` are absent from the query
 * rather than stripped from a row afterwards. Nothing in this file can leak a credential because
 * nothing in this file ever holds one — which is the property
 * `test/integration/devices.test.ts` re-checks from the outside by walking every registered route.
 *
 * **There is no route that shows a code again**, and there could not be: only the hash is stored.
 * That is why the pending row offers *Cancel*  — a lost code is replaced, plainly, and no
 * affordance implies recoverability.
 */

export interface DashboardDevice {
  readonly kind: "standard" | "application";
  readonly application: {clientId: string; name: string} | null;
  readonly id: string;
  readonly name: string;
  readonly sources: ConnectionScope;
  readonly fileFilters: FileFilters | null;
  readonly lastSeenAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly lastPulseAt: string | null;
  /** When it last said files were on its disk [`DeliveriesRepository.filesConfirmedAt`]. */
  readonly filesConfirmedAt: string | null;
  readonly clientName: string | null;
  readonly clientVersion: string | null;
  readonly clientKind: "cli" | "desktop" | null;
  readonly scopeEditSupported: boolean;
  readonly dataDeletionSupported: boolean;
  readonly dataDeletionRequestedAt: string | null;
  readonly platform: string | null;
  readonly ip: string | null;
}

export interface DashboardSetupCode {
  readonly kind: "standard" | "application";
  readonly application: {clientId: string; name: string} | null;
  readonly id: string;
  readonly deviceName: string | null;
  readonly sources: ConnectionScope;
  readonly fileFilters: FileFilters | null;
  readonly expiresInSeconds: number;
}

export interface DashboardDevicesScreen {
  readonly devices: readonly DashboardDevice[];
  readonly setupCodes: readonly DashboardSetupCode[];
}

@Injectable()
export class DashboardDevicesService {
  readonly #database: DatabaseService;

  constructor(database: DatabaseService) {
    this.#database = database;
  }

  async screen(scope: VaultScope, now: Date): Promise<DashboardDevicesScreen> {
    const db = this.#database.db;
    const [devices, pending] = await Promise.all([
      new DevicesRepository(db).list(scope),
      new SetupCodesRepository(db).listPending(scope, now),
    ]);
    // A second read rather than a join into `DevicesRepository.list`, which is `devices`' own
    // projection and stays that. It needs the ids, so it follows the listing.
    const confirmed = await new DeliveriesRepository(db).filesConfirmedAt(
      scope,
      devices.map((device) => device.id),
    );

    return {
      devices: devices.map((device) => ({
        kind: device.kind,
        application: device.application,
        id: device.id,
        name: device.name,
        // Served as stored. This is **display**, not authorization: `connection-scope.ts` re-parses
        // the same value fail-closed on every Device request, which is where a scope that no longer
        // parses has to deny. Re-parsing here would need a wire vocabulary for "grants nothing",
        // which the contract deliberately does not have (`"all"` or a non-empty list), so the
        // rejected alternative was inventing one on a read-only screen to describe a row no code
        // path in this system can write.
        sources: device.sources,
        // Served as stored, for the same reason `sources` is.
        fileFilters: device.fileFilters,
        lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
        revokedAt: device.revokedAt?.toISOString() ?? null,
        createdAt: device.createdAt.toISOString(),
        lastPulseAt: device.lastPulseAt?.toISOString() ?? null,
        filesConfirmedAt: confirmed.get(device.id)?.toISOString() ?? null,
        clientName: device.clientName,
        clientVersion: device.clientVersion,
        clientKind: device.clientKind,
        dataDeletionSupported: device.kind === "standard" && device.dataDeletionSupported,
        dataDeletionRequestedAt: device.dataDeletionRequestedAt?.toISOString() ?? null,
        scopeEditSupported: supportsDeviceScopeEditing(device.clientKind, device.clientVersion),
        platform: device.platform,
        ip: device.ip,
      })),
      setupCodes: pending.map((code) => ({
        kind: code.kind,
        application: code.application,
        id: code.id,
        deviceName: code.deviceName,
        sources: code.sources,
        fileFilters: code.fileFilters,
        // **Computed here, from the same `now` the listing was filtered by** [contract,
        // `dashboardSetupCodeSchema`]. Sending `expires_at` and subtracting in the browser would
        // render the lifetime through the visitor's own clock, which is the one clock in this system
        // nobody validated. `listPending` already excludes expired rows, so the floor at zero is a
        // belt on braces rather than a real case.
        expiresInSeconds: Math.max(0, Math.floor((code.expiresAt.getTime() - now.getTime()) / 1000)),
      })),
    };
  }

  async replaceScope(scope: VaultScope, deviceId: string, sources: ConnectionScope, fileFilters: FileFilters, at: Date): Promise<{sources: ConnectionScope; fileFilters: FileFilters | null}> {
    if (!isUuid(deviceId)) throw noSuchDevice();
    return this.#database.db.transaction(async tx => {
      const repository = new DevicesRepository(tx);
      const device = await repository.lockEditable(scope, deviceId);
      if (!device) throw noSuchDevice();
      if (!supportsDeviceScopeEditing(device.clientKind, device.clientVersion)) {
        throw new ApiError(409, "device_scope_unsupported", "Update and run this client before editing its scope");
      }
      if (sources !== "all") {
        const available = new Set(await new ConnectionsRepository(tx).listIds(scope));
        const retained = new Set(device.sources === "all" ? [] : device.sources.map(id => id.toLowerCase()));
        if (sources.some(id => !available.has(id) && !retained.has(id))) {
          throw new ApiError(400, "validation_failed", "Choose Connections from this Vault");
        }
      }
      if (deviceScopeKey(device.sources, device.fileFilters) === deviceScopeKey(sources, fileFilters)) {
        return {sources, fileFilters: Object.keys(fileFilters).length === 0 ? null : fileFilters};
      }
      const stored = Object.keys(fileFilters).length === 0 ? null : fileFilters;
      await repository.replaceScope(scope, deviceId, sources, stored, at);
      return {sources, fileFilters: stored};
    });
  }

  /**
   * **Revokes one Device**. Never gated by step-up, and never to be tightened:
   * this is the control someone reaches for when a laptop has just been stolen, and one that demanded
   * a fresh Google round trip at that moment would be a control that stops working when it is needed.
   *
   * Idempotent, and the first revocation time wins [`DevicesRepository.revoke`]. `false` means no
   * such Device **in this Vault**, which is also the answer another Vault's Device id gets.
   */
  async revokeDevice(scope: VaultScope, deviceId: string, at: Date, deleteData = false): Promise<void> {
    if (!isUuid(deviceId)) throw noSuchDevice();
    if (!deleteData) {
      if (!(await new DevicesRepository(this.#database.db).revoke(scope, deviceId, at))) throw noSuchDevice();
      return;
    }
    await this.#database.db.transaction(async tx => {
      const repository = new DevicesRepository(tx);
      const device = await repository.lockForDataDeletion(scope, deviceId);
      if (!device) throw noSuchDevice();
      if (device.dataDeletionRequestedAt !== null) return;
      if (device.revokedAt !== null) throw noSuchDevice();
      if (!device.dataDeletionSupported) throw new ApiError(409, "device_cleanup_unsupported", "Update and run this client before deleting its data");
      await repository.revoke(scope, deviceId, at, true);
    });
  }

  /**
   * **Renames one Device.** Never gated: the name is display only, so this changes nothing anyone can
   * read. `name` arrives already normalised by `deviceNameSchema` — the rule the mint applies — and
   * the stored value is what is returned, so the screen shows exactly what was kept.
   */
  async renameDevice(scope: VaultScope, deviceId: string, name: string, at: Date): Promise<{ name: string }> {
    if (!isUuid(deviceId)) throw noSuchDevice();
    const stored = await new DevicesRepository(this.#database.db).rename(scope, deviceId, name, at);
    if (stored === null) throw noSuchDevice();
    return { name: stored };
  }

  /**
   * **Cancels a pending Setup code**.
   *
   * A code that never existed, one belonging to another Vault and one already redeemed are the same
   * `404`: none of them is a pending row on this person's screen, and there is nothing different for
   * the SPA to do about any of them.
   */
  async cancelSetupCode(scope: VaultScope, setupCodeId: string, at: Date): Promise<void> {
    if (!isUuid(setupCodeId)) throw noSuchSetupCode();
    if (!(await new SetupCodesRepository(this.#database.db).cancel(scope, setupCodeId, at))) throw noSuchSetupCode();
  }
}

function noSuchDevice(): ApiError {
  return new ApiError(404, "not_found", "No such device");
}

function noSuchSetupCode(): ApiError {
  return new ApiError(404, "not_found", "No such setup code");
}
