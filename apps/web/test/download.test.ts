import { describe, expect, it } from "vitest";
import { DESKTOP_DOWNLOAD_URL } from "../src/download.js";

/**
 * **The download button is same-origin now, and the dev-Flavor gap that used to require a pinned
 * copy of `apps/desktop/flavors.cjs` is gone with it**.
 *
 * The old test here read `apps/desktop/flavors.cjs` as text to prove this app's build-time constant
 * named the same repo that Flavor actually publishes to — necessary only because a URL baked into
 * this bundle at build time cannot know which server will serve it. A same-origin path carries no
 * repo name at all: `apps/api`'s own `DESKTOP_RELEASES_REPO`
 * (`apps/api/test/download-controller.test.ts` covers its resolution) answers for whichever
 * origin asks, so there is nothing left here to pin against a sibling app's file.
 */
describe("the desktop download button is this app's own route", () => {
  it("carries no version and no host — a path, not a link a Release could go stale under", () => {
    expect(DESKTOP_DOWNLOAD_URL).not.toMatch(/\d+\.\d+\.\d+/);
    expect(() => new URL(DESKTOP_DOWNLOAD_URL)).toThrow();
  });
});
