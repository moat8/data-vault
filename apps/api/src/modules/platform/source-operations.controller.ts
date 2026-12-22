import { Controller, Get, Post, Param, Req, SetMetadata, HttpCode, Body, Res } from "@nestjs/common";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PLATFORM_API_BASE_PATH } from "@moat8/contract";
import { PLATFORM_SCOPE_METADATA } from "../../platform/http/principal.js";
import { SourceOperationsService } from "./source-operations.service.js";

class NativeOperationBody { static readonly wireNative = true; }
@Controller(`${PLATFORM_API_BASE_PATH}/source-connections`)
@SetMetadata(PLATFORM_SCOPE_METADATA, "sources:execute")
@SetMetadata("moat8:wire-native", true)
export class SourceOperationsController {
  constructor(private readonly operations: SourceOperationsService) {}
  @Get()
  connections(@Req() req: IncomingMessage) {return this.operations.connections(req);}
  @Get(":connectionId/operations")
  catalog(@Req() req: IncomingMessage, @Param("connectionId") id: string) {return this.operations.catalog(req, id);}
  @Get(":connectionId/operations/:operationId/attempts/:attemptId")
  async status(@Req() req: IncomingMessage, @Param("connectionId") id: string, @Param("operationId") operationId: string, @Param("attemptId") attemptId: string, @Res({passthrough: true}) res: ServerResponse) {
    const result = await this.operations.status(req, id, operationId, attemptId);
    if (result.state === "in_progress") {res.statusCode = 202; res.setHeader("Retry-After", "1");}
    return result;
  }
  @Post(":connectionId/operations/:operationId")
  @HttpCode(200)
  async invoke(@Req() req: IncomingMessage, @Param("connectionId") id: string, @Param("operationId") operationId: string, @Body() body: NativeOperationBody, @Res({passthrough: true}) res: ServerResponse) {
    try {
      const result = await this.operations.invoke(req, id, operationId, body);
      if (result.state === "in_progress") {res.statusCode = 202; res.setHeader("Retry-After", "1");}
      return result;
    }
    catch (error) {if (!res.writableEnded) throw error;}
  }
}
