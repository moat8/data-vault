import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, Res } from "@nestjs/common";
import { createZodDto } from "nestjs-zod";
import type { IncomingMessage, ServerResponse } from "node:http";
import { OAUTH_BASE_PATH, OAUTH_CONSENT_PATH, oauthConsentDecisionSchema } from "@moat8/contract";
import { requireSessionRequest } from "../../platform/http/principal.js";
import { Public } from "../../platform/http/public.decorator.js";
import { OauthService } from "./oauth.service.js";
class DecisionDto extends createZodDto(oauthConsentDecisionSchema) {}
@Controller(OAUTH_BASE_PATH)
export class OauthController {
  constructor(private readonly oauth: OauthService) {}
  @Get("authorize")
  @Public("Starts cookie-bound pending consent before owner sign-in; issues no application credential")
  async authorize(@Req() req: IncomingMessage, @Res() res: ServerResponse) { await this.oauth.protocol(req, res); }
  @Get("authorize/:uid")
  async resume(@Req() req: IncomingMessage, @Res() res: ServerResponse) { requireSessionRequest(req); await this.oauth.protocol(req, res); }
  @Post("token")
  @Public("The OAuth provider authenticates the confidential client, code and S256 verifier")
  async token(@Req() req: IncomingMessage, @Res() res: ServerResponse) { await this.oauth.protocol(req, res); }
  @Post("revoke")
  @Public("The OAuth provider authenticates the confidential client and checks token ownership")
  async revoke(@Req() req: IncomingMessage, @Res() res: ServerResponse) { await this.oauth.protocol(req, res); }
  @Get("jwks")
  @Public("Public verification keys for the explicitly configured OAuth issuer")
  async jwks(@Req() req: IncomingMessage, @Res() res: ServerResponse) { await this.oauth.protocol(req, res); }
  @Get(".well-known/openid-configuration")
  @Public("Public metadata describing only enabled OAuth capabilities")
  async discovery(@Req() req: IncomingMessage, @Res() res: ServerResponse) { await this.oauth.protocol(req, res); }
  @Get("interactions/:uid")
  @Public("Only a valid provider interaction cookie can open the fixed SPA consent screen; details and decisions require owner Session")
  async landing(@Req() req: IncomingMessage, @Res() res: ServerResponse, @Param("uid") uid: string) {
    await this.oauth.landing(req, res);
    res.statusCode = 303; res.setHeader("Cache-Control", "no-store"); res.setHeader("Location", `${OAUTH_CONSENT_PATH}/${encodeURIComponent(uid)}`); res.end();
  }
  @Get("interactions/:uid/details")
  @Header("Cache-Control", "no-store")
  details(@Req() req: IncomingMessage, @Res({passthrough: true}) res: ServerResponse) { return this.oauth.details(req, res); }
  @Post("interactions/:uid/decision")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  decision(@Req() req: IncomingMessage, @Res({passthrough: true}) res: ServerResponse, @Body() body: DecisionDto) { return this.oauth.decision(req, res, body.approve); }
}
