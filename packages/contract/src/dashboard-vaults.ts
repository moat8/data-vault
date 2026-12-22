import { z } from "zod";
import { isoTimestamp } from "./dashboard-primitives.js";
import { DASHBOARD_API_BASE_PATH } from "./paths.js";

/**
 * **The Account's Vaults, on the wire**.
 *
 * Five routes, session only (a Device or Platform token is refused on every one):
 *
 * - `GET /api/dashboard/vaults` → `200` {@link dashboardVaultsResponseSchema}, oldest Vault first.
 * - `POST /api/dashboard/vaults` {@link createVaultRequestSchema} → `201` {@link vaultEntrySchema}.
 *   Creating does **not** switch the Session.
 * - `PATCH /api/dashboard/vaults/:vaultId` {@link renameVaultRequestSchema} → `200` {@link vaultEntrySchema}.
 *   Renaming never moves the Session.
 * - `PUT /api/dashboard/vaults/current` {@link switchVaultRequestSchema} → `204`. The Session now shows that
 *   Vault; the tab follows by `setShownVault` (`apps/web/src/dashboard/vaults.ts`).
 * - `DELETE /api/dashboard/vaults/:vaultId` → `204`, behind a fresh sign-in (step-up). Only the Vault the
 *   Session shows, never Main (`409 vault_is_main`); any other id is `404 vault_not_found`. Its Sources are
 *   disconnected, its Buffer, Devices and data deleted, and every Session that showed it now shows Main.
 *   `409 vault_busy` when the Vault is still finishing something — a Source connecting or a file arriving;
 *   nothing is lost, and asking again after a minute disconnects and purges what turned up.
 *
 * Errors: `400 invalid_vault_name` (nothing left after {@link normalizeVaultName}), `409 vault_name_taken`
 * (the same name in any case already in this Account), `409 vault_limit_reached` (the Account already holds
 * {@link VAULT_LIMIT} Vaults), `404 vault_not_found` (not a Vault of this Account — a foreign id, a gone one,
 * or a string that is no id at all).
 *
 * The name fields are plain strings on purpose: a bad name is `invalid_vault_name`, not the generic
 * validation answer, so the screen can say which rule it broke.
 */

export const DASHBOARD_VAULTS_PATH = `${DASHBOARD_API_BASE_PATH}/vaults`;
export const DASHBOARD_CURRENT_VAULT_PATH = `${DASHBOARD_VAULTS_PATH}/current`;

export const VAULT_NAME_MAX_LENGTH = 64;

/** Vaults one Account may hold — a guard against a script creating thousands, not a tariff. */
export const VAULT_LIMIT = 10;

/**
 * The name as it is stored: trimmed, 1–64 characters (code points, not UTF-16 units). `null` when
 * nothing usable is left. Uniqueness — per Account, ignoring case — is the server's to check.
 */
export function normalizeVaultName(raw: string): string | null {
  const name = raw.trim();
  const length = [...name].length;
  return length >= 1 && length <= VAULT_NAME_MAX_LENGTH ? name : null;
}

export const vaultEntrySchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  created_at: isoTimestamp,
});

export type VaultEntryWire = z.infer<typeof vaultEntrySchema>;

/** One Vault in the Account's list, with what it holds — a row of the Vaults screen. */
export const vaultSummarySchema = vaultEntrySchema.extend({
  /** Sources that are not disconnected. */
  source_count: z.number().int().nonnegative(),
  /** Computers whose key still works: `standard` Devices, not revoked. */
  device_count: z.number().int().nonnegative(),
});

export type VaultSummaryWire = z.infer<typeof vaultSummarySchema>;

export const dashboardVaultsResponseSchema = z.object({
  vaults: z.array(vaultSummarySchema),
  /** The Vault this Session shows — always one of `vaults`. */
  current_vault_id: z.uuid(),
});

export type DashboardVaultsResponseWire = z.infer<typeof dashboardVaultsResponseSchema>;

export const createVaultRequestSchema = z.object({ name: z.string() });

export type CreateVaultRequestWire = z.infer<typeof createVaultRequestSchema>;

export const renameVaultRequestSchema = z.object({ name: z.string() });

export type RenameVaultRequestWire = z.infer<typeof renameVaultRequestSchema>;

export const switchVaultRequestSchema = z.object({ vault_id: z.string() });

export type SwitchVaultRequestWire = z.infer<typeof switchVaultRequestSchema>;

/** `204` of `PUT /vaults/current`: no body. */
export const switchVaultResponseSchema = z.undefined();

/** `204` of `DELETE /vaults/:vaultId`: no body. */
export const deleteVaultResponseSchema = z.undefined();
