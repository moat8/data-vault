import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Put, Req } from "@nestjs/common";
import {
  DASHBOARD_API_BASE_PATH,
  type DashboardVaultsResponseWire,
  type VaultEntryWire,
  createVaultRequestSchema,
  renameVaultRequestSchema,
} from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { DatabaseService } from "../../platform/db/database.module.js";
import { requireSessionRequest } from "../../platform/http/principal.js";
import { VaultsService } from "../identity/vaults.service.js";
import { VaultCountsRepository } from "./unscoped/vault-counts.repository.js";
import { VaultDeletionService } from "./vault-deletion.service.js";

export class CreateVaultDto extends createZodDto(createVaultRequestSchema) {}

export class RenameVaultDto extends createZodDto(renameVaultRequestSchema) {}

/**
 * `switchVaultRequestSchema` of the contract, as the server reads it: the global case pipe has turned
 * the wire's `vault_id` into `vaultId` before validation [`wire-http.ts`].
 */
export const switchVaultSchema = z.object({ vaultId: z.string() });

export class SwitchVaultDto extends createZodDto(switchVaultSchema) {}

/**
 * **The Account's Vaults**. Session only:
 * a Device token is `403` here and a Platform token `401`, by `requireSessionRequest` and the global
 * guard. Never gated by step-up — a name and a pointer, nothing that leaves the Vault.
 *
 * Only `PUT current` moves the Session. Creating and renaming leave it where it was, so a tab that
 * is not looking at the Vault it just made keeps working.
 */
@Controller(DASHBOARD_API_BASE_PATH)
export class DashboardVaultsController {
  readonly #vaults: VaultsService;
  readonly #deletion: VaultDeletionService;
  readonly #database: DatabaseService;

  constructor(vaults: VaultsService, deletion: VaultDeletionService, database: DatabaseService) {
    this.#vaults = vaults;
    this.#deletion = deletion;
    this.#database = database;
  }

  @Get("vaults")
  @Header("Cache-Control", "no-store")
  async list(@Req() request: object): Promise<DashboardVaultsResponseWire> {
    const { scope, session } = requireSessionRequest(request);
    const listed = await this.#vaults.list(session.accountId, scope.vaultId);
    const counts = await new VaultCountsRepository(this.#database.db).ofAccount(session.accountId);
    return {
      ...listed,
      vaults: listed.vaults.map((vault) => ({
        ...vault,
        source_count: counts.get(vault.id)?.sources ?? 0,
        device_count: counts.get(vault.id)?.devices ?? 0,
      })),
    };
  }

  @Post("vaults")
  async create(@Req() request: object, @Body() body: CreateVaultDto): Promise<VaultEntryWire> {
    const { session } = requireSessionRequest(request);
    return this.#vaults.create(session.accountId, body.name);
  }

  // `PUT` only: `PATCH /vaults/current` reads `current` as a Vault id, which is no uuid — a 404.
  @Put("vaults/current")
  @HttpCode(204)
  async switchTo(@Req() request: object, @Body() body: SwitchVaultDto): Promise<void> {
    const { session } = requireSessionRequest(request);
    await this.#vaults.switchTo(session.accountId, session.sessionId, body.vaultId);
  }

  @Delete("vaults/:vaultId")
  @HttpCode(204)
  async remove(@Req() request: object, @Param("vaultId") vaultId: string): Promise<void> {
    const { scope, session } = requireSessionRequest(request);
    await this.#deletion.deleteShown(session.accountId, scope, vaultId);
  }

  @Patch("vaults/:vaultId")
  async rename(
    @Req() request: object,
    @Param("vaultId") vaultId: string,
    @Body() body: RenameVaultDto,
  ): Promise<VaultEntryWire> {
    const { session } = requireSessionRequest(request);
    return this.#vaults.rename(session.accountId, vaultId, body.name);
  }
}
