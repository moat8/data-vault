import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { ConnectService } from "../connections/connect.service.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import { PushRegistrationsRepository } from "../connections/push-registrations.repository.js";
import { DevicesRepository } from "../identity/devices.repository.js";
import { VaultsRepository } from "../identity/unscoped/vaults.repository.js";
import { VaultsService, lockAccountVaults } from "../identity/vaults.service.js";
import { BufferObjectsRepository } from "../vault/buffer-objects.repository.js";
import { DeliveryBufferService } from "../vault/delivery-buffer.service.js";

/**
 * **Deleting the Vault a Session shows**: immediate and final, as an
 * Account's deletion is. In this order, each step safe to repeat if a later one fails:
 *
 * 1. every Device of the Vault is revoked first — disconnecting a Source purges its Manifest, and a Device
 *    that synced the emptied Manifest would delete those files from the computer; a revoked Device cannot
 *    sync, so the files stay wherever this fails or finishes [D22.7];
 * 2. every Source still connected is disconnected the ordinary way — the Manifest purge, the received
 *    store, the credential, a push Source's webhook undone after the commit;
 * 3. the Buffer's objects leave storage before their rows ([`DeliveryBufferService.purgeVault`]);
 * 4. one transaction, under the Account's Vault lock and the Vault row's own `FOR UPDATE`: what steps 2 and
 *    3 emptied is checked again, then every Session on the Vault moves to Main and the Vault row goes, and
 *    its Devices, setup codes, keys and authorizations cascade with it.
 *
 * A pending push registration in the Vault refuses it up front, as an Account deletion is refused: its row
 * would block the Connection's cascade. Anything that turns up between the steps — a Source connecting, a
 * file arriving, a registration — makes step 4 refuse with `409 vault_busy` instead of cascading it away
 * unseen; asking again disconnects and purges what turned up. Another Vault of the Account never matters.
 */
@Injectable()
export class VaultDeletionService {
  constructor(
    private readonly database: DatabaseService,
    private readonly vaults: VaultsService,
    private readonly connect: ConnectService,
    private readonly buffer: DeliveryBufferService,
  ) {}

  async deleteShown(accountId: string, scope: VaultScope, requestedId: string): Promise<void> {
    await this.vaults.deletable(accountId, scope, requestedId);
    if (await new PushRegistrationsRepository(this.database.db).exists(scope)) throw vaultBusy();
    await new DevicesRepository(this.database.db).revokeAll(scope, new Date());
    for (const connection of await new ConnectionsRepository(this.database.db).list(scope)) {
      if (connection.state !== "disconnected") await this.connect.disconnect(scope, connection.id);
    }
    await this.buffer.purgeVault(scope);
    await this.#deleteIfEmpty(accountId, scope, requestedId);
  }

  async #deleteIfEmpty(accountId: string, scope: VaultScope, requestedId: string): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      await lockAccountVaults(tx, accountId);
      const { doomed, main } = await this.vaults.deletable(accountId, scope, requestedId, tx);
      const repository = new VaultsRepository(tx);
      if (!(await repository.lock(doomed))) throw new ApiError(404, "vault_not_found", "No such Vault");
      const connections = await new ConnectionsRepository(tx).list(scope);
      const stillHolds =
        connections.some((connection) => connection.state !== "disconnected") ||
        (await new BufferObjectsRepository(tx).list(scope)).length > 0 ||
        (await new PushRegistrationsRepository(tx).exists(scope));
      if (stillHolds) throw vaultBusy();
      await repository.deleteOnto(doomed, main);
    });
  }
}

function vaultBusy(): ApiError {
  return new ApiError(409, "vault_busy", "The Vault is still finishing a connection or a file; try again in a minute");
}
