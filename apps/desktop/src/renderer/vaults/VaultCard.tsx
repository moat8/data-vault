import { useState } from "react";
import type { AnimationEvent } from "react";
import type { DesktopVaultState } from "../../shared/ipc.js";
import { vaultStatus } from "../../shared/vault-status.js";
import { FolderIcon, FolderSmallIcon, GearIcon } from "../icons.js";
import { factsLine, shortPath } from "../format.js";
import { cardText } from "./card-text.js";
import { platformWords } from "../platform-words.js";

/**
 * One Vault, one card. The verdict comes from the shared `vaultStatus()`; `cardText()` turns it
 * into the badge and sentence. React's keyed list (keyed by `label` in the grid) replaces the old
 * hand-rolled reconciler — a re-render updates a card in place instead of rebuilding the grid, so
 * hovers and the pill pulse survive a state push.
 *
 * The `enter` rise animation is played once, on mount: a brand-new card (a new key) animates in;
 * a card that merely re-rendered keeps `enter` off, so a status repaint never restages it.
 *
 * The footer carries the two things worth doing to a Vault that already works — give it another
 * Source, or point an agent at it. It used to carry "Sync now", which was never the offer it
 * looked like: freshness is the pulse loop's job, and the one state that reads as
 * "press me", `paused`, has no start behind that button at all. Manual sync lives where the rest
 * of the maintenance does — the gear sheet the card's own error sentence points at, and the tray.
 */
export function VaultCard({
  vault,
  running,
  onManage,
  onConnectAgent,
}: {
  vault: DesktopVaultState;
  running: boolean;
  onManage: (label: string) => void;
  onConnectAgent: (label: string) => void;
}) {
  const [entering, setEntering] = useState(true);
  const status = cardText(vaultStatus(vault, { running }), window.moat8.platform);
  const now = Date.now();

  const onAnimationEnd = (event: AnimationEvent<HTMLElement>) => {
    if (event.target === event.currentTarget) setEntering(false);
  };

  return (
    <article className={entering ? "vault enter" : "vault"} onAnimationEnd={onAnimationEnd}>
      <div className="identity">
        <div className="tile">
          <FolderIcon />
        </div>
        <div className="identity-text">
          <div className="name">{vault.label}</div>
          <button
            type="button"
            className="path"
            title={`${vault.path} — open in ${platformWords(window.moat8.platform).fileManager}`}
            onClick={() => void window.moat8.openFolder(vault.label)}
          >
            <FolderSmallIcon />
            <span>{shortPath(vault.path)}</span>
          </button>
        </div>
      </div>

      <div className="status">
        <span className={`pill pill-${status.tone}`}>{status.badge}</span>
      </div>

      <p className="sentence">{status.sentence}</p>
      {vault.activity === "suspended" && (
        <button type="button" onClick={() => void window.moat8.openAccountSettings()}>
          Manage subscription
        </button>
      )}

      <p className="facts-line">{factsLine(vault, now)}</p>

      <footer>
        {/* Accented until the prompt has been taken once, then plain: an invitation that stops
            asking after it has been accepted. The flag is pushed from `settings.json`, so it
            survives a restart and is not this component's to remember. */}
        <button
          type="button"
          className={vault.agentPromptCopied ? undefined : "primary"}
          onClick={() => onConnectAgent(vault.label)}
        >
          + Agent
        </button>
        {/* Adding a Source is the dashboard's job — the app only opens the door. */}
        <button type="button" onClick={() => void window.moat8.openSourceCatalog()}>
          + Source
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={`${vault.label} settings`}
          title="Vault settings"
          onClick={() => onManage(vault.label)}
        >
          <GearIcon />
        </button>
      </footer>
    </article>
  );
}
