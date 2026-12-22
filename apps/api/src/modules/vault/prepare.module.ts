import { Module } from "@nestjs/common";
import { IngestionModule } from "../ingestion/ingestion.module.js";
import { PrepareController } from "./prepare.controller.js";
import { PrepareService } from "./prepare.service.js";
import { VaultModule } from "./vault.module.js";

/**
 * **`POST /api/device/prepare`, composed above `VaultModule` and `IngestionModule`**, in `ReceiveModule`'s shape and for its reason.
 *
 * A miss's unit of preparation is decided by the Source's `prepare` declaration, which lives on the
 * plugin in `SourceRegistry`. `IngestionModule` already depends on `VaultModule` (through
 * `ConnectionsModule`), so the service that reads the declaration cannot live inside `VaultModule`
 * without closing that ring. It owns no table and no logic of its own beyond that.
 */
@Module({
  imports: [VaultModule, IngestionModule],
  controllers: [PrepareController],
  providers: [PrepareService],
})
export class PrepareModule {}
