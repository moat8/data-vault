import { Module } from "@nestjs/common";
import { BillingModule } from "./modules/billing/billing.module.js";
import { AccountAnalyticsObjections } from "./modules/identity/account-analytics-objections.js";
import { AnalyticsModule } from "./platform/analytics/analytics.module.js";
import { ConfigModule } from "./platform/config/config.module.js";
import { DatabaseModule } from "./platform/db/database.module.js";
import { MetricsModule } from "./platform/metrics/metrics.module.js";
import { QueueModule } from "./platform/queue/queue.module.js";
import { StorageModule } from "./platform/storage/storage.module.js";

// Billing operations need Connection cleanup, but never Source discovery or import probes.
@Module({
  imports: [
    ConfigModule,
    MetricsModule,
    DatabaseModule,
    // Preserve AppModule's shutdown order: queues, analytics, then the database.
    AnalyticsModule.forRoot(AccountAnalyticsObjections),
    StorageModule,
    QueueModule,
    BillingModule,
  ],
})
export class BillingOperatorModule {}
