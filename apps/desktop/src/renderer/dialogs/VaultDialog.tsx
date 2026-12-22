import { useEffect, useRef, useState } from "react";
import type { DesktopVaultState } from "../../shared/ipc.js";
import { vaultStatus } from "../../shared/vault-status.js";
import { CloseIcon, FolderIcon } from "../icons.js";
import { count, formatWhen } from "../format.js";
import { cardText } from "../vaults/card-text.js";
import { platformWords } from "../platform-words.js";

/**
 * Manage one Vault: its health, a sync/open pair, and disconnect. `openVault` is the label whose
 * sheet is open (or null). Because the dialog reads live from `vaults`, a pushed state repaints
 * it in place — and if the Vault it is showing disappears (removed elsewhere), the sheet closes
 * itself, mirroring the old `renderVaultDialog`.
 */
export function VaultDialog({
  openVault,
  vaults,
  running,
  onClose,
}: {
  openVault: string | null;
  vaults: DesktopVaultState[];
  running: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState<string | null>(null);

  const vault = openVault ? vaults.find((candidate) => candidate.label === openVault) ?? null : null;

  // Open (resetting the form) or close as the requested label comes and goes.
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (openVault && !dialog.open) {
      setError(null);
      if (vaults.some((candidate) => candidate.label === openVault)) dialog.showModal();
    } else if (!openVault && dialog.open) {
      dialog.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openVault]);

  // A pushed state can remove the Vault whose sheet is open — follow the old "if !vault, close".
  useEffect(() => {
    const dialog = ref.current;
    if (dialog?.open && openVault && !vaults.some((candidate) => candidate.label === openVault)) {
      dialog.close();
    }
  }, [vaults, openVault]);

  const remove = async () => {
    if (!vault) return;
    setError(null);
    const result = await window.moat8.remove({ label: vault.label });
    if (!result.ok) {
      setError(result.message);
      return;
    }
    ref.current?.close();
  };

  const status = vault ? cardText(vaultStatus(vault, { running }), window.moat8.platform) : null;
  const now = Date.now();

  return (
    <dialog ref={ref} id="vault-dialog" className="sheet" onClose={onClose}>
      {vault && status && (
        <div className="sheet-body" tabIndex={-1} autoFocus>
          <header className="sheet-head">
            <div className="identity">
              <div className="tile" id="vault-dialog-icon">
                <FolderIcon />
              </div>
              <div className="identity-text">
                <h2 id="vault-dialog-title">{vault.label}</h2>
                <p className="sub" id="vault-dialog-path">{vault.path}</p>
              </div>
            </div>
            <button type="button" className="icon-button close" aria-label="Close" onClick={() => ref.current?.close()}>
              <CloseIcon />
            </button>
          </header>

          <div className="sheet-content">
            <h3>Health</h3>
            <div className="facts" id="vault-dialog-facts">
              <span className="facts-key">Status</span>
              <span className="facts-value">{status.badge}</span>
              <span className="facts-key">Last sync</span>
              <span className="facts-value">{formatWhen(vault.lastSyncAt, now)}</span>
              <span className="facts-key">Files</span>
              <span className="facts-value">
                {`${count(vault.trackedFiles)} tracked${vault.missingFiles ? `, ${count(vault.missingFiles)} waiting` : ""}`}
              </span>
              <span className="facts-key">Updates</span>
              <span className="facts-value">{vault.degraded ? "on a timer (server has no pulse)" : "instant"}</span>
              <span className="facts-key">Manifest</span>
              <span className="facts-value">{vault.manifestVersion ?? "—"}</span>
            </div>
            <details className="technical" id="vault-dialog-technical" hidden={!vault.lastError}>
              <summary>Technical details</summary>
              <pre id="vault-dialog-error">{vault.lastError ?? ""}</pre>
            </details>
            <div className="row buttons">
              <button type="button" id="vault-dialog-sync" disabled={Boolean(status.busy)} onClick={() => void window.moat8.syncNow(vault.label)}>
                Sync now
              </button>
              <button type="button" id="vault-dialog-open" onClick={() => void window.moat8.openFolder(vault.label)}>
                Open folder
              </button>
            </div>

            <h3 className="danger-title">Disconnect</h3>
            <p className="hint">
              This {platformWords(window.moat8.platform).machine} stops syncing this Vault and forgets its Device token. Nothing changes in your Moat8 account.
            </p>
            <p className="hint" id="vault-dialog-keep-hint">
              The folder and all its files stay where they are, including your edits.
            </p>
            <p className="error" id="vault-dialog-error-message" hidden={error === null}>
              {error}
            </p>
          </div>

          <footer className="sheet-foot">
            <button type="button" onClick={() => ref.current?.close()}>
              Cancel
            </button>
            <button type="button" id="vault-dialog-remove" className="danger" onClick={() => void remove()}>
              Disconnect
            </button>
          </footer>
        </div>
      )}
    </dialog>
  );
}
