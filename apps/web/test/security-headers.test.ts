import { describe, expect, it } from "vitest";
import { APP_BASE_PATH } from "@moat8/contract";
import { productionRouterConfig } from "../src/routing/router-config.js";
import {
  NOTHING_HERE_SECURITY_HEADERS,
  REDIRECT_SECURITY_HEADERS,
  SPA_SECURITY_HEADERS,
  securityHeadersForVite,
} from "../src/routing/security-headers.js";
import { blockOf } from "./support/caddyfile-blocks.js";

/**
 * **One table, two servers** — the same property `routing-table.test.ts` holds for the prefix list,
 * for the same reason [`src/routing/security-headers.ts`].
 *
 * The drift this prevents is specific and it has a direction: the browser suite runs against
 * `vite preview`, production runs behind Caddy, and a policy that reached only the second would be
 * a policy no test in this repository has ever loaded a page under. Both configs are functions of
 * the arrays below, so "strict in production, absent in the harness" is not a discipline problem
 * here; it cannot be expressed.
 */

const ROUTER = productionRouterConfig({
  publicOrigin: "https://vault.example.com",
  apiUpstream: "api:3000",
  assetRoot: "/srv",
});

/** Each block sliced out on its own, so a header landing in the wrong block fails rather than passes. */
const APP_BLOCK = blockOf(ROUTER, "handle @app {");
/** `/cli/install`'s redirect [`CLI_INSTALL_ROUTE`]. */
const CLI_INSTALL_BLOCK = blockOf(ROUTER, "handle @cli_install {");
/** The catch-all, which is last [`routing-table.test.ts` asserts that it is]. */
const CATCH_ALL_BLOCK = ROUTER.slice(ROUTER.lastIndexOf("\thandle {"));

describe("the generated router serves every block it answers from with headers", () => {
  it(`puts every header on ${APP_BASE_PATH}`, () => {
    for (const header of SPA_SECURITY_HEADERS) {
      expect(APP_BLOCK, header.name).toContain(`header ${header.name === "content-security-policy" ? "@ordinary " : ""}${header.name} "${header.value}"`);
    }
  });

  it("puts every header on the catch-all 404", () => {
    for (const header of NOTHING_HERE_SECURITY_HEADERS) {
      expect(CATCH_ALL_BLOCK, header.name).toContain(`header ${header.name} "${header.value}"`);
    }
  });

  it("puts every header on the /cli/install redirect", () => {
    for (const header of REDIRECT_SECURITY_HEADERS) {
      expect(CLI_INSTALL_BLOCK, header.name).toContain(`header ${header.name} "${header.value}"`);
    }
  });

  it("gives the redirect the catch-all's values, not the app's", () => {
    // A `302` has no body, like the `404`; the SPA's policy permits scripts that are not there.
    expect(REDIRECT_SECURITY_HEADERS.map(({ name, value }) => [name, value])).toEqual(
      NOTHING_HERE_SECURITY_HEADERS.map(({ name, value }) => [name, value]),
    );
  });

  it("leaves the API prefix to apps/api", () => {
    // `apps/api` sets its own headers on every response it writes, including the `401`s and `404`s
    // no handler reaches. A copy applied by the router as well would be the one nobody updates —
    // and it would silently overwrite the API's stricter policy with the app's looser one.
    const apiBlock = blockOf(ROUTER, "handle @api {");
    expect(apiBlock).toContain("reverse_proxy");
    expect(apiBlock).not.toContain("header content-security-policy");
  });

  it.each(["mac", "windows"])("leaves /download/%s headers to apps/api", (platform) => {
    // Same argument as the API prefix above, and it has to be: this block reverse-proxies into the
    // same process.
    const downloadBlock = blockOf(ROUTER, `handle @download_${platform} {`);
    expect(downloadBlock).toContain("reverse_proxy");
    expect(downloadBlock).not.toContain("header content-security-policy");
  });

  it("states each header once per block", () => {
    // Caddy's `header` replaces rather than appends, so a duplicate is not an error — it is a
    // policy decided by whichever line happens to be last.
    for (const block of [APP_BLOCK, CLI_INSTALL_BLOCK, CATCH_ALL_BLOCK]) {
      const occurrences = [...block.matchAll(/header (?:@\w+ )?content-security-policy/g)].length;
      expect(occurrences).toBe(block === APP_BLOCK ? 2 : 1);
    }
  });
});

describe("vite preview is served the same policy", () => {
  it("renders the app's table into the shape preview.headers takes", () => {
    expect(securityHeadersForVite()).toEqual(
      Object.fromEntries(SPA_SECURITY_HEADERS.map((header) => [header.name, header.value])),
    );
  });
});

describe("the policy itself", () => {
  const policy = SPA_SECURITY_HEADERS.find((header) => header.name === "content-security-policy")?.value ?? "";

  it("is the policy that was reviewed, spelled out", () => {
    // Pinned in full, like `API_PREFIXES`' one-prefix assertion: loosening it should be a diff
    // somebody reads in two places, not a word appended to a long string in one.
    expect(policy).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
  });

  it("denies by default and permits scripts from nowhere but this origin", () => {
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("script-src 'self'");
    // The concession is `style-src` and it is only `style-src` [security-headers.ts]. `unsafe-eval`
    // has no reason to appear at all: nothing here compiles a string.
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy.slice(policy.indexOf("script-src"), policy.indexOf(";", policy.indexOf("script-src")))).not.toContain(
      "'unsafe-inline'",
    );
  });

  it("cannot be framed, on either header", () => {
    expect(policy).toContain("frame-ancestors 'none'");
    expect(SPA_SECURITY_HEADERS.find((header) => header.name === "x-frame-options")?.value).toBe("DENY");
  });
});
