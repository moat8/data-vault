import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AuthController } from "./auth.controller.js";
import { DeviceApiController } from "./device-api.controller.js";
import { EmailSignInMailer } from "./email-sign-in.mailer.js";
import { EmailSignInRateLimit } from "./email-sign-in-rate-limit.js";
import { EmailSignInService } from "./email-sign-in.service.js";
import { StepUpEmailService } from "./step-up-email.service.js";
import { GoogleOidcService } from "./google-oidc.service.js";
import { LoopsService } from "./loops.service.js";
import { ReconnectNotices } from "./reconnect-notices.service.js";
import { VaultsService } from "./vaults.service.js";
import { RegistrationRateLimit } from "./registration-rate-limit.js";
import { SessionService } from "./session.service.js";
import { SetupCodesService } from "./setup-codes.service.js";
import { SignInService } from "./sign-in.service.js";
import { StepUpGuard } from "./step-up.guard.js";

/**
 * And, as
 * of L2, Devices. Setup codes, redemption, the bearer token and its revocation. **No membership**,
 * no roles, no invites; the tenant is one Account.
 *
 * **Devices live here rather than in a `modules/devices/`**.
 *
 * **The two dashboard-facing Device routes are no longer here.** `POST /setup-codes` and
 * `POST /devices/:deviceId/revoke` moved to `modules/dashboard` and took the `/api/dashboard/*`
 * prefix with them  — the surface is one folder, and the *machine* those routes drive
 * stayed put: `SetupCodesService` and `DevicesRepository` are unchanged and still live here. What
 * remains in this module's controllers is the Device API's own surface (`DeviceApiController`) and
 * `/api/auth/*`, which does not move because those are browser navigations and one of them is a
 * redirect URI registered with Google.
 *
 * And
 * the session controls act on the rows it issues. `SetupCodesService` is exported because the
 * dashboard's mint route now lives in another module and minting is still enrollment's. The
 * repositories are not exported and not providers: they are plain classes constructed over a
 * `DbExecutor`, so the sign-in transaction can build them over its `tx`. `ReconnectNotices` is
 * exported for `ConnectionsModule`, whose state machine sends it when a Connection breaks.
 *
 * **`StepUpGuard` is registered `APP_GUARD` — application-wide, from here**. It is global rather than per-controller because the
 * gated operations of later layers (Setup codes, Connections, account deletion) live in other
 * modules, and a guard those modules had to remember to apply would be a guard they could forget.
 * It is registered *here*, in the module that owns sessions, because the window it enforces is a
 * property of the session row. Nest applies every `APP_GUARD` in the graph.
 *
 * `RegistrationRateLimit` is a provider so it is one instance per process — a limiter constructed
 * per request would count to one forever. `EmailSignInRateLimit` is one for exactly
 * the same reason, and `EmailSignInMailer` because it keeps the SMTP connection pool nodemailer
 * builds on first use.
 *
 * **Sign-in by email is this module's, not a sixth domain module**: it is a second way into
 * the same Account, resolved by the same `SignInService` and ending in the same `SessionService`
 * row. A `modules/email-sign-in/` would have owned one controller method and borrowed everything
 * else from here.
 */
@Module({
  controllers: [AuthController, DeviceApiController],
  providers: [
    GoogleOidcService,
    SignInService,
    SessionService,
    SetupCodesService,
    RegistrationRateLimit,
    EmailSignInService,
    StepUpEmailService,
    EmailSignInMailer,
    EmailSignInRateLimit,
    LoopsService,
    ReconnectNotices,
    VaultsService,
    { provide: APP_GUARD, useClass: StepUpGuard },
  ],
  exports: [SessionService, SetupCodesService, LoopsService, ReconnectNotices, VaultsService],
})
export class IdentityModule {}
