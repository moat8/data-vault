import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { SshKeyWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { useRegenerateVaultSshKey, useRetireVaultSshKey, vaultSshKeyQueryOptions } from "../dashboard/queries.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { CopyButton } from "../ui/CopyButton.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { InlineFailure } from "../ui/Failure.js";
import { Skeleton } from "../ui/Skeleton.js";
import styles from "./screens.module.css";

/**
 * **Moat8's SSH key for this Vault**.
 *
 * One key per Vault, the same on every database reached through a bastion. The panel shows the public
 * line with a copy button and its `SHA256:` fingerprint — what the bastion logs — and:
 *
 * - **Regenerate** while there is one key: a new key becomes the one to install, and the old one keeps
 *   working until it is retired. Not offered while an old key is still kept — two slots, no queue, so
 *   the server would refuse it (`previous_key_exists`), and a button that produces a refusal is only a
 *   label on it.
 * - **Retire the old key** while there are two, **after a warning**: a bastion that still has only the
 *   old line stops letting Moat8 in.
 *
 * Neither is step-up gated. Draws nothing while the Vault has no key. the key is made when a connect
 * form turns SSH on, and this panel belongs to a database that already goes through a bastion.
 */
export function VaultKeyPanel() {
  const keys = useQuery(vaultSshKeyQueryOptions());
  const regenerate = useRegenerateVaultSshKey();
  const retire = useRetireVaultSshKey();
  const [failure, setFailure] = useState<unknown>(null);
  const [confirmingRetire, setConfirmingRetire] = useState(false);

  async function attempt(write: () => Promise<unknown>) {
    setFailure(null);
    try {
      await write();
    } catch (error) {
      setFailure(error);
    }
  }

  if (keys.isError) {
    return (
      <Panel>
        <InlineFailure error={keys.error} />
      </Panel>
    );
  }
  // Pending gets the skeleton; a Vault that genuinely has no key yet — the docstring's case — stays
  // quiet, same as before.
  if (keys.data === undefined) {
    return (
      <Panel>
        <Skeleton rows={2} />
      </Panel>
    );
  }
  if (keys.data.current === null) return null;
  const { current, previous } = keys.data;

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.vaultKey.title}</h2>
      <KeyLine sshKey={current} label={previous === null ? null : copy.vaultKey.newKey} copyable />
      {previous === null ? null : <KeyLine sshKey={previous} label={copy.vaultKey.oldKey} copyable={false} />}
      <p className={styles.sectionFacts}>{copy.vaultKey.sameKey}</p>

      <div className={styles.sectionActions}>
        {previous === null ? (
          <Button disabled={regenerate.isPending} onClick={() => void attempt(() => regenerate.mutateAsync())}>
            {regenerate.isPending ? copy.vaultKey.regenerating : copy.vaultKey.regenerate}
          </Button>
        ) : (
          <Button tone="danger" disabled={retire.isPending} onClick={() => setConfirmingRetire(true)}>
            {retire.isPending ? copy.vaultKey.retiring : copy.vaultKey.retire}
          </Button>
        )}
      </div>
      {previous === null ? <p className={styles.sectionFacts}>{copy.vaultKey.regenerateNote}</p> : null}
      {failure === null ? null : <InlineFailure error={failure} />}

      <ConfirmDialog
        open={confirmingRetire}
        onOpenChange={(open) => {
          if (!open) setConfirmingRetire(false);
        }}
        title={copy.vaultKey.retireConfirm.title}
        description={copy.vaultKey.retireConfirm.warning}
        cancelLabel={copy.vaultKey.retireConfirm.cancel}
        confirmLabel={copy.vaultKey.retireConfirm.confirm}
        confirmTone="danger"
        onConfirm={() => {
          setConfirmingRetire(false);
          void attempt(() => retire.mutateAsync());
        }}
      />
    </Panel>
  );
}

/** One key: its label while two are kept, the public line (selectable, wraps), and its fingerprint. */
function KeyLine({
  sshKey,
  label,
  copyable,
}: {
  readonly sshKey: SshKeyWire;
  readonly label: string | null;
  readonly copyable: boolean;
}) {
  return (
    <div>
      {label === null ? null : <p className={styles.sectionLine}>{label}</p>}
      <pre className={styles.command}>{sshKey.public_key}</pre>
      <div className={styles.sectionActions}>
        <p className={styles.sectionFacts}>{copy.vaultKey.fingerprint(sshKey.fingerprint)}</p>
        {copyable ? <CopyButton value={sshKey.public_key} label={copy.vaultKey.copy} /> : null}
      </div>
    </div>
  );
}
