import { Body, Controller, Get, Header, HttpCode, Param, Post, Put, Req, Res } from "@nestjs/common";
import { DASHBOARD_API_BASE_PATH, completePlanChoiceRequestSchema, setAnalyticsObjectionRequestSchema } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { isUuid } from "../../platform/db/uuid.js";
import { ApiError } from "../../platform/http/api-error.js";
import { requireSessionRequest } from "../../platform/http/principal.js";
import { SessionService } from "../identity/session.service.js";
import { type DashboardAccountScreen, DashboardAccountService } from "./dashboard-account.service.js";

export class CompletePlanChoiceDto extends createZodDto(completePlanChoiceRequestSchema) {}

export class SetAnalyticsObjectionDto extends createZodDto(setAnalyticsObjectionRequestSchema) {}

/**
 * **The Settings screen's routes.**
 *
 * | Route | Gating |
 * |---|---|
 * | `GET /api/dashboard/account` | never — `read-account` |
 * | `PUT /api/dashboard/account/analytics` | never — `set-analytics-objection` |
 * | `GET /api/dashboard/sessions` | never — `read-sessions` |
 * | `POST /api/dashboard/sessions/:sessionId/revoke` | never — `revoke-session` |
 *
 * The account id comes from the session the guard resolved and never from the request; there is no `:accountId` in any path, because there is exactly one
 * Account per session and no membership to select within. `:sessionId` is not a tenant
 * selector: it is matched *inside* that Account, so another Account's id is a `404` by the same code
 * path an unknown id is.
 */
@Controller(DASHBOARD_API_BASE_PATH)
export class DashboardAccountController {
  readonly #account: DashboardAccountService;
  readonly #sessions: SessionService;

  constructor(account: DashboardAccountService, sessions: SessionService) {
    this.#account = account;
    this.#sessions = sessions;
  }

  @Get("account")
  @Header("Cache-Control", "no-store")
  async read(@Req() request: object): Promise<DashboardAccountScreen> {
    const { session } = requireSessionRequest(request);
    return this.#account.screen(session.accountId);
  }

  @Put("account/plan-choice")
  @Header("Cache-Control", "no-store")
  async completePlanChoice(@Req() request: object, @Body() _body: CompletePlanChoiceDto) {
    const {session} = requireSessionRequest(request);
    return this.#account.completePlanChoice(session.accountId);
  }

  /**
   * **The *Usage analytics* switch**. `{ objected: true }` stops
   * product analytics for this Account from the next batch on; `false` lets it resume. Never gated:
   * it changes only what our own analytics records about the person asking, nothing in the Vault.
   */
  @Put("account/analytics")
  async setAnalytics(
    @Req() request: object,
    @Body() body: SetAnalyticsObjectionDto,
  ): Promise<{ analyticsObjectedAt: string | null }> {
    const { session } = requireSessionRequest(request);
    return this.#account.setAnalyticsObjection(session.accountId, body.objected, new Date());
  }

  /** The Account's signed-in browsers, newest first, with the caller's own marked `current`. */
  @Get("sessions")
  async sessions(@Req() request: object): Promise<{
    sessions: { id: string; createdAt: string; ip: string | null; userAgent: string | null; current: boolean }[];
  }> {
    const { session } = requireSessionRequest(request);
    const rows = await this.#sessions.listForAccount(session.accountId);
    return {
      sessions: rows.map((row) => ({
        id: row.id,
        createdAt: row.createdAt.toISOString(),
        ip: row.ip,
        userAgent: row.userAgent,
        current: row.id === session.sessionId,
      })),
    };
  }

  /**
   * **Signs one browser out.** Never gated by step-up: this is the control someone
   * reaches for when they see a session they do not recognise. Revoking the caller's own session is
   * a logout, so the cookie is cleared with it.
   */
  // 200, not Nest's default 201 for a POST: this creates nothing.
  @Post("sessions/:sessionId/revoke")
  @HttpCode(200)
  async revokeSession(
    @Req() request: object,
    @Param("sessionId") sessionId: string,
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): void },
  ): Promise<{ revoked: true }> {
    const { session } = requireSessionRequest(request);
    if (!isUuid(sessionId) || (await this.#sessions.revokeForAccount(session.accountId, sessionId)) === 0) {
      throw new ApiError(404, "not_found", "No such session");
    }
    if (sessionId.toLowerCase() === session.sessionId.toLowerCase()) {
      response.setHeader("Set-Cookie", this.#sessions.expiredSessionCookieHeader());
    }
    return { revoked: true };
  }
}
