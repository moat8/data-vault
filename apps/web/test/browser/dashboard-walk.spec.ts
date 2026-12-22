import { expect, test } from "./fixtures.js";
import { APP_BASE_PATH, DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { copy } from "../../src/copy.js";
import { cookiesFor, pulseAsDevice, readHandoff, redeemAsDevice } from "./harness.js";
import { checkOAuthConsent } from "./oauth-consent.js";

/**
 * **Pass 1's end-to-end claim, in one test**:
 *
 * > A browser signs in, sees a **seeded** Fixture Connection on the Sources screen with its honest
 * > state line, mints a Setup code, **a real CLI redeems it**, and the new Device appears with a
 * > `last_seen_at` that moves.
 *
 * Against a real `apps/api`, real Postgres, Redis and MinIO, with **no stub in the path**.
 *
 * ## ⚠ Two clauses of that sentence are not performed, and both are named where they happen
 *
 * *"A browser signs in"* — see below. *"A real CLI redeems it"* — see `harness.ts`'s
 * `redeemAsDevice`, which records why `apps/cli` cannot reach `apps/api` at all yet and what the
 * stand-in does and does not prove. Neither is glossed: this file would rather be read than pass.
 *
 * ## ⚠ Google sign-in is excluded, and here is exactly what that costs
 *
 * *"A browser signs in"* is the one clause this test does not perform. OIDC cannot be automated
 * against a real provider, and faking one buys a test of our fake — so the session
 * is minted by the **Account+Vault+Device factory** `apps/api/test/support/account-fixture.ts`,
 * which drives a real `/api/auth/google/start` → `/api/auth/google/callback` against a local issuer, and
 * the resulting cookies are handed to this browser.
 *
 * What is **not** skipped: the cookies the browser then carries on every request, the CSRF echo,
 * the guards, the step-up window, and every route under test. What **is** unproven here: the
 * sign-in redirect chain itself, and `__Host-`/`Secure` cookie attributes, which cannot exist over
 * plain HTTP. Both are covered where they can be — `apps/api/test/integration/google-sign-in.test.ts`
 * drives the callback directly, and `integration/production-cookies.test.ts` boots a
 * production-shaped config for the attributes.
 *
 * ## What this test deliberately does not also prove
 *
 * The Fixture's **read** — connect → Entity → Normalize → Export → Manifest → Buffer → bytes on a
 * Device's disk. This walk hands the Fixture the pulse that starts that work
 * and then stops asserting, rather than waiting on a queue for the second time in one repository.
 *
 * ## The Connection is seeded, because no route creates one
 *
 * Connecting is pass 2's, and that includes the Fixture — it has no provider but still needs the
 * route that makes a Connection exist (the map, *Build order*). `main.seed.ts` creates it at the
 * service layer. When pass 2 lands, this test connects through the UI instead and the seed becomes
 * a development convenience; the deletion is one call in `browser-host.ts`.
 */

test("a browser sees the seeded source, mints a code, a Device redeems it, and appears having been seen", async ({
  page,
  context,
}) => {
  const handoff = await readHandoff();
  await context.addCookies(cookiesFor(handoff, handoff.accounts.walk));

  const ENROLLED_DEVICE_NAME = "the walk's laptop";

  // ── The Sources screen, and the honest state line ───────────────────────────────────────────
  //
  // The application is mounted under APP_BASE_PATH because the router returns 404 at the root.
  await page.goto(`${handoff.origin}${APP_BASE_PATH}/`);

  await expect(page.getByRole("heading", { name: copy.sources.title, level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: handoff.seededConnection.sourceName })).toBeVisible();
  // And there is no fourth. `Connected`, not `active`.
  await expect(page.getByText(copy.sources.stateWord("active"), { exact: true })).toBeVisible();
  // `Not read yet.` is the honest one *at this moment*: the
  // factory's Device redeemed a code and never pulsed, so nothing has ever asked for a read. It
  // is a fact about this Vault, not a placeholder — and it is about to stop being true, which is
  // the point of asserting it before a Device pulses rather than after.
  await expect(page.getByText(copy.sources.neverRead, { exact: true })).toBeVisible();
  await expect(page.getByText(copy.sources.noFiles, { exact: true })).toBeVisible();
  // The account's label on the second line; the directory it reads is no account identity.
  await expect(page.getByText(handoff.seededConnection.accountLabel, { exact: true })).toBeVisible();

  // ── Mint a Setup code ──────────────────────────────────────────────────────────────────────
  await page.getByRole("link", { name: copy.shell.nav.devices }).click();
  await expect(page.getByRole("heading", { name: copy.devices.title, level: 1 })).toBeVisible();

  // One Device so far: the factory's, which has never authenticated as a Device and therefore has
  // never been seen. It is this test's control for the assertion at the end.
  const rows = page.getByRole("listitem");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(handoff.walkFactoryDeviceName);
  await expect(rows.first()).toContainText(copy.devices.neverSeen);

  await page.getByRole("link", { name: copy.devices.add }).click();
  // Show-once is stated **before** minting  — the sentence has to be on screen while the
  // person still has a decision to make, not captioned under the code afterwards.
  await expect(page.getByText(copy.deviceNew.showOnce)).toBeVisible();
  await page.getByLabel(copy.deviceNew.nameLabel).fill(ENROLLED_DEVICE_NAME);
  await page.getByRole("button", { name: copy.deviceNew.create }).click();

  // The command panel carries the code. with the code already in it". `step-up.spec.ts` is the test that is about that.
  // The default platform follows the browser; the command is the command line's.
  await page.getByRole("tab", { name: copy.install.tab.cli }).click();
  const command = await page.getByText(/^moat8 enroll /).innerText();
  const code = command.replace(/^moat8 enroll\s+/, "").trim();

  /**
   * **The display form, asserted where the two halves of the repository meet.**
   *
   * `M8-XXXX-XXXX-XXXX` is what the dashboard shows and what a person retypes; the credential
   * underneath is the bare twelve, and turning one into the other is `setup-codes.service.ts`'s
   * `formatSetupCode` / `normaliseSetupCode` pair. This is the only test in the repository that
   * sees a **server-minted** code arrive on a **rendered screen** — and the two once disagreed
   * about exactly this, the client having been written for the prefixed form while the server
   * still minted twelve unbroken characters. A shape assertion here is what makes that
   * disagreement fail out loud rather than reach a person's keyboard.
   *
   * The groups are `[A-Z0-9]` rather than the real alphabet on purpose: which characters are
   * excluded is the server's business (and its own tests'), while *the shape a person sees* is
   * this screen's.
   */
  expect(code).toMatch(/^M8-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  // The desktop app's panel shows the same string the command carries — one code on this screen,
  // not a display form beside a differently-shaped paste target.
  await page.getByRole("tab", { name: copy.install.tab.desktop }).click();
  await expect(page.getByText(code, { exact: true })).toBeVisible();

  // ── A Device redeems it ────────────────────────────────────────────────────────
  //
  // ⚠ Not `apps/cli`, though it could be now — `harness.ts`'s `redeemAsDevice` carries the reason:
  // the CLI speaks exactly these routes since the prototype's adapter went, and what
  // keeps the stand-in is the build step and config directory a subprocess would drag into a
  // browser walk. This redeems and pulses over the browser's own origin instead.
  const device = await redeemAsDevice(handoff.origin, code, ENROLLED_DEVICE_NAME);
  await pulseAsDevice(handoff.origin, device);

  // ── The new Device appears, with a `last_seen_at` that moved ───────────────────────────────
  await page.getByRole("link", { name: copy.deviceNew.done }).click();
  await expect(rows).toHaveCount(2);

  const seen = rows.filter({ hasText: ENROLLED_DEVICE_NAME });
  await expect(seen).toHaveCount(1);
  // **This is the movement**, and it is asserted against a control rather than against a clock:
  // both Devices were created by the same redeem route seconds apart, and only one of them has
  // been *seen* — because only one of them has made an authenticated Device request, and redeem
  // is `@Public()` and stamps nothing. The row's own words are the assertion, so a `last_seen_at`
  // that never left `null` reads as `Not seen yet` and fails here.
  await expect(rows.filter({ hasText: handoff.walkFactoryDeviceName })).toContainText(copy.devices.neverSeen);
  await expect(seen).toContainText(/Last seen /);
  await expect(seen).toContainText(copy.devices.readsAll);

  // The same fact off the wire, so the screen is not the only witness.
  const devices = await (await page.request.get(`${handoff.origin}${DASHBOARD_API_BASE_PATH}/devices`)).json();
  const enrolled = (devices.devices as { name: string; last_seen_at: string | null }[]).filter(
    (device) => device.name !== handoff.walkFactoryDeviceName,
  );
  expect(enrolled).toHaveLength(1);
  expect(enrolled[0]?.last_seen_at).not.toBeNull();

  await checkOAuthConsent(page, context, handoff);

  // A *second* movement is not asserted, and the reason is written down rather than discovered:
  // `device-token.authenticator.ts` throttles `last_seen_at` to one write a minute, deliberately,
  // so proving it again would cost the browser suite sixty idle seconds against a two-minute
  // budget. `integration/device-reads.test.ts` owns the column's behaviour.
});
