import type { ReactNode } from "react";
import { SparkIcon } from "../icons.js";
import { platformWords } from "../platform-words.js";

/**
 * The first-run screen shown until the first Vault is connected. *Connect Vault* goes to the browser,
 * and the code comes back into the Connect dialog, which then asks only for the name and the folder; a
 * person who already holds a code (corporate accounts, a code made by someone else) takes the link
 * under it to the same dialog.
 */
export function EmptyState({ serverConfigurable, onConnect, onHaveCode, onSettings, settingsButton }: {
  serverConfigurable: boolean;
  onConnect: () => void;
  onHaveCode: () => void;
  onSettings: () => void;
  settingsButton: ReactNode;
}) {
  return (
    <div id="vaults-empty" className="empty">
      <div className="empty-icon">
        <SparkIcon />
      </div>
      <h1>Connect your first Vault</h1>
      <p>
        Moat8 Data Vault turns your work accounts into plain files and keeps them synced to a
        folder on this {platformWords(window.moat8.platform).machine}. Connect Vault opens your browser; choose what this {platformWords(window.moat8.platform).machine} can read there,
        then name the Vault and pick its folder here.
      </p>
      <div className="page-head-actions">
        <button type="button" id="connect-vault-empty" className="primary large" onClick={onConnect}>
          Connect Vault
        </button>
        {settingsButton}
      </div>
      <button type="button" id="have-setup-code-empty" className="link" onClick={onHaveCode}>
        Already have a setup code?
      </button>
      {serverConfigurable && (
        <button type="button" id="change-server-empty" className="link" onClick={onSettings}>
          Change server
        </button>
      )}
      <p className="fine">Each computer needs its own setup code. Codes are single-use and short-lived.</p>
    </div>
  );
}
