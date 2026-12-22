import { Global, Module } from "@nestjs/common";
import { ASSISTANT_ROLE_REQUIRED, parseConfig } from "../../platform/config/config.schema.js";
import { ConfigService } from "../../platform/config/config.service.js";

/**
 * **The role's `ConfigService`, parsed against its own list**. Global and under the same token, so `DatabaseModule` and the grant guard
 * resolve it exactly as they resolve the app's — but it requires only `ASSISTANT_ROLE_REQUIRED`, so
 * the role boots on the variables its compose service names and never needs the rest of `.env`.
 * The app's `ConfigModule` must not be imported anywhere in this graph: its constructor parses
 * against the full list and would refuse the boot.
 */
@Global()
@Module({
  providers: [
    { provide: ConfigService, useFactory: (): ConfigService => ({ config: parseConfig(process.env, ASSISTANT_ROLE_REQUIRED) }) },
  ],
  exports: [ConfigService],
})
export class AssistantConfigModule {}
