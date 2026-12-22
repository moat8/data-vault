import { randomBytes } from "node:crypto";
import { Controller, Get, Req, Res } from "@nestjs/common";
import { MICROSOFT_ADMIN_CONSENT_PATH } from "@moat8/contract";
import { ConfigService } from "../../platform/config/config.service.js";
import { ApiError } from "../../platform/http/api-error.js";
import { Public } from "../../platform/http/public.decorator.js";
import { MICROSOFT_OAUTH_CLIENT_KEY, OauthClientRegistry } from "./oauth-clients.js";

/**
 * **Microsoft admin consent — the link and the landing**.
 *
 * A tenant administrator opens `…/start`, is sent to Microsoft's consent screen for the one shared
 * Moat8 Entra app, and Microsoft returns them to the landing. Nothing is stored and nothing is
 * decided here: consent lives in the tenant, and the first member to connect finds out whether it is
 * there. So both routes are `@Public()`, write nothing, and the landing is two fixed pages.
 *
 * ⚠ **No query value reaches the response or a log.** The landing is an unauthenticated page whose
 * query Microsoft fills (`error_description`, `tenant`, `state`); echoing any of it is reflected XSS,
 * and logging it is writing attacker text. It reads one thing — whether `admin_consent` is exactly
 * `True` — and discards the rest. `state` is minted for Microsoft's protocol and is not checked on
 * return: there is no session or record to bind it to, and a forged landing can only show a sentence.
 *
 * The redirect host is a constant, and `organizations` — never `common` — because a personal account
 * has no tenant to consent for.
 */

const CONSENT_URL = "https://login.microsoftonline.com/organizations/v2.0/adminconsent";
// `.default` grants every permission the app registration lists statically (offline_access, User.Read, Mail.Read,
// Calendars.Read, and Teams' User.ReadBasic.All, Team.ReadBasic.All, Channel.ReadBasic.All, ChannelMessage.Read.All,
// Chat.Read) — what a connect asks for, so a member is not sent back for the ones a narrower list left out.
// ponytail: one link approves Outlook and Teams together; a per-Source scope list if an admin balks at Teams' part.
const SCOPE = "https://graph.microsoft.com/.default";
const STATE_BYTES = 16;

const APPROVED = "Approved. People in your organisation can now connect Outlook and Teams in Moat8.";
const NOT_APPROVED = "Not approved. Nothing was changed.";

interface HttpResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string | string[]): unknown;
  end(body?: string): unknown;
}

function page(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Moat8</title></head><body><p>${message}</p></body></html>`;
}

@Controller()
export class MicrosoftAdminConsentController {
  readonly #clients: OauthClientRegistry;
  readonly #config: ConfigService;

  constructor(clients: OauthClientRegistry, config: ConfigService) {
    this.#clients = clients;
    this.#config = config;
  }

  @Public("an administrator follows a copied link and has no Moat8 session; it only redirects to Microsoft and writes nothing")
  @Get(`${MICROSOFT_ADMIN_CONSENT_PATH}/start`)
  start(@Res() response: HttpResponse): void {
    const client = this.#clients.find(MICROSOFT_OAUTH_CLIENT_KEY);
    if (client === undefined) throw new ApiError(404, "not_found", "Not found");
    const query = {
      client_id: client.clientId,
      scope: SCOPE,
      redirect_uri: `${this.#requirePublicOrigin()}${MICROSOFT_ADMIN_CONSENT_PATH}`,
      state: randomBytes(STATE_BYTES).toString("hex"),
    };
    const search = Object.entries(query)
      .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
      .join("&");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Location", `${CONSENT_URL}?${search}`);
    response.status(302);
    response.end();
  }

  @Public("Microsoft returns the administrator here with no Moat8 session; it renders one of two fixed pages and reads nothing else")
  @Get(MICROSOFT_ADMIN_CONSENT_PATH)
  landing(@Req() request: { readonly query: Record<string, unknown> }, @Res() response: HttpResponse): void {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.status(200);
    response.end(page(request.query.admin_consent === "True" ? APPROVED : NOT_APPROVED));
  }

  #requirePublicOrigin(): string {
    const origin = this.#config.config.publicOrigin;
    if (!origin) throw new ApiError(500, "internal_error", "Internal server error");
    return origin.replace(/\/$/, "");
  }
}
