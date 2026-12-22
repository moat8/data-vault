import { Body, Controller, HttpCode, Post, Req } from "@nestjs/common";
import { DEVICE_API_BASE_PATH } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { appVersionFrom, platformFrom } from "../../platform/analytics/device-client.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { mintVaultScopeForResolvedPrincipal } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { Public } from "../../platform/http/public.decorator.js";
import { readDeviceClientReport, requireAuthenticatedRequest } from "../../platform/http/principal.js";
import { DevicesRepository } from "./devices.repository.js";
import { SETUP_CODE_LENGTH, SetupCodesService } from "./setup-codes.service.js";
import { captureForVault } from "./vault-account.js";

/**
 * **The Device API** — `/api/device`, bearer tokens only, one surface with one kind of caller. The rest of the five calls (pulse, manifest, prepare, download) are L3's; what
 * lands here is enrollment and the credential's own off switch.
 *
 * **No path in this surface names a Vault**. `{vaultId}` was never authoritative — the
 * prototype read `req.device.vault_id` and 404'd a mismatch anyway — so removing it costs nothing
 * and shrinks this surface's list of client-supplied identifiers to one row (L3's `path` on download and
 * prepare). Neither route below takes an identifier at all: redeem carries its credential in the
 * body, and self-revocation names the Device by the token it presented.
 */

/**
 * What a Device sends to enroll. Both fields are `snake_case` on the wire (`device_name`) and
 * camelCase by the time they reach here — `SnakeCaseToCamelCasePipe` is the one place that
 * translation happens.
 *
 * `code` is bounded rather than exact-length because the redeemer normalises what a person typed
 * before hashing — the `M8-4F2K-9QX7-K4TP` the dashboard showed, the bare twelve behind it, either
 * case, and whatever separators the transcription picked up along the way. `SETUP_CODE_LENGTH` is
 * the floor because no accepted spelling is shorter than the canonical code itself; the ceiling is
 * there so an unauthenticated endpoint cannot be asked to hash a megabyte.
 */
export const redeemSetupCodeSchema = z.object({
  code: z.string().min(SETUP_CODE_LENGTH).max(64),
  /**
   * The client's own name for itself. Used only when the Setup code carries no name — the person's
   * name from the dashboard wins. Released clients still send it.
   */
  deviceName: z.string().min(1).max(120),
});

export class RedeemSetupCodeDto extends createZodDto(redeemSetupCodeSchema) {}

@Controller(DEVICE_API_BASE_PATH)
export class DeviceApiController {
  readonly #setupCodes: SetupCodesService;
  readonly #database: DatabaseService;
  readonly #analytics: AnalyticsService;

  constructor(setupCodes: SetupCodesService, database: DatabaseService, analytics: AnalyticsService) {
    this.#setupCodes = setupCodes;
    this.#database = database;
    this.#analytics = analytics;
  }

  /**
   * **Redeem — the second and last unauthenticated write in the system**. The Setup
   * code *is* the credential, which is why no session and no bearer token is required: the Device
   * being enrolled has neither, and that is the gap enrollment exists to cross.
   *
   * The answer is `{access_token, vault_id}` in `snake_case` — correcting the prototype's single
   * camelCase leak (`{accessToken, vault: {id}}`, `app.js:3688`), the one field that made
   * `packages/contract` carry two spellings.
   *
   * **The token is in this response and in no other.** Only its SHA-256 is stored; losing it means
   * revoke + re-enroll, never re-reveal.
   */
  @Public("the Setup code is the credential, and the Device being enrolled has no other")
  @Post("redeem")
  // 200, not Nest's default 201: there is no resource to point a `Location` at, and the useful part
  // of the answer is a credential rather than a created thing the caller can address.
  @HttpCode(200)
  async redeem(
    @Req() request: Parameters<typeof readDeviceClientReport>[0],
    @Body() body: RedeemSetupCodeDto,
  ): Promise<{ accessToken: string; vaultId: string }> {
    const client = readDeviceClientReport(request);
    const redeemed = await this.#setupCodes.redeem({ code: body.code, deviceName: body.deviceName, client });
    // The platform and version only — never the reported name, which embeds a hostname.
    const appVersion = appVersionFrom(client.clientVersion);
    captureForVault(
      this.#analytics,
      this.#database.db,
      mintVaultScopeForResolvedPrincipal({ kind: "setup-code", vaultId: redeemed.vaultId }),
      "device_enrolled",
      { platform: platformFrom(client.platform), ...(appVersion === undefined ? {} : { app_version: appVersion }) },
    );
    // `deviceId` is deliberately not returned: the wire contract is `{access_token, vault_id}`
    //  and inside a version changes are additive, so a field added here is one that can
    // never be removed.
    return { accessToken: redeemed.accessToken, vaultId: redeemed.vaultId };
  }

  /**
   * **A Device revokes itself, with its own token**  — the bounded answer to "Google is
   * down and the laptop was stolen". Ungated, and the list says so.
   *
   * It is bounded in exactly one way: the Device names itself by the credential it presented, so the
   * worst a stolen token can do here is destroy itself. Revoking any *other* Device needs the
   * dashboard and a session.
   */
  @Post("revoke")
  @HttpCode(200)
  async revokeSelf(@Req() request: object): Promise<{ revoked: boolean }> {
    const { principal, scope, device } = requireAuthenticatedRequest(request);
    if (principal.kind !== "device-token" || !device) {
      // A session reaching this route is not an error to explain — it has its own control, and this
      // one exists precisely for the case where the session cannot be obtained.
      throw new ApiError(403, "forbidden", "This route revokes the Device whose token was presented");
    }

    const revoked = await new DevicesRepository(this.#database.db).revoke(scope, device.deviceId, new Date());
    return { revoked };
  }
}
