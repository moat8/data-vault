import { Controller, Get, HttpCode, Param, Post, Req } from "@nestjs/common";
import { DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { isUuid } from "../../platform/db/uuid.js";
import { requireAuthenticatedRequest } from "../../platform/http/principal.js";
import { requireConnectionId } from "./connections.controller.js";
import { type AdmissionsView, TelegramAdmissionsService } from "./telegram-admissions.service.js";
import { TelegramGroupLeave } from "./telegram-group-leave.js";
import { noSuchConnection } from "./telegram-pairing.service.js";

/**
 * **The group list's route**  — `GET …/connections/:id/admissions`, session cookie, behind the global guard, **never step-up
 * gated** (`step-up.operations.ts`): ordinary use, and nothing in the answer is a credential.
 *
 * The path names no provider: a Connection with no list — any other Source, a disconnected one —
 * answers `404`, as an unknown id does. One per-group write: `POST
 * …/admissions/:group/leave`, session cookie and CSRF, never step-up gated either — leaving only narrows
 * what is collected, and adding the bot again undoes it.
 */
@Controller(DASHBOARD_API_BASE_PATH)
export class TelegramAdmissionsController {
  readonly #admissions: TelegramAdmissionsService;
  readonly #leave: TelegramGroupLeave;

  constructor(admissions: TelegramAdmissionsService, leave: TelegramGroupLeave) {
    this.#admissions = admissions;
    this.#leave = leave;
  }

  /** The list, in the order the page draws it. */
  @Get("connections/:id/admissions")
  async read(@Req() request: object, @Param("id") id: string): Promise<AdmissionsView> {
    const { scope } = requireAuthenticatedRequest(request);
    return this.#admissions.read(scope, requireConnectionId(id));
  }

  /** **The bot leaves the group** — `204` once Telegram said so; `:group` is the row id the list serves. */
  @Post("connections/:id/admissions/:group/leave")
  @HttpCode(204)
  async leave(@Req() request: object, @Param("id") id: string, @Param("group") group: string): Promise<void> {
    const { scope } = requireAuthenticatedRequest(request);
    // Not an id is an unknown group: `404`, never the database's refusal of a malformed uuid.
    if (!isUuid(group)) throw noSuchConnection();
    await this.#leave.leave(scope, requireConnectionId(id), group);
  }
}
