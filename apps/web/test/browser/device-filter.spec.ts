import { expect, test } from "./fixtures.js";
import { APP_BASE_PATH, AUTH_BASE_PATH, DASHBOARD_API_BASE_PATH, DEVICE_API_BASE_PATH, STEP_UP_EMAIL_REQUEST_PATH, STEP_UP_WINDOW_PATH } from "@moat8/contract";
import { copy } from "../../src/copy.js";
import { cookiesFor, readHandoff, redeemAsDevice } from "./harness.js";

/**
 * **A file filter, from the form to what a Device may list**.
 *
 * Runs on the walk account after `dashboard-walk.spec.ts` (one worker, files in name order), because
 * that account is the one holding the seeded Fixture. Its Devices are found by name, not counted.
 *
 * ⚠ The harness starts `main.api.js` and no refresh worker, so the Manifest this Device lists may
 * still be empty — the assertion is that nothing *outside* the filter is in it, which holds either
 * way. Whether a filtered file really disappears from a filled Manifest is
 * `apps/api/test/integration/device-file-filter.test.ts`'s claim.
 */

const DEVICE_NAME = "the filtered laptop";
const NEEDLE = "welcome";

test("a code minted with a filter hands its Device only the files that pass, and /devices says so", async ({
  page,
  context,
}) => {
  const handoff = await readHandoff();
  await context.addCookies(cookiesFor(handoff, handoff.accounts.walk));
  const source = handoff.seededConnection;

  // ── Mint, with the account on the label and a filter under the chosen source ────────────────
  await page.goto(`${handoff.origin}${APP_BASE_PATH}/devices/new`);
  await page.getByRole("radio", { name: copy.deviceNew.scopeChosen }).check();
  await page
    .getByRole("checkbox", { name: copy.devices.sourceName(source.sourceName, source.accountLabel), exact: true })
    .check();
  await page.getByLabel(copy.deviceNew.filterInclude).fill(NEEDLE);
  await page.getByLabel(copy.deviceNew.nameLabel).fill(DEVICE_NAME);
  await page.getByRole("button", { name: copy.deviceNew.create }).click();

  // The default platform follows the browser; the command is the command line's.
  await page.getByRole("tab", { name: copy.install.tab.cli }).click();
  const command = await page.getByText(/^moat8 enroll /).innerText();
  const code = command.replace(/^moat8 enroll\s+/, "").trim();

  // ── Redeem, and list what the Device may see ────────────────────────────────────────────────
  const device = await redeemAsDevice(handoff.origin, code, DEVICE_NAME);
  // ── /devices spells out what the key reads ──────────────────────────────────────────────────
  await page.getByRole("link", { name: copy.deviceNew.done }).click();
  const row = page.getByRole("listitem").filter({ hasText: DEVICE_NAME });
  await expect(row).toContainText(
    copy.devices.sourceFiltered(copy.devices.sourceName(source.sourceName, source.accountLabel), [
      copy.devices.filterOnly([NEEDLE]),
    ]),
  );

  // Enrollment without stable kind is unknown; the first later report can be refreshed in place.
  await row.getByRole("button", { name: copy.devices.detailsFor(DEVICE_NAME) }).click();
  await expect(row).toContainText("Update and run the client on this computer");
  const reported = await fetch(`${handoff.origin}${DEVICE_API_BASE_PATH}/pulse`, {
    method: "POST",
    headers: { authorization: `Bearer ${device.accessToken}`, "content-type": "application/json",
      "x-moat8-client-version": "9.9.10", "x-moat8-client-kind": "cli" },
    body: JSON.stringify({ manifest_version: null }),
  });
  expect(reported.status).toBe(200);
  await row.getByRole("button", { name: "Refresh client information" }).click();
  await expect(row).toContainText("Update and run the Moat8 CLI on this computer");
  await expect(row).toContainText("9.9.10");
  await expect(row).toContainText("about a minute");
  await expect(row).toContainText("Refresh only reloads");

  const manifest = await fetch(`${handoff.origin}${DEVICE_API_BASE_PATH}/manifest`, {
    headers: { authorization: `Bearer ${device.accessToken}`, "x-moat8-client-version": "9.9.9" },
  });
  expect(manifest.status).toBe(200);
  const items = ((await manifest.json()) as { items: { path: string }[] }).items;
  for (const item of items) expect(item.path.split("/").pop()?.toLowerCase()).toContain(NEEDLE);

  // The same fact off the wire.
  const devices = await (await page.request.get(`${handoff.origin}${DASHBOARD_API_BASE_PATH}/devices`)).json();
  const enrolled = (devices.devices as { name: string; file_filters: unknown; client_kind: string | null; scope_edit_supported: boolean }[]).find(
    (each) => each.name === DEVICE_NAME,
  );
  expect(enrolled).toMatchObject({ client_kind: "cli", scope_edit_supported: false });
  expect(Object.values(enrolled?.file_filters ?? {})).toEqual([{ include: [NEEDLE] }]);

  // Positive editor states use HTTP route fixtures: no published build support is claimed.
  // The real server's successful Save-to-disk proof is device-sync.test.ts; its stale gate is device-scope.test.ts.
  const missing = "0190f5a0-0000-7000-8000-00000000000c";
  const gmailA = "0190f5a0-0000-7000-8000-00000000000a";
  const gmailB = "0190f5a0-0000-7000-8000-00000000000b";
  const actualDevice = devices.devices.find((d: {name: string}) => d.name === DEVICE_NAME);
  const current = {...actualDevice, sources: [gmailA.toUpperCase(), missing], file_filters: {[gmailA]: {include: ["invoice"]}, [missing]: {exclude: ["secret"]}}, scope_edit_supported: true};
  const connectionsResponse = await page.request.get(`${handoff.origin}${DASHBOARD_API_BASE_PATH}/connections`);
  const connectionScreen = await connectionsResponse.json();
  const template = connectionScreen.connections[0];
  await page.route(`**${DASHBOARD_API_BASE_PATH}/connections`, route => route.fulfill({json: {...connectionScreen, connections: [
    {...template, id: gmailA, source_name: "Gmail", account_label: "one@example.com"},
    {...template, id: gmailB, source_name: "Gmail", account_label: "two@example.com"},
  ]}}));
  await page.route(`**${DASHBOARD_API_BASE_PATH}/devices`, route => route.fulfill({json: {...devices, devices: [current]}}));
  let saves = 0;
  let finishSave: (() => void) | undefined;
  const pendingSave = new Promise<void>(resolve => {finishSave = resolve;});
  let mode: "compatibility" | "failure" | "step-up" | "success" = "compatibility";
  let received: {sources: string[] | "all"; file_filters?: Record<string, unknown>} | undefined;
  await page.route(`**${DASHBOARD_API_BASE_PATH}/devices/${current.id}/scope`, async route => {
    saves++;
    received = route.request().postDataJSON();
    if (mode === "compatibility") {
      current.scope_edit_supported = false;
      return route.fulfill({status: 409, json: {error: "device_scope_unsupported", message: "The report changed while editing"}});
    }
    if (mode === "failure") return route.fulfill({status: 500, json: {error: "internal_error", message: "unavailable"}});
    if (mode === "step-up") return route.fulfill({status: 403, json: {error: "step_up_required", message: "Confirm", details: {step_up_path: `${AUTH_BASE_PATH}/google/step-up`, window_path: STEP_UP_WINDOW_PATH, email_path: STEP_UP_EMAIL_REQUEST_PATH, google_linked: false, sign_in_method: "email"}}});
    await pendingSave;
    current.scope_edit_supported = true;
    current.sources = received!.sources;
    current.file_filters = received!.file_filters ?? null;
    return route.fulfill({json: {sources: current.sources, file_filters: current.file_filters}});
  });
  await page.goto(`${handoff.origin}${APP_BASE_PATH}/devices/${current.id}/scope`);
  const one = page.getByRole("listitem").filter({has: page.getByRole("checkbox", {name: "Gmail · one@example.com", exact: true})});
  const gone = page.getByRole("listitem").filter({has: page.getByRole("checkbox", {name: copy.devices.sourceGone, exact: true})});
  await expect(one.getByLabel(copy.deviceNew.filterInclude)).toHaveValue("invoice");
  await expect(gone.getByLabel(copy.deviceNew.filterExclude)).toHaveValue("secret");
  await expect(page.getByRole("checkbox", {name: "Gmail · two@example.com", exact: true})).not.toBeChecked();
  const save = page.getByRole("button", {name: "Save", exact: true});
  await expect(save).toBeDisabled();
  await one.getByLabel(copy.deviceNew.filterInclude).fill("x".repeat(65));
  await expect(save).toBeDisabled();
  await one.getByLabel(copy.deviceNew.filterInclude).fill("receipt");
  await page.getByRole("checkbox", {name: "Gmail · two@example.com", exact: true}).check();
  await save.click();
  await expect(page.getByRole("alert")).toContainText("Update and run");
  await expect(one.getByLabel(copy.deviceNew.filterInclude)).toHaveValue("receipt");
  expect(received?.sources).toContain(missing);
  expect(received?.file_filters?.[missing]).toEqual({exclude: ["secret"]});
  mode = "failure";
  await save.click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(one.getByLabel(copy.deviceNew.filterInclude)).toHaveValue("receipt");

  // Expiry after opening keeps the form mounted; email confirmation never replays the Save.
  let until = new Date(Date.now() - 60_000).toISOString();
  await page.route(`**${AUTH_BASE_PATH}/session`, async route => {
    const response = await route.fetch();
    const session = await response.json();
    return route.fulfill({json: {...session, reauthenticated_until: until, google_linked: false, sign_in_method: "email"}});
  });
  await page.route(`**${STEP_UP_EMAIL_REQUEST_PATH}`, route => route.fulfill({json: {sent: true, to: "o…@example.com"}}));
  mode = "step-up";
  await save.click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  const afterRefusal = saves;
  await page.getByRole("alertdialog").getByRole("button", {name: copy.stepUp.email, exact: true}).click();
  await expect(page.getByRole("alertdialog")).toContainText("o…@example.com");
  until = new Date(Date.now() + 300_000).toISOString();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("alertdialog")).toContainText(copy.stepUp.confirmedTitle);
  await page.getByRole("alertdialog").getByRole("button", {name: copy.stepUp.close, exact: true}).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(saves).toBe(afterRefusal);
  await expect(one.getByLabel(copy.deviceNew.filterInclude)).toHaveValue("receipt");
  mode = "success";
  await save.click();
  await expect(page.getByRole("button", {name: copy.deviceScope.saving, exact: true})).toBeDisabled();
  await expect(page.getByRole("button", {name: "Cancel", exact: true})).toBeDisabled();
  await expect(page.getByRole("checkbox", {name: "Gmail · one@example.com", exact: true})).toBeDisabled();
  expect(saves).toBe(afterRefusal + 1);
  finishSave!();
  await expect(page.getByRole("status")).toContainText(copy.deviceScope.saved);
  expect(current.file_filters[missing]).toEqual({exclude: ["secret"]});
  await page.getByRole("link", {name: copy.deviceScope.done}).click();
  await page.getByRole("button", {name: copy.devices.detailsFor(DEVICE_NAME)}).click();
  await page.getByRole("link", {name: copy.deviceScope.edit}).click();
  await one.getByLabel(copy.deviceNew.filterInclude).fill("cancel this");
  const beforeCancel = saves;
  await page.getByRole("button", {name: "Cancel", exact: true}).click();
  await expect(page).toHaveURL(`${handoff.origin}${APP_BASE_PATH}/devices`);
  expect(saves).toBe(beforeCancel);
  until = new Date(Date.now() - 60_000).toISOString();
  await page.goto(`${handoff.origin}${APP_BASE_PATH}/devices/${current.id}/scope`);
  await expect(page.getByRole("heading", {name: copy.stepUp.firstTitle})).toBeVisible();
  await expect(page.getByRole("button", {name: "Save", exact: true})).toHaveCount(0);
  expect(saves).toBe(beforeCancel);

});
