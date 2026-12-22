import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from "@nestjs/common";
import { readAuthenticatedRequest } from "../../platform/http/principal.js";
import { accessEffectFor } from "./access.operations.js";
import { AccountPlanService } from "./access.service.js";

@Injectable()
export class AccountDeletionInterceptor implements NestInterceptor {
  constructor(private readonly access: AccountPlanService) {}
  async intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType() === "http") {
      const request = context.switchToHttp().getRequest<{method: string; url: string; params?: {id?: string}}>();
      const effect = accessEffectFor(request.method, request.url.split("?")[0]!);
      if (effect && ["quota-selection", "connection-completion", "connection-settings", "source-work", "device-enrollment", "delivery", "account-key"].includes(effect)) {
        const principal = readAuthenticatedRequest(request);
        if (principal) {
          await this.access.assertVault(principal.scope.vaultId);
          if (request.params?.id && ["connection-settings", "source-work"].includes(effect)) {
            await this.access.assertConnectionSettings(principal.scope.vaultId, request.params.id);
          }
        }
      }
    }
    return next.handle();
  }
}
