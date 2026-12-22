import type { QueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";
import { resetVaultContext } from "../api/vault-context.js";
import { clearStepUpResume, rememberSignInReturn } from "./step-up-resume.js";

/**
 * **What the app does when a request answers `401`** — the one place that happens [`api/request.ts`],
 * installed by `main.tsx`: drop everything, drop the one-shot resume key, and land on `/sign-in` with
 * a sentence (*you were signed out*) rather than on a screen full of stale answers.
 *
 * It also runs for the authenticated layout's own session read, and it runs **first**: clearing the
 * cache cancels that read, so the layout's `beforeLoad` sees a cancellation, not the `401`. That is
 * why the desktop app's page is remembered here and not there: someone
 * signed out on their way to `/connect` signs in and comes back to it. `latestLocation` is where
 * they were going, basepath-relative, even before that first load has finished.
 */
export function handleSessionEnded(queryClient: QueryClient, router: AnyRouter): void {
  // Already on the sign-in screen, a `401` is the answer to *signed in yet?*, not a session ending:
  // the *link sent* screen asks exactly that, and resetting it would drop the key it is keeping.
  if (router.latestLocation.pathname === "/sign-in") return;
  queryClient.clear();
  resetVaultContext();
  clearStepUpResume();
  // Public transaction recovery survives Session loss; private cached facts do not.
  if (router.latestLocation.pathname === "/billing/pay") return;
  // Somebody the desktop app sent here may never have been signed in, so no *you were signed out*.
  const forTheApp = rememberSignInReturn(router.latestLocation.pathname);
  void router.navigate({ to: "/sign-in", search: forTheApp ? {} : { reason: "signed_out" }, replace: true });
}
