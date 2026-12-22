import { Module } from "@nestjs/common";
import { IngestionModule } from "../ingestion/ingestion.module.js";
import { ConnectionsModule } from "./connections.module.js";
import { TelegramGateCheck } from "./telegram-gate-check.js";
import { TelegramWebhookController } from "./telegram-webhook.controller.js";
import { TelegramWebhookService } from "./telegram-webhook.service.js";

/**
 * **Receiving: where a push Source's provider delivers to us**.
 *
 * A composition module of its own, in `ConnectModule`'s shape and for its reason: the webhook reads
 * both Connections (the push-endpoint row, the received-content store) and Ingestion (the registry,
 * Telegram's update reader), and neither may read it, so it sits above both. It owns no table and
 * decides nothing about the domain. Not `ConnectModule` itself, whose job is the connect path.
 *
 * One route, `POST /api/telegram/webhook`, the fifth unauthenticated write
 * [`test/route-invariants.test.ts`]. It runs in the **api** role on any replica, with no queue and no
 * new process. The admin process boots the same module graph and so mounts it too, on a port outside
 * the ingress: harmless, and stated.
 */
@Module({
  imports: [ConnectionsModule, IngestionModule],
  controllers: [TelegramWebhookController],
  // The gate check is the webhook's one way to Telegram, after its store committed.
  providers: [TelegramWebhookService, TelegramGateCheck],
})
export class ReceiveModule {}
