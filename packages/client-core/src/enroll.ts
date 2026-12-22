import { randomUUID } from "node:crypto";
import type { EnrollResult, VaultBackendFactory } from "./backend/port.js";
import type { ConnectedVault, SecretStore } from "./config.js";
import type { ClientInfo } from "./types.js";
import { assertClaimable, claimLocalVault } from "./vault/claim.js";
import { withVaultLock } from "./vault/lock.js";

export interface EnrollLocalVaultInput {
  setupCode: string;
  client: ClientInfo;
  baseUrl: string;
  label: string;
  localPath: string;
}

/** Clients keep their existing config and SecretStore formats. */
export interface EnrollmentStore {
  secrets: SecretStore;
  current(): readonly ConnectedVault[];
  save(vault: ConnectedVault): Promise<void>;
}

export class EnrollmentPersistenceError extends Error {
  override readonly name = "EnrollmentPersistenceError";
  constructor(readonly phase: "token" | "claim" | "config", readonly tokenStored: boolean, readonly tokenRef: string, detail: string) {
    super(`Setup code was redeemed, but enrollment is incomplete (${phase}): ${detail}. ` +
      (tokenStored ? `Device token is stored at secret reference "${tokenRef}"; do not delete it. ` : "Device token could not be saved. ") +
      "If enrollment cannot be completed in this process, revoke this Device in the dashboard and use a new Setup code.");
  }
}

/** A redeemed response stays owned until token, claim and config have all been saved. */
export class LocalVaultEnrollment {
  private result: EnrollResult | null = null;
  private readonly tokenRef = randomUUID();
  private tokenStored = false;
  error: Error | null = null;

  constructor(readonly factory: VaultBackendFactory, readonly store: EnrollmentStore) {}

  get redeemed(): boolean { return this.result !== null; }

  async run(input: EnrollLocalVaultInput, actualPath: string): Promise<ConnectedVault & { deviceToken: string }> {
    let phase: "token" | "claim" | "config" = this.tokenStored ? "claim" : "token";
    try {
      // Reject placement before the runtime lock creates private files in the selected folder.
      if (!this.result) assertClaimable(actualPath, { installId: input.client.id });
      return await withVaultLock(actualPath, async () => {
        if (!this.result) assertClaimable(actualPath, { installId: input.client.id });
        this.result ??= await this.factory.enroll(input.setupCode, input.client);
        if (!this.tokenStored) {
          await this.store.secrets.set(this.tokenRef, this.result.deviceToken);
          this.tokenStored = true;
        }
        phase = "claim";
        claimLocalVault(actualPath, {
          vaultId: this.result.vaultId, installId: input.client.id, clientKind: input.client.kind, enrollment: true,
        });
        const vault: ConnectedVault = {
          label: input.label, localPath: input.localPath, vaultId: this.result.vaultId, tokenRef: this.tokenRef,
        };
        phase = "config";
        await this.store.save(vault);
        return { ...vault, deviceToken: this.result.deviceToken };
      });
    } catch (error) {
      if (!this.result) throw error;
      const detail = (error instanceof Error ? error.message : String(error)).replaceAll(this.result.deviceToken, "[redacted]");
      throw new EnrollmentPersistenceError(phase, this.tokenStored, this.tokenRef, detail);
    }
  }
}
