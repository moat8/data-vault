import { useState } from "react";
import { VAULT_NAME_MAX_LENGTH } from "@moat8/contract";
import { copy } from "../copy.js";
import { useVaults } from "../dashboard/vaults.js";
import screens from "../screens/screens.module.css";
import { cx } from "./cx.js";
import { ConfirmDialog } from "./Dialog.js";
import { InlineFailure } from "./Failure.js";

/**
 * **The Vault name dialog**  — creating a Vault and renaming one ask the same
 * thing, a name, so they share this. Mount it only while it is open: its field and its failure start
 * clean every time, and a dismissal is the owner unmounting it through `onClose`.
 *
 * `submit` is the mutation, awaited: a refusal (a taken name) stays inside the dialog as its sentence,
 * and a success closes it. Confirming waits for a name that is not blank and not the one it began with.
 * A name another Vault of the Account already has, in any case, is said as it is typed; the server's
 * `vault_name_taken` stays the answer for a Vault this tab has not seen yet.
 */
export function VaultNameDialog({
  title,
  description,
  confirmLabel,
  pendingLabel,
  initialName,
  vaultId,
  submit,
  onClose,
}: {
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  /** The confirm button's label while `submit` is in flight. */
  readonly pendingLabel: string;
  readonly initialName: string;
  /** The Vault being renamed — its own name is not taken. Omitted when creating. */
  readonly vaultId?: string;
  readonly submit: (name: string) => Promise<unknown>;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const vaults = useVaults();
  const unchanged = name.trim() === "" || name.trim() === initialName;
  // `lower(name)` is unique per Account on the server; this is the same rule, ahead of it.
  const taken = (vaults.data?.vaults ?? []).some((vault) => vault.id !== vaultId && vault.name.toLowerCase() === name.trim().toLowerCase());

  async function save() {
    if (unchanged || taken || pending) return;
    setPending(true);
    setFailure(null);
    try {
      await submit(name);
      onClose();
    } catch (error) {
      setFailure(error);
      setPending(false);
    }
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => {
        // Not while saving: Escape walks away from the write as Cancel would.
        if (!next && !pending) onClose();
      }}
      keepOpenOnConfirm
      title={title}
      description={description}
      cancelLabel={copy.vaults.cancel}
      confirmLabel={pending ? pendingLabel : confirmLabel}
      confirmDisabled={unchanged || taken || pending}
      cancelDisabled={pending}
      onConfirm={() => void save()}
    >
      <div className={screens.field}>
        <label className={screens.fieldLabel} htmlFor="vault-name">
          {copy.vaults.nameLabel}
        </label>
        <input
          id="vault-name"
          className={cx(screens.fieldControl, screens.fieldControlFull)}
          value={name}
          maxLength={VAULT_NAME_MAX_LENGTH}
          autoComplete="off"
          aria-invalid={taken}
          onChange={(event) => {
            setName(event.target.value);
            setFailure(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") void save();
          }}
        />
        {taken ? (
          <p className={screens.fieldError} role="alert">
            {copy.failure.sentence("vault_name_taken")}
          </p>
        ) : null}
      </div>
      {failure ? <InlineFailure error={failure} /> : null}
    </ConfirmDialog>
  );
}
