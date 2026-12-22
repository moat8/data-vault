import { Controller, Get, Header, HttpCode, Param, Post, Req } from "@nestjs/common";
import { DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { DatabaseService } from "../../platform/db/database.module.js";
import { requireSessionRequest } from "../../platform/http/principal.js";
import { OauthService } from "../platform/oauth.service.js";
import { OwnerApplicationsRepository } from "../platform/owner-applications.repository.js";
import { isUuid } from "../../platform/db/uuid.js";
import { ApiError } from "../../platform/http/api-error.js";

@Controller(`${DASHBOARD_API_BASE_PATH}/apps`)
export class DashboardAppsController {
  constructor(private readonly database: DatabaseService, private readonly oauth: OauthService) {}

  @Get()
  @Header("Cache-Control", "no-store")
  async list(@Req() request: object) {
    const {session, scope} = requireSessionRequest(request);
    const apps = await new OwnerApplicationsRepository(this.database.db, this.oauth.store).list(scope, session.accountId);
    return {apps: apps.map(app => ({...app, createdAt: app.createdAt.toISOString()}))};
  }

  @Post(":clientId/revoke")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async revoke(@Req() request: object, @Param("clientId") clientId: string) {
    const {session, scope} = requireSessionRequest(request);
    if (!isUuid(clientId)) throw new ApiError(400, "validation_failed", "Invalid application id");
    await new OwnerApplicationsRepository(this.database.db, this.oauth.store).revoke(scope, session.accountId, clientId);
    return {revoked: true};
  }
}
