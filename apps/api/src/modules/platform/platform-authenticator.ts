import { AccountPlanService } from "../billing/access.service.js";
import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { PlatformAuthenticator, PlatformPrincipal } from "../../platform/http/principal.js";
import { OauthService } from "./oauth.service.js";
import { applicationAuthorizations, platformApplications, oauthProviderState } from "./platform.table.js";
import { digest } from "./unscoped/applications.repository.js";
@Injectable()
export class PlatformTokenAuthenticator implements PlatformAuthenticator {
  constructor(private readonly oauth: OauthService, private readonly database: DatabaseService, private readonly access: AccountPlanService) {}
  async authenticate(token: string): Promise<PlatformPrincipal | undefined> {
    const credential = await this.oauth.provider.AccessToken.find(token);
    if (!credential || credential.isExpired || credential.aud !== this.oauth.audience || !credential.grantId) return undefined;
    const [row] = await this.database.db.select({episode: applicationAuthorizations, application: platformApplications}).from(oauthProviderState)
      .innerJoin(applicationAuthorizations, eq(oauthProviderState.authorizationId, applicationAuthorizations.id))
      .innerJoin(platformApplications, eq(applicationAuthorizations.applicationId, platformApplications.id))
      .where(and(eq(oauthProviderState.model, "AccessToken"), eq(oauthProviderState.idHash, digest(token)), isNull(applicationAuthorizations.revokedAt), isNull(platformApplications.disabledAt)));
    if (!row || credential.accountId !== row.episode.accountId || credential.clientId !== row.application.id) return undefined;
    await this.access.assertNotDeleting(row.episode.accountId);
    return {accountId: row.episode.accountId, vaultId: row.episode.vaultId, applicationId: row.application.id, authorizationId: row.episode.id, scopes: (credential.scope ?? "").split(" ").filter(scope => row.episode.scopes.includes(scope))};
  }
}
