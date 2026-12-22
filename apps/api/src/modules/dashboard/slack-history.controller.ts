import { Body, Controller, HttpCode, Param, Post, Req } from "@nestjs/common";
import { DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { requireSessionRequest } from "../../platform/http/principal.js";
import { SlackHistoryService } from "./slack-history.service.js";
import { requireConnectionId } from "../connections/connections.controller.js";

export const rereadHistorySchema = z.strictObject({ requestId: z.uuid().optional() }).default({});
export class RereadHistoryDto extends createZodDto(rereadHistorySchema) {}

@Controller(DASHBOARD_API_BASE_PATH)
export class SlackHistoryController {
  constructor(private readonly history: SlackHistoryService) {}

  @Post("connections/:id/reread-history")
  @HttpCode(202)
  async reread(@Req() request: object, @Param("id") id: string, @Body() body: RereadHistoryDto) {
    const { scope } = requireSessionRequest(request);
    return this.history.accept(scope, requireConnectionId(id), body.requestId);
  }
}
