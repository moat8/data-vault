import { Global, Module } from "@nestjs/common";
import { SourceWorkPolicy } from "./source-work-policy.js";
import { AccountPlanService } from "./access.service.js";

@Global()
@Module({providers: [AccountPlanService, SourceWorkPolicy], exports: [AccountPlanService, SourceWorkPolicy]})
export class AccessModule {}
