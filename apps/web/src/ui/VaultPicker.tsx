import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { DropdownMenu } from "radix-ui";
import { VAULT_LIMIT } from "@moat8/contract";
import { useShownVault } from "../api/vault-context.js";
import { copy } from "../copy.js";
import { useCreateVault, useSwitchVault, useVaults } from "../dashboard/vaults.js";
import shell from "./AppShell.module.css";
import { cx } from "./cx.js";
import { Dialog } from "./Dialog.js";
import { InlineFailure } from "./Failure.js";
import { CheckIcon, ChevronsUpDownIcon, PlusIcon, SettingsIcon } from "./icons.js";
import { Skeleton } from "./Skeleton.js";
import styles from "./VaultPicker.module.css";
import { VaultNameDialog } from "./VaultNameDialog.js";

/** A Vault's mark: the first letter of its name on a tile, as the account card's avatar is the email's. */
export function VaultTile({ name, small = false }: { readonly name: string; readonly small?: boolean }) {
  return (
    <span className={cx(styles.tile, small && styles.tileSmall)} aria-hidden="true">
      {[...name][0]?.toUpperCase() ?? ""}
    </span>
  );
}

/**
 * **The Vault picker**: the account card's shape and menu at the top of the
 * sidebar — the Vault this tab shows, the others to switch to, and a way to make one more. Creating
 * opens the app's one dialog rather than a field inside the menu. The menu stays open while a switch
 * is in flight and closes when it succeeds, so a refusal is read where it was caused. On a phone the
 * same list opens in a sheet from the bottom edge, as the phone's menu beside it does.
 */
export function VaultPicker() {
  const vaults = useVaults();
  const switchVault = useSwitchVault();
  const create = useCreateVault();
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [creating, setCreating] = useState(false);
  const shown = useShownVault();
  const list = vaults.data?.vaults ?? [];
  // The Vault this tab shows, which moves the moment a switch lands; the list's own answer follows a read later.
  const current = list.find((vault) => vault.id === shown);
  const loading = current === undefined && !vaults.isError;
  const full = list.length >= VAULT_LIMIT;
  const label = `${copy.vaults.pickerLabel}${current ? `: ${current.name}` : ""}`;
  // What both triggers show: the menu's beside a sidebar, the sheet's on a phone.
  const face = (
    <>
      {loading ? <Skeleton height="32px" label="" className={styles.tileSkeleton} /> : <VaultTile name={current?.name ?? ""} />}
      <span className={cx(shell.identity, styles.identity)}>
        <span className={shell.identityLabel}>{copy.vaults.eyebrow}</span>
        {loading ? (
          <Skeleton height="1lh" className={styles.nameSkeleton} />
        ) : (
          <span className={cx(shell.identityName, shell.truncate)}>{current?.name ?? "…"}</span>
        )}
      </span>
      <ChevronsUpDownIcon className={shell.chevrons} />
    </>
  );

  return (
    <div className={styles.picker}>
      <DropdownMenu.Root
        modal={false}
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) switchVault.reset();
        }}
      >
        <DropdownMenu.Trigger className={cx(shell.identityRow, styles.trigger, styles.menuTrigger)} title={current?.name} aria-label={label}>
          {face}
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className={cx(shell.menu, styles.menu)} side="bottom" align="start" sideOffset={6} collisionPadding={8}>
            <DropdownMenu.Label className={styles.menuLabel}>{copy.vaults.menuTitle}</DropdownMenu.Label>
            {vaults.isError ? <InlineFailure error={vaults.error} /> : null}
            <DropdownMenu.RadioGroup value={current?.id ?? ""}>
              {list.map((vault) => (
                <DropdownMenu.RadioItem
                  key={vault.id}
                  value={vault.id}
                  className={shell.menuItem}
                  disabled={switchVault.isPending}
                  onSelect={(event) => {
                    // Keep the menu open: it closes when the switch succeeds, and a refusal shows below.
                    event.preventDefault();
                    if (vault.id !== current?.id) switchVault.mutate({ vaultId: vault.id }, { onSuccess: () => setOpen(false) });
                  }}
                >
                  <VaultTile name={vault.name} small />
                  <span className={shell.truncate}>{vault.name}</span>
                  <DropdownMenu.ItemIndicator className={styles.check}>
                    <CheckIcon className={shell.menuIcon} />
                  </DropdownMenu.ItemIndicator>
                </DropdownMenu.RadioItem>
              ))}
            </DropdownMenu.RadioGroup>
            {switchVault.isError ? <InlineFailure error={switchVault.error} /> : null}
            <DropdownMenu.Separator className={styles.separator} />
            <DropdownMenu.Item className={shell.menuItem} disabled={full} onSelect={() => setCreating(true)}>
              <PlusIcon className={shell.menuIcon} />
              {copy.vaults.newVault}
              {full ? <span className={styles.hint}>{copy.vaults.limitHint}</span> : null}
            </DropdownMenu.Item>
            <DropdownMenu.Item className={shell.menuItem} asChild>
              <Link to="/vaults">
                <SettingsIcon className={shell.menuIcon} />
                {copy.vaults.manage}
              </Link>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <button
        type="button"
        className={cx(shell.identityRow, styles.trigger, styles.sheetTrigger)}
        title={current?.name}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={sheet}
        onClick={() => {
          switchVault.reset();
          setSheet(true);
        }}
      >
        {face}
      </button>
      <Dialog dismissible open={sheet} onOpenChange={setSheet} title={copy.vaults.menuTitle}>
        <div className={cx(shell.sheetMenu, styles.sheetList)}>
          {vaults.isError ? <InlineFailure error={vaults.error} /> : null}
          {list.map((vault) => (
            <button
              key={vault.id}
              type="button"
              className={cx(shell.menuItem, shell.sheetItem)}
              aria-current={vault.id === current?.id ? "true" : undefined}
              disabled={switchVault.isPending}
              onClick={() => {
                // As in the menu: the sheet closes when the switch succeeds, and a refusal shows below.
                if (vault.id === current?.id) setSheet(false);
                else switchVault.mutate({ vaultId: vault.id }, { onSuccess: () => setSheet(false) });
              }}
            >
              <VaultTile name={vault.name} small />
              <span className={shell.truncate}>{vault.name}</span>
              {vault.id === current?.id ? (
                <span className={styles.check}>
                  <CheckIcon className={shell.menuIcon} />
                </span>
              ) : null}
            </button>
          ))}
          {switchVault.isError ? <InlineFailure error={switchVault.error} /> : null}
          <div role="separator" className={styles.separator} />
          <button
            type="button"
            className={cx(shell.menuItem, shell.sheetItem)}
            disabled={full}
            onClick={() => {
              setSheet(false);
              setCreating(true);
            }}
          >
            <PlusIcon className={shell.menuIcon} />
            {copy.vaults.newVault}
            {full ? <span className={styles.hint}>{copy.vaults.limitHint}</span> : null}
          </button>
          <Link to="/vaults" className={cx(shell.menuItem, shell.sheetItem)} onClick={() => setSheet(false)}>
            <SettingsIcon className={shell.menuIcon} />
            {copy.vaults.manage}
          </Link>
        </div>
      </Dialog>
      {creating && (
        <VaultNameDialog
          title={copy.vaults.createTitle}
          description={copy.vaults.createDescription}
          confirmLabel={copy.vaults.createConfirm}
          pendingLabel={copy.vaults.creating}
          initialName=""
          submit={(name) => create.mutateAsync({ name })}
          onClose={() => setCreating(false)}
        />
      )}
    </div>
  );
}
