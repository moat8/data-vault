import { useEffect, useRef, useState } from "react";
import { platformWords } from "../platform-words.js";
import type { DesktopVaultState } from "../../shared/ipc.js";
import { agentPrompt } from "../../shared/agent-prompt.js";
import { CloseIcon, SparkIcon } from "../icons.js";

/** How long the button stays on "Copied" before offering the copy again. */
const COPIED_MS = 2400;

/**
 * The onboarding hand-off: the prompt that turns a folder full of files into an assistant that
 * has read them. `openVault` is the label whose sheet is open (or null), the same convention
 * `VaultDialog` uses, and the mechanics are deliberately identical — one sheet pattern in the app.
 *
 * The text is shown from `agentPrompt()` and copied by the main process from the same function,
 * so what the user reads here and what lands on the clipboard cannot drift. The renderer never
 * sends the string anywhere: it passes a label, and main looks the folder up itself.
 *
 * One screen, whole prompt, no "more detail" — this is a single action, and a second screen would
 * turn it into a choice.
 */
export function AgentDialog({
  openVault,
  vaults,
  onClose,
}: {
  openVault: string | null;
  vaults: DesktopVaultState[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const vault = openVault ? vaults.find((candidate) => candidate.label === openVault) ?? null : null;

  // Open (resetting the button) or close as the requested label comes and goes.
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (openVault && !dialog.open) {
      setCopied(false);
      setError(null);
      if (vaults.some((candidate) => candidate.label === openVault)) dialog.showModal();
    } else if (!openVault && dialog.open) {
      dialog.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openVault]);

  // A pushed state can remove the Vault whose sheet is open.
  useEffect(() => {
    const dialog = ref.current;
    if (dialog?.open && openVault && !vaults.some((candidate) => candidate.label === openVault)) {
      dialog.close();
    }
  }, [vaults, openVault]);

  // The "Copied" state is a confirmation, not a mode: it expires on its own, and the timer is
  // cleared if the sheet closes first so a reopened dialog never inherits a stale tick.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    if (!vault) return;
    setError(null);
    const result = await window.moat8.copyAgentPrompt(vault.label);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setCopied(true);
  };

  return (
    <dialog ref={ref} id="agent-dialog" className="sheet sheet-wide" onClose={onClose}>
      {vault && (
        <div className="sheet-body" tabIndex={-1} autoFocus>
          <header className="sheet-head">
            <div className="identity">
              <div className="tile">
                <SparkIcon />
              </div>
              <div className="identity-text">
                <h2>Connect an agent</h2>
                <p className="sub">{vault.path}</p>
              </div>
            </div>
            <button type="button" className="icon-button close" aria-label="Close" onClick={() => ref.current?.close()}>
              <CloseIcon />
            </button>
          </header>

          <div className="sheet-content">
            {/* The only instruction in the app, and the whole point of the sheet — so it says what
                to do in order, and names the agents by name. "Give it to an assistant" read as a
                description of a capability; people need to be told which two buttons to press. */}
            <p className="instruction">
              <strong>Copy the prompt below, then paste it as your first message</strong> to Codex,
              Claude, Cursor, or whichever agent you use — anything that can read files on this {platformWords(window.moat8.platform).machine}.
              It points the agent at your folder and tells it what to do with what it finds.
            </p>
            <pre className="prompt" id="agent-dialog-prompt">
              {agentPrompt(vault.path)}
            </pre>
            <p className="hint">
              The agent only reads. The prompt tells it not to write into the folder, since Moat8
              replaces those files whenever the source changes.
            </p>
            {error && <p className="error">{error}</p>}
          </div>

          <footer className="sheet-foot">
            <button type="button" onClick={() => ref.current?.close()}>
              Close
            </button>
            <button type="button" className="primary" id="agent-dialog-copy" onClick={() => void copy()}>
              {copied ? "Copied" : "Copy prompt"}
            </button>
          </footer>
        </div>
      )}
    </dialog>
  );
}
