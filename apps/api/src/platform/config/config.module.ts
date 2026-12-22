import { Global, Module } from "@nestjs/common";
import { ConfigService } from "./config.service.js";

/**
 * `platform/` is cross-cutting infrastructure the five domain modules consume, never the
 * reverse. Global so every module gets `ConfigService` without
 * re-importing it.
 */
@Global()
@Module({
  providers: [ConfigService],
  exports: [ConfigService],
})
export class ConfigModule {}
