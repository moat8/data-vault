import { Body, Controller, Get, HttpCode, Logger, Post, Query, Req, Res, SetMetadata } from "@nestjs/common";
import {
  ACCOUNT_ID_HEADER,
  APP_BASE_PATH,
  ASSISTANT_GRANT_HEADER,
  AUTH_BASE_PATH,
  type AnalyticsEventProperties,
  emailSignInConfirmSchema,
  emailSignInRequestSchema,
  SIGN_IN_PAGE_PATH,
  type SignInReason,
  STEP_UP_DONE_PATH,
  stepUpEmailConfirmSchema,
  type StepUpWindowReason,
} from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { ApiError } from "../../platform/http/api-error.js";
import { expireCookie, readCookie, serializeCookie } from "../../platform/http/cookies.js";
import { assertRequestOrigin, csrfCookieHeader, mintCsrfToken } from "../../platform/http/csrf.js";
import { ANY_VAULT_METADATA } from "../../platform/http/principal.js";
import { Public } from "../../platform/http/public.decorator.js";
import { constantTimeEquals, seal, unseal } from "../../platform/http/sealed-cookie.js";
import { issueAssistantGrant } from "./assistant-grant.js";
import { EmailSignInService } from "./email-sign-in.service.js";
import { GoogleOidcService } from "./google-oidc.service.js";
import { SessionService } from "./session.service.js";
import type { VerifiedIdentity } from "./google-oidc.service.js";
import { LoopsService } from "./loops.service.js";
import { type SignInOutcome, SignInService } from "./sign-in.service.js";
import { StepUpEmailService } from "./step-up-email.service.js";
import { STEP_UP_EMAIL_TOKEN_TTL_MS } from "./step-up-email-token.js";
import { DEFAULT_REAUTH_WINDOW_MS } from "./step-up.guard.js";

/**
 * Sign-in: `GET /api/auth/google/start` → `GET /api/auth/google/callback`, Authorization Code + PKCE S256.
 *
 * **`POST /api/auth/logout`**, **`POST
 * /api/auth/sessions/terminate-all`** and **`GET /api/auth/google/step-up`** (the same flow with
 * `max_age=0`). Which of them is gated by the recent-authentication window is not decided in this
 * file — see [`step-up.operations.ts`](./step-up.operations.ts), which is the only list, and
 * [`step-up.guard.ts`](./step-up.guard.ts), which is the only reader.
 *
 * **The second door: `POST /api/auth/email/request` → `POST /api/auth/email/confirm`**  — a link in a message, beside Google rather than instead of it.
 * The mechanism lives in [`email-sign-in.service.ts`](./email-sign-in.service.ts); what the two
 * handlers below own is the wire and the cookies, and the session they end with is the same session
 * the Google callback issues.
 *
 * ## Seams this ticket deliberately leaves open
 *
 * Logout and terminate-all are not. and must end up behind the guard. No `@Public()` marker is invented here. `SameSite=Lax`, the `Origin` check and the double-submit token all only
 *   protect a state-changing request that is not a `GET`. The double-submit token is
 *   "reissued on sign-in", and that reissue attaches to the success branch of the callback.
 *
 * ## Why `@Res()` here and nowhere else so far
 *
 * Both endpoints answer with a redirect and a `Set-Cookie`, which is a response shape rather than
 * a response body — there is nothing for the wire interceptor to translate. `GET /api/auth/session`
 * returns an ordinary object and goes through the normal path.
 */

/**
 * Duck-typed rather than imported from `express`, following `exception.filter.ts`: `apps/api`
 * depends on `@nestjs/platform-express`, not on `express`, so its types are not a declared
 * dependency.
 */
interface HttpRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly query: Record<string, unknown>;
  readonly ip?: string | undefined;
  readonly socket?: { readonly remoteAddress?: string | undefined } | undefined;
}

interface HttpResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string | string[]): unknown;
  end(): unknown;
}

/** How long a started sign-in may take to come back. Short: it is one redirect round trip. */
const SIGN_IN_COOKIE_TTL_MS = 10 * 60 * 1000;

interface SignInCookiePayload {
  readonly state: string;
  readonly codeVerifier: string;
  /** Epoch ms. Sealed *inside* the cookie so a browser that ignores `Max-Age` gains nothing. */
  readonly expiresAt: number;
  /**
   * Set only by `stepUpWindow`: this flow runs in a window of its own
   * and lands on `STEP_UP_DONE_PATH`. Sealed here, beside `state`, rather than read from the
   * callback's query.
   */
  readonly window?: true;
  /**
   * Whether an Account this sign-in creates starts opted out of tips and offers. Set by
   * `start` when its request carried `?tips=off` — the sign-in screen's *Don't send me tips and
   * offers* — and **always** by the step-up routes, which never show that box: an Account created
   * there was never offered the choice the soft opt-in requires, so it starts opted out. Unlike
   * `window`, `start`'s value does come from request input, and that is safe: it can only reduce what
   * we send the person, and it decides nothing about authentication or where anyone lands. It is
   * still sealed here and read back at the callback, never from the callback's query, so it is the
   * choice made on our screen and not one a crafted callback adds.
   */
  readonly tipsOptOut?: true;
}

function firstString(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") return value;
  if (Array.isArray(value)) return firstString(value[0]);
  return undefined;
}

function headerString(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0] ?? null;
  return null;
}

/**
 * **A magic-link body may come straight from `packages/contract` only while its fields are single
 * words**, which is the exception to
 * `openapi.operations.ts`'s rule that request schemas are `apps/api`'s own. That rule exists because
 * the contract's *Device* request schemas still describe the prototype server; these were written
 * for this server and this ticket, and a single-word field makes the `snake_case`↔`camelCase` edge
 * the identity function, so there is nothing for a second copy to diverge about. Then one schema
 * validates the request, generates the OpenAPI body, and is what the SPA sends by. `confirm`'s body
 * (`token`) is such a schema.
 *
 * **`request`'s body no longer is**: `tips_opt_out`  is two words, so the edge renames it,
 * and the body follows the ordinary rule instead. The contract's `emailSignInRequestSchema` is the
 * wire — `snake_case`, what the SPA sends — and `emailSignInRequestBodySchema` below is the camelCase
 * shape the server validates after the inbound edge and that OpenAPI documents (renamed back to
 * `tips_opt_out`). It is built from the contract's own field schemas, so the address rule is still
 * written once.
 */
export const emailSignInRequestBodySchema = z.object({
  email: emailSignInRequestSchema.shape.email,
  tipsOptOut: emailSignInRequestSchema.shape.tips_opt_out,
});
export class EmailSignInRequestDto extends createZodDto(emailSignInRequestBodySchema) {}
export class EmailSignInConfirmDto extends createZodDto(emailSignInConfirmSchema) {}
/** The step-up link's body — one word, from the contract, for the magic link's reason above. */
export class StepUpEmailConfirmDto extends createZodDto(stepUpEmailConfirmSchema) {}

@Controller(AUTH_BASE_PATH)
export class AuthController {
  readonly #oidc: GoogleOidcService;
  readonly #signIn: SignInService;
  readonly #emailSignIn: EmailSignInService;
  readonly #sessions: SessionService;
  readonly #config: ConfigService;
  readonly #stepUpEmail: StepUpEmailService;
  readonly #analytics: AnalyticsService;
  readonly #loops: LoopsService;
  readonly #logger = new Logger(AuthController.name);

  constructor(
    oidc: GoogleOidcService,
    signIn: SignInService,
    emailSignIn: EmailSignInService,
    sessions: SessionService,
    config: ConfigService,
    stepUpEmail: StepUpEmailService,
    analytics: AnalyticsService,
    loops: LoopsService,
  ) {
    this.#oidc = oidc;
    this.#signIn = signIn;
    this.#emailSignIn = emailSignIn;
    this.#sessions = sessions;
    this.#config = config;
    this.#stepUpEmail = stepUpEmail;
    this.#analytics = analytics;
    this.#loops = loops;
  }

  /**
   * Starts the flow: mints `state` and a PKCE verifier, seals both into a `__Host-` cookie, and
   * redirects to Google.
   *
   * The cookie is **sealed, not a server-side record**, and that is endorsed for sign-in
   * *specifically*: at sign-in there is no session to bind a server
   * record to. Sources are the opposite case and get the record — do not copy this here.
   *
   * **`?tips=off`** — exactly that value, anything else is ignored — is the sign-in screen's *Don't
   * send me tips and offers*, sealed into the same cookie and applied at the callback only
   * if it creates the Account. Taking it from this request is safe because it can only reduce what we
   * send the person and decides nothing about authentication [`SignInCookiePayload.tipsOptOut`].
   *
   * This route and the email sign-in door are the only two that offer the choice, so they are the
   * only two that can create a subscribed Account. Every other path that can create one — the
   * full-page step-up below, when it comes back as a different Google identity — creates it opted
   * out, with a fixed value and nothing read from its request.
   */
  @Public("sign-in has to begin somewhere, and the person starting it has no credential yet")
  @Get("google/start")
  start(@Query("tips") tips: unknown, @Res() response: HttpResponse): void {
    this.#redirectToGoogle(response, { reauthenticate: false, tipsOptOut: tips === "off" });
  }

  /**
   * **Step-up**: the same flow, with `max_age=0`, so Google re-authenticates the
   * person rather than showing an account picker. A refused gated operation points here
   * (`StepUpGuard` puts this path in its error envelope), and on the way back the callback stamps
   * `authenticated_at` forward on the session the browser already holds.
   *
   * A separate route rather than a query parameter on `start`, so that the step-up is visible in the
   * route table — the surface's inventory should not have to be reconstructed from parameters.
   *
   * **It takes no return-to parameter. accepting a redirect target from request input would put an
   * attacker-influenceable URL into the one flow that carries an authorization code. The dashboard keeps its own intent client-side.
   *
   * **An Account it creates starts opted out of tips and offers**. Coming back as a
   * different Google identity is an ordinary sign-in and can create that Account, but nobody on
   * this path was shown *Don't send me tips and offers*, so the soft opt-in's offer was never made.
   * A fixed value, sealed like `start`'s; nothing about it is read from this request.
   */
  @Get("google/step-up")
  stepUp(@Res() response: HttpResponse): void {
    this.#redirectToGoogle(response, { reauthenticate: true, tipsOptOut: true });
  }

  /**
   * **Step-up in a window of its own**. `stepUp` above, opened by the
   * SPA with `window.open` so the screen that was refused — and whatever was typed on it — stays where
   * it is. The difference is sealed into the sign-in cookie rather than taken from the request, and
   * it changes three things at the callback: it lands on `STEP_UP_DONE_PATH` instead of the app; it
   * confirms only the Account whose session opened it; and it never issues a session or creates an
   * Account — a different Google identity in the window changes nothing. (It seals the same fixed
   * tips opt-out as `stepUp` all the same, so no route that offers no choice can create a subscribed
   * Account, whatever its callback does later.)
   */
  @Get("google/step-up/window")
  stepUpWindow(@Res() response: HttpResponse): void {
    this.#redirectToGoogle(response, { reauthenticate: true, window: true, tipsOptOut: true });
  }

  /**
   * `tipsOptOut` is required so that every route says what an Account it creates starts with:
   * the person's own choice where it was offered, `true` where it was not.
   */
  #redirectToGoogle(
    response: HttpResponse,
    options: { readonly reauthenticate: boolean; readonly window?: boolean; readonly tipsOptOut: boolean },
  ): void {
    const state = this.#oidc.newState();
    const { codeVerifier, codeChallenge } = this.#oidc.newPkcePair();
    const payload: SignInCookiePayload = {
      state,
      codeVerifier,
      expiresAt: Date.now() + SIGN_IN_COOKIE_TTL_MS,
      ...(options.window ? { window: true as const } : {}),
      ...(options.tipsOptOut ? { tipsOptOut: true as const } : {}),
    };

    response.setHeader("Set-Cookie", this.#signInCookieHeader(seal(payload, this.#config.config.sessionSecret)));
    response.setHeader(
      "Location",
      this.#oidc.authorizationUrl({ state, codeChallenge, reauthenticate: options.reauthenticate }),
    );
    // No-store: the redirect carries `state`, and a cached 302 is a replayed sign-in start.
    response.setHeader("Cache-Control", "no-store");
    response.status(302);
    response.end();
  }

  /**
   * The callback. **This URL carries the authorization code as a query parameter** — nothing here
   * logs it, and `RedactingConsoleLogger` redacts the whole URL if anything else does.
   *
   * Order matters and is not cosmetic: the sign-in cookie is expired on the way *in*, before any
   * validation, so every exit path — success, mismatch, thrown — consumes it exactly once. A
   * `state` that survived a failure would be a `state` an attacker could retry against.
   *
   * **A refusal is a redirect, not a JSON body**. This is a
   * top-level navigation back from Google, so whatever it answers is the page the person sees: a
   * `401` envelope here was raw JSON in a browser tab — the most common ending of all, *Cancel* at the
   * consent screen, included — and a dead end. A refusal now lands on the sign-in screen with a
   * `reason` from a closed set (`signInReasonSchema`): nothing of Google's own text, and one word for
   * every check that failed. A person who already holds a session was only confirming who they are
   * and goes back into the app instead. A fault of ours is still a `500`.
   */
  @Public("the credential is the single-use state + PKCE pair")
  @Get("google/callback")
  async callback(@Req() request: HttpRequest, @Res() response: HttpResponse): Promise<void> {
    const cookieHeader = headerString(request.headers.cookie) ?? undefined;
    const sealed = readCookie(cookieHeader, this.#config.config.signInCookie.name);
    response.setHeader("Set-Cookie", this.#expiredSignInCookieHeader());
    response.setHeader("Cache-Control", "no-store");

    if (this.#isWindowFlow(sealed)) {
      await this.#completeInWindow(request, response, cookieHeader, sealed);
      return;
    }

    let outcome: SignInOutcome;
    try {
      outcome = await this.#completeAtGoogle(request, sealed);
    } catch (cause) {
      const reason = signInRefusalOf(cause, firstString(request.query.error));
      if (reason === undefined) throw cause;
      await this.#landRefusedSignIn(response, cookieHeader, reason);
      return;
    }
    this.#announceSignup(outcome);

    // **The step-up branch**. A browser that already holds a session for this same
    // Account has just re-authenticated at Google: move the recent-authentication clock forward on
    // the row it is holding rather than minting a second one. The session continues — same token,
    // same `expires_at`, no sliding renewal — and only `authenticated_at` moves.
    //
    // A different Account (or no session at all) is an ordinary sign-in and gets a new row: the
    // person at the keyboard signed in as someone else, and inheriting the previous session would
    // be exactly wrong.
    const held = await this.#sessions.authenticate(cookieHeader);
    if (held && held.accountId === outcome.accountId) {
      await this.#sessions.markAuthenticatedNow(held.sessionId);
      response.setHeader("Set-Cookie", this.#expiredSignInCookieHeader());
    } else {
      const session = await this.#sessions.issue({
        accountId: outcome.accountId,
        vaultId: outcome.vaultId,
        ip: this.#clientIp(request),
        userAgent: headerString(request.headers["user-agent"]),
        method: "google",
      });
      response.setHeader("Set-Cookie", [
        this.#sessions.sessionCookieHeader(session),
        // "Reissued on sign-in" — the double-submit token
        // is bound by HMAC to *this* session, so a new session always means a new token and a
        // token from the previous one stops verifying the moment this row exists.
        this.#csrfCookieHeader(session),
        this.#expiredSignInCookieHeader(),
      ]);
      this.#reportSignIn("google", outcome);
    }

    // Into the SPA, not to the domain root — the root is the landing page, which ships from another
    // repository and knows nothing about a session [`packages/contract/src/paths.ts`]. The trailing
    // slash is kept: `APP_BASE_PATH` is a directory the SPA is mounted at, not a document.
    response.setHeader("Location", `${this.#requirePublicOrigin()}${APP_BASE_PATH}/`);
    response.status(302);
    response.end();
  }

  /**
   * **Which doors this server has** [on-prem package]. A customer's server may sign in by email only,
   * and its sign-in screen must not offer a Google button that answers with an error. Public and
   * reads only `ConfigService`: the same two facts `google/start` and `email/request` already reveal
   * by succeeding or answering `503`, asked before anyone clicks.
   */
  @Public("the sign-in screen asks which doors to show, and the person looking at it holds no credential yet")
  @Get("methods")
  methods(): { google: boolean; email: boolean; billingEnabled: boolean; sourceCodeUrl: string | null } {
    const config = this.#config.config;
    // Development without a relay prints the link [`email-sign-in.mailer.ts`], so its door is open.
    return {
      google: config.googleOidcClientId !== undefined,
      email: config.smtp !== undefined || config.isDevelopment,
      billingEnabled: config.billingEnabled,
      sourceCodeUrl: config.sourceCodeUrl,
    };
  }

  /**
   * **Ask for a sign-in link**. Public, writes nothing,
   * and answers `200 {sent: true}` whether or not the address has an Account and whether or not a
   * message actually left — see [`email-sign-in.service.ts`](./email-sign-in.service.ts) for why
   * every other shape of answer would be an oracle.
   *
   * `@Public()` and **not** a public *write*.
   */
  @Public("sign-in by email has to begin somewhere, and the person asking holds no credential yet [D3]")
  @Post("email/request")
  // 200, not Nest's default 201 for a POST: nothing is created, here or anywhere.
  @HttpCode(200)
  async requestEmailSignIn(
    @Req() request: HttpRequest,
    @Body() body: EmailSignInRequestDto,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<{ sent: true }> {
    this.#assertSameOriginPost(request);
    try {
      await this.#emailSignIn.request({
        email: body.email,
        tipsOptOut: body.tipsOptOut === true,
        clientIp: this.#clientIp(request),
      });
    } catch (cause) {
      // This route's `429` is the handler's own per-IP counter
      // (`email-sign-in-rate-limit.ts`), not a route policy `rate-limit.interceptor.ts` knows about
      // — so nothing else on the way out sets `Retry-After`, and a client's backoff would have
      // nothing to read. The seconds are already in the envelope's `details`; this is that value,
      // echoed onto the header the transport actually looks at.
      this.#setRetryAfter(response, cause);
      throw cause;
    }
    // Always, and it is the same object on every path through the service.
    return { sent: true };
  }

  /**
   * **Spend the link and become signed in**.
   *
   * A `POST` and not the `GET` the emailed URL points at: SafeLinks, antivirus scanners and mail
   * previewers fetch links, so a `GET` that signed you in would be spent before it reached the
   * person. The link opens an SPA page; the page's button makes this call.
   *
   * The session is the same one Google's callback issues, cookies and all  —
   * including the double-submit CSRF token, without which the SPA could not make a single write
   * after arriving here.
   */
  @Public("the emailed sealed token is the single-use credential")
  @Post("email/confirm")
  @HttpCode(200)
  async confirmEmailSignIn(
    @Req() request: HttpRequest,
    @Body() body: EmailSignInConfirmDto,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<{ signedIn: true }> {
    this.#assertSameOriginPost(request);
    const outcome = await this.#emailSignIn.confirm({ token: body.token, clientIp: this.#clientIp(request) });
    this.#announceSignup(outcome);

    try {
      const session = await this.#sessions.issue({
        accountId: outcome.accountId,
        vaultId: outcome.vaultId,
        ip: this.#clientIp(request),
        userAgent: headerString(request.headers["user-agent"]),
        method: "email",
      });
      response.setHeader("Set-Cookie", [
        this.#sessions.sessionCookieHeader(session),
        this.#csrfCookieHeader(session),
      ]);
    } catch (cause) {
      // ⚠ **The remaining atomicity gap, closed here**. By this point
      // `confirm()` has burned the `jti` and — on a first sign-in — created the Account; both are
      // committed. If issuing the session or writing its cookies throws, the caller would otherwise
      // see a `500` with no cookie and a link that answers `409 link_used` on retry: spent for a
      // sign-in that never delivered a session, with no way back short of a second link.
      //
      // Releasing is safe *because* the Account already exists: a retried link resolves to the same
      // one `resolveByEmail` just did, so this is not a second chance to create it — it is a second
      // chance to reach the one line above that failed. Best effort, inside `release()` itself; the
      // caller still sees the original refusal, never a second one about bookkeeping.
      await this.#emailSignIn.release(outcome.jti);
      throw cause;
    }
    // Outside the `try`: the session exists now, and nothing after it may un-spend the link.
    this.#reportSignIn("email", outcome);
    return { signedIn: true };
  }

  /**
   * `account_created` and `signed_in`.
   * Called only once the session is issued and its cookies set, so a sign-in that never delivered a
   * session is not counted; a step-up of the session in hand is not a sign-in and sends nothing.
   */
  #reportSignIn(method: AnalyticsEventProperties<"signed_in">["method"], outcome: SignInOutcome): void {
    const subject = { accountId: outcome.accountId };
    if (outcome.created) this.#analytics.capture("account_created", subject, { method });
    this.#analytics.capture("signed_in", subject, { method, is_new: outcome.created });
  }

  /**
   * The new Account to Loops — its contact, subscribed to tips and offers unless the sign-up said no,
   * then the Welcome notice  — the moment the
   * Account exists, **not** after the session, unlike `#reportSignIn`: `created` is true exactly once
   * per Account, so a first sign-in whose session then fails to issue would never get a second chance
   * at the welcome mail (the retry resolves to the existing Account). Not awaited: a slow Loops must
   * not hold up a sign-in, and `LoopsService` never rejects.
   */
  #announceSignup(outcome: SignInOutcome): void {
    if (outcome.created) {
      void this.#loops.signedUp({ accountId: outcome.accountId, email: outcome.email, tipsOptedOut: outcome.tipsOptedOut });
    }
  }

  /**
   * **Ask for a step-up link by email**. Authenticated — the session
   * asking is the one the link will confirm — so the global guard's Origin and double-submit checks
   * apply as to every other write, and it takes no address: the link goes to the Account's own
   * [`step-up-email.service.ts`]. Never gated itself: it *is* the step-up.
   *
   * Answers with the step-up cookie too: the nonce that binds the link to this browser, the one it
   * already carried when there is one, so an earlier link from the same window keeps working.
   */
  @Post("step-up/email/request")
  @HttpCode(200)
  async requestStepUpEmail(
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<{ sent: true; to: string }> {
    const session = await this.#requireSession(request);
    try {
      const { to, nonce } = await this.#stepUpEmail.request(
        session,
        this.#clientIp(request),
        this.#presentedStepUpNonce(request),
      );
      response.setHeader("Set-Cookie", this.#stepUpCookieHeader(nonce));
      return { sent: true, to };
    } catch (cause) {
      this.#setRetryAfter(response, cause);
      throw cause;
    }
  }

  /**
   * **Spend a step-up link**. The emailed URL opens an SPA page that
   * makes this call as it opens, with the token in the body — a scanner that fetches the link spends
   * nothing, because it holds no session. Only the session **and browser** the link was minted for
   * can spend it — the browser by the step-up cookie `requestStepUpEmail` set, which a spent link
   * expires: it has nothing left to bind.
   */
  @Post("step-up/email/confirm")
  @HttpCode(200)
  async confirmStepUpEmail(
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
    @Body() body: StepUpEmailConfirmDto,
  ): Promise<{ confirmed: true }> {
    const session = await this.#requireSession(request);
    await this.#stepUpEmail.confirm(session, body.token, this.#presentedStepUpNonce(request));
    response.setHeader("Set-Cookie", this.#expiredStepUpCookieHeader());
    return { confirmed: true };
  }

  #presentedStepUpNonce(request: HttpRequest): string | undefined {
    return readCookie(headerString(request.headers.cookie) ?? undefined, this.#config.config.stepUpCookie.name);
  }

  /**
   * `HttpOnly` — nothing in the page needs it, and script that could
   * read it could already make every request this cookie guards. `Lax` as everywhere here:
   * the confirm is a same-origin `fetch` from a page, so it arrives under either value, and `Strict`
   * would buy nothing the CSRF layers do not already. `Max-Age` is the link's own lifetime.
   */
  #stepUpCookieHeader(nonce: string): string {
    const { name, secure } = this.#config.config.stepUpCookie;
    return serializeCookie({
      name,
      value: nonce,
      path: "/",
      httpOnly: true,
      secure,
      sameSite: "Lax",
      maxAge: Math.floor(STEP_UP_EMAIL_TOKEN_TTL_MS / 1000),
    });
  }

  #expiredStepUpCookieHeader(): string {
    const { name, secure } = this.#config.config.stepUpCookie;
    return expireCookie({ name, path: "/", httpOnly: true, secure, sameSite: "Lax" });
  }

  async #requireSession(request: HttpRequest) {
    const session = await this.#sessions.authenticate(headerString(request.headers.cookie) ?? undefined);
    if (!session) {
      throw new ApiError(401, "unauthorized", "Authentication required");
    }
    return session;
  }

  /**
   * `Retry-After`, read back off the envelope a `429` already carries. Shared by nothing but
   * `requestEmailSignIn` today — every other `429` in this codebase is either the interceptor's
   * (which sets its own header) or unauthenticated in a way that never reaches a browser waiting on
   * a form.
   */
  #setRetryAfter(response: HttpResponse, cause: unknown): void {
    if (!(cause instanceof ApiError) || cause.getStatus() !== 429) return;
    const details = (cause.getResponse() as { details?: { retry_after_seconds?: unknown } }).details;
    if (typeof details?.retry_after_seconds === "number") {
      response.setHeader("retry-after", String(details.retry_after_seconds));
    }
  }

  /**
   * CSRF layer 2, applied by hand — because these two routes are `@Public()` and `PrincipalGuard`
   * answers a public route before it reaches the `Origin` check.
   *
   * Layer 3 cannot apply and is not missing: the double-submit token is bound by HMAC to a session,
   * and the whole point of these routes is that there is not one yet. Layer 1 (`SameSite=Lax`) has
   * nothing to protect either, for the same reason. So the `Origin` check is the control, and it is
   * the reason `confirm` cannot be driven from a third-party page: a cross-site `fetch` either
   * carries a foreign `Origin` or is refused before it is sent.
   *
   * It runs **after** the body pipe rather than before it, and that ordering is load-bearing for
   * `route-invariants.test.ts`, which asserts that a public route answers something other than
   * `401`/`403` to an anonymous caller — a bodiless probe gets `400 validation_failed`, which is the
   * handler answering. Nothing is spent before this check either way: validation touches no state.
   */
  #assertSameOriginPost(request: HttpRequest): void {
    assertRequestOrigin(request.headers, this.#config.config.publicOrigin);
  }

  /**
   * **Logout: a `POST`, deleting this session row and nothing else**.
   *
   * `POST` because a `GET` logout is a third-party page logging the user out with an `<img>` tag —
   * a link carries no headers, so neither the `Origin` check nor a token can rescue a
   * state-changing `GET`. `/api/logout` in the prototype has no middleware at all.
   *
   * **Nothing else** is meant literally:
   *
   * - other sessions of this Account survive — terminating them is the separate control below,
   *   because signing out of a borrowed browser should not sign you out of your own;
   * - **Device tokens survive.** A Device is a separate principal with its own credential and its
   *   own list; a dashboard logout that stopped a laptop syncing would be a defect, not a security
   *   measure. When `devices` exists, do not add it here.
   *
   * Not gated by step-up  and the list says so — a defensive action that stops working
   * in the moment it is needed is not a control.
   *
   * Idempotent: a cookie that resolves to nothing still gets cleared, and the answer is the same
   * 204 either way. There is nothing to disclose by distinguishing them.
   */
  @SetMetadata(ANY_VAULT_METADATA, true)
  @Post("logout")
  @HttpCode(204)
  async logout(@Req() request: HttpRequest, @Res({ passthrough: true }) response: HttpResponse): Promise<void> {
    const session = await this.#sessions.authenticate(headerString(request.headers.cookie) ?? undefined);
    if (session) {
      await this.#sessions.logout(session.sessionId);
    }
    response.setHeader("Set-Cookie", this.#sessions.expiredSessionCookieHeader());
  }

  /**
   * **The separate control: terminate every session of this Account**.
   *
   * Including the one making the request — the person asking to be signed out everywhere means
   * everywhere. Device tokens are, again, untouched.
   *
   * Never gated by step-up: this is the control someone reaches for when they think a
   * session has been stolen, and a control that demands a fresh Google round trip at that moment is
   * a control that stops working when it is needed.
   */
  // 200, not Nest's default 201 for a POST: this creates nothing.
  @SetMetadata(ANY_VAULT_METADATA, true)
  @Post("sessions/terminate-all")
  @HttpCode(200)
  async terminateAllSessions(
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<{ terminatedSessions: number }> {
    const session = await this.#sessions.authenticate(headerString(request.headers.cookie) ?? undefined);
    if (!session) {
      throw new ApiError(401, "unauthorized", "Authentication required");
    }
    const terminatedSessions = await this.#sessions.terminateAll(session.accountId);
    response.setHeader("Set-Cookie", this.#sessions.expiredSessionCookieHeader());
    return { terminatedSessions };
  }

  /**
   * "Who am I" — the smallest possible consumer of a session. It exists in this ticket because the round trip has to be provable: the cookie
   * comes back, the row is what authenticates, and deleting the row denies the very next request.
   *
   * It is **not** `@Public()` and must not become so.
   */
  @Get("session")
  async session(
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<{
    accountId: string;
    vaultId: string;
    expiresAt: string;
    reauthenticatedUntil: string;
    signInMethod: "google" | "email" | null;
    googleLinked: boolean;
    billingEnabled: boolean;
    assistantEnabled: boolean;
    desktopDownloadsEnabled: boolean;
    sourceCodeUrl: string | null;
  }> {
    const authenticated = await this.#sessions.authenticate(headerString(request.headers.cookie) ?? undefined);
    if (!authenticated) {
      throw new ApiError(401, "unauthorized", "Authentication required");
    }
    // For the web router's `forward_auth` in front of the assistant, which reads headers only.
    response.setHeader(ACCOUNT_ID_HEADER, authenticated.accountId);
    // The assistant's read grant, when the deployment has a key [assistant-grant.ts]. The router
    // strips it from the answer the browser gets.
    const grantKey = this.#config.config.assistantGrantKey;
    if (grantKey) {
      try {
        response.setHeader(ASSISTANT_GRANT_HEADER, issueAssistantGrant(authenticated.vaultId, grantKey, new Date()));
      } catch {
        // Never at the session check's expense: it answers the SPA and the router's `forward_auth`.
        this.#logger.warn("assistant grant not issued");
      }
    }
    return {
      accountId: authenticated.accountId,
      vaultId: authenticated.vaultId,
      expiresAt: authenticated.expiresAt.toISOString(),
      // The same sum `StepUpGuard` makes, so the SPA can tell before
      // a gated write whether it would be refused — and, while its dialog waits, when it no longer is.
      reauthenticatedUntil: new Date(
        authenticated.authenticatedAt.getTime() + (this.#config.config.reauthWindowMs ?? DEFAULT_REAUTH_WINDOW_MS),
      ).toISOString(),
      // Which door *confirm it is you* offers first, and whether the
      // Google one exists at all. A yes/no about Google, never the identity.
      signInMethod: authenticated.signInMethod,
      googleLinked: authenticated.googleLinked,
      billingEnabled: this.#config.config.billingEnabled,
      assistantEnabled: this.#config.config.assistantGrantKey !== undefined,
      desktopDownloadsEnabled: this.#config.config.desktopReleasesRepo !== undefined,
      sourceCodeUrl: this.#config.config.sourceCodeUrl,
    };
  }

  async #verify(code: string, codeVerifier: string) {
    try {
      const idToken = await this.#oidc.exchangeCode({ code, codeVerifier });
      return await this.#oidc.verifyIdToken(idToken);
    } catch {
      // One answer for every failure below this line — a bad code, a token endpoint that refused,
      // a wrong signature, an unverified email. The client learns that sign-in failed and nothing
      // about which check caught it.
      throw new ApiError(401, "unauthorized", "The sign-in could not be verified");
    }
  }

  #openSignInCookie(sealed: string | undefined): SignInCookiePayload {
    let payload: SignInCookiePayload;
    try {
      payload = unseal<SignInCookiePayload>(sealed, this.#config.config.sessionSecret);
    } catch {
      throw new ApiError(401, "unauthorized", "The sign-in could not be verified");
    }
    if (
      typeof payload.state !== "string" ||
      typeof payload.codeVerifier !== "string" ||
      typeof payload.expiresAt !== "number" ||
      payload.expiresAt <= Date.now()
    ) {
      throw new ApiError(401, "unauthorized", "The sign-in could not be verified");
    }
    return payload;
  }

  #signInCookieHeader(value: string): string {
    const { name, secure } = this.#config.config.signInCookie;
    return serializeCookie({
      name,
      value,
      path: "/",
      httpOnly: true,
      secure,
      // `Strict` is refused *by name* for this cookie: the OIDC callback is a
      // cross-site top-level navigation, and a Strict cookie would simply not arrive.
      sameSite: "Lax",
      maxAge: Math.floor(SIGN_IN_COOKIE_TTL_MS / 1000),
    });
  }

  /**
   * The CSRF double-submit cookie for a freshly issued session. Attributes
   * come from config, except `HttpOnly` — this is the one cookie written without it, deliberately,
   * so the SPA can read the value it has to echo back in `x-moat8-csrf`. See `platform/http/csrf.ts`
   * for why the layer is bought at all on a single origin.
   */
  #csrfCookieHeader(session: { readonly sessionId: string; readonly expiresAt: Date }): string {
    const { name, secure } = this.#config.config.csrfCookie;
    return csrfCookieHeader({
      name,
      secure,
      token: mintCsrfToken(session.sessionId, this.#config.config.sessionSecret),
      maxAgeSeconds: Math.max(0, Math.floor((session.expiresAt.getTime() - Date.now()) / 1000)),
    });
  }

  /**
   * Everything the callback checks before there is an Account — each check a refusal of its own,
   * which `callback` turns into a landing rather than a body [see there].
   */
  async #completeAtGoogle(request: HttpRequest, sealed: string | undefined): Promise<SignInOutcome> {
    const { identity, tipsOptOut } = await this.#verifiedAtGoogle(request, sealed);
    return this.#signIn.resolve(identity, { clientIp: this.#clientIp(request), tipsOptOut });
  }

  /**
   * Every check `#completeAtGoogle` makes before there is an Account, and nothing after — plus the
   * tips opt-out `start` sealed beside `state`, read from the cookie those checks just opened.
   */
  async #verifiedAtGoogle(
    request: HttpRequest,
    sealed: string | undefined,
  ): Promise<{ readonly identity: VerifiedIdentity; readonly tipsOptOut: boolean }> {
    if (firstString(request.query.error) !== undefined) {
      // Google declined (`access_denied`, `consent_required`, …). The parameter itself is not
      // echoed back: it is attacker-influencable text on an unauthenticated response.
      throw new ApiError(401, "unauthorized", "Google did not complete the sign-in");
    }

    const code = firstString(request.query.code);
    const state = firstString(request.query.state);
    if (!code || !state) {
      throw new ApiError(400, "validation_failed", "The sign-in callback is missing its code or state");
    }

    const expected = this.#openSignInCookie(sealed);
    if (!constantTimeEquals(expected.state, state)) {
      throw new ApiError(401, "unauthorized", "The sign-in could not be verified");
    }

    return { identity: await this.#verify(code, expected.codeVerifier), tipsOptOut: expected.tipsOptOut === true };
  }

  /**
   * Whether this callback closes a step-up window [`stepUpWindow`]. Read leniently — a cookie that
   * will not open is the ordinary flow's to refuse, with the ordinary landing.
   */
  #isWindowFlow(sealed: string | undefined): boolean {
    try {
      return unseal<Partial<SignInCookiePayload>>(sealed, this.#config.config.sessionSecret).window === true;
    } catch {
      return false;
    }
  }

  /**
   * **The step-up window's callback**. Every exit lands on
   * `STEP_UP_DONE_PATH` — plain when the session was confirmed, with a `reason` from
   * `stepUpWindowReasonSchema` when nothing changed — and the only write it can make is the one
   * Google's full-page step-up makes: `authenticated_at` forward on the session this browser holds.
   *
   * Stricter than the full-page flow in one way, on purpose: the identity must be this Account's
   * [`SignInService.resolvesTo`] **before** `resolve` runs, so a different Google account neither
   * signs the browser in as itself nor gets an Account created for it. Behind a dialog that says
   * *confirm it is you*, anything else would be a surprise.
   */
  async #completeInWindow(
    request: HttpRequest,
    response: HttpResponse,
    cookieHeader: string | undefined,
    sealed: string | undefined,
  ): Promise<void> {
    let reason: StepUpWindowReason | undefined;
    const held = await this.#sessions.authenticate(cookieHeader);
    if (!held) {
      reason = "signed_out";
    } else {
      try {
        // The sealed tips opt-out is not needed: `resolvesTo` below means nothing here creates.
        const { identity } = await this.#verifiedAtGoogle(request, sealed);
        if (await this.#signIn.resolvesTo(identity, held.accountId)) {
          // Finds the same Account and brings its Google identity up to date, as a full-page step-up
          // would; it cannot create one, because `resolvesTo` has just found it. `tipsOptOut: true` is
          // the value for a path that offers no choice, and has nothing to apply to here.
          await this.#signIn.resolve(identity, { clientIp: this.#clientIp(request), tipsOptOut: true });
          await this.#sessions.markAuthenticatedNow(held.sessionId);
        } else {
          reason = "other_account";
        }
      } catch (cause) {
        const refused = signInRefusalOf(cause, firstString(request.query.error));
        if (refused === undefined) throw cause;
        reason = refused;
      }
    }

    const done = `${this.#requirePublicOrigin()}${STEP_UP_DONE_PATH}`;
    response.setHeader("Location", reason === undefined ? done : `${done}?reason=${reason}`);
    response.status(302);
    response.end();
  }

  /**
   * Where a refused callback sends the browser. Someone holding a session was confirming who they are, not signing in, so they go back into the app — the step-up return path, where the
   * screen they left says nothing has happened yet — rather than to a sign-in screen for an account
   * they are still in. Everyone else lands on the sign-in screen, told which of the reasons it was.
   * Both addresses are `PUBLIC_ORIGIN` plus constants and a closed enum, never request input.
   */
  async #landRefusedSignIn(response: HttpResponse, cookieHeader: string | undefined, reason: SignInReason): Promise<void> {
    const origin = this.#requirePublicOrigin();
    const held = await this.#sessions.authenticate(cookieHeader);
    response.setHeader("Location", held ? `${origin}${APP_BASE_PATH}/` : `${origin}${SIGN_IN_PAGE_PATH}?reason=${reason}`);
    response.status(302);
    response.end();
  }

  #expiredSignInCookieHeader(): string {
    const { name, secure } = this.#config.config.signInCookie;
    return expireCookie({ name, path: "/", httpOnly: true, secure, sameSite: "Lax" });
  }

  /**
   * Recorded on the session row for the sessions list. The caller's address:
   * `main.api.ts` trusts the private hops in front of this process. It is a display
   * value, never an authorization input; nothing branches on it.
   */
  #clientIp(request: HttpRequest): string | null {
    return request.ip ?? request.socket?.remoteAddress ?? null;
  }

  #requirePublicOrigin(): string {
    const origin = this.#config.config.publicOrigin;
    if (!origin) {
      throw new ApiError(500, "internal_error", "Internal server error");
    }
    return origin.replace(/\/$/, "");
  }
}

/**
 * Which refusal a thrown callback check was, or `undefined` for a fault of ours [`callback`]. Every
 * check refuses with `400`/`401` and the registration limit with `429`; Google's own `error`
 * parameter decides only between *cancelled* and everything else, and is never repeated.
 */
function signInRefusalOf(cause: unknown, googleError: string | undefined): SignInReason | undefined {
  if (!(cause instanceof ApiError)) return undefined;
  const status = cause.getStatus();
  if (status === 429) return "rate_limited";
  if (status === 400 || status === 401) return googleError === "access_denied" ? "google_cancelled" : "google_failed";
  return undefined;
}
