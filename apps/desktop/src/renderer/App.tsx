import { useEffect, useState } from "react";
import type { DesktopState, SetupCodeHandBack } from "../shared/ipc.js";
import { TopBar } from "./TopBar.js";
import { UpdateBanner } from "./UpdateBanner.js";
import { VaultsScreen } from "./vaults/VaultsScreen.js";
import { SettingsScreen } from "./settings/SettingsScreen.js";
import { ConnectDialog } from "./dialogs/ConnectDialog.js";
import { VaultDialog } from "./dialogs/VaultDialog.js";
import { AgentDialog } from "./dialogs/AgentDialog.js";

/** The empty state the UI shows for the blink before the first `getState()` resolves. */
const initialState: DesktopState = {
  version: "",
  baseUrl: "",
  serverConfigurable: false,
  launchAtLogin: false,
  theme: "system",
  secretsUnprotected: false,
  running: false,
  lastError: null,
  update: {
    phase: "idle",
    version: null,
    percent: null,
    blocking: false,
    message: null,
    sizeBytes: null,
    transferredBytes: null,
    totalBytes: null,
  },
  updateMode: "install",
  lastUpdateCheckAt: null,
  metered: false,
  vaults: [],
  logsDir: "",
  defaultVaultRoot: "",
};

/**
 * The whole renderer. It owns nothing but view state: the pushed `DesktopState`, which screen is
 * showing, and which dialog (if any) is open. `window.moat8` is the only I/O — the initial
 * `getState()` and every subsequent `onState` push flow into one `useState`, and React repaints.
 *
 * Both screens stay mounted (Settings toggles `hidden`) so a trip into Settings and back never
 * restages the Vault cards; `navToken` bumps on each move to replay the slide animation.
 */
export function App() {
  const [state, setState] = useState<DesktopState>(initialState);
  const [screen, setScreen] = useState<"vaults" | "settings">("vaults");
  const [direction, setDirection] = useState<"forward" | "back" | null>(null);
  const [navToken, setNavToken] = useState(0);
  const [connectOpen, setConnectOpen] = useState(false);
  // A Setup code a dashboard link handed back: it opens the Connect dialog.
  // A fresh object per arrival, so the same code sent again still refills an edited field.
  const [incomingCode, setIncomingCode] = useState<SetupCodeHandBack | null>(null);
  const [openVault, setOpenVault] = useState<string | null>(null);
  const [openAgent, setOpenAgent] = useState<string | null>(null);

  useEffect(() => {
    document.body.classList.toggle("mac", window.moat8.platform === "darwin");
    document.body.classList.toggle("win", window.moat8.platform === "win32");
    let pushed = false;
    window.moat8.onState((next) => {
      pushed = true;
      setState(next);
    });
    void window.moat8.getState().then((initial) => {
      if (!pushed) setState(initial);
    });
    // Taken on every nudge, and once now for a link that arrived before this window existed.
    const takeSetupCode = () =>
      void window.moat8.takeSetupCode().then((handBack) => {
        if (handBack === null) return;
        setIncomingCode(handBack);
        setConnectOpen(true);
      });
    window.moat8.onSetupCode(takeSetupCode);
    takeSetupCode();
  }, []);

  const goSettings = () => {
    setScreen("settings");
    setDirection("forward");
    setNavToken((token) => token + 1);
  };
  const goVaults = () => {
    setScreen("vaults");
    setDirection("back");
    setNavToken((token) => token + 1);
  };

  return (
    <>
      <TopBar screen={screen} onBack={goVaults} />
      <main>
        {screen !== "settings" && <UpdateBanner update={state.update} />}
        <VaultsScreen
          active={screen === "vaults"}
          direction={direction}
          navToken={navToken}
          state={state}
          onConnect={() => void window.moat8.openSetupCodePage()}
          onHaveCode={() => setConnectOpen(true)}
          onSettings={goSettings}
          onManage={setOpenVault}
          onConnectAgent={setOpenAgent}
        />
        <SettingsScreen active={screen === "settings"} direction={direction} navToken={navToken} state={state} />
      </main>
      <ConnectDialog
        open={connectOpen}
        defaultVaultRoot={state.defaultVaultRoot}
        incomingCode={incomingCode}
        onClose={() => {
          setConnectOpen(false);
          setIncomingCode(null);
        }}
      />
      <VaultDialog openVault={openVault} vaults={state.vaults} running={state.running} onClose={() => setOpenVault(null)} />
      <AgentDialog openVault={openAgent} vaults={state.vaults} onClose={() => setOpenAgent(null)} />
    </>
  );
}
