import { describe, expect, it } from "vitest";
import { rootRouteId } from "@tanstack/react-router";
import { APP_BASE_PATH } from "@moat8/contract";
import { makeKnownPathPredicate } from "../src/routing/known-path.js";
import { STEP_UP_RETURN_PATH, parseStepUpResume } from "../src/session/step-up-resume.js";

/**
 * **The resume validator**.
 *
 * The step-up is the one flow in this app where a *stored* value decides where the browser goes
 * next, and the reason it exists at all is that `return_to` was refused as attacker-influenceable
 * input in the flow carrying an authorization code. Reintroducing that hole under another name is
 * the failure this file exists to prevent, so the awkward inputs are the point: a protocol-relative
 * URL, an absolute URL, an API path, a route this app does not have.
 *
 * ⚠ **Every path here is basepath-relative.** The SPA is served under `/app` and the router is
 * given that as its `basepath`, so `/devices/new` is what `router.state.location.pathname` yields,
 * what is stored, and what `matchRoutes` is handed — while the address bar reads
 * `/app/devices/new` [`src/router.tsx`].
 */

/** Everything the SPA has, as far as these tests are concerned. */
const KNOWN = new Set(["/", "/sources/abc", "/devices", "/devices/new", "/devices/0190f5a0-0000-7000-8000-00000000000a/scope", "/account", "/sign-in"]);
const knowsPath = (path: string) => KNOWN.has(path);

const value = (path: string, intent = "mint-setup-code") => JSON.stringify({ path, intent });

describe("parseStepUpResume accepts what it should", () => {
  it("takes a known path with a known intent", () => {
    expect(parseStepUpResume(value("/devices/new"), knowsPath)).toEqual({
      path: "/devices/new",
      intent: "mint-setup-code",
    });
  });

  it("takes a path with a parameter in it, because the router knows that shape", () => {
    expect(parseStepUpResume(value("/sources/abc", "disconnect-connection"), knowsPath)).toEqual({
      path: "/sources/abc",
      intent: "disconnect-connection",
    });
    const deviceScopePath = "/devices/0190f5a0-0000-7000-8000-00000000000a/scope";
    expect(parseStepUpResume(value(deviceScopePath, "edit-device-scope"), knowsPath)).toEqual({
      path: deviceScopePath, intent: "edit-device-scope",
    });
    expect(parseStepUpResume(value("//foreign.example/devices/x/scope", "edit-device-scope"), knowsPath)).toBeNull();
  });
});

describe("parseStepUpResume refuses everything else", () => {
  it("refuses nothing at all", () => {
    expect(parseStepUpResume(null, knowsPath)).toBeNull();
  });

  it("refuses a value that is not JSON", () => {
    expect(parseStepUpResume("/devices/new", knowsPath)).toBeNull();
  });

  it("refuses an intent outside the closed set", () => {
    // A value from an older build, or from a newer one,
    // is not something to switch on.
    expect(parseStepUpResume(value("/devices/new", "delete-account"), knowsPath)).toBeNull();
  });

  it("refuses a protocol-relative URL", () => {
    // The single most common way a resume mechanism becomes an open redirect: `navigate()` honours
    // `//host` as an origin.
    expect(parseStepUpResume(value("//evil.example/devices"), () => true)).toBeNull();
  });

  it("refuses an absolute URL", () => {
    expect(parseStepUpResume(value("https://evil.example/devices"), () => true)).toBeNull();
    expect(parseStepUpResume(value("javascript:alert(1)"), () => true)).toBeNull();
  });

  it("refuses a backslash, which some parsers read as a slash", () => {
    expect(parseStepUpResume(value("/\\evil.example"), () => true)).toBeNull();
  });

  it("refuses a relative path", () => {
    expect(parseStepUpResume(value("devices/new"), () => true)).toBeNull();
  });

  it("refuses a query string or a fragment", () => {
    // Not danger — scope. Everything worth carrying across the redirect is the path or the intent,
    // and a query string is where "just one more piece of state" starts.
    expect(parseStepUpResume(value("/devices?connect=ok"), () => true)).toBeNull();
    expect(parseStepUpResume(value("/devices#top"), () => true)).toBeNull();
  });

  it("refuses a value that names the API's space even when the predicate would allow it", () => {
    // `apps/api` lives under `/api` now, so this is the string a stored value would have to carry.
    // The router's `basepath` means such a value could not leave `/app` anyway — but a `path` this
    // shape did not come from this build, and the rule is refused at the value.
    expect(parseStepUpResume(value("/api/auth/logout"), () => true)).toBeNull();
    expect(parseStepUpResume(value("/api/dashboard/connections"), () => true)).toBeNull();
  });

  it("refuses a path the router does not have", () => {
    expect(parseStepUpResume(value("/sources/new"), knowsPath)).toBeNull();
    expect(parseStepUpResume(value("/admin"), knowsPath)).toBeNull();
  });
});

describe("the fixed return path", () => {
  it("is where apps/api's redirect lands, as the router sees it", () => {
    // `auth.controller.ts`'s callback writes `Location: ${PUBLIC_ORIGIN}${APP_BASE_PATH}/`, and the
    // router strips `basepath` when it parses that — so the pathname `step-up.tsx` compares against
    // is `/`. Both sides hold one constant. this is that constant on the relative side of the seam.
    expect(STEP_UP_RETURN_PATH).toBe("/");
    expect(`${APP_BASE_PATH}${STEP_UP_RETURN_PATH}`).toBe("/app/");
  });
});

describe("makeKnownPathPredicate reads the router's own table", () => {
  /**
   * A stand-in for TanStack Router: matching always returns *something*, which is the trap.
   *
   * The real `matchRoutes` does **not** strip `basepath` — it matches the route tree directly — so
   * the pathname it is handed is the relative one. `test/connect-routes.test.ts` runs the same
   * predicate over a real router and holds that end of it.
   */
  const matcher = (matches: Array<{ routeId: string; globalNotFound?: boolean }>) => ({
    matchRoutes: () => matches,
  });

  it("accepts a path whose leaf is a real route", () => {
    expect(makeKnownPathPredicate(matcher([{ routeId: rootRouteId }, { routeId: "/devices" }]))("/devices")).toBe(true);
  });

  it("refuses a path that only matched the root", () => {
    expect(makeKnownPathPredicate(matcher([{ routeId: rootRouteId }]))("/nope")).toBe(false);
  });

  it("refuses a match the router itself flagged as not found", () => {
    expect(
      makeKnownPathPredicate(matcher([{ routeId: rootRouteId, globalNotFound: true }]))("/nope"),
    ).toBe(false);
  });

  it("refuses a pathname the router cannot even parse", () => {
    const throwing = {
      matchRoutes: () => {
        throw new Error("unparseable");
      },
    };
    expect(makeKnownPathPredicate(throwing)("/%%%")).toBe(false);
  });
});
