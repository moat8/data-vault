import { PlatformModule } from "../platform/platform.module.js";
import { Module } from "@nestjs/common";
import { BillingModule } from "../billing/billing.module.js";
import { AbandonedFlowsService } from "../connections/abandoned-flows.service.js";
import { ConnectionsModule } from "../connections/connections.module.js";
import { ConnectModule } from "../connections/connect.module.js";
import { IdentityModule } from "../identity/identity.module.js";
import { IngestionModule } from "../ingestion/ingestion.module.js";
import { VaultModule } from "../vault/vault.module.js";
import { HousekeepingCron } from "./housekeeping.cron.js";
import { HousekeepingService } from "./housekeeping.service.js";
import { LifecycleEmailsService } from "./lifecycle-emails.service.js";

/**
 * **Cron's composition** — `main.cron.ts`'s chores and the queue they run on.
 *
 * It owns no table, registers no
 * controller and decides nothing about the domain. It is the wiring one entrypoint needs, kept out
 * of the domain modules so that "what does cron run?" is one import list and one array.
 *
 * It imports `VaultModule` for `DeliveryBufferService` — the sweep is that service's, and the
 * ordering it protects (storage first, row second) belongs beside the Buffer rather than here — and
 * `AbandonedFlowsService`, for exactly the same reason: *which* repair an expired flow owes its
 * Connection is a fact about Connection states, and cron's job is to run a chore rather than to know
 * one. `ConnectionsModule` gives `HeldMessagesSweepService`, for the same reason: what a held
 * Telegram message's three days mean is the store's rule. The identity
 * chores and the deliveries' need no import at all: their repositories are plain classes over a
 * `DbExecutor`, not providers.
 *
 * ⚠ `AbandonedFlowsService` is **provided here**, though its file and its rule stay in
 * `modules/connections/` — `ConnectModule`'s shape. Its connect-funnel event names the Source's
 * `experimental` mark, which is `SourceRegistry`'s, and
 * `IngestionModule` imports `ConnectionsModule`, so only a module above both can hand it over.
 *
 * ⚠ `LifecycleEmailsService` is the one chore whose rule **lives** here: whom to remind
 * of what reads Accounts, Connections, Devices and the plan together, and belongs to no one of their
 * modules. `IdentityModule` is imported for its `LoopsService`; `AccountPlanService` comes from the
 * global `AccessModule`.
 */
@Module({
  imports: [PlatformModule, VaultModule, ConnectionsModule, IngestionModule, ConnectModule, BillingModule, IdentityModule],
  providers: [HousekeepingService, HousekeepingCron, AbandonedFlowsService, LifecycleEmailsService],
  exports: [HousekeepingService, HousekeepingCron],
})
export class HousekeepingModule {}
