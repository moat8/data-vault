import { type KeyboardEvent, useId, useRef, useState } from "react";
import { CLI_INSTALL_PATH } from "@moat8/contract";
import { copy } from "../copy.js";
import { DESKTOP_DOWNLOAD_URL, WINDOWS_DOWNLOAD_URL } from "../download.js";
import { CopyButton } from "../ui/CopyButton.js";
import { cx } from "../ui/cx.js";
import styles from "./screens.module.css";

/**
 * **How to put Moat8 on a computer — one method at a time, chosen from tabs.**
 *
 * One tab per install that exists: the macOS app, the Windows app, and the command line. The command line is one
 * tab rather than one per system because it *is* one install — the same `curl … | sh` on macOS and
 * Linux, with the Installer working the platform out for itself — so a picker that split it by
 * system was offering a choice that changed nothing but its own label. A Linux desktop
 * app would be one more tab; a system with a single method never shows a disabled *coming soon*.
 *
 * The choice is component state in the screen that asks for it, and nowhere else — the same choice
 * drives the install lines and, after a mint, the activation lines (`MintedCodePanels`). Nothing is
 * stored: a reload or a step-up comes back at the default guessed from the browser.
 */
const INSTALL_METHODS = ["desktop", "windows", "cli"] as const satisfies readonly InstallChoice["method"][];

export interface InstallChoice {
  readonly method: "desktop" | "windows" | "cli";
}

export function cliCommand(): string {
  return import.meta.env.VITE_MOAT8_CLIENT_FLAVOR === "dev" ? "moat8-dev" : "moat8";
}

/** The link that hands a minted code to the desktop app. */
export function desktopLinkFor(code: string): string {
  const scheme = import.meta.env.VITE_MOAT8_CLIENT_FLAVOR === "dev" ? "moat8vault-dev" : "moat8vault";
  return `${scheme}://enroll?code=${encodeURIComponent(code)}`;
}

export function useInstallChoice() {
  return useState<InstallChoice>(() => {
    const agent = navigator.userAgent;
    if (/Windows/.test(agent)) return { method: "windows" };
    // There is no desktop app for Linux, so a Linux browser starts on the one install it can use.
    return /Linux/.test(agent) && !/Android/.test(agent) ? { method: "cli" } : { method: "desktop" };
  });
}

/**
 * The tabs and the chosen method's install instructions — nothing else's.
 *
 * The WAI-ARIA tabs pattern, so the row is announced as tabs and not as stray buttons: one tab
 * stop, the arrow keys move between tabs and select as they go, and the panel names the tab it
 * belongs to. All tabs use the same text style; the accent rule under the chosen one is the only mark.
 */
export function ClientInstall({
  choice,
  onChange,
  downloadsAvailable = true,
  sourceCodeUrl,
}: {
  readonly choice: InstallChoice;
  readonly onChange: (choice: InstallChoice) => void;
  readonly downloadsAvailable?: boolean;
  readonly sourceCodeUrl?: string | null;
}) {
  const id = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  // The same-origin router redirects to the installer configured by the operator.
  const installLine = `curl -fsSL ${window.location.origin}${CLI_INSTALL_PATH} | sh`;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const current = INSTALL_METHODS.indexOf(choice.method);
    const next = (current + step + INSTALL_METHODS.length) % INSTALL_METHODS.length;
    const method = INSTALL_METHODS[next];
    if (method === undefined) return;
    onChange({ method });
    tabs.current[next]?.focus();
  };

  return (
    <>
      <div role="tablist" aria-label={copy.install.installOn} className={styles.installTabs} onKeyDown={onKeyDown}>
        {INSTALL_METHODS.map((method, index) => {
          const selected = method === choice.method;
          return (
            <button
              key={method}
              ref={(element) => {
                tabs.current[index] = element;
              }}
              type="button"
              role="tab"
              id={`${id}-tab-${method}`}
              aria-selected={selected}
              aria-controls={`${id}-panel`}
              tabIndex={selected ? 0 : -1}
              className={cx(styles.installTab, selected && styles.installTabSelected)}
              onClick={() => onChange({ method })}
            >
              {copy.install.tab[method]}
            </button>
          );
        })}
      </div>

      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${choice.method}`}>
        {!downloadsAvailable ? (
          <p className={styles.sectionFacts}>
            {copy.install.buildFromSource}
            <a
              className="link"
              href={`${(sourceCodeUrl ?? "https://github.com/moat8/data-vault").replace(/\/+$/, "")}/blob/main/guides/client-releases.md`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {copy.install.buildFromSourceLink}
            </a>
            .
          </p>
        ) : choice.method !== "cli" ? (
          <>
            <div className={styles.sectionActions}>
              {/* An anchor with target="_blank": a download must not replace this screen mid-setup.
                  `rel="noreferrer"` costs nothing even same-origin, so it stays. */}
              <a
                className={styles.primaryAction}
                href={choice.method === "windows" ? WINDOWS_DOWNLOAD_URL : DESKTOP_DOWNLOAD_URL}
                target="_blank"
                rel="noreferrer"
              >
                {choice.method === "windows" ? copy.install.downloadWindows : copy.install.download}
              </a>
            </div>
            <p className={styles.sectionFacts}>{copy.install.downloadHint}</p>
          </>
        ) : (
          <>
            <p className={styles.command}>{installLine}</p>
            <div className={styles.sectionActions}>
              <CopyButton value={installLine} label={copy.deviceNew.copyCommand} ariaLabel={copy.install.copyCommand} />
            </div>
            <p className={styles.sectionFacts}>{copy.install.cliHint}</p>
          </>
        )}
      </div>
    </>
  );
}
