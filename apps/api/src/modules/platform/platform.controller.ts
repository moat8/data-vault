import { connectionName } from "../dashboard/dashboard-connections.service.js";
import { Body, Controller, Get, Header, Post, Req, SetMetadata } from "@nestjs/common";
import { PLATFORM_API_BASE_PATH } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { SetupCodesService } from "../identity/setup-codes.service.js";
import { canonicalMint, setupCodeInputSchema } from "../identity/setup-code-input.js";
import { normaliseFileFilters } from "../../platform/db/scope/file-filter.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { PLATFORM_SCOPE_METADATA, requireAuthenticatedRequest } from "../../platform/http/principal.js";
import { ApiError } from "../../platform/http/api-error.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
export const platformSetupCodeSchema = setupCodeInputSchema.strict();
class PlatformSetupCodeDto extends createZodDto(platformSetupCodeSchema) {}
@Controller(PLATFORM_API_BASE_PATH)
export class PlatformController {
  constructor(private readonly database: DatabaseService, private readonly registry: SourceRegistry, private readonly setupCodes: SetupCodesService) {}
  @Post("setup-codes")
  @Header("Cache-Control", "no-store")
  @SetMetadata(PLATFORM_SCOPE_METADATA, "devices:create")
  async setupCode(@Req() request: object, @Body() body: PlatformSetupCodeDto) {
    const {scope, platform} = requireAuthenticatedRequest(request);
    if (!platform) throw new ApiError(401, "unauthorized", "Application access token required");
    const {sources, fileFilters} = canonicalMint(body);
    const minted = await this.setupCodes.mint(scope, body.deviceName ?? null, sources, normaliseFileFilters(fileFilters), platform.authorizationId);
    return {code: minted.code, expiresAt: minted.expiresAt.toISOString(), sources: minted.sources};
  }
  @Get("connections")
  @Header("Cache-Control", "no-store")
  @SetMetadata(PLATFORM_SCOPE_METADATA, "connections:read")
  async connections(@Req() request: object) {
    const {scope, principal} = requireAuthenticatedRequest(request);
    if (principal.kind !== "platform-application") throw new ApiError(401, "unauthorized", "Application access token required");
    const rows = await new ConnectionsRepository(this.database.db).list(scope);
    return {connections: rows.filter(row => row.state === "active" || row.state === "needs_reconnect").map(row => {const display = connectionName(row, this.registry); return {id: row.id, sourceType: row.sourceType, name: display.accountLabel ?? display.sourceName, status: row.state};})};
  }
}
