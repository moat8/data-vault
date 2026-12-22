import { isCancelledError, type QueryClient } from "@tanstack/react-query";
import type { AppRouter } from "../router.js";
import { isApiFailure } from "../api/api-failure.js";
import { setShownVault, setVaultNotice, setVaultRecovery, vaultRecovery } from "../api/vault-context.js";
import { ensureShownVault } from "./session.js";

export async function recoverShownVault(queryClient: QueryClient, router: AppRouter): Promise<void> {
  if (vaultRecovery() === "recovering") return;
  setVaultRecovery("recovering");
  setShownVault(undefined);
  queryClient.clear();
  try {
    await ensureShownVault(queryClient);
    await router.navigate({ to: "/", replace: true });
    setVaultNotice(true);
    // The notice stays until the next navigation.
    const unsubscribe = router.subscribe("onBeforeNavigate", () => { setVaultNotice(false); unsubscribe(); });
    setVaultRecovery("idle");
  } catch (error) {
    setVaultRecovery(isCancelledError(error) || (isApiFailure(error) && error.status === 401) ? "idle" : "failed");
  }
}
