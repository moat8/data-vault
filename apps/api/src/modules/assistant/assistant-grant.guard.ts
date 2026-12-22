import { type CanActivate, type ExecutionContext, Injectable, Logger } from "@nestjs/common";
import { ASSISTANT_GRANT_HEADER } from "@moat8/contract";
import { ConfigService } from "../../platform/config/config.service.js";
import { mintVaultScopeForResolvedPrincipal } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { attachAuthenticatedRequest } from "../../platform/http/principal.js";
import { readAssistantGrant } from "../identity/assistant-grant.js";

/**
 * **The internal role's only door**. Registered as the
 * role's `APP_GUARD`, so it stands in front of every route the role has — including one added by
 * mistake — and the only credential it reads is the grant header. No cookie, no bearer token.
 *
 * Every refusal is the same `401`; the log says which, so an expired grant (a slow turn) can be told
 * from a forged one without telling the caller.
 */
@Injectable()
export class AssistantGrantGuard implements CanActivate {
  readonly #config: ConfigService;
  readonly #logger = new Logger(AssistantGrantGuard.name);

  constructor(config: ConfigService) {
    this.#config = config;
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>();
    const key = this.#config.config.assistantGrantKey;
    const presented = request.headers[ASSISTANT_GRANT_HEADER];
    const reading = key && typeof presented === "string" ? readAssistantGrant(presented, key, new Date()) : "invalid";
    if (reading === "expired" || reading === "invalid") {
      this.#logger.warn(`assistant grant refused: grant_${reading}`);
      throw new ApiError(401, "unauthorized", "Authentication required");
    }
    const principal = { kind: "assistant-grant", vaultId: reading.vaultId } as const;
    attachAuthenticatedRequest(request, {
      principal,
      scope: mintVaultScopeForResolvedPrincipal(principal),
      session: undefined,
      device: undefined,
    });
    return true;
  }
}
