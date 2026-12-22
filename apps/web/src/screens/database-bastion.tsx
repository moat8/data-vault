import { useEffect, useState, type ClipboardEventHandler } from "react";
import type { UseFormRegisterReturn } from "react-hook-form";
import type { SshHostKeyUnconfirmedDetails, SshKeyWire } from "@moat8/contract";
import { isApiFailure } from "../api/api-failure.js";
import { copy } from "../copy.js";
import {
  OPENSSH_FLOOR,
  OPENSSH_PENALTY_FLOOR,
  SLOW_LINK_MBITS,
  SSH_FILE_MODE,
  SSH_FOLDER_MODE,
  hostKeyFileOf,
  hostKeyLabelOf,
  lockDownBlock,
  suggestedLine,
} from "../dashboard/bastion.js";
import { Button } from "../ui/Button.js";
import { CopyButton } from "../ui/CopyButton.js";
import styles from "./screens.module.css";

/**
 * **A database login's SSH bastion, as its forms draw it**  —
 * the connect form's SSH section and the host-key box both forms share. Keyed on the
 * `direct_connection` path, never on a Source, as `database-tls.tsx` is.
 */

/**
 * **What the bastion needs before Moat8 can come in** [§6.4, §8.8] — the Vault's key with its
 * fingerprint, the line to install built from the typed database host and port (with its copy
 * button), the guide's lines, and the optional *Lock it down further* block. Drawn under the bastion's
 * fields, once the key is there; the line waits for a database host to be typed.
 */
export function BastionGuide({
  sshKey,
  databaseHost,
  databasePort,
  sshUser,
}: {
  readonly sshKey: SshKeyWire;
  readonly databaseHost: string;
  readonly databasePort: number | null;
  readonly sshUser: string;
}) {
  const [lockingDown, setLockingDown] = useState(false);
  const port = databasePort ?? 0;
  const user = sshUser.trim() === "" ? copy.databaseConnect.lockDownUser : sshUser.trim();
  const line = databaseHost !== "" && databasePort !== null ? suggestedLine(sshKey.public_key, databaseHost, port) : null;
  const block = lockDownBlock(user, databaseHost, port);

  return (
    <div className={styles.field}>
      <p className={styles.fieldLabel}>{copy.vaultKey.title}</p>
      <pre className={styles.command}>{sshKey.public_key}</pre>
      <p className={styles.fieldHint}>{copy.vaultKey.fingerprint(sshKey.fingerprint)}</p>

      <p className={styles.sectionLine}>{copy.databaseConnect.sshSteps(SSH_FOLDER_MODE, SSH_FILE_MODE)}</p>
      {line === null ? null : (
        <div className={styles.copyBlock}>
          <pre className={`${styles.command} ${styles.commandBlock}`} aria-label={copy.databaseConnect.sshLineLabel}>
            {line}
          </pre>
          <span className={styles.copyBlockButton}>
            <CopyButton value={line} label={copy.sourceConnect.copyBlock} />
          </span>
        </div>
      )}
      <p className={styles.fieldHint}>{copy.databaseConnect.sshKeepQuoted}</p>
      <p className={styles.fieldHint}>{copy.databaseConnect.sshSecondDatabase}</p>
      <p className={styles.fieldHint}>{copy.databaseConnect.sshFloor(OPENSSH_FLOOR)}</p>
      <p className={styles.fieldHint}>{copy.databaseConnect.sshSlowLink(SLOW_LINK_MBITS)}</p>

      {/* The block names the database, so it is offered once there is one to name. Close to the key
          it locks down, not at a section's own distance. */}
      {line === null ? null : (
        <div className={styles.fieldActions}>
          <Button tone="ghost" type="button" aria-expanded={lockingDown} onClick={() => setLockingDown(!lockingDown)}>
            {copy.databaseConnect.lockDown}
          </Button>
        </div>
      )}
      {lockingDown && line !== null ? (
        <>
          <div className={styles.copyBlock}>
            <pre className={`${styles.command} ${styles.commandBlock}`}>{block}</pre>
            <span className={styles.copyBlockButton}>
              <CopyButton value={block} label={copy.sourceConnect.copyBlock} />
            </span>
          </div>
          <p className={styles.fieldHint}>{copy.databaseConnect.lockDownPenalty(OPENSSH_PENALTY_FLOOR)}</p>
        </>
      ) : null}
    </div>
  );
}

/** One text field of a database login — host, database, user, the bastion's host and user — with its hint. */
export function DatabaseTextField({
  id,
  label,
  hint,
  registration,
  missing,
  onPaste,
}: {
  readonly id: string;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly registration: UseFormRegisterReturn;
  readonly missing: boolean;
  readonly onPaste?: ClipboardEventHandler<HTMLInputElement> | undefined;
}) {
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      {hint === undefined ? null : <p id={`${id}-hint`} className={styles.fieldHint}>{hint}</p>}
      <input id={id} type="text" className={styles.fieldControl} autoComplete="off" spellCheck={false} {...registration} onPaste={onPaste} aria-describedby={hint === undefined ? undefined : `${id}-hint`} />
      {missing ? (
        <p className={styles.fieldError} role="alert">
          {copy.sourceConnect.fieldRequired}
        </p>
      ) : null}
    </div>
  );
}

/**
 * **The host-key question's state, for either database form** [§6.5] — as `useTakeoverQuestion` holds
 * the paste forms' question: a `ssh_host_key_unconfirmed` refusal asks it, and any edit to the form
 * withdraws it, since a confirmation is for the login it was shown against.
 */
export function useHostKeyQuestion(subscribe: (onChange: () => void) => { unsubscribe(): void }): {
  readonly hostKey: SshHostKeyUnconfirmedDetails | null;
  ask(error: unknown): boolean;
} {
  const [hostKey, setHostKey] = useState<SshHostKeyUnconfirmedDetails | null>(null);
  useEffect(() => {
    const subscription = subscribe(() => setHostKey(null));
    return () => subscription.unsubscribe();
  }, [subscribe]);
  return {
    hostKey,
    ask(error) {
      const asked = isApiFailure(error) ? error.hostKeyToConfirm() : null;
      setHostKey(asked);
      return asked !== null;
    },
  };
}

/**
 * **The bastion's fingerprint, and *Trust and connect*** [§6.5, §8.4]: the key's `SHA256:`, its type,
 * the file on the bastion to compare it with — and, when a pinned key changed, the warning first.
 * Trusting re-sends the same login with this fingerprint.
 */
export function HostKeyQuestion({
  hostKey,
  pending,
  onTrust,
}: {
  readonly hostKey: SshHostKeyUnconfirmedDetails;
  /** The trusted request is in flight; the button may not send a second. */
  readonly pending: boolean;
  readonly onTrust: () => void;
}) {
  return (
    <div className={`${styles.stepWarning} ${styles.takeover}`} role="alert">
      {hostKey.changed ? <p className={styles.stepWarningTitle}>{copy.databaseConnect.hostKeyChanged}</p> : null}
      <p className={styles.stepWarningBody}>
        {copy.databaseConnect.hostKey(hostKey.fingerprint, hostKeyLabelOf(hostKey.key_type), hostKeyFileOf(hostKey.key_type))}
      </p>
      <div className={styles.takeoverActions}>
        <Button tone="primary" disabled={pending} onClick={onTrust}>
          {copy.databaseConnect.trust}
        </Button>
      </div>
    </div>
  );
}
