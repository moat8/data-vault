import { BillingWorker } from "./billing.worker.js";
import { BillingOperatorService } from "./billing-operator.service.js";
import { ConnectionsModule } from "../connections/connections.module.js";
import { IdentityModule } from "../identity/identity.module.js";
import { Module } from "@nestjs/common";
import { AccessModule } from "./access.module.js";
import {
  BillingController,
  BillingPublicController,
} from "./billing.controller.js";
import { BillingService } from "./billing.service.js";
import { BillingReconciliation } from "./billing.reconciliation.js";
import { PaddleWebhookController } from "./billing.webhook.js";
import { PaddleClient } from "./paddle.js";
import { PaymentAnnouncementsService } from "./payment-announcements.service.js";
@Module({
  imports: [AccessModule, ConnectionsModule, IdentityModule],
  controllers: [
    BillingController,
    BillingPublicController,
    PaddleWebhookController,
  ],
  providers: [
    BillingWorker,
    BillingOperatorService,
    BillingService,
    BillingReconciliation,
    PaddleClient,
    PaymentAnnouncementsService,
  ],
  exports: [
    BillingWorker,
    BillingOperatorService,
    BillingService,
    BillingReconciliation,
    PaddleClient,
    PaymentAnnouncementsService,
  ],
})
export class BillingModule {}
