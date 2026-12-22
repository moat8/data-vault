import { useSyncExternalStore } from "react";

type VaultRecovery = "idle" | "recovering" | "failed";
/** A Vault's delete in progress (`failure: null`) or refused. A refused delete opens the Vault and remounts the page that asked, so the page cannot hold it. */
export interface VaultDeletion { readonly vaultId: string; readonly failure: unknown }
let vault: string | undefined;
let generation = 0;
let recovery: VaultRecovery = "idle";
let notice = false;
let deletion: VaultDeletion | undefined;
const subscribers = new Set<() => void>();
let switched: (() => void) | undefined;
const subscribe = (listener: () => void) => { subscribers.add(listener); return () => { subscribers.delete(listener); }; };
const notify = () => subscribers.forEach((listener) => listener());

export function shownVault() { return vault; }
export function useShownVault() { return useSyncExternalStore(subscribe, shownVault, shownVault); }
export function vaultGeneration() { return generation; }
export function setShownVault(id: string | undefined) {
  if (vault === id) return;
  vault = id;
  generation++;
  notify();
}
export function useVaultRecovery() { return useSyncExternalStore(subscribe, () => recovery, () => recovery); }
export function vaultRecovery() { return recovery; }
export function setVaultRecovery(next: VaultRecovery) { recovery = next; notify(); }
export function useVaultNotice() { return useSyncExternalStore(subscribe, () => notice, () => notice); }
export function setVaultNotice(next: boolean) { notice = next; notify(); }
export function useVaultDeletion() { return useSyncExternalStore(subscribe, () => deletion, () => deletion); }
export function setVaultDeletion(next: VaultDeletion | undefined) { deletion = next; notify(); }
export function resetVaultContext() { setShownVault(undefined); setVaultNotice(false); setVaultDeletion(undefined); }
export function onVaultSwitched(listener: () => void) {
  switched = listener;
  return () => { if (switched === listener) switched = undefined; };
}
export function publishVaultSwitched() { switched?.(); }
