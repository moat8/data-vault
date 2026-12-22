import { QueryClient } from "@tanstack/react-query";
import { connectFailureReasonSchema } from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { createAppRouter } from "../src/router.js";
import { makeKnownPathPredicate } from "../src/routing/known-path.js";
import { sourceDetailRoute, sourcesRoute, validateConnectReturn } from "../src/routes/placeholders.js";

/**
 * **The two routes the connect path adds, and the search params the callback lands with**.
 *
 * Two separate claims, and the second is the one with teeth:
 *
 * 1. **`/sources/new` and `/sources/new/:sourceType` are routes**, which is what makes them
 *    addressable, bookmarkable and — because the resume validator reads the router's own table —
 *    legal step-up return targets. A screen that lived in state would be none of those.
 * 2. **An address the app does not understand means *no banner*, never a crash.** `validateSearch`
 *    runs before a route renders, so a throw there takes the whole screen down — and the input is a
 *    URL, which is to say user input. An old link in somebody's history, a hand-edited query string
 *    and a newer server's seventh reason all have to land on a working screen.
 */

const knowsPath = makeKnownPathPredicate(createAppRouter(new QueryClient()));

describe("the connect path is addressable [spec §2.1, §3.1 property 4]", () => {
  it("knows the catalog screen and one Source's own connect screen", () => {
    expect(knowsPath("/sources/new")).toBe(true);
    expect(knowsPath("/sources/new/google_drive")).toBe(true);
  });

  it("still knows the screens that were there before", () => {
    for (const path of ["/", "/devices", "/devices/new", "/account", "/sign-in"]) {
      expect(knowsPath(path), path).toBe(true);
    }
  });

  /**
   * **`/start` is a legal step-up return target, and it has to be**.
   *
   * Its second step mints a Setup code. The resume key
   * is validated against this very table before it is navigated to, so a `/start` the router did not
   * know would drop everybody who re-authenticated in the middle of setup onto the Sources screen
   * with their place lost — the failure this predicate exists to prevent.
   */
  it("knows the first-run screen, so a step-up in the middle of setup comes back to it", () => {
    expect(knowsPath("/start")).toBe(true);
  });

  /**
   * **Which spelling of a path the predicate takes**, pinned because it is the one thing a
   * `basepath` makes ambiguous and nothing else states.
   *
   * `matchRoutes` matches the route tree directly and does not strip `basepath`, so it wants the
   * **relative** form — which is exactly what `router.state.location.pathname` yields, so nothing
   * on the resume path has to convert. Handing it the address-bar form makes every route unknown,
   * which would turn every step-up resume into a silent landing on the Sources screen.
   */
  it("takes the basepath-relative form of a path, not the address bar's", () => {
    expect(knowsPath("/devices/new")).toBe(true);
    expect(knowsPath("/app/devices/new")).toBe(false);
  });

  it("does not confuse a Connection's own screen with the catalog", () => {
    // `/sources/new` is a literal segment and `/sources/$sourceId` is a parameter, so the router
    // has to prefer the literal. Getting this backwards would send *Add a source* to a Connection
    // screen looking for a Connection whose id is the word `new`.
    const matched = createAppRouter(new QueryClient()).matchRoutes("/sources/new");
    const leaf = matched[matched.length - 1];

    expect(leaf?.routeId).toContain("/sources/new");
  });
});

describe("an unknown return means no banner [spec §7.4]", () => {
  it("keeps connect-return validation identical when Sources adds its closed entry hint", () => {
    const validate = sourcesRoute.options.validateSearch;
    if (typeof validate !== "function") throw new Error("Expected Sources search validator");
    for (const search of [{connect:"ok"}, ...connectFailureReasonSchema.options.map(reason => ({connect:"failed",reason})), {connect:"unknown",reason:"unknown"}]) {
      expect(validate(search)).toMatchObject(validateConnectReturn(search));
    }
    expect(sourceDetailRoute.options.validateSearch).toBe(validateConnectReturn);
    expect(validate({view:"sources"})).toMatchObject({view:"sources"});
    for (const view of ["other", "https://foreign.test", ["sources"], 1]) expect(validate({view})).toMatchObject({view:undefined});
  });
});
