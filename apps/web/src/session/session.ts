import {
  AUTH_BASE_PATH,
  SIGN_IN_METHODS_PATH,
  authSessionResponseSchema,
  signInMethodsResponseSchema,
  type AuthSessionWire,
} from "@moat8/contract";
import { queryOptions, useSuspenseQuery, type QueryClient } from "@tanstack/react-query";
import { get } from "../api/request.js";
import { setShownVault } from "../api/vault-context.js";

/**
 * **Who is signed in — asked once, and nothing renders before it answers**.
 *
 * `GET /api/auth/session` runs in the authenticated layout route's `beforeLoad`, so the router does
 * not render that layout's children until it has an answer. The failure mode this avoids is the
 * common one: a signed-in person seeing the sign-in screen flash past while a "do I have a session"
 * request is in flight.
 *
 * The answer is cached in memory for the session and **re-read after any step-up** — which needs no
 * code, because a step-up is a full-page navigation to Google and back, so the app boots again and
 * this query runs again. That is worth stating rather than discovering: it is why nothing here
 * invalidates on return.
 */

/** The one key. Exported so the sign-out path can drop it by name rather than clearing everything. */
export const SESSION_QUERY_KEY = ["auth", "session"] as const;

/**
 * **Which doors the server has** [on-prem package]: the sign-in screen and the step-up doors draw
 * only these. A public read — nothing on the sign-in screen can answer `401`, so the redirect there
 * still cannot loop — asked once per page load: the answer is the deployment's configuration and
 * changes only with a restart.
 */
export function signInMethodsQueryOptions() {
  return queryOptions({
    queryKey: ["sign-in-methods"],
    queryFn: ({ signal }) => get({ path: SIGN_IN_METHODS_PATH, schema: signInMethodsResponseSchema, signal }),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}

export function sessionQueryOptions() {
  return queryOptions({
    queryKey: SESSION_QUERY_KEY,
    queryFn: ({ signal }) => get({ path: `${AUTH_BASE_PATH}/session`, schema: authSessionResponseSchema, signal }),
    // The session row has no sliding renewal, so this answer does not go stale on its
    // own. What ends it is a `401` on some other call, and that path drops the whole cache.
    staleTime: Number.POSITIVE_INFINITY,
    // A `401` here is not a failure to retry — it is the answer. `beforeLoad` turns it into a
    // redirect to `/sign-in`, and retrying would delay that by two round trips.
    retry: false,
  });
}

/** The session, read once into the cache, and the Vault it shows made the one this tab sends. */
export async function ensureShownVault(queryClient: QueryClient): Promise<void> {
  const session = await queryClient.ensureQueryData(sessionQueryOptions());
  setShownVault(session.vault_id);
}

/**
 * The session, inside the authenticated layout.
 *
 * `useSuspenseQuery` rather than `useQuery` because there is no `undefined` case to handle: the
 * layout's `beforeLoad` has already awaited this exact query, so by the time any child renders the
 * data is in the cache. A hook that returned `Session | undefined` would make every consumer write
 * a branch for a state the router has already ruled out.
 */
export function useSession(): AuthSessionWire {
  return useSuspenseQuery(sessionQueryOptions()).data;
}
