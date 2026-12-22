import { expect, test } from "./fixtures.js";
import { APP_BASE_PATH } from "@moat8/contract";
import { securityHeadersForPath } from "../../src/routing/security-headers.js";
import { copy } from "../../src/copy.js";
import { STEP_UP_RESUME_KEY } from "../../src/session/step-up-resume.js";
import { cookiesFor, readHandoff } from "./harness.js";

/**
 * **The step-up round trip**.
 *
 * This is the one flow in the app that a component test cannot reach, and the reason is the whole
 * design. across a **full-page navigation** through a
 * third party. Memory is gone by definition. A test with a memory history proves the pieces; only a
 * browser proves the seam.
 *
 * The four moves, in order, and each is asserted:
 *
 * 1. an expired session sees confirmation before the setup-code form;
 * 2. a blocked Google window offers an explicit full-page fallback;
 * 3. that fallback leaves for step-up, having written the resume key;
 * 4. it comes back at `/app/`, resumes to where the person was, and says that **nothing has
 *    happened**.
 *
 * ## The issuer is our fake, and step 3 is the only leg that touches it
 *
 * `apps/api/test/support/fake-google.ts` says what that leaves unproven: Google's real claim set,
 * its errors, its key rotation. What it does **not** weaken is anything this test is about — the
 * confirmation, the fallback, the resume key's lifetime, the validated navigation back, and the fact that
 * the write is not replayed. Those are ours on both sides of the redirect.
 *
 * The session behind this test is deliberately **stale**: the harness ages `authenticated_at` by two
 * hours, exactly as `integration/step-up.test.ts` does. Every other account in the suite was
 * created seconds ago and would simply be allowed through.
 */

test("an expired session confirms first, resumes after Google, and replays nothing", async ({ page, context }) => {
  const handoff = await readHandoff();
  await context.addCookies(cookiesFor(handoff, handoff.accounts.stepUp));
  // Exercise the full-page fallback: the ordinary Google window keeps this page mounted and
  // therefore does not cross the sessionStorage resume seam this walk proves.
  await page.addInitScript(() => { window.open = () => null; });

  await page.goto(`${handoff.origin}${APP_BASE_PATH}/start?step=computer`);
  await expect(page.getByRole("heading", { name: copy.start.title, level: 1 })).toBeVisible();

  // ── 1 & 2. Confirm first, then offer the blocked-window fallback ──────────────────────────────
  await expect(page.getByRole("heading", { name: copy.stepUp.firstTitle, level: 2 })).toBeVisible();
  await expect(page.getByText(copy.stepUp.firstLine)).toBeVisible();
  await expect(page.getByRole("button", { name: copy.deviceNew.create })).toHaveCount(0);
  await page.getByRole("button", { name: copy.stepUp.google, exact: true }).click();
  await expect(page.getByRole("status")).toContainText(copy.stepUp.googleBlocked);
  // No setup-code write has been offered or performed before confirmation.
  await expect(page.getByText(copy.deviceNew.codeTitle)).toHaveCount(0);

  // ── 3. Leave ─────────────────────────────────────────────────────────────────────────────────
  const resumedDocument = page.waitForResponse(response => response.request().resourceType() === "document" && response.url().endsWith("/app/start"));
  await Promise.all([
    page.waitForURL(`${handoff.origin}${APP_BASE_PATH}/`),
    page.getByRole("button", { name: copy.stepUp.inThisTab }).click(),
  ]);

  // ── 4. Back, resumed, and honest about what happened ─────────────────────────────────────────
  //
  // The server's `Location` is the fixed `/app/`; the SPA reads the one-shot key, validates the
  // pathname against its own route table and navigates. So the address bar ending at
  // `/app/start?step=computer` *is* the resumed setup intent, and it is why `STEP_UP_RETURN_PATH` is a constant on both
  // sides — held there in the router's basepath-relative spelling, `/`, which is this address with
  // the prefix taken off [`src/session/step-up-resume.ts`].
  await page.waitForURL(`${handoff.origin}${APP_BASE_PATH}/start?step=computer`);
  expect((await resumedDocument).headers()["content-security-policy"]).toBe(securityHeadersForPath("/app/start")["content-security-policy"]);
  await expect(page.getByRole("heading",{name:copy.start.computer.title})).toBeVisible();
  await expect(page.getByText(copy.stepUp.resumed)).toBeVisible();

  // One-shot means one-shot: the key is deleted by the read that consumed it, so a later navigation
  // cannot resume the same intent twice.
  const afterResume = await page.evaluate((key) => ({
    local: Object.keys(localStorage),
    resume: sessionStorage.getItem(key),
    session: Object.keys(sessionStorage),
  }), STEP_UP_RESUME_KEY);
  expect(afterResume.local).toEqual([]);
  expect(afterResume.resume).toBeNull();
  expect(afterResume.session).toEqual([]);

  // **Nothing was replayed.** The screen is back at its default with no code on it, and the mint is
  // still the person's click.
  await expect(page.getByRole("button", { name: copy.deviceNew.create })).toBeVisible();

  // And the round trip actually re-authenticated: the same click now succeeds.
  await page.getByRole("button", { name: copy.deviceNew.create }).click();
  await expect(page.getByText(copy.start.computer.codeTitle)).toBeVisible();
  // The default platform follows the browser; the command is the command line's.
  await page.getByRole("tab", { name: copy.install.tab.cli }).click();
  await expect(page.getByText(/^moat8 enroll /)).toBeVisible();
  await page.reload();
  await expect(page.getByText(copy.deviceNew.codeTitle)).toHaveCount(0);
  await expect(page.getByText(copy.start.computer.waitingElsewhere)).toBeVisible();

});
