import { QuotaSelectionService } from "../connections/quota-selection.service.js";
import { PlatformModule } from "../platform/platform.module.js";
import { DashboardAppsController } from "./dashboard-apps.controller.js";
import { RefreshModule } from "../refresh/refresh.module.js";
import { SlackHistoryService } from "./slack-history.service.js";
import { SlackHistoryController } from "./slack-history.controller.js";
import { Module } from "@nestjs/common";
import { ConnectModule } from "../connections/connect.module.js";
import { ConnectionsModule } from "../connections/connections.module.js";
import { IdentityModule } from "../identity/identity.module.js";
import { IngestionModule } from "../ingestion/ingestion.module.js";
import { VaultModule } from "../vault/vault.module.js";
import { DashboardAccountController } from "./dashboard-account.controller.js";
import { DashboardAccountService } from "./dashboard-account.service.js";
import { DashboardAnalyticsController } from "./dashboard-analytics.controller.js";
import { DashboardVaultsController } from "./dashboard-vaults.controller.js";
import { VaultDeletionService } from "./vault-deletion.service.js";
import { DashboardConnectionsController } from "./dashboard-connections.controller.js";
import { DashboardConnectionsService } from "./dashboard-connections.service.js";
import { DashboardDevicesController } from "./dashboard-devices.controller.js";
import { DashboardDevicesService } from "./dashboard-devices.service.js";

/**
 * **The Dashboard API's JSON surface — `/api/dashboard/*`, in one folder**.
 *
 * ## Why this is a module and not five handlers spread across the domain modules
 *
 * There is no "dashboard" in the
 * domain. So `GET /api/dashboard/connections` reads `connections`, `manifest_files`
 * and `vaults` to answer one question, and `GET /api/dashboard/account` reads `accounts`, `connections`
 * and the Source registry to answer another. A screen-shaped read has no single domain to live in.
 *
 * The rejected alternative was scattering these routes into the modules whose rows they touch,
 * which was tried in miniature and is why this move happened: `POST /setup-codes` lived in
 * `modules/identity` and `GET /api/dashboard/connections` would have had to pick between two modules,
 * leaving "what does `/api/dashboard/*` serve?" unanswerable from any one place — the question the route
 * inventory exists to make answerable.
 *
 * The seam this keeps honest is that the surface owns **no domain logic**. Every write below is a
 * call into the module that owns the machine: disconnecting is `ConnectionLifecycleService`'s
 * (which purges the Manifest slice, expires the Buffer objects and bumps the version in one
 * transaction), minting is `SetupCodesService`'s, revoking is `DevicesRepository`'s. If any of them
 * were reimplemented here, this module would be the god-file the architecture exists to avoid.
 *
 * ## What is deliberately not here
 *
 * **`GET /api/dashboard/catalog`, `POST /api/dashboard/connections`, the reconnect route and credential
 * editing.** They are pass 2's [map, *Build order*]. `step-up.operations.ts` already
 * carries `connect-connection` with `route: null`, and filling that field in is the one-line
 * registration when it lands.
 *
 * `/api/auth/*` stays in `modules/identity`: those are browser *navigations*, not XHR, they
 * collide with no SPA route, and `/api/auth/google/callback` is a redirect URI registered with Google.
 *
 * ## Why `VaultModule` is imported, when the surface owns no domain logic
 *
 * For **`RefreshQueue`, and only for its read-only `statesFor`** — the card's `reading` bit is derived
 * from job presence and from no column. That is the rule above holding rather than bending: the queue's port is the module that owns
 * it, and this surface consumes it instead of reaching into BullMQ with a job id of its own
 * spelling, which is exactly the reimplementation the seam forbids. `VaultModule` already exports
 * the port for `PulseService`'s sake, so nothing is exported for the dashboard's benefit.
 */
@Module({
  imports: [PlatformModule, ConnectionsModule, ConnectModule, IdentityModule, IngestionModule, VaultModule, RefreshModule],
  controllers: [
    DashboardAppsController,
    DashboardConnectionsController,
    SlackHistoryController,
    DashboardDevicesController,
    DashboardAccountController,
    DashboardAnalyticsController,
    DashboardVaultsController,
  ],
  providers: [QuotaSelectionService, SlackHistoryService, DashboardConnectionsService, DashboardDevicesService, DashboardAccountService, VaultDeletionService],
})
export class DashboardModule {}
