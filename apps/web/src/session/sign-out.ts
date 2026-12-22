import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  logoutResponseSchema,
  revokeSessionResponseSchema,
  terminateAllSessionsResponseSchema,
  type DashboardSessionWire,
} from "@moat8/contract";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { mutate } from "../api/request.js";
import { resetVaultContext } from "../api/vault-context.js";
import { SESSIONS_QUERY_KEY } from "../dashboard/queries.js";
import { clearStepUpResume } from "./step-up-resume.js";

/**
 * **Leaving**.
 *
 * Both controls end the same way and the ending is written once: drop the cache, drop the one
 * `sessionStorage` key, go to `/sign-in`. Dropping the cache is not tidiness — every entry in it is
 * an answer that was true for a session that no longer exists.
 *
 * Neither is step-up gated, and `step-up.operations.ts` says so as a decision: a defensive action
 * that stops working in the moment it is needed is not a control.
 */

function useEndSession(): () => void {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  return () => {
    queryClient.clear();
    resetVaultContext();
    clearStepUpResume();
    void navigate({ to: "/sign-in", replace: true });
  };
}

/**
 * Signs this browser out.
 *
 * The sentence this owes a person — **signing out does not stop your devices** — is said at the
 * control, before they confirm (`AppShell.tsx`). A Device is a separate principal with its own
 * credential; revoking one is on `/devices`.
 */
export function useSignOut() {
  const endSession = useEndSession();

  return useMutation({
    mutationFn: () => mutate({ method: "POST", path: `${AUTH_BASE_PATH}/logout`, schema: logoutResponseSchema }),
    // On success *and* on failure. A logout that could not be confirmed still means the person
    // asked to leave, and leaving them on an authenticated screen because the network hiccuped is
    // the one failure mode this action must not have. The server is idempotent about it.
    onSettled: endSession,
  });
}

/**
 * Signs every session of this Account out, this one included.
 *
 * Device tokens are untouched — again, and it is the same fact: a Device is not a session.
 */
export function useTerminateAllSessions() {
  const endSession = useEndSession();

  return useMutation({
    mutationFn: () =>
      mutate({
        method: "POST",
        path: `${AUTH_BASE_PATH}/sessions/terminate-all`,
        schema: terminateAllSessionsResponseSchema,
      }),
    onSettled: endSession,
  });
}

/**
 * Signs one browser of this Account out. The caller's own is a sign-out and ends the same way;
 * any other only refreshes the list.
 */
export function useRevokeSession() {
  const endSession = useEndSession();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (session: DashboardSessionWire) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/sessions/${encodeURIComponent(session.id)}/revoke`,
        schema: revokeSessionResponseSchema,
      }),
    onSuccess: async (_data, session) => {
      if (session.current) endSession();
      else await queryClient.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY });
    },
  });
}
