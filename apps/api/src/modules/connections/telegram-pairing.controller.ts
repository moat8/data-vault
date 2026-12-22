import { Body, Controller, Get, Param, Post, Put, Req, Res } from "@nestjs/common";
import { DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { requireAuthenticatedRequest } from "../../platform/http/principal.js";
import { requireConnectionId } from "./connections.controller.js";
import { type PairingLinkView, type PairingView, TelegramPairingService } from "./telegram-pairing.service.js";

/**
 * **The pairing routes**  —
 * session cookie, same-origin, behind the global guard and all three CSRF layers on the write.
 *
 * | Route | Answer | Step-up |
 * |---|---|---|
 * | `GET …/connections/:id/pairing` | the switch, the paired account or `null`, the add-to-group link | never |
 * | `POST …/connections/:id/pairing` (empty body) | `201 {link, expires_at}`, `Cache-Control: no-store` | **required** |
 * | `PUT …/connections/:id/pairing` `{gate_on}` | `200` with the `GET` body | **required**, both directions |
 *
 * The paths name no provider: a Connection with nothing to pair —
 * any other Source, a disconnected one — answers `404`, as an unknown id does. The gating is
 * `step-up.operations.ts`'s, keyed on method plus path, so the read and the mint are two decisions.
 */

/**
 * `POST …/:id/pairing`'s body: **empty, and strict about it** — the disconnect's shape and reason
 * (`connections.controller.ts`): nothing may ride along, and *no body* and `{}` are one request.
 */
export const createPairingLinkSchema = z.strictObject({}).default({});

export class CreatePairingLinkDto extends createZodDto(createPairingLinkSchema) {}

/**
 * `PUT …/:id/pairing`'s body: **the switch, and nothing beside it** — `gate_on` on the wire.
 * Strict, so no confirmation flag can ride along: the warning before turning it off is the web client's,
 * and the write destroys nothing.
 */
export const setOwnerGateSchema = z.strictObject({ gateOn: z.boolean() });

export class SetOwnerGateDto extends createZodDto(setOwnerGateSchema) {}

interface HttpResponse {
  setHeader(name: string, value: string): unknown;
}

@Controller(DASHBOARD_API_BASE_PATH)
export class TelegramPairingController {
  readonly #pairing: TelegramPairingService;

  constructor(pairing: TelegramPairingService) {
    this.#pairing = pairing;
  }

  /** The panel's read — polled every three seconds while a link is live and the tab is visible. */
  @Get("connections/:id/pairing")
  async read(@Req() request: object, @Param("id") id: string): Promise<PairingView> {
    const { scope } = requireAuthenticatedRequest(request);
    return this.#pairing.read(scope, requireConnectionId(id));
  }

  /**
   * *Create link* — `201`, Nest's default for a `POST`, because it creates a code. ⚠ **`no-store`**: the
   * answer carries a secret that works once, and no cache between here and the page may keep it.
   */
  @Post("connections/:id/pairing")
  async createLink(
    @Req() request: object,
    @Res({ passthrough: true }) response: HttpResponse,
    @Param("id") id: string,
    @Body() _body: CreatePairingLinkDto,
  ): Promise<PairingLinkView> {
    const { scope } = requireAuthenticatedRequest(request);
    const link = await this.#pairing.createLink(scope, requireConnectionId(id));
    response.setHeader("Cache-Control", "no-store");
    return link;
  }

  /**
   * **The switch, *Collect only groups I'm in*** — `200` with the read's body. Step-up gated in
   * both directions (`switch-owner-gate`).
   */
  @Put("connections/:id/pairing")
  async setSwitch(@Req() request: object, @Param("id") id: string, @Body() body: SetOwnerGateDto): Promise<PairingView> {
    const { scope } = requireAuthenticatedRequest(request);
    return this.#pairing.setSwitch(scope, requireConnectionId(id), body.gateOn);
  }
}
