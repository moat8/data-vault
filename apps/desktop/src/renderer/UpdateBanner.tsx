import { useState } from "react";
import type { UpdateState } from "../shared/ipc.js";
import { decideUpdateBanner } from "./update-banner.js";
import { formatMegabytes } from "./format.js";

/**
 * The non-modal update banner, painted above the screens. It owns nothing but one `dismissed`
 * key: the [Later]/dismiss controls store the current offer's `dismissKey`, and
 * `decideUpdateBanner` hides the banner while that key still matches — so a *newer* ready version
 * (a different key) reappears on its own, and a `blocking` offer (which carries no key) never can.
 *
 * The progress bar is a native `<progress>` rather than a styled `<div>` with a width: the
 * renderer's CSP is `style-src 'self'`, which forbids the inline `style` a dynamic width would
 * need. `<progress value max>` sizes itself and stays CSP-clean.
 */
export function UpdateBanner({ update }: { update: UpdateState }) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const view = decideUpdateBanner(update, dismissed);

  switch (view.kind) {
    case "hidden":
      return null;

    case "available":
      return (
        <div className="update-card update-card--inline" role="status">
          <div className="update-headline">
            Update available{view.version ? ` — v${view.version}` : ""}
            {view.sizeBytes !== null ? ` · ${formatMegabytes(view.sizeBytes)}` : ""}
          </div>
          <div className="update-actions">
            <button type="button" className="primary" onClick={() => void window.moat8.downloadUpdate()}>
              Download &amp; Install
            </button>
          </div>
        </div>
      );

    case "downloading":
      return (
        <div className="update-card" role="status">
          <div className="update-line">
            Downloading update{view.version ? ` to v${view.version}` : ""}… {formatMegabytes(view.transferredBytes ?? 0)} /{" "}
            {view.totalBytes !== null ? formatMegabytes(view.totalBytes) : "…"}
          </div>
          <progress className="update-bar" value={view.transferredBytes ?? 0} max={view.totalBytes ?? undefined} />
        </div>
      );

    case "ready":
      return (
        <div className="update-card update-ready update-card--inline" role="status">
          <div className="update-headline">Update ready{view.version ? ` — v${view.version}` : ""}</div>
          <div className="update-actions">
            <button type="button" className="primary" onClick={() => void window.moat8.installUpdate()}>
              Restart &amp; Update
            </button>
            <button type="button" onClick={() => setDismissed(view.dismissKey)}>
              Later
            </button>
          </div>
        </div>
      );

    case "blocking":
      return (
        <div className="update-card update-blocking" role="alert">
          <div className="update-headline">Update required{view.version ? ` — v${view.version}` : ""}</div>
          <p className="update-line">{view.message}</p>
          <div className="update-actions">
            {view.action === "restart" && (
              <button type="button" className="primary" onClick={() => void window.moat8.installUpdate()}>
                Restart &amp; Update
              </button>
            )}
            {view.action === "download" && (
              <button type="button" className="primary" onClick={() => void window.moat8.downloadUpdate()}>
                Download &amp; Install
              </button>
            )}
            {view.action === "check" && (
              <button type="button" className="primary" onClick={() => void window.moat8.checkForUpdates()}>
                Check for Update
              </button>
            )}
          </div>
        </div>
      );

    case "error":
      return (
        <div className="update-line update-error" role="status">
          <span>Update check failed</span>
          <button
            type="button"
            className="update-dismiss"
            aria-label="Dismiss"
            onClick={() => setDismissed(view.dismissKey)}
          >
            Dismiss
          </button>
        </div>
      );
  }
}
