import { Module } from "@nestjs/common";
import { DeliveryBufferService } from "./delivery-buffer.service.js";
import { FileDeliveryService } from "./file-delivery.service.js";
import { ManifestService } from "./manifest.service.js";
import { DurablePreparationQueue, PreparationQueue } from "./preparation-queue.js";
import { PulseService } from "./pulse.service.js";
import { ReconciliationService } from "./reconciliation.service.js";
import { DurableRefreshQueue, RefreshQueue } from "./refresh-queue.js";

/**
 * L4's Fixture Source calls
 * `ReconciliationService.reconcile` with no HTTP anywhere near it, and `ManifestService`,
 * `FileDeliveryService` and `PrepareService` are each callable the same way. A route that
 * reimplemented any of them would be the failure the split exists to prevent. `POST /api/device/prepare`
 * is composed in `PrepareModule`, above this one, because it reads the plugin's `prepare` declaration.
 *
 * And with it the Device API's five calls are complete.
 *
 * **It registers no controllers.** The three Device reads are routes on `VaultHttpModule`, above this
 * one, because a module graph brings every controller it reaches and most of the graph imports this
 * module [`vault-http.module.ts`].
 *
 * ## The two queue bindings, and why they are two
 *
 * It is swapped: both ports below are BullMQ-backed, each on its own queue — a Vault refresh on
 * `fan-out` (which enqueues the reads onto `refresh`, `refresh-long` or `refresh-experimental`), a
 * preparation on `prepare` (an experimental Source's on `refresh-experimental`)
 * — and their
 * **job ids are different on purpose** — a Vault refresh is keyed by the Vault, a preparation by
 * the unit of preparation [`refresh-jobs.ts`]. Collapsing them would either over-coalesce distinct
 * files or under-coalesce a Vault's reads.
 *
 * **This module enqueues; it does not consume.** The consumer is `RefreshModule`'s, started by
 * `main.worker.ts` — which is also why the arrow between them points that way: reading a Source
 * needs `IngestionModule`, which already depends on this one.
 */
@Module({
  providers: [
    ReconciliationService,
    DeliveryBufferService,
    ManifestService,
    FileDeliveryService,
    PulseService,
    { provide: PreparationQueue, useClass: DurablePreparationQueue },
    { provide: RefreshQueue, useClass: DurableRefreshQueue },
  ],
  exports: [
    ReconciliationService,
    DeliveryBufferService,
    ManifestService,
    FileDeliveryService,
    PreparationQueue,
    RefreshQueue,
    PulseService,
  ],
})
export class VaultModule {}
