import { Controller, Get, Injectable, Module, Post } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ConfigModule } from "../config/config.module.js";
import { ConfigService } from "../config/config.service.js";
import { readCookie } from "./cookies.js";
import { PrincipalGuard } from "./principal.guard.js";
import { Public } from "./public.decorator.js";
import { bindBearerAuthenticator, bindSessionAuthenticator, PLATFORM_AUTHENTICATOR } from "./principal.js";
import type { BearerAuthenticator, BearerPrincipal, PlatformAuthenticator, SessionAuthenticator, SessionPrincipal } from "./principal.js";

/**
 * Test-only scaffolding, following `wire-contract-probe.ts` exactly: a module
 * under `src/` that **no entrypoint imports**, existing so a test can boot a real Nest HTTP server
 * and drive the real `PrincipalGuard` end to end.
 *
 *  A state-changing request needs a `POST`, and a Device-token request needs an issuer
 * for Device tokens. Rather than assert the guard's CSRF policy by reading it,
 * this module gives it a `POST` to defend and a bearer token that resolves, and
 * `test/csrf-guard.test.ts` fires real requests at both.
 *
 * **What is faked here and what that costs.** A fixed cookie stands in for a Session row and a
 * fixed bearer for a Device token; Platform authentication always denies in this CSRF-only probe. Everything
 * that decides the outcome — `PrincipalGuard`, the `Origin` policy, the double-submit token, the
 * error envelope, the pipes and the filter — is the production code, wired through the same
 * `APP_GUARD` provider `app.module.ts` uses. What is *not* proven here is that the real app wires
 * that guard in: `test/route-invariants.test.ts` proves that, against the real entrypoint.
 */

export const PROBE_SESSION_TOKEN = "probe-session-token";
export const PROBE_SESSION_ID = "019fcd00-0000-7000-8000-000000005e55";
export const PROBE_SESSION_VAULT_ID = "019fcd00-0000-7000-8000-00000000a001";
export const PROBE_DEVICE_TOKEN = "probe-device-token";
export const PROBE_DEVICE_ID = "019fcd00-0000-7000-8000-00000000d001";
export const PROBE_DEVICE_VAULT_ID = "019fcd00-0000-7000-8000-00000000a002";

/**
 * A bearer token that authenticates and then resolves to a tenant that is not one — the shape of
 * "scope cannot be resolved". The guard must deny it rather than continue with a
 * principal it could not scope, and `csrf-guard.test.ts` fires it at a route to prove the handler
 * never runs.
 */
export const PROBE_UNSCOPABLE_TOKEN = "probe-token-with-no-resolvable-vault";

@Injectable()
class ProbeSessionAuthenticator implements SessionAuthenticator {
  readonly #config: ConfigService;

  constructor(config: ConfigService) {
    this.#config = config;
  }

  async authenticate(cookieHeader: string | undefined): Promise<SessionPrincipal | undefined> {
    const presented = readCookie(cookieHeader, this.#config.config.sessionCookie.name);
    if (presented !== PROBE_SESSION_TOKEN) return undefined;
    return {
      sessionId: PROBE_SESSION_ID,
      accountId: "019fcd00-0000-7000-8000-0000000ac001",
      vaultId: PROBE_SESSION_VAULT_ID,
      authenticatedAt: new Date(),
      // Any future instant will do — this stands in for a session row, and the real lifetime is
      // one number in one place. Restating it
      // here would be a second copy of a decision, which `identity-model.test.ts` refuses.
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      signInMethod: "google",
      googleLinked: true,
    };
  }
}

@Injectable()
class ProbeBearerAuthenticator implements BearerAuthenticator {
  async authenticate(token: string): Promise<BearerPrincipal | undefined> {
    // `connections: "all"` because this probe is about CSRF and scope *resolution*, not about the
    // Source subset — the fail-closed rules for that live in `connection-scope.ts` and are proved
    // against real rows in `test/integration/devices.test.ts`.
    if (token === PROBE_DEVICE_TOKEN) {
      return { vaultId: PROBE_DEVICE_VAULT_ID, deviceId: PROBE_DEVICE_ID, connections: "all" };
    }
    if (token === PROBE_UNSCOPABLE_TOKEN) {
      return { vaultId: "not-a-vault-id", deviceId: PROBE_DEVICE_ID, connections: "all" };
    }
    return undefined;
  }
}

@Controller("_guard-probe")
export class GuardProbeController {
  /** The state-changing request CSRF exists for. */
  @Post("write")
  write(): { ok: true } {
    return { ok: true };
  }

  /** Safe, so no CSRF obligation — and the request on which the token is (re)issued. */
  @Get("read")
  read(): { ok: true } {
    return { ok: true };
  }

  @Public("probe: stands in for Device redeem, the other unauthenticated write")
  @Post("open")
  open(): { ok: true } {
    return { ok: true };
  }
}

@Module({
  imports: [ConfigModule],
  controllers: [GuardProbeController],
  providers: [
    // The same provider shape as `app.module.ts`, so "is the probe's guard the production guard?"
    // is answered by reading two lines rather than by trusting a comment.
    { provide: APP_GUARD, useClass: PrincipalGuard },
    ProbeSessionAuthenticator,
    bindSessionAuthenticator(ProbeSessionAuthenticator),
    bindBearerAuthenticator(ProbeBearerAuthenticator),
    { provide: PLATFORM_AUTHENTICATOR, useValue: { authenticate: async () => undefined } satisfies PlatformAuthenticator },
  ],
})
export class GuardProbeModule {}
