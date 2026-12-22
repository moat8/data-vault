import { SourceOperationsController } from "./source-operations.controller.js";
import { SourceOperationsService } from "./source-operations.service.js";
import { SourceOperationAdmission } from "./source-operation-admission.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { QueueService } from "../../platform/queue/queue.module.js";
import { RATE_LIMITER, selectRateLimiter } from "../../platform/http/rate-limit.js";
import { Module } from "@nestjs/common";
import { ConnectionsModule } from "../connections/connections.module.js";
import { IngestionModule } from "../ingestion/ingestion.module.js";
import { OauthService } from "./oauth.service.js";
import { OauthController } from "./oauth.controller.js";
import { PlatformController } from "./platform.controller.js";
import { PlatformTokenAuthenticator } from "./platform-authenticator.js";
import { IdentityModule } from "../identity/identity.module.js";
@Module({imports: [IdentityModule, ConnectionsModule, IngestionModule], controllers: [OauthController, PlatformController, SourceOperationsController], providers: [{provide: RATE_LIMITER, inject: [ConfigService, QueueService], useFactory: selectRateLimiter}, OauthService, PlatformTokenAuthenticator, SourceOperationsService, SourceOperationAdmission], exports: [OauthService, PlatformTokenAuthenticator]})
export class PlatformModule {}
