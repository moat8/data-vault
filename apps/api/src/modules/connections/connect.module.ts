import { Module } from "@nestjs/common";
import { IngestionModule } from "../ingestion/ingestion.module.js";
import { RefreshModule } from "../refresh/refresh.module.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { type RateLimiter, selectRateLimiter } from "../../platform/http/rate-limit.js";
import { QueueService } from "../../platform/queue/queue.module.js";
import { ConnectService, DATABASE_PROBE_LIMITER } from "./connect.service.js";
import { ConnectionsModule } from "./connections.module.js";
import { ConnectionsController } from "./connections.controller.js";
import { MicrosoftAdminConsentController } from "./microsoft-admin-consent.controller.js";
import { OauthCallbackController } from "./oauth-callback.controller.js";
import { OauthFlowService } from "./oauth-flow.service.js";
import { TelegramAdmissionsController } from "./telegram-admissions.controller.js";
import { TelegramAdmissionsService } from "./telegram-admissions.service.js";
import { TelegramGroupLeave } from "./telegram-group-leave.js";
import { TelegramPairingController } from "./telegram-pairing.controller.js";
import { TelegramPairingService } from "./telegram-pairing.service.js";
import { VaultSshKeyController } from "./vault-ssh-key.controller.js";

/**
 * **The connect path's wiring**  — its routes and the services behind them, each
 * listed below; `test/route-invariants.test.ts` holds the count.
 *
 * ## Why this is a module of its own rather than controllers on `ConnectionsModule`
 *
 * Because of the arrow. `IngestionModule` imports `ConnectionsModule` — the Source Runtime needs the
 * lifecycle and the credential store — and the connect path needs to go the **other** way: it
 * resolves plugins from `SourceRegistry`, builds sessions through `SourceRuntime`, and generates
 * config schemas through `SourceCatalog`. Hanging these controllers on `ConnectionsModule` would
 * make that a cycle, and `forwardRef` would hide a real fact about the design rather than express
 * one.
 *
 * So the composition sits **above both**, in the same shape `RefreshModule` and `HousekeepingModule`
 * already have. it owns no table and decides nothing about the
 * domain. but the wiring one surface needs, kept out of the domain modules so that *"what does the
 * connect path reach?"* is one import list. The files live under `modules/connections/` because that
 * is whose domain they are; only the `@Module` is separate.
 *
 * ## What it registers, and the one route that is not like the others
 *
 * **Seven** session-authenticated Dashboard routes on `ConnectionsController` —
 * `GET /api/dashboard/catalog`, `POST /api/dashboard/connections`,
 * `GET /api/dashboard/connections/:id/config`, `PUT /api/dashboard/connections/:id/config`,
 * `GET /api/dashboard/connections/:id/browse`, `POST /api/dashboard/connections/:id/reauthorize`,
 * `POST /api/dashboard/connections/:id/disconnect` — and `OauthCallbackController`'s single `@Public()`
 * `GET /api/oauth/callback`, **the third unauthenticated write**. Eight in total, and
 * `test/route-invariants.test.ts` names every one of them. They are two controllers rather than one
 * precisely because of that last route: a
 * class-level `@Public()` cannot happen by accident when the public route is the only member of its
 * own class, and the route table reads as two different things because they are two different things
 * [`test/route-invariants.test.ts`, `test/no-state-changing-get.test.ts`].
 *
 * **And the pairing routes**: `GET` and `POST
 * /api/dashboard/connections/:id/pairing` on `TelegramPairingController`, whose service joins the
 * Telegram Source's pairing code and link (Ingestion) with the store's bot row (Connections) — this
 * module's reason for existing, one surface further on. And the group list's read, `GET
 * /api/dashboard/connections/:id/admissions` on `TelegramAdmissionsController`, for the same reason. the
 * store's rows with the Telegram Source's sentences.
 *
 * **And the Vault key routes**: ensure, read, regenerate and retire
 * under `/api/dashboard/vault/ssh-key`, on `VaultSshKeyController`. Its service is `ConnectionsModule`'s
 * (the key is sealed by that module's custody); the controller is here because `ConnectionsModule`
 * registers none, and because the tunnelled create on this module's connect path ensures the key before
 * it dials (§17 C48).
 *
 * **And `RefreshModule`, for one call**: a first connect enqueues the Connection's first read through
 * `RefreshService.requestReadAfterConnect`, which owns the lane and the switched-off check the
 * fan-out already makes. `RefreshModule` sits above Vault and Ingestion and imports nothing of this
 * module's, so the arrow still points one way.
 */
@Module({
  imports: [ConnectionsModule, IngestionModule, RefreshModule],
  controllers: [
    ConnectionsController,
    OauthCallbackController,
    MicrosoftAdminConsentController,
    TelegramPairingController,
    TelegramAdmissionsController,
    VaultSshKeyController,
  ],
  providers: [
    OauthFlowService,
    ConnectService,
    TelegramPairingService,
    TelegramAdmissionsService,
    TelegramGroupLeave,
    // The database probe's per-Account window, on the same
    // shared counter the interceptor's list uses — a limiter inside the service, not a route policy.
    {
      provide: DATABASE_PROBE_LIMITER,
      inject: [ConfigService, QueueService],
      useFactory: (config: ConfigService, queues: QueueService): RateLimiter => selectRateLimiter(config, queues),
    },
  ],
  exports: [OauthFlowService, ConnectService],
})
export class ConnectModule {}
