import { defineConfig, devices } from "@playwright/test";

/**
 * **The browser suite — a third project, and the smallest one**.
 *
 * ## ⚠ The ceiling is five, and the ceiling is the point
 *
 * *"Playwright, at most five tests. the claim, the connect return (ok/failed), the
 * step-up round trip, the storage invariant. A sixth must displace one."*
 *
 * **Four of the five are written, and the fifth slot is not a slot to spend.** The connect return
 * arrived with pass 2, once the route that makes a Connection exist did; it proves the **refusing**
 * return, because the token exchange happens on the server and no `page.route` in a page can fake a
 * success. The remaining slot stays open rather than being filled with something convenient.
 *
 * The ceiling is not a comment anybody has to remember: `test/web-invariants.test.ts` counts the
 * `test(` calls under `test/browser/` on every `pnpm test` and fails above five. Raising the
 * number there is the act of raising it, and it should be an argument rather than an edit.
 *
 * A browser suite that grows without a rule becomes the reason nobody runs the suite.
 *
 * ## Why it is not a vitest project
 *
 * The two vitest projects stay two [`vitest.config.ts`]. `apps/web`'s unit and component tests join
 * `unit`. and a driver that
 * needs a real Chromium, a real server and a real database is not that. It runs **after** the
 * `integration` project on the same service containers, which in CI is a separate
 * step and here is a separate command.
 *
 * The files are `*.spec.ts` rather than `*.test.ts` so that vitest's `apps/*​/test/**​/*.test.ts`
 * glob cannot pick them up. That is the whole of the separation between the two runners.
 *
 * ## No retries, anywhere
 *
 * A browser test that passes on the second attempt is a browser test that fails. Retries would also
 * consume the fake issuer's queued identity for the step-up leg, so the second attempt would fail
 * for a different reason and teach nobody anything.
 */
export default defineConfig({
  testDir: "./test/browser",
  testMatch: /.*\.spec\.ts/,
  globalSetup: "./test/browser/global-setup.ts",

  // One worker. The four tests share one host process, one database schema and one fake issuer;
  // they use separate Accounts so they do not interfere, but the suite is small enough that
  // parallelism would buy tens of seconds and cost the ability to read the output.
  workers: 1,
  fullyParallel: false,

  retries: 0,
  // Somebody left `test.only` in. In CI that is a suite that silently stopped covering things.
  forbidOnly: Boolean(process.env.CI),

  // Generous, because the walk waits on a real CLI redeem and a real first sync against MinIO.
  timeout: 60_000,
  expect: { timeout: 15_000 },

  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],

  use: {
    // No `baseURL`: the origin is whatever port the harness reserved, and every test reads it from
    // the handoff. A constant here would be the one thing in this suite that assumes a free port.
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },

  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],

  outputDir: "./test-results",
});
