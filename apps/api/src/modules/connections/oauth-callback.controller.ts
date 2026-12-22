import { Controller, Get, Req, Res } from "@nestjs/common";
import { APP_BASE_PATH, CONNECT_OUTCOME_QUERY_PARAMETER, CONNECT_VAULT_QUERY_PARAMETER, OAUTH_CALLBACK_PATH } from "@moat8/contract";
import { ConfigService } from "../../platform/config/config.service.js";
import { ApiError } from "../../platform/http/api-error.js";
import { Public } from "../../platform/http/public.decorator.js";
import { type ConnectOutcome, OauthFlowService } from "./oauth-flow.service.js";

/**
 * ⚠ **`GET /api/oauth/callback` — the one callback for every Source, and the third unauthenticated
 * write**.
 *
 * Two landed ADRs disagreed about who may call this route. Citing the ADR
 * that requires the opposite. The build had already resolved it without noticing:
 * `test/route-invariants.test.ts` read §1.4's *"one OIDC callback"* as the **sign-in** callback and
 * declared the budget spent, and `test/no-state-changing-get.test.ts` makes a **cookie-authenticated
 * writing GET inexpressible** — a handler may be on its exception list *only if it is `@Public()`*.
 *
 * **The deciding argument is not the test.** It is that the session cookie *buys nothing here*.
 * `SameSite=Lax` attaches it to a top-level GET navigation by design — which is precisely why
 * `no-state-changing-get` exists — so requiring a session on a callback reached by a top-level
 * redirect adds **no CSRF protection whatsoever**. A different browser profile, a
 * private window, ITP. is a flow that fails intermittently and looks like a flaky product. That is
 * §5's own argument for a server-side record, applied one step further than §5 applied it.
 *
 * §5's four checks survive unchanged. `PUBLIC_WRITES` in `route-invariants.test.ts` goes from two
 * entries to three, deliberately, and **the third's single-use credential is the strongest of the
 * three** — a server-side record we can burn, rather than a value in the user's possession.
 *
 * A **stolen** `state`, against which a session cookie really does buy
 * nothing. It does not examine a **planted** one, and there a cookie is decisive: an attacker cannot
 * set a cookie on this origin in a victim's browser. So the callback stays `@Public()`, ownership
 * still comes from the record, and `userRequired` stays struck — and a *second* piece of evidence is
 * added, a per-flow sealed cookie minted by `POST /api/dashboard/connections` and read here. The whole argument is
 * on [`connect-flow-cookie.ts`](./connect-flow-cookie.ts); the request below is still anonymous, and
 * this handler still resolves no session.
 *
 * A cookie is therefore **read** here and never written: single use stays the record's conditional
 * write, and a second place a flow could be spent would be a second thing to keep in agreement.
 *
 * Rejected on record, so neither is re-proposed.
 *
 * ## What this handler is, and how little of it there is
 *
 * A parameter reader, a call, and a redirect. Every decision is `OauthFlowService.complete`'s,
 * because the decisions are the same whether a browser or a test drove them — and because a
 * controller that branched on outcomes would be a second place the flow's rules live.
 *
 * **The landing is built from `PUBLIC_ORIGIN` and never from request input**. The query string it produces carries **no code, no token and no `state`** —
 * only the Connection id, which is the user's own and which the SPA needs anyway.
 */

interface HttpRequest {
  readonly query: Record<string, unknown>;
  readonly headers: Record<string, string | string[] | undefined>;
}

/** Duck-typed like the rest of this file: `apps/api` depends on the platform, not on `express`. */
function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

interface HttpResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string | string[]): unknown;
  end(): unknown;
}

function firstString(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") return value;
  if (Array.isArray(value)) return firstString(value[0]);
  return undefined;
}

/** Present malformed hints fail validation rather than being treated as omitted. */
function boundedString(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : "(invalid hint)";
}

// The whole path, not a base and a segment: `OAUTH_CALLBACK_PATH` is an exact address registered
// with the provider [`packages/contract/src/paths.ts`], and splitting it in two here would be two
// halves nobody can grep for.
@Controller(OAUTH_CALLBACK_PATH)
export class OauthCallbackController {
  readonly #flow: OauthFlowService;
  readonly #config: ConfigService;

  constructor(flow: OauthFlowService, config: ConfigService) {
    this.#flow = flow;
    this.#config = config;
  }

  @Public(
    "The credential is the single-use " +
      "oauth_states row, burned by one conditional write, and a session cookie would add no CSRF protection at all " +
      "on a top-level redirect because SameSite=Lax sends it anyway",
  )
  @Get()
  async callback(@Req() request: HttpRequest, @Res() response: HttpResponse): Promise<void> {
    const outcome = await this.#flow.complete(
      {
        code: firstString(request.query.code),
        state: firstString(request.query.state),
        error: firstString(request.query.error),
        location: boundedString(request.query.location, 64),
        accountsServer: boundedString(request.query["accounts-server"], 2048),
      },
      // Not a session, and not read as one: `OauthFlowService` looks for exactly one sealed per-flow
      // value in here and this handler resolves no principal from it.
      headerString(request.headers.cookie),
    );

    // No-store on every exit: the URL that reached us carries an authorization code, and a cached
    // response for it is a replayable one. Nothing here logs the query string either — the code is a
    // credential, and `RedactingConsoleLogger` masks a URL only if something else does log it.
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Location", this.#landing(outcome));
    response.status(302);
    response.end();
  }

  /**
   * ⚠ **These are SPA screens, not API paths**, and the address is not the shape.
   *
   * The two screens the browser can land on are the one Source's — `${APP_BASE_PATH}/sources/:id` —
   * and the Sources index, `${APP_BASE_PATH}/`. Both halves of that are decided elsewhere and
   * neither is retyped here: `APP_BASE_PATH` is where the SPA is mounted on the shared domain
   * [`packages/contract/src/paths.ts`; the domain root is the landing page's], and `sources` is what
   * the SPA calls the screen  — the
   * class is never named on screen, which is why the address does not say `connections`. A landing
   * that misses either half is a successful connect that ends on somebody else's page.
   *
   * Built from `PUBLIC_ORIGIN`, never from request input.
   */
  #landing(outcome: ConnectOutcome): string {
    const origin = this.#requirePublicOrigin();
    if (outcome.outcome === "connected") {
      return `${origin}${APP_BASE_PATH}/sources/${outcome.connectionId}?${CONNECT_OUTCOME_QUERY_PARAMETER}=ok&${CONNECT_VAULT_QUERY_PARAMETER}=${outcome.vaultId}`;
    }
    // With no usable `state` there is no Connection to name, so the browser lands on the Sources
    // screen. That is the honest destination: the user is being told the *link* is finished, not
    // that a particular Connection failed.
    const path = outcome.connectionId === undefined ? "/" : `/sources/${outcome.connectionId}`;
    const vault = outcome.vaultId === undefined ? "" : `&${CONNECT_VAULT_QUERY_PARAMETER}=${outcome.vaultId}`;
    return `${origin}${APP_BASE_PATH}${path}?${CONNECT_OUTCOME_QUERY_PARAMETER}=failed&reason=${outcome.reason}${vault}`;
  }

  #requirePublicOrigin(): string {
    const origin = this.#config.config.publicOrigin;
    // Same shape `AuthController` uses: a deployment with no origin cannot build a landing, and the
    // caller learns nothing about why.
    if (!origin) throw new ApiError(500, "internal_error", "Internal server error");
    return origin.replace(/\/$/, "");
  }
}
