import { useEffect, useState } from "react";
import { VAULT_LIMIT, type VaultSummaryWire } from "@moat8/contract";
import { setVaultDeletion, useShownVault, useVaultDeletion } from "../api/vault-context.js";
import { copy } from "../copy.js";
import { useCreateVault, useDeleteVault, useRenameVault, useSwitchVault, useVaults } from "../dashboard/vaults.js";
import { calendarDate } from "../format/intl.js";
import { useStepUp } from "../session/step-up.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { cx } from "../ui/cx.js";
import { ConfirmDialog } from "../ui/Dialog.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { PageHeader } from "../ui/PageHeader.js";
import { Skeleton } from "../ui/Skeleton.js";
import { VaultNameDialog } from "../ui/VaultNameDialog.js";
import { VaultTile } from "../ui/VaultPicker.js";
import styles from "./screens.module.css";

type Dialog = { readonly kind: "create" } | { readonly kind: "rename" | "delete"; readonly vault: VaultSummaryWire };

/**
 * **`/vaults` — the Account's Vaults**: every Vault with what it holds, and the three things
 * a person does to one — open it, rename it, delete it. The picker only switches; this is where Vaults are
 * managed. Main, the oldest, opens on every sign-in and cannot be deleted. Deleting another Vault than the
 * open one opens it in the Session first: the server deletes only the Vault the Session shows.
 */
export function VaultsScreen() {
  const vaults = useVaults();
  const stepUp = useStepUp();
  const create = useCreateVault();
  const rename = useRenameVault();
  const switchVault = useSwitchVault();
  const remove = useDeleteVault();
  const deletion = useVaultDeletion();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [resuming, setResuming] = useState(false);
  const list = vaults.data?.vaults ?? [];
  const main = list[0];
  const shown = useShownVault();
  const open = list.find((vault) => vault.id === shown);
  const deleting = deletion?.failure === null ? deletion.vaultId : undefined;

  useEffect(() => {
    // Back from Google in the middle of a delete: the Session already shows that Vault.
    if (stepUp.claimResumed("delete-vault")) setResuming(true);
  }, [stepUp]);

  useEffect(() => {
    if (!resuming || !open) return;
    setResuming(false);
    // Main has no Delete here; a Session another tab moved onto it in the meantime is not offered one either.
    if (open.id !== main?.id) setDialog({ kind: "delete", vault: open });
  }, [resuming, open, main]);

  // A refused delete opens the Vault in the tab and remounts this page: what it is doing, and why it was
  // refused, are kept in `vault-context`, not here.
  async function deleteVault(vault: VaultSummaryWire) {
    setVaultDeletion({ vaultId: vault.id, failure: null });
    try {
      await remove.mutateAsync({ vaultId: vault.id });
      setVaultDeletion(undefined);
    } catch (error) {
      // Not a failure: a step-up refusal means Google asks again and the person comes back here.
      setVaultDeletion(stepUp.offer(error, "delete-vault") ? undefined : { vaultId: vault.id, failure: error });
    }
  }

  return (
    <>
      <PageHeader
        title={copy.vaults.pageTitle}
        lede={copy.vaults.pageLede}
        action={
          <Button tone="primary" disabled={vaults.data === undefined || list.length >= VAULT_LIMIT} onClick={() => setDialog({ kind: "create" })}>
            {copy.vaults.newVault}
          </Button>
        }
      />

      {vaults.isError ? <ScreenFailure error={vaults.error} onRetry={() => void vaults.refetch()} /> : null}

      <Panel>
        {vaults.data === undefined ? (
          vaults.isError ? null : <Skeleton rows={3} />
        ) : (
          <>
            <ul className={styles.rows}>
              {list.map((vault) => {
                const isMain = vault.id === main?.id;
                const isOpen = vault.id === open?.id;
                return (
                  <li key={vault.id} className={styles.row}>
                    <VaultTile name={vault.name} />
                    <div className={styles.rowMain}>
                      <p className={cx(styles.rowName, styles.vaultName)}>
                        <span className={styles.truncate} title={vault.name}>{vault.name}</span>
                        {isOpen ? <span className={styles.rowCurrent}>{copy.vaults.current}</span> : null}
                      </p>
                      <p className={styles.rowMeta}>
                        {copy.vaults.rowMeta(calendarDate(vault.created_at), vault.source_count, vault.device_count)}
                      </p>
                    </div>
                    <div className={styles.rowActions}>
                      {isOpen ? null : (
                        <Button
                          size="sm"
                          aria-label={copy.vaults.open(vault.name)}
                          disabled={switchVault.isPending || deleting !== undefined}
                          onClick={() => switchVault.mutate({ vaultId: vault.id, stay: true })}
                        >
                          {copy.vaults.openVault}
                        </Button>
                      )}
                      <Button size="sm" aria-label={copy.vaults.renameNamed(vault.name)} onClick={() => setDialog({ kind: "rename", vault })}>
                        {copy.vaults.rename}
                      </Button>
                      {isMain ? null : (
                        <Button
                          size="sm"
                          tone="danger"
                          aria-label={copy.vaults.deleteNamed(vault.name)}
                          disabled={deleting !== undefined}
                          onClick={() => setDialog({ kind: "delete", vault })}
                        >
                          {deleting === vault.id ? copy.vaults.deleting : copy.vaults.delete}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            <p className={styles.sectionSummary}>{copy.vaults.pageSummary(list.length)}</p>
          </>
        )}
        {switchVault.isError ? <InlineFailure error={switchVault.error} /> : null}
        {deletion && deletion.failure !== null ? <InlineFailure error={deletion.failure} /> : null}
      </Panel>

      {dialog?.kind === "create" && (
        <VaultNameDialog
          title={copy.vaults.createTitle}
          description={copy.vaults.createDescription}
          confirmLabel={copy.vaults.createConfirm}
          pendingLabel={copy.vaults.creating}
          initialName=""
          submit={(name) => create.mutateAsync({ name })}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "rename" && (
        <VaultNameDialog
          title={copy.vaults.renameTitle}
          description={copy.vaults.renameDescription}
          confirmLabel={copy.vaults.save}
          pendingLabel={copy.vaults.saving}
          initialName={dialog.vault.name}
          vaultId={dialog.vault.id}
          submit={(name) => rename.mutateAsync({ vaultId: dialog.vault.id, name })}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "delete" && (
        <DeleteVaultDialog vault={dialog.vault} onClose={() => setDialog(null)} onConfirm={() => void deleteVault(dialog.vault)} />
      )}
    </>
  );
}

/** The name typed back is the confirmation; the delete itself is the screen's, after the dialog closes. */
function DeleteVaultDialog({
  vault,
  onClose,
  onConfirm,
}: {
  readonly vault: VaultSummaryWire;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const [typed, setTyped] = useState("");

  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={copy.vaults.deleteTitle(vault.name)}
      description={copy.vaults.deleteDescription}
      cancelLabel={copy.vaults.cancel}
      confirmLabel={copy.vaults.deleteConfirm}
      confirmTone="danger"
      confirmDisabled={typed.trim() !== vault.name}
      onConfirm={onConfirm}
    >
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="delete-vault-name">{copy.vaults.deleteFieldLabel}</label>
        <input
          id="delete-vault-name"
          className={cx(styles.fieldControl, styles.fieldControlFull)}
          value={typed}
          placeholder={vault.name}
          autoComplete="off"
          onChange={(event) => setTyped(event.target.value)}
        />
      </div>
    </ConfirmDialog>
  );
}
