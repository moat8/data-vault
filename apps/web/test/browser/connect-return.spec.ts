import { expect, test } from "./fixtures.js";
import { APP_BASE_PATH, OAUTH_CALLBACK_PATH } from "@moat8/contract";
import { copy } from "../../src/copy.js";
import { cookiesFor, readHandoff } from "./harness.js";

/**
 * **The connect return — the fifth and last browser test**.
 *
 * ## It proves the **refusing** return, and that is not a compromise
 *
 * §10 reserves this slot for *"the connect return (ok/failed)"*. Only the second half is provable
 * from a browser, and the reason is structural rather than awkward: the code exchange happens on the
 * **server**, against `google-drive.ts`'s constants, so no `page.route` inside the page can make a
 * success happen. What a browser can fake is the provider's *answer* — and a refusal is exactly an
 * answer with no token in it, which is why `error=access_denied` travels the whole real path.
 *
 * The successful connect is proven where it can be: `apps/api/test/integration/connect-path.test.ts`
 * drives it end to end against `fake-source-provider.ts`. **Rejected on record**: registering a
 * development-only OAuth Source so that green were reachable from Chromium — a second registration
 * path in the module that mints credentials, existing solely so a test can pass.
 *
 * ## What is real here, and it is nearly all of it
 *
 * Everything except the authorization request itself: the catalog route with a configured Source
 * client, the form-and-consent screen, `POST /api/dashboard/connections` minting a `state` record, a
 * PKCE verifier and a per-flow sealed cookie, the **browser's own navigation** to `authorize_url`,
 * the real `@Public()` `GET /api/oauth/callback` reading that cookie and burning that record, and its
 * `302` built from `PUBLIC_ORIGIN` back into the SPA. The one interception answers the address the
 * server minted with the redirect Google would have sent had the person pressed *Cancel*.
 *
 * That is also why this needs a browser at all: **the leg between the two screens is a full-page
 * navigation through a third party**, and a component test with a memory history proves the pieces
 * on either side of it and never the seam.
 *
 * ## Its own Account
 *
 * The walk asserts a Vault holding exactly the seeded Fixture Connection. This test used to leave a
 * second card behind it — a Drive Connection stranded in `connecting` — and that is what its own
 * sign-in was bought for [`browser-host.ts`]. F7 removed the stranding: a refused first connect now
 * takes its Connection with it, so nothing survives this walk to be seen by another. The separate
 * Account stays, because two tests sharing one Vault would still depend on the order they run in.
 */

/** Drive's own, from `google-drive.ts`. Spelled here because a browser test knows only what it sees. */
const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth**";

test("a refused connect comes back to the list, says so once, leaves no card, and clears the address", async ({
  page,
  context,
}) => {
  const handoff = await readHandoff();
  await context.addCookies(cookiesFor(handoff, handoff.accounts.connect));

  /**
   * The provider's answer, and nothing else, is faked.
   *
   * `state` is read **off the request the server minted**, so the value that comes back is the one
   * the per-flow cookie was sealed with and the one the `oauth_states` row hashes — anything else
   * would be refused as `wrong_browser` or `link_expired` and would prove a different thing. The
   * response is the `302` Google sends when somebody presses *Cancel*: no code, no token, an error.
   */
  await page.route(GOOGLE_AUTHORIZE, async (route) => {
    const state = new URL(route.request().url()).searchParams.get("state");
    expect(state, "the server did not put a state on the authorization request").toBeTruthy();
    await route.fulfill({
      status: 302,
      headers: { location: `${handoff.origin}${OAUTH_CALLBACK_PATH}?state=${state ?? ""}&error=access_denied` },
      body: "",
    });
  });

  // ── The catalog, with a Source client configured ─────────────────────────────────────────────
  await page.goto(`${handoff.origin}${APP_BASE_PATH}/sources/new`);
  await expect(page.getByRole("heading", { name: copy.sourceNew.title, level: 1 })).toBeVisible();

  // Every word on this card came from the plugin's `display` slot through `GET /api/dashboard/catalog`;
  // `apps/web` holds no Source list.
  await expect(page.getByText("Google Drive").first()).toBeVisible();
  // ⚠ Located by **destination**, not by accessible name. This boot also registers the Fixture, so
  // there are two cards and both controls say the same word — the address is what tells them apart,
  // and asserting it is also asserting that the catalog links to *this Source's* own screen.
  await page.locator(`a[href="${APP_BASE_PATH}/sources/new/google_drive"]`).click();

  // ── The form and the consent, on one screen ──────────────────────────────────────────────────
  await page.waitForURL(`${handoff.origin}${APP_BASE_PATH}/sources/new/google_drive`);
  await expect(page.getByText(copy.sourceConnect.whatHappens)).toBeVisible();
  // Drive's read-only claim, served as `read_only` and derived from its declared scope — never typed.
  await expect(page.getByText(copy.sourceNew.readsOnly)).toBeVisible();

  // ── Away, and back ───────────────────────────────────────────────────────────────────────────
  //
  // The browser travels, because `POST /api/dashboard/connections` answers a URL and does not redirect:
  // a `302` followed by `fetch` would hand the SPA Google's consent HTML as a response body.
  await page.getByRole("button", { name: copy.sourceConnect.submit }).click();

  // ⚠ **The list, not a detail screen** — and the difference is F7's, not the address bar's. A
  // refused first connect *removes* the Connection the flow created [`oauth-flow.service.ts`:
  // `connectionId` is `undefined` when there is nothing left to land on], so there is no card and
  // no `/sources/:id` that resolves. Landing on one would answer `404`, which is exactly what this
  // walk asserted for the nine hours between being written and F7 arriving the same evening.
  await page.waitForURL(new RegExp(`${APP_BASE_PATH}/\\?connect=failed&reason=denied$`));

  // ── What it says, and what it stops saying ───────────────────────────────────────────────────
  //
  // `null` rather than an account: the sentence names no source, because the Connection that would
  // have named one is gone.
  await expect(page.getByText(copy.connectReturn.failure("denied", null, null))).toBeVisible();

  // Read once, then taken out of the address with `replace: true`: *nothing was added* is a
  // statement about a moment, and an address that keeps repeating it turns a reload into a lie.
  await page.waitForURL(new RegExp(`${APP_BASE_PATH}/$`));
  await expect(page.getByText(copy.connectReturn.failure("denied", null, null))).toBeVisible();

  // Nothing was connected **and nothing was left half-connected**. This Account seeds no Connection,
  // so the refusal returns the screen to its empty state rather than to a card: a stranded
  // *Connecting…* row beside it is the defect F7 exists to have removed, and its absence is the
  // whole assertion. (The wire no longer carries `connecting` at all.)
  await expect(page.getByText(copy.sources.empty.title)).toBeVisible();

  // And a reload does not say it again, because the sentence lived in the address and no longer does.
  await page.reload();
  await expect(page.getByText(copy.connectReturn.failure("denied", null, null))).toHaveCount(0);
});
