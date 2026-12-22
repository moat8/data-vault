import { Injectable } from "@nestjs/common";
import { STEP_UP_EMAIL_REQUEST_PATH, STEP_UP_WINDOW_PATH } from "@moat8/contract";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { ConfigService } from "../../platform/config/config.service.js";
import { ApiError } from "../../platform/http/api-error.js";
import { readAuthenticatedRequest } from "../../platform/http/principal.js";
import { SessionService } from "./session.service.js";
import { STEP_UP_PATH, gatingFor } from "./step-up.operations.js";

/**
 * **The recent-authentication window, in one place**.
 *
 * A gated operation requires `sessions.authenticated_at` to be no older than the window. Nothing
 * else is checked here and no endpoint checks it for itself: this guard reads
 * [`step-up.operations.ts`](./step-up.operations.ts) and that file is the only list.
 *
 * ## Google performs the step-up
 *
 * There is no password prompt here, no MFA and no out-of-band channel — deliberately, and it is the
 * return on federating. The refusal points at `GET /api/auth/google/step-up`, which
 * re-runs the OIDC flow with `max_age=0`; Google re-authenticates the person, the callback stamps
 * `authenticated_at` forward on the same session row, and the operation is retried.
 *
 * ## Two more doors, and the page stays where it is
 *
 * The refusal also names the Google step-up **in a window of its own** and the **email link**, and
 * says how this session was signed in and whether the Account has a Google identity, which decide the
 * door the SPA puts first and whether Google is offered at all. Both
 * confirm the same session without the refused screen navigating away, so whatever the person had
 * typed is still there when they press the button again. `step_up_path` stays, unchanged: it is the
 * full-page fallback, and what an SPA from before the doors still follows.
 *
 * ## The seam to the global default-deny guard
 *
 * `PrincipalGuard` resolves the credential and leaves an `AuthenticatedRequest`
 * on the request; its `session` field exists for exactly this reader. So the window is measured
 * against the principal that guard resolved, with no second lookup.
 *
 * The fallback below is not decoration: Nest gives no contractual order between two `APP_GUARD`
 * providers, so this guard may run *before* the other one. In that case it resolves the session
 * itself and **fails closed** — a gated operation with no resolvable session is denied, never
 * allowed through on the theory that some other layer will catch it.
 */

/**
 * One hour, in code. The environment may override it (`REAUTH_WINDOW_MS`) and
 * `platform/config` already bounds that override to 5 minutes – 24 hours at startup, so an
 * unbounded knob cannot quietly turn "recent authentication" into a month.
 */
export const DEFAULT_REAUTH_WINDOW_MS = 60 * 60 * 1000;

interface HttpRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

function pathnameOf(url: string): string {
  const queryAt = url.indexOf("?");
  return queryAt === -1 ? url : url.slice(0, queryAt);
}

@Injectable()
export class StepUpGuard implements CanActivate {
  readonly #sessions: SessionService;
  readonly #config: ConfigService;

  constructor(sessions: SessionService, config: ConfigService) {
    this.#sessions = sessions;
    this.#config = config;
  }

  /** The window in force, default in code and override in the environment. */
  get windowMs(): number {
    return this.#config.config.reauthWindowMs ?? DEFAULT_REAUTH_WINDOW_MS;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") return true;
    const request = context.switchToHttp().getRequest<HttpRequest>();

    if (gatingFor(request.method, pathnameOf(request.url)) !== "step-up") return true;

    const cookieHeader = request.headers.cookie;
    const session =
      readAuthenticatedRequest(request)?.session ??
      (await this.#sessions.authenticate(typeof cookieHeader === "string" ? cookieHeader : undefined));
    if (!session) {
      // Not "step up" — there is nothing to step up *from*. Answering 401 keeps the two states
      // distinguishable to a client that has to choose between "sign in" and "confirm it is you".
      throw new ApiError(401, "unauthorized", "Authentication required");
    }

    if (Date.now() - session.authenticatedAt.getTime() > this.windowMs) {
      // `step_up_required`, not `forbidden`. The status is still 403 and
      // the details are unchanged; what the code buys is that a client can tell *confirm it is you*
      // from *you may not do this at all* by reading one field. Until the dashboard existed both
      // answered `forbidden` and were separable only by sniffing `details` for `step_up_path` —
      // branching on the presence of an optional key is a contract nobody wrote down. The SPA sends
      // this one straight into the step-up flow; it never reaches its error machinery.
      throw new ApiError(403, "step_up_required", "Recent authentication is required for this operation", {
        // Snake_case by hand: an `ApiError` envelope is passed through by `WireExceptionFilter`
        // untouched, and the outbound wire-case interceptor does not run on the exception path.
        step_up_path: STEP_UP_PATH,
        reauthenticated_within_ms: this.windowMs,
        window_path: STEP_UP_WINDOW_PATH,
        email_path: STEP_UP_EMAIL_REQUEST_PATH,
        google_linked: session.googleLinked,
        sign_in_method: session.signInMethod,
      });
    }

    return true;
  }
}
