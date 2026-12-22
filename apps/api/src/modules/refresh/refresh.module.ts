import { SlackArchiveService } from "../ingestion/sources/slack/archive.service.js";
import { Module } from "@nestjs/common";
import { ConnectionsModule } from "../connections/connections.module.js";
import { IngestionModule } from "../ingestion/ingestion.module.js";
import { VaultModule } from "../vault/vault.module.js";
import { RefreshConsumer } from "./refresh.consumer.js";
import { RefreshService } from "./refresh.service.js";
import { OcrRevisionService } from "./ocr-revision.service.js";

/**
 * **The `fan-out`, `refresh`, `refresh-long`, `refresh-experimental` and `prepare` queues' consuming half** — `main.worker.ts`'s work, composed.
 *
 * It owns no table, registers no controller and defines
 * no vocabulary. It exists because the *producer* and the *consumer* of a refresh sit on opposite
 * sides of the module graph — `POST /api/device/pulse` enqueues from `VaultModule`, and reading a Source
 * needs `IngestionModule`, which imports `ConnectionsModule`, which imports `VaultModule`. Putting
 * the consumer inside `VaultModule` would close that ring; putting it here leaves the arrows
 * pointing one way.
 *
 * Nothing here starts on its own [see `RefreshConsumer.start`]: all four entrypoints share this
 * graph, and which processes consume is a deployment decision, not a side effect of importing.
 */
@Module({
  imports: [VaultModule, IngestionModule, ConnectionsModule],
  providers: [RefreshService, RefreshConsumer, SlackArchiveService, OcrRevisionService],
  exports: [RefreshService, RefreshConsumer, SlackArchiveService],
})
export class RefreshModule {}
