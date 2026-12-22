import { rootRouteId } from "@tanstack/react-router";
import type { KnownPathPredicate } from "../session/step-up-resume.js";

/**
 * **"Validated against the router's route table"**, made literal.
 *
 * The resume validator needs to know whether a stored pathname is a screen this app has. Asking the
 * live router is the only answer that cannot drift: any other implementation — a hand-written list,
 * a regex over route patterns — is a second route table, and the day somebody adds a screen it is a
 * second route table that is wrong.
 *
 * A route is "known" when matching produces a leaf that is not the root's not-found fallback.
 * TanStack Router always returns *something* for any pathname (the root match), which is precisely
 * the trap here: a truthy result is not a match.
 *
 * ⚠ **The pathname is basepath-relative** — `/devices/new`, never `/app/devices/new`. `matchRoutes`
 * matches the route tree directly and does not strip `basepath` on the way in, so handing it an
 * address-bar path would make every route unknown. `router.state.location.pathname` is already the
 * relative form, which is why the value that flows through here needs no conversion [`router.tsx`].
 */

/**
 * The shape this needs from a router. Narrowed to one method so a test can supply a fake.
 *
 * `pathname` is basepath-relative, as above.
 */
export interface RouteMatcher {
  matchRoutes: (pathname: string) => ReadonlyArray<{ readonly routeId: string; readonly globalNotFound?: boolean }>;
}

export function makeKnownPathPredicate(router: RouteMatcher): KnownPathPredicate {
  return (pathname: string): boolean => {
    let matches: ReadonlyArray<{ routeId: string; globalNotFound?: boolean }>;
    try {
      matches = router.matchRoutes(pathname);
    } catch {
      // A pathname the router cannot even parse is not a pathname this app navigates to.
      return false;
    }

    const leaf = matches[matches.length - 1];
    if (leaf === undefined) return false;
    if (leaf.globalNotFound === true) return false;
    // Only the root matched, which means nothing under it did.
    return leaf.routeId !== rootRouteId;
  };
}
