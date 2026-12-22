import { useEffect, useRef } from "react";
import type { DesktopState } from "../../shared/ipc.js";
import { animate } from "../animate.js";
import { StatusStrip } from "./StatusStrip.js";
import { VaultCard } from "./VaultCard.js";
import { EmptyState } from "./EmptyState.js";
import { platformWords } from "../platform-words.js";
import { GearIcon } from "../icons.js";

/**
 * Home: the Vault list, or the first-run empty state when nothing is connected. The section is
 * always mounted (Settings is a sibling that toggles `hidden`), so cards persist across a trip
 * to Settings and back — only genuinely new cards restage. `navToken` bumps on every screen
 * change; the effect replays the slide animation when this screen becomes the active one.
 */
export function VaultsScreen({
  active,
  direction,
  navToken,
  state,
  onConnect,
  onSettings,
  onHaveCode,
  onManage,
  onConnectAgent,
}: {
  active: boolean;
  direction: "forward" | "back" | null;
  navToken: number;
  state: DesktopState;
  /** Opens the browser: the code comes back into the Connect dialog. */
  onConnect: () => void;
  onSettings: () => void;
  /** Opens the Connect dialog, for a Setup code the person already has. */
  onHaveCode: () => void;
  onManage: (label: string) => void;
  onConnectAgent: (label: string) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (active && direction && ref.current) {
      animate(ref.current, direction === "back" ? "back-in" : "forward");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navToken]);

  const connected = state.vaults.length > 0;
  const settingsButton = (
    <button type="button" id="open-settings" className="icon-button" aria-label="Settings" title="Settings" onClick={onSettings}>
      <GearIcon />
    </button>
  );

  return (
    <section id="screen-vaults" ref={ref} hidden={!active}>
      {connected ? (
        <div id="vaults-populated">
          <div className="page-head">
            <div>
              <h1>Vaults</h1>
              <p className="lede">
                Every connected Vault keeps a folder on this {platformWords(window.moat8.platform).machine} in step with Moat8, so your agents
                read plain files.
              </p>
            </div>
            <div className="page-head-actions">
              <div className="row">
                <button type="button" id="connect-vault" className="primary" onClick={onConnect}>
                  Connect Vault
                </button>
                {settingsButton}
              </div>
              <button type="button" id="have-setup-code" className="link" onClick={onHaveCode}>
                Already have a setup code?
              </button>
            </div>
          </div>

          <StatusStrip state={state} />

          <div id="vaults" className="grid">
            {state.vaults.map((vault) => (
              <VaultCard
                key={vault.label}
                vault={vault}
                running={state.running}
                onManage={onManage}
                onConnectAgent={onConnectAgent}
              />
            ))}
          </div>
        </div>
      ) : (
        <EmptyState serverConfigurable={state.serverConfigurable} onConnect={onConnect} onHaveCode={onHaveCode} onSettings={onSettings} settingsButton={settingsButton} />
      )}
    </section>
  );
}
