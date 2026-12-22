import { useEffect, useRef, useState } from "react";
import { CloseIcon } from "../icons.js";
import { validateConnect } from "../connect-form.js";
import type { Ipc, SetupCodeHandBack } from "../../shared/ipc.js";

/**
 * Connect a Vault. A native `<dialog>` opened with `showModal()` — the platform gives us the
 * focus trap and modal backdrop. Closing and duplicate submission stay blocked until the
 * accepted request settles; then success closes the sheet and errors allow correction/retry.
 *
 * The Name drives where the Vault lands: by default it goes to `<defaultVaultRoot>/<name>` (a
 * name is generated when you leave it blank). Choosing a Folder overrides that — the Vault syncs
 * straight into the chosen (empty) folder, no subfolder — and that folder is validated the
 * moment it is picked, not at submit.
 *
 * Two ways to the code, one form:
 * *Get a code in the browser* opens the dashboard, and the code it mints comes back by link as
 * `incomingCode`. The code this app asked for is not shown: the sheet asks only for the name and the
 * folder, until a Connect with it fails and the field comes back with a way to a new code. Any other
 * link's code fills the field in sight. Nothing is redeemed until *Connect*. Or the person pastes a
 * code they were given, as before.
 *
 * The root is pushed in `DesktopState` rather than written here, because it is not a constant: a
 * source build defaults elsewhere, and this sheet is where the user is told where
 * their files are about to go.
 */
export function ConnectDialog({
  open,
  defaultVaultRoot,
  incomingCode,
  onClose,
}: {
  open: boolean;
  defaultVaultRoot: string;
  incomingCode: SetupCodeHandBack | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const setupRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const connectRef = useRef<HTMLButtonElement>(null);
  const [setupCode, setSetupCode] = useState("");
  // The code came from the browser at this app's request: no field for it, no way to ask for another.
  const [codeHidden, setCodeHidden] = useState(false);
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [folderError, setFolderError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [incompleteEnrollment, setIncompleteEnrollment] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (inFlight.current || incompleteEnrollment) { dialog.showModal(); return; }
      setSetupCode("");
      setCodeHidden(false);
      setName("");
      setFolder("");
      setFolderError(null);
      setError(null);
      setBusy(false);
      dialog.showModal();
      // The field may still be `hidden` from the last code the browser brought: focus once it has rendered.
      const frame = requestAnimationFrame(() => setupRef.current?.focus());
      return () => cancelAnimationFrame(frame);
    } else if (!open && dialog.open && !inFlight.current) {
      dialog.close();
    }
  }, [open]);

  // A code from the browser takes the field and moves focus — to Name when the field is hidden, to
  // Connect otherwise — and does nothing else. Declared after the open effect on purpose: when the code
  // is what opens the sheet, both run in one commit and this one's frame is scheduled last. Connect is
  // `disabled` until the new code has rendered, so focus moves on the next frame rather than here.
  useEffect(() => {
    if (!incomingCode || inFlight.current || incompleteEnrollment) return;
    setSetupCode(incomingCode.code);
    setCodeHidden(incomingCode.requested);
    setError(null);
    const target = incomingCode.requested ? nameRef : connectRef;
    const frame = requestAnimationFrame(() => target.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [incomingCode]);

  // Validate the folder the moment it is picked, so an empty-or-taken folder is called out under
  // the field rather than at submit — and blocks Connect (see `canConnect`) before the code burns.
  const chooseFolder = async () => {
    const chosen = await window.moat8.chooseFolder();
    if (!chosen) return;
    setFolder(chosen);
    setError(null);
    const { message } = await window.moat8.checkFolder(chosen);
    setFolderError(message);
  };

  // Drop back to the default `<defaultVaultRoot>/<name>` location.
  const useDefaultLocation = () => {
    setFolder("");
    setFolderError(null);
  };

  const secureStore = window.moat8.platform === "darwin" ? "keychain" : "system's secure storage";
  const defaultLocation = `${defaultVaultRoot}${window.moat8.platform === "win32" ? "\\" : "/"}${name.trim() || "…"}`;
  const canConnect = !busy && setupCode.trim() !== "" && folderError === null;

  const connect = async () => {
    if (inFlight.current || folderError !== null) return;
    const message = validateConnect({ setupCode });
    if (message) {
      setError(message);
      return;
    }
    setError(null);
    inFlight.current = true;
    setBusy(true);
    let result: Ipc["app:enroll"]["res"];
    try {
      result = await window.moat8.enroll({
        setupCode: setupCode.trim(), name: name.trim(), folder: folder.trim(),
      });
    } catch (error) {
      result = { ok: false, message: error instanceof Error ? error.message : String(error) };
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
    if (!result.ok) {
      setIncompleteEnrollment(previous => previous || Boolean(result.incompleteEnrollment));
      setError(result.message);
      // An expired or used code needs replacing: the field comes back, with the way to a new one, in focus.
      if (codeHidden) {
        const target = result.incompleteEnrollment ? nameRef : setupRef;
        requestAnimationFrame(() => target.current?.focus());
      }
      setCodeHidden(false);
      return;
    }
    setIncompleteEnrollment(false);
    ref.current?.close();
  };

  return (
    <dialog ref={ref} id="connect-dialog" className="sheet" aria-busy={busy}
      onCancel={(event) => { if (inFlight.current) event.preventDefault(); }}
      onClose={() => { if (inFlight.current) ref.current?.showModal(); else onClose(); }}>
      <form className="sheet-body" tabIndex={-1} autoFocus onSubmit={(event) => { event.preventDefault(); void connect(); }}>
        <header className="sheet-head">
          <div>
            <h2>Connect a Vault</h2>
            <p className="hint">
              {codeHidden
                ? `Your setup code came from the browser and is exchanged for a Device token, kept in your ${secureStore}. Name the Vault and choose its folder.`
                : `Paste a setup code you were given, or get one in the browser and it comes back here. It is exchanged for a Device token, kept in your ${secureStore}.`}
            </p>
          </div>
          <button type="button" className="icon-button close" aria-label="Close" disabled={busy} onClick={() => ref.current?.close()}>
            <CloseIcon />
          </button>
        </header>

        <div className="sheet-content">
          <label className="field" hidden={codeHidden}>
            <span className="field-label">Setup code</span>
            {/* The browser path sits in the field's own row, the way *Choose…* sits beside Folder. */}
            <div className="row">
              <input
                ref={setupRef}
                id="setup-code"
                disabled={busy || incompleteEnrollment}
                type="text"
                placeholder="M8-4F2K-9QX7-K4TP"
                autoComplete="off"
                spellCheck={false}
                value={setupCode}
                onChange={(event) => setSetupCode(event.target.value)}
              />
              <button type="button" id="get-code-in-browser" disabled={busy || incompleteEnrollment} onClick={() => void window.moat8.openSetupCodePage()}>
                Get a code in the browser
              </button>
            </div>
          </label>

          <label className="field">
            <span className="field-label">
              Name <span className="optional">optional</span>
            </span>
            <input
              ref={nameRef}
              id="name"
              disabled={busy}
              type="text"
              placeholder="personal"
              autoComplete="off"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <span className="hint">Leave blank for a generated name like “spicy-beetroot”.</span>
          </label>

          <label className="field">
            <span className="field-label">Folder</span>
            <div className="row">
              <input id="folder" type="text" placeholder={defaultLocation} readOnly value={folder} />
              <button type="button" id="choose-folder" disabled={busy} onClick={() => void chooseFolder()}>
                Choose…
              </button>
            </div>
            {folder ? (
              <span className="hint">
                Syncing straight into this folder — it belongs to this Vault alone.{" "}
                <button type="button" className="link" id="use-default-location" disabled={busy} onClick={useDefaultLocation}>
                  Use the default location
                </button>
              </span>
            ) : (
              <span className="hint">
                Defaults to <code>{defaultLocation}</code>. Choose a folder to sync directly into it
                instead — it must be empty.
              </span>
            )}
            <span className="error" id="folder-error" hidden={folderError === null}>
              {folderError}
            </span>
          </label>

          {incompleteEnrollment && <p className="hint">This connection still needs to be saved. Correct the name or folder and try again before using another Setup code.</p>}
          <p className="error" id="connect-error" hidden={error === null}>
            {error}
          </p>
        </div>

        <footer className="sheet-foot">
          <button type="button" disabled={busy} onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button ref={connectRef} type="submit" id="connect" className="primary" disabled={!canConnect}>
            Connect
          </button>
        </footer>
      </form>
    </dialog>
  );
}
