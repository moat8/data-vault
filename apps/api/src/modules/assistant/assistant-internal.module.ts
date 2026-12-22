import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { DatabaseModule } from "../../platform/db/database.module.js";
import { SourceCatalog } from "../ingestion/source-catalog.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { AssistantConfigModule } from "./assistant-config.module.js";
import { AssistantGrantGuard } from "./assistant-grant.guard.js";
import { AssistantInternalController } from "./assistant-internal.controller.js";

/**
 * **The role's whole module graph**: its own
 * config, the database, and the Source catalog for display names (which reads no secret). No queue,
 * no storage, no ingestion runtime, no analytics — nothing whose boot asks for a key the role is not
 * given. `test/assistant-internal-role.test.ts` boots it on the role's own variables.
 */
@Module({
  imports: [AssistantConfigModule, DatabaseModule],
  controllers: [AssistantInternalController],
  providers: [SourceRegistry, SourceCatalog, { provide: APP_GUARD, useClass: AssistantGrantGuard }],
})
export class AssistantInternalModule {}
