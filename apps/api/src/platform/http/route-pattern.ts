/**
 * Matching a request's pathname against **a Nest route pattern**, so a `:param` in a written-down
 * route matches a real id in a URL.
 *
 * It lives here, alone in a file, because two inventories now key on a route. Both are lists whose failure mode is *silently stopping to
 * match* — a gated route that takes a path parameter, a limited route that moves under a prefix —
 * and a second copy of this function is a second place for that to happen in only one of them.
 *
 * The comparison is segment-wise rather than a regular expression built from the pattern: the only
 * wildcard a pattern here may contain is a whole segment, and a matcher that could express more
 * would let a pattern claim routes nobody reading the list would expect it to.
 */
export function routePatternMatches(pattern: string, pathname: string): boolean {
  const patternSegments = pattern.split("/").filter((segment) => segment !== "");
  const pathSegments = pathname.split("/").filter((segment) => segment !== "");
  if (patternSegments.length !== pathSegments.length) return false;
  return patternSegments.every((segment, index) => {
    const actual = pathSegments[index];
    if (actual === undefined || actual === "") return false;
    return segment.startsWith(":") || segment === actual;
  });
}

/** `/api/device/redeem?x=1` → `/api/device/redeem`. Express hands the query along with the path. */
export function pathnameOf(url: string): string {
  const queryAt = url.indexOf("?");
  return queryAt === -1 ? url : url.slice(0, queryAt);
}
