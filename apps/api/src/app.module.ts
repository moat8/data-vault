import { PlatformModule } from "./modules/platform/platform.module.js";
import { PlatformTokenAuthenticator } from "./modules/platform/platform-authenticator.js";
import { PLATFORM_AUTHENTICATOR } from "./platform/http/principal.js";
import { BillingModule } from "./modules/billing/billing.module.js";
import { AccessModule } from "./modules/billing/access.module.js";
import { AccountDeletionInterceptor } from "./modules/billing/access.interceptor.js";
import { Module } from "@nestjs/common";
import { APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { ConnectModule } from "./modules/connections/connect.module.js";
import { ConnectionsModule } from "./modules/connections/connections.module.js";
import { ReceiveModule } from "./modules/connections/receive.module.js";
import { DashboardModule } from "./modules/dashboard/dashboard.module.js";
import { ExportModule } from "./modules/export/export.module.js";
import { HousekeepingModule } from "./modules/housekeeping/housekeeping.module.js";
import { AccountAnalyticsObjections } from "./modules/identity/account-analytics-objections.js";
import { DeviceTokenAuthenticator } from "./modules/identity/device-token.authenticator.js";
import { IngestionModule } from "./modules/ingestion/ingestion.module.js";
import { IdentityModule } from "./modules/identity/identity.module.js";
import { RefreshModule } from "./modules/refresh/refresh.module.js";
import { SessionService } from "./modules/identity/session.service.js";
import { PrepareModule } from "./modules/vault/prepare.module.js";
import { VaultHttpModule } from "./modules/vault/vault-http.module.js";
import { VaultModule } from "./modules/vault/vault.module.js";
import { AnalyticsModule } from "./platform/analytics/analytics.module.js";
import { ConfigModule } from "./platform/config/config.module.js";
import { ConfigService } from "./platform/config/config.service.js";
import { DatabaseModule } from "./platform/db/database.module.js";
import { MetricsModule } from "./platform/metrics/metrics.module.js";
import { QueueModule, QueueService } from "./platform/queue/queue.module.js";
import { DownloadController } from "./platform/download.controller.js";
import { HealthController } from "./platform/health.controller.js";
import { ClientVersionFloorGuard } from "./platform/http/client-version.guard.js";
import { PrincipalGuard } from "./platform/http/principal.guard.js";
import { RATE_LIMITER, type RateLimiter, selectRateLimiter } from "./platform/http/rate-limit.js";
import { RateLimitInterceptor } from "./platform/http/rate-limit.interceptor.js";
import { bindBearerAuthenticator, bindSessionAuthenticator } from "./platform/http/principal.js";
import { StorageModule } from "./platform/storage/storage.module.js";

/**
 * Shared by all four entrypoints  — they differ in whether an
 * HTTP server is opened and which port it listens on, not in which module graph they run.
 *
 * `modules/identity` (Account, Vault,
 * sessions, Google sign-in), `modules/vault` (the Manifest, the Delivery Buffer, reconciliation),
 * `modules/connections` (custody and the four-state lifecycle), `modules/ingestion` (the Source
 * Runtime and the plugin registry) and `modules/export` (the Exporter).
 */
@Module({
  // `DatabaseModule`, `StorageModule` and `QueueModule` open no connection, no bucket and no Redis
  // until something asks for one [database.module.ts, storage.module.ts, queue.module.ts], so
  // `/health` still answers with none of them configured — L0a's criterion survives L0b and L3
  // alike.
  //
  // `RefreshModule` and `HousekeepingModule` are the two consuming halves, and they are in the
  // shared graph because all four entrypoints share one. **Neither starts anything on import**:
  // `main.worker.ts` calls `RefreshConsumer.start()` and `main.cron.ts` calls
  // `HousekeepingCron.start()`, so which processes consume is a deployment decision rather than a
  // side effect — an api replica cannot become a worker by being deployed.
  //
  // *"there is no `/api/oauth/callback` and no connect route"*. It sits above
  // `ConnectionsModule` and `IngestionModule` because it reads both and neither may read it; that
  // file argues the arrow. It registers the connect routes and the one `@Public()` callback, which
  // `test/route-invariants.test.ts` names as the **third** unauthenticated write.
  //
  // `DashboardModule` is the sixth entry and it is **not** a sixth domain module: it is the
  // Dashboard API's JSON surface (`/api/dashboard/*`), whose reads are shaped like screens and therefore
  // cut across three of the five domains. It owns no domain logic — see its
  // own doc comment for the seam and for what pass 2 still owes it.
  imports: [
    AccessModule,
    ConfigModule,
    BillingModule,
    MetricsModule,
    // **Above `AnalyticsModule`, on purpose**: the sender asks the
    // database who has objected before every batch, its last one included, so the pool closes after it.
    DatabaseModule,
    // **Above `QueueModule`, on purpose**: Nest runs the global modules' shutdown
    // hooks in reverse import order, so analytics flushes only after BullMQ has drained and a read
    // finishing in the drain still has its events sent. `test/analytics-in-app.test.ts` holds both
    // orders. The objection check is bound here because it reads `accounts`, which `platform/` may not.
    AnalyticsModule.forRoot(AccountAnalyticsObjections),
    StorageModule,
    QueueModule,
    IdentityModule,
    VaultModule,
    VaultHttpModule,
    ConnectionsModule,
    ConnectModule,
    // Where Telegram delivers: one `@Public()` route, the fifth
    // unauthenticated write, above Connections and Ingestion for `ConnectModule`'s reason.
    ReceiveModule,
    ExportModule,
    IngestionModule,
    // `POST /api/device/prepare`, above Vault and Ingestion: it reads a plugin's `prepare` declaration.
    PrepareModule,
    RefreshModule,
    HousekeepingModule,
    DashboardModule,
    PlatformModule,
  ],
  // `DownloadController` sits beside `HealthController` for the same reason: neither is a
  // domain module, both are `@Public()`, and `GET /api/download/{mac,windows}` reads only `ConfigService`.
  controllers: [HealthController, DownloadController],
  // **The composition root, and the only place the guard is wired**.
  //
  // `APP_GUARD` here rather than `app.useGlobalGuards(...)` in each entrypoint: the guard is then
  // part of the module graph every entrypoint shares, so default-deny cannot be lost by an
  // entrypoint that forgot a line. It is also the only way the guard gets DI, which it needs —
  // it resolves sessions through `IdentityModule`'s own `SessionService`.
  //
  // The two authenticator bindings live here because `platform/` does not import `modules/`
  // [see `platform/http/principal.ts`]. Both are typed, so an implementation whose `authenticate`
  // drifted from the interface fails `pnpm typecheck` rather than the first request. And
  // nothing else about this graph moved.
  //
  // `ClientVersionFloorGuard` is the second global guard. It is registered beside the
  // principal guard rather than inside it because it decides something else entirely — whether this
  // *client build* may talk to this server at all — and Nest applies every `APP_GUARD` in the graph,
  // so the two coexist rather than compete.
  providers: [
    { provide: APP_INTERCEPTOR, useClass: AccountDeletionInterceptor },
    { provide: APP_GUARD, useClass: PrincipalGuard },
    { provide: APP_GUARD, useClass: ClientVersionFloorGuard },
    // **The rate limit, and the one thing in this list that is not a guard**. It is an
    // interceptor because half of what it counts is an *outcome* — a refused Setup code — and a
    // guard runs before there is one. `platform/http/rate-limit.interceptor.ts` argues that at
    // length; what belongs here is that it is registered the same way the guards are, in the graph
    // every entrypoint shares, so a limit cannot be lost by an entrypoint that forgot a line.
    { provide: APP_INTERCEPTOR, useClass: RateLimitInterceptor },
    {
      provide: RATE_LIMITER,
      inject: [ConfigService, QueueService],
      useFactory: (config: ConfigService, queues: QueueService): RateLimiter =>
        selectRateLimiter(config, queues),
    },
    {provide: PLATFORM_AUTHENTICATOR, useExisting: PlatformTokenAuthenticator},
    bindSessionAuthenticator(SessionService),
    bindBearerAuthenticator(DeviceTokenAuthenticator),
  ],
})
export class AppModule {}
