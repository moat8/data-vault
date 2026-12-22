import { QueryClient } from "@tanstack/react-query";
import { isApiFailure, isNetworkFailure } from "./api-failure.js";

/**
 * **The cache, and the policy the whole app inherits**.
 *
 * Four decisions are written here once so no screen re-decides them:
 *
 * The query cache never reaches browser storage. There is
 *   no `persistQueryClient`, no `localStorage`, and adding one would put the Account's email. and
 *   whatever else a response carries. a retry is only worth having where
 *   retrying differs from repeating. Every write on this surface creates or
 *   destroys a credential or a file set, and a screen that shows success and takes it back is the
 *   failure mode a custody product cannot afford. An open dashboard is
 *   not a demand signal, and a background tab polling for nothing is the cheapest way to make it
 *   look like one. The interval itself is served (`vault.poll_interval_seconds`) and set per query
 *   by the screen that owns it, not here — a default interval would poll screens that must not.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: retryPolicy,
        // A window that comes back from the background gets fresh data, and only while visible.
        refetchOnWindowFocus: true,
        refetchIntervalInBackground: false,
        // Zero, deliberately. And a stale-time default would
        // silently override the interval a screen was told to keep.
        staleTime: 0,
      },
      mutations: {
        // A write is never retried automatically. It creates or destroys something,
        // and "did that go through" is a question the person answers, not the cache.
        retry: false,
      },
    },
  });
}

/**
 * Three attempts for a failure that might not repeat, none for one that will.
 *
 * `4xx` is the server saying no. And the screen still gets its error state if they keep failing.
 */
function retryPolicy(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2) return false;
  if (isNetworkFailure(error)) return true;
  if (isApiFailure(error)) return error.status >= 500;
  // A `ContractViolation` or a programming error. Repeating it produces the same violation.
  return false;
}
