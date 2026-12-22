import type { DesktopState } from "../../shared/ipc.js";
import { fleetStatus, vaultStatus } from "../../shared/vault-status.js";
import { count, formatWhen } from "../format.js";
import { fleetText } from "./card-text.js";

/**
 * The one-line summary above the grid. The headline adopts the shared verdict: `fleetStatus()`
 * decides, `fleetText()` supplies the words. Because `fleetStatus` ranks `syncing` above `idle`
 * (the tray's order), a manual sync while otherwise paused now reads "Syncing your files" — the
 * deliberate unification the old strip-only ordering lacked. The attention count is likewise the
 * number of Vaults whose per-Vault verdict is `"error"`, so it can never disagree with a card.
 */
export function StatusStrip({ state }: { state: DesktopState }) {
  const ctx = { running: state.running };
  const attention = state.vaults.filter((vault) => ["error", "suspended"].includes(vaultStatus(vault, ctx))).length;
  const files = state.vaults.reduce((total, vault) => total + vault.trackedFiles, 0);
  const newest = state.vaults
    .map((vault) => vault.lastSyncAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .pop();

  const headline = fleetText(fleetStatus(state.vaults, ctx));

  return (
    <div className="strip">
      <div className={headline.mod ? `strip-headline ${headline.mod}` : "strip-headline"} id="strip-headline">
        <span className="pulse-dot" id="strip-dot" />
        <span id="strip-title">{headline.title}</span>
      </div>
      <span className="strip-rule" />
      <span className="strip-fact" id="strip-count">
        <b>{count(state.vaults.length)}</b> connected
      </span>
      <span className="strip-fact" id="strip-files">
        <b>{count(files)}</b> files
      </span>
      <span className="strip-fact" id="strip-updated">
        Updated <b>{formatWhen(newest ?? null, Date.now())}</b>
      </span>
      <div className="grow" />
      <span className="pill pill-amber" id="strip-attention" hidden={attention === 0}>
        {attention} needs attention
      </span>
    </div>
  );
}
