import { Outlet, createRoute, redirect } from "@tanstack/react-router";
import { isApiFailure } from "../api/api-failure.js";
import { useShownVault, useVaultNotice, useVaultRecovery } from "../api/vault-context.js";
import { ensureShownVault } from "../session/session.js";
import { StepUpProvider } from "../session/step-up.js";
import { rememberSignInReturn } from "../session/step-up-resume.js";
import { AppShell } from "../ui/AppShell.js";
import { VaultRecovering } from "../ui/VaultRecovering.js";
import { copy } from "../copy.js";
import { rootRoute } from "./root.js";
import { useVaults } from "../dashboard/vaults.js";

/**
 * **The authenticated layout: one session call, awaited before anything renders**.
 *
 * A **pathless** layout route (`id`, no `path`), so it wraps `/`, `/sources/$sourceId`, `/devices`,
 * `/devices/new` and `/account` without appearing in any of their addresses. `/sign-in` is its
 * sibling and inherits none of this — no shell, no session call, no step-up provider.
 *
 * `beforeLoad` is the whole mechanism. The router will not render this route's children until the
 * promise settles, so there is no first render with an unknown session and therefore no flash of
 * the sign-in screen for somebody who is already signed in.
 *
 * `ensureQueryData` rather than a bare `fetch`: the same cache entry the components read, so the
 * request happens once per boot and `useSession()` is synchronous everywhere below.
 */
export const authenticatedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "authenticated",
  beforeLoad: async ({ context, location }) => {
    try {
      await ensureShownVault(context.queryClient);
    } catch (error) {
      // A `401` here is the answer, not a failure: there is no session. Every other error — the
      // server is down, the response did not parse — is rethrown, because signing somebody out
      // because a gateway hiccuped is a worse lie than an error screen.
      if (isApiFailure(error) && error.status === 401) {
        rememberSignInReturn(location.pathname);
        throw redirect({ to: "/sign-in", replace: true });
      }
      throw error;
    }
  },
  component: AuthenticatedLayout,
});

function AuthenticatedLayout() {
  const vault = useShownVault();
  const recovery = useVaultRecovery();
  const notice = useVaultNotice();
  if (recovery !== "idle") return <VaultRecovering />;
  return (
    <StepUpProvider>
      <AppShell>
        {notice && <VaultNotice />}
        <Outlet key={vault} />
      </AppShell>
    </StepUpProvider>
  );
}

function VaultNotice() {
  const vault = useShownVault();
  const vaults = useVaults();
  const name = vaults.data?.vaults.find((entry) => entry.id === vault)?.name;
  if (!name && vaults.isPending) return null;
  return <p role="status">{name ? copy.vaultSwitched.noticeNamed(name) : copy.vaultSwitched.notice}</p>;
}
