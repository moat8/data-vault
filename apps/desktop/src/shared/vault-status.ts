import type { DesktopVaultState } from "./ipc.js";

/**
 * The single source of the "is everything OK right now?" decision.
 *
 * That question used to be answered in two places with two different signals: the window's
 * cards (`statusOf`) read `vault.lastError`, while the tray's tooltip (`summaryTitle`) read
 * `vault.activity === "error"`. Those fields are not the same thing — `lastError` is durable
 * (it persists until the next successful sync) while `activity` is transient (it flips to
 * `"syncing"` the moment a retry starts). Mid-retry the two surfaces disagreed: the card said
 * "Error" while the tray said "syncing".
 *
 * This module is the one place vault facts are turned into a verdict, read by both the window
 * (in a later candidate) and the tray (now). The error signal is `lastError`, not `activity`,
 * on purpose: an in-flight retry does not clear a problem, so a Vault whose last sync failed is
 * still in trouble even while it is `"syncing"` again. `fleetStatus` is composed from the
 * per-Vault verdicts, so the two surfaces can never again drift apart.
 *
 * Verdicts only, no words: this returns a semantic status (an enum-like string union), never a
 * finished user-facing string. Each surface keeps its own vocabulary — the tray its terse
 * tooltips, the window its badges and sentences. Only the decision lives here.
 *
 * Pure logic: no DOM, no Electron, no Node, no clock. It reads `DesktopVaultState` fields and
 * an explicit app-level `running` flag, and nothing else.
 */

/**
 * The closed per-Vault verdict set — exactly the states the window's `statusOf()` produces.
 * Precedence (highest first): a Vault with a `lastError` is `"error"` even mid-retry.
 */
export type VaultStatus = "suspended" | "error" | "syncing" | "paused" | "waiting-contents" | "waiting" | "degraded" | "synced";

/**
 * The closed overall verdict set, composed from the per-Vault verdicts and one genuinely
 * fleet-level fact (are there any Vaults at all).
 */
export type FleetStatus = "empty" | "attention" | "syncing" | "idle" | "waiting-contents" | "synced";

/**
 * The one place a single Vault's facts become a verdict. `running` is the app-level flag (the
 * window reads it from `state.running`; here it is an explicit parameter). The precedence
 * mirrors `statusOf()` exactly, and `error` is checked FIRST — before `syncing` — so a Vault
 * that is retrying a failed sync still reads as `"error"`, not `"syncing"`.
 */
export function vaultStatus(
  vault: DesktopVaultState,
  ctx: { running: boolean },
): VaultStatus {
  if (vault.activity === "suspended" || vault.accessSuspension) return "suspended";
  if (vault.lastError) return "error";
  if (vault.activity === "syncing") return "syncing";
  if (!ctx.running || vault.activity === "idle") return "paused";
  if (vault.missingFiles > 0) return "waiting-contents";
  if (!vault.lastSyncAt) return "waiting";
  if (vault.degraded) return "degraded";
  return "synced";
}

/**
 * The overall verdict, COMPOSED from the per-Vault verdicts — never re-derived from raw
 * fields. Precedence: no Vaults → `empty`; any Vault in trouble → `attention`; any Vault
 * syncing → `syncing`; otherwise `synced` while running, `idle` when not. Because `attention`
 * is driven by the per-Vault `"error"` verdict (which is `lastError`-based), the fleet cannot
 * disagree with a card that shows "Error".
 */
export function fleetStatus(
  vaults: readonly DesktopVaultState[],
  ctx: { running: boolean },
): FleetStatus {
  if (vaults.length === 0) return "empty";
  const statuses = vaults.map((vault) => vaultStatus(vault, ctx));
  if (statuses.some((status) => (status === "error" || status === "suspended"))) return "attention";
  if (statuses.some((status) => status === "syncing")) return "syncing";
  if (ctx.running && statuses.includes("waiting-contents")) return "waiting-contents";
  return ctx.running ? "synced" : "idle";
}
