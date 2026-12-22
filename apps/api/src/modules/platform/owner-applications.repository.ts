import { and, eq, isNull } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { applicationAuthorizations, platformApplications } from "./platform.table.js";
import { vaults } from "../identity/vaults.table.js";
import { type ProviderStore, providerTransaction } from "./unscoped/provider-store.js";

export class OwnerApplicationsRepository {
  constructor(private readonly db: DbExecutor, private readonly store: ProviderStore) {}

  async list(scope: VaultScope, accountId: string) {
    const ownership = ownedByVault(applicationAuthorizations, scope);
    return this.db.select({clientId: platformApplications.id, name: platformApplications.name,
      scopes: applicationAuthorizations.scopes, createdAt: applicationAuthorizations.createdAt})
      .from(applicationAuthorizations).innerJoin(platformApplications, eq(platformApplications.id, applicationAuthorizations.applicationId))
      .where(and(ownership, eq(applicationAuthorizations.accountId, accountId),
        isNull(applicationAuthorizations.revokedAt), isNull(platformApplications.disabledAt)))
      .orderBy(applicationAuthorizations.createdAt, platformApplications.id);
  }

  async revoke(scope: VaultScope, accountId: string, applicationId: string): Promise<void> {
    const vaultId = vaultIdFor(scope);
    await this.db.transaction(db => providerTransaction.run({db}, async () => {
      // Consent and issuance take this lock before selecting the current episode too.
      await db.select({id: platformApplications.id}).from(platformApplications).where(eq(platformApplications.id, applicationId)).for("update");
      // Pending consent has no episode, so prove the Account/Vault pair before any cleanup.
      const [owner] = await db.select({id: vaults.id}).from(vaults).where(and(eq(vaults.id, vaultId), eq(vaults.accountId, accountId)));
      if (!owner) return;
      const [episode] = await db.select({id: applicationAuthorizations.id}).from(applicationAuthorizations)
        .where(and(ownedByVault(applicationAuthorizations, scope), eq(applicationAuthorizations.accountId, accountId),
          eq(applicationAuthorizations.applicationId, applicationId), isNull(applicationAuthorizations.revokedAt)));
      if (episode) await this.store.revokeAuthorization(episode.id);
      else await this.store.cancelOwnerInteractions(accountId, applicationId);
    }));
  }
}
