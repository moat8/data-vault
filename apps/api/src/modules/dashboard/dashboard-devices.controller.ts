import { Body, Controller, Get, HttpCode, Param, Post, Put, Req } from "@nestjs/common";
import { DASHBOARD_API_BASE_PATH, deviceNameSchema } from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { ALL_CONNECTIONS } from "../../platform/db/scope/connection-scope.js";
import { normaliseFileFilters } from "../../platform/db/scope/file-filter.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import { requireSessionRequest } from "../../platform/http/principal.js";
import { canonicalMint, mintSetupCodeSchema } from "../identity/setup-code-input.js";
import { SetupCodesService } from "../identity/setup-codes.service.js";
import { type DashboardDevicesScreen, DashboardDevicesService } from "./dashboard-devices.service.js";

/**
 * **The Devices screen's routes**.
 *
 * | Route | Gating |
 * |---|---|
 * | `GET /api/dashboard/devices` | never — `read-devices` |
 * | `POST /api/dashboard/setup-codes` | **step-up** — `mint-setup-code` |
 * | `POST /api/dashboard/setup-codes/:setupCodeId/cancel` | never — `cancel-setup-code` |
 * | `POST /api/dashboard/devices/:deviceId/revoke` | never — `revoke-device-token` |
 * | `PUT /api/dashboard/devices/:deviceId/name` | never — `rename-device` |
 * | `PUT /api/dashboard/devices/:deviceId/scope` | **step-up** — `edit-device-scope` |
 *
 * Minting yields a durable credential that outlives the victim's logout,
 * while revoking and cancelling are **defensive**. a control that stops working in the moment
 * somebody reaches for it is not a control. None of that is decided here.
 * [`step-up.operations.ts`](../identity/step-up.operations.ts) is the only list and
 * [`step-up.guard.ts`](../identity/step-up.guard.ts) the only reader; this controller carries no
 * marker and no opinion about its own sensitivity.
 *
 * The first two moved here from `modules/identity` when the surface took the `/api/dashboard/*` prefix.
 *
 * **`{vaultId}` is in no path**. `:deviceId` and `:setupCodeId` are not tenant
 * selectors: both are looked up *inside* the caller's `VaultScope`, so another Vault's id is a `404`
 * by the same code path an unknown id is.
 */

export { mintSetupCodeSchema } from "../identity/setup-code-input.js";

export const replaceDeviceScopeSchema = mintSetupCodeSchema.safeExtend({deviceName: z.never().optional()});
export class ReplaceDeviceScopeDto extends createZodDto(replaceDeviceScopeSchema) {}

export class MintSetupCodeDto extends createZodDto(mintSetupCodeSchema) {}

/** A Device's new name — required at rename, normalised like a name supplied at mint. */
export const renameDeviceSchema = z.object({ name: deviceNameSchema });

export const revokeDeviceSchema = z.object({deleteData: z.boolean().optional()}).strict().default({});
export class RevokeDeviceDto extends createZodDto(revokeDeviceSchema) {}

export class RenameDeviceDto extends createZodDto(renameDeviceSchema) {}

@Controller(DASHBOARD_API_BASE_PATH)
export class DashboardDevicesController {
  readonly #devices: DashboardDevicesService;
  readonly #setupCodes: SetupCodesService;
  readonly #analytics: AnalyticsService;

  constructor(devices: DashboardDevicesService, setupCodes: SetupCodesService, analytics: AnalyticsService) {
    this.#devices = devices;
    this.#setupCodes = setupCodes;
    this.#analytics = analytics;
  }

  /** The whole `/devices` screen: Devices, then the codes waiting to be used. */
  @Get("devices")
  async list(@Req() request: object): Promise<DashboardDevicesScreen> {
    const { scope } = requireSessionRequest(request);
    return this.#devices.screen(scope, new Date());
  }

  /**
   * Mints a Setup code, once the session has proved it is recent.
   *
   * The plaintext code is in this response and in no other: it is stored as a SHA-256 and there is
   * no endpoint, anywhere, that reads one back out. Because a caption arrives after the person has decided how
   * much attention to pay.
   */
  @Post("setup-codes")
  async mint(
    @Req() request: object,
    @Body() body: MintSetupCodeDto,
  ): Promise<{ code: string; expiresAt: string; sources: ConnectionScope }> {
    const { scope, session } = requireSessionRequest(request);
    const { sources, fileFilters } = canonicalMint(body);
    const filters = normaliseFileFilters(fileFilters);
    const minted = await this.#setupCodes.mint(scope, body.deviceName ?? null, sources, filters);
    // Whether the code covers every Source and whether it filters — never which Sources, which
    // filters or the Device's name: all three are the person's own.
    this.#analytics.capture(
      "setup_code_created",
      { accountId: session.accountId },
      { scope: sources === ALL_CONNECTIONS ? "all" : "chosen", has_filters: Object.keys(filters).length > 0 },
    );
    return { code: minted.code, expiresAt: minted.expiresAt.toISOString(), sources: minted.sources };
  }

  /**
   * **Cancels a pending Setup code**. The pending row's only action, and never *Show
   * again* — only `code_sha256` is stored, so a lost code is replaced rather than re-revealed.
   *
   * A `POST …/cancel` rather than a `DELETE`, matching the revoke route below: the row is not erased.
   * A cancelled code stays as the record that it was minted, exactly as a revoked Device does.
   */
  // 200, not Nest's default 201 for a POST: this creates nothing.
  @Post("setup-codes/:setupCodeId/cancel")
  @HttpCode(200)
  async cancelSetupCode(
    @Req() request: object,
    @Param("setupCodeId") setupCodeId: string,
  ): Promise<{ cancelled: true }> {
    const { scope } = requireSessionRequest(request);
    await this.#devices.cancelSetupCode(scope, setupCodeId, new Date());
    return { cancelled: true };
  }

  /**
   * **Revokes one Device**. Never gated by step-up: this is the control
   * someone reaches for when a laptop has just been stolen, and one that demanded a fresh Google
   * round trip at that moment would be a control that stops working when it is needed.
   *
   * **Session principals only.** A Device holding a bearer token can revoke *itself*
   * (`POST /api/device/revoke`) and nothing else — letting one Device revoke its siblings would hand
   * a stolen token the power to shut down the rest of the Vault, which is a wider blast radius than
   * the credential ever had. The refusal names that route, which is why it is spelled here rather
   * than left to `requireSessionRequest`'s default.
   */
  // 200, not Nest's default 201 for a POST: this creates nothing.
  @Post("devices/:deviceId/revoke")
  @HttpCode(200)
  async revoke(@Req() request: object, @Param("deviceId") deviceId: string, @Body() body: RevokeDeviceDto): Promise<{ revoked: true }> {
    const { scope } = requireSessionRequest(request, "A Device may revoke only itself");
    await this.#devices.revokeDevice(scope, deviceId, new Date(), body?.deleteData === true);
    return { revoked: true };
  }

  @Put("devices/:deviceId/scope")
  async replaceScope(@Req() request: object, @Param("deviceId") deviceId: string, @Body() body: ReplaceDeviceScopeDto) {
    const {scope} = requireSessionRequest(request);
    const {sources, fileFilters} = canonicalMint(body);
    return this.#devices.replaceScope(scope, deviceId, sources, normaliseFileFilters(fileFilters), new Date());
  }

  /**
   * **Renames one Device.** The name is display only — never an authorization input, never sent to
   * the Device — so the route is never gated and a turned-off Device may be renamed as well. Session
   * principals only, like every route here: a Device has no business naming itself or its siblings.
   */
  @Put("devices/:deviceId/name")
  async rename(
    @Req() request: object,
    @Param("deviceId") deviceId: string,
    @Body() body: RenameDeviceDto,
  ): Promise<{ name: string }> {
    const { scope } = requireSessionRequest(request);
    return this.#devices.renameDevice(scope, deviceId, body.name, new Date());
  }
}
