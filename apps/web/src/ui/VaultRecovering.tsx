import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useVaultRecovery } from "../api/vault-context.js";
import { copy } from "../copy.js";
import { recoverShownVault } from "../session/vault-recovery.js";
import styles from "../routes/screens.module.css";
import { Button } from "./Button.js";

export function VaultRecovering() {
  const state = useVaultRecovery();
  const failed = state === "failed";
  const queryClient = useQueryClient();
  const router = useRouter();
  return <main className={styles.centered}><div className={styles.signInCard}>
    <p role={failed ? "alert" : "status"}>{failed ? copy.vaultSwitched.failed : copy.vaultSwitched.recovering}</p>
    {failed && <Button tone="secondary" onClick={() => void recoverShownVault(queryClient, router)}>{copy.failure.retry}</Button>}
  </div></main>;
}
