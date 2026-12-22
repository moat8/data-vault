import { Controller, Get, Req } from "@nestjs/common";
import { DEVICE_API_BASE_PATH, type InstructionsSnapshotWire } from "@moat8/contract";
import { requireDeviceCaller } from "./device-request.js";
import { InstructionsService } from "./instructions.service.js";

@Controller(DEVICE_API_BASE_PATH)
export class InstructionsController {
  constructor(private readonly instructions: InstructionsService) {}

  @Get("instructions")
  async snapshot(@Req() request: object): Promise<InstructionsSnapshotWire> {
    const { scope, connections, fileFilters } = requireDeviceCaller(request);
    return this.instructions.snapshot(scope, connections, fileFilters);
  }
}
