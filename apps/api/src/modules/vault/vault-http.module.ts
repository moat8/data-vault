import { ConnectionsModule } from "../connections/connections.module.js";
import { IngestionModule } from "../ingestion/ingestion.module.js";
import { InstructionsController } from "./instructions.controller.js";
import { InstructionsService } from "./instructions.service.js";
import { Module } from "@nestjs/common";
import { FilesController } from "./files.controller.js";
import { ManifestController } from "./manifest.controller.js";
import { PulseController } from "./pulse.controller.js";
import { VaultModule } from "./vault.module.js";

/**
 * **The Device API's three Vault reads, as routes** — `GET /api/device/manifest`,
 * `GET /api/device/files/download` and `POST /api/device/pulse` over `VaultModule`'s services.
 *
 * A module of its own so that `VaultModule` registers no controllers, the same decision
 * `ConnectionsModule` made for the connect path (`connect.module.ts`). Half the graph imports
 * `VaultModule` — `ConnectionsModule`, `IngestionModule` through it, `DashboardModule` — and a
 * module graph brings every controller it reaches. The assistant's internal role
 * (`main.assistant.ts`) needs `IngestionModule` for two reads; with the controllers on
 * `VaultModule` it would also have answered file downloads.
 */
@Module({
  imports: [VaultModule, IngestionModule, ConnectionsModule],
  controllers: [ManifestController, FilesController, PulseController, InstructionsController],
  providers: [InstructionsService],
})
export class VaultHttpModule {}
