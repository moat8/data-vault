import type { DesktopState, UpdateMode } from "../../shared/ipc.js";
import { decideUpdatesPanel, type PanelStatus } from "../updates-panel.js";
import { formatMegabytes } from "../format.js";

/**
 * Settings' **Updates** panel — the inline update indicator that replaces the top banner on the
 * Settings screen. It owns nothing: `decideUpdatesPanel` folds the whole `DesktopState`
 * plus the clock into the view-model, and this only paints it — the Mode picker's value, the metered
 * notice, the per-phase status and the relative "last checked" line are all decided there.
 *
 * The Mode picker mirrors the Appearance theme picker's a11y exactly: a `segmented` radio group,
 * `readOnly` inputs, `onChange` on the group. The inline progress is a native `<progress value max>`
 * for the same CSP reason as the banner (`style-src 'self'` forbids an inline width).
 */
export function UpdatesPanel({ state }: { state: DesktopState }) {
  const view = decideUpdatesPanel(state, new Date());

  return (
    <div className="panel">
      <h2>Updates</h2>
      <p className="hint">How far the app goes on its own when a newer version is out.</p>

      <div
        className="segmented"
        id="update-mode"
        onChange={(event) => void window.moat8.setUpdateMode((event.target as HTMLInputElement).value as UpdateMode)}
      >
        <label>
          <input type="radio" name="update-mode" value="notify" checked={view.mode === "notify"} readOnly />
          <span>Notify</span>
        </label>
        <label>
          <input type="radio" name="update-mode" value="download" checked={view.mode === "download"} readOnly />
          <span>Download</span>
        </label>
        <label>
          <input type="radio" name="update-mode" value="install" checked={view.mode === "install"} readOnly />
          <span>Install</span>
        </label>
      </div>

      {view.meteredNotice !== null && <p className="warn">{view.meteredNotice}</p>}

      <div className="row update-check">
        <button type="button" id="check-update" onClick={() => void window.moat8.checkForUpdates()}>
          Check for updates
        </button>
        <span className="hint" title={state.lastUpdateCheckAt ?? undefined}>
          {view.lastChecked}
        </span>
      </div>

      <div className="update-panel-status">
        <UpdatesStatus status={view.status} />
      </div>
    </div>
  );
}

/** The inline per-phase status line — presentation only, one arm per `PanelStatus` kind. */
function UpdatesStatus({ status }: { status: PanelStatus }) {
  switch (status.kind) {
    case "idle":
      return null;

    case "checking":
      return <p className="update-line">Checking…</p>;

    case "available":
      return (
        <>
          <div className="update-headline">
            Update available{status.version ? ` — v${status.version}` : ""}
            {status.sizeBytes !== null ? ` · ${formatMegabytes(status.sizeBytes)}` : ""}
          </div>
          <div className="update-actions">
            <button type="button" className="primary" onClick={() => void window.moat8.downloadUpdate()}>
              Download &amp; Install
            </button>
          </div>
        </>
      );

    case "downloading":
      return (
        <>
          <p className="update-line">
            Downloading update{status.version ? ` to v${status.version}` : ""}… {formatMegabytes(status.transferredBytes ?? 0)} /{" "}
            {status.totalBytes !== null ? formatMegabytes(status.totalBytes) : "…"}
          </p>
          <progress className="update-bar" value={status.transferredBytes ?? 0} max={status.totalBytes ?? undefined} />
        </>
      );

    case "ready":
      return (
        <>
          <div className="update-headline">Update ready{status.version ? ` — v${status.version}` : ""}</div>
          <div className="update-actions">
            <button type="button" className="primary" onClick={() => void window.moat8.installUpdate()}>
              Restart &amp; Update
            </button>
          </div>
        </>
      );

    case "up-to-date":
      return <p className="update-line">Up to date</p>;

    case "error":
      return <p className="update-line update-error">Update check failed{status.message ? `: ${status.message}` : ""}</p>;
    case "unavailable":
      return <p className="update-line">{status.message ?? "Updates are not available in this release channel yet."}</p>;
  }
}
