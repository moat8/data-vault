import { useEffect, useRef, useState } from "react";
import type { DesktopState } from "../../shared/ipc.js";
import { animate } from "../animate.js";
import { UpdatesPanel } from "./UpdatesPanel.js";
import { platformWords } from "../platform-words.js";

/**
 * Settings: the server address, appearance and startup. A sibling of the Vaults screen that
 * toggles `hidden`; `navToken` drives its slide animation the same way.
 *
 * The base-url field is a *controlled* input backed by local state — this is what replaces the
 * old `document.activeElement !== input` guard. The effect re-syncs it only when the authoritative
 * `state.baseUrl` genuinely changes (deps compare by value), so the stream of per-pulse pushes
 * never overwrites what the user is typing.
 */
export function SettingsScreen({
  active,
  direction,
  navToken,
  state,
}: {
  active: boolean;
  direction: "forward" | "back" | null;
  navToken: number;
  state: DesktopState;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (active && direction && ref.current) {
      animate(ref.current, direction === "back" ? "back-in" : "forward");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navToken]);

  const [baseUrl, setBaseUrl] = useState(state.baseUrl);
  useEffect(() => {
    setBaseUrl(state.baseUrl);
  }, [state.baseUrl]);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setError(null);
    const result = await window.moat8.setBaseUrl(baseUrl.trim());
    if (!result.ok) setError(result.message);
  };

  return (
    <section id="screen-settings" ref={ref} hidden={!active}>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="lede">Where your Vaults sync from, and how the app starts.</p>
        </div>
      </div>

      {state.serverConfigurable && (
        <div className="panel">
          <h2>Data Vault server</h2>
          <p className="hint">The address every Vault on this {platformWords(window.moat8.platform).machine} talks to. Change it only if you were told to.</p>
          <div className="row">
            <input
              id="base-url"
              aria-label="Data Vault server"
              type="text"
              spellCheck={false}
              autoComplete="off"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
            />
            <button type="button" id="save-base-url" onClick={() => void save()}>
              Save
            </button>
          </div>
          <p className="error" id="settings-error" hidden={error === null}>
            {error}
          </p>
        </div>
      )}

      <div className="panel">
        <h2>Appearance</h2>
        <p className="hint">System follows your {platformWords(window.moat8.platform).machine}'s light and dark setting as it changes.</p>
        <div
          className="segmented"
          id="theme"
          onChange={(event) => void window.moat8.setTheme((event.target as HTMLInputElement).value as "system" | "light" | "dark")}
        >
          <label>
            <input type="radio" name="theme" value="system" checked={state.theme === "system"} readOnly />
            <span>System</span>
          </label>
          <label>
            <input type="radio" name="theme" value="light" checked={state.theme === "light"} readOnly />
            <span>Light</span>
          </label>
          <label>
            <input type="radio" name="theme" value="dark" checked={state.theme === "dark"} readOnly />
            <span>Dark</span>
          </label>
        </div>
      </div>

      <div className="panel">
        <h2>Startup</h2>
        <label className="switch">
          <input
            id="launch-at-login"
            type="checkbox"
            checked={state.launchAtLogin}
            onChange={(event) => void window.moat8.setLaunchAtLogin(event.target.checked)}
          />
          <span className="switch-track">
            <span className="switch-knob" />
          </span>
          <span className="switch-label">
            Start when I log in
            <span className="hint">
              Your Vaults stay fresh only while the app runs — it stays in the {platformWords(window.moat8.platform).tray} when you close this window.
            </span>
          </span>
        </label>
      </div>

      <UpdatesPanel state={state} />

      <div className="panel">
        <h2>Logs</h2>
        <p className="hint">
          Every sync, every pulse, every error is recorded in a plain text file on this {platformWords(window.moat8.platform).machine}.
          Nothing is sent anywhere. If something goes wrong, this is what to send us.
        </p>
        <div className="row">
          <input id="logs-dir" type="text" readOnly spellCheck={false} value={state.logsDir} />
          <button type="button" id="open-logs" onClick={() => void window.moat8.openLogs()}>
            Open Logs Folder
          </button>
        </div>
      </div>

      <div className="panel">
        <h2>About</h2>
        <div className="facts">
          <span className="facts-key">Version</span>
          <span className="facts-value" id="version">{`${window.moat8.displayName} ${state.version}`}</span>
        </div>
        <p className="warn" id="unprotected" hidden={!state.secretsUnprotected}>
          This system offers no secure storage, so Device tokens are saved unencrypted in the app's settings file.
        </p>
      </div>
    </section>
  );
}
