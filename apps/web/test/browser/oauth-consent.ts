import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BrowserContext, Page } from "@playwright/test";
import { OAUTH_BASE_PATH, OAUTH_CONSENT_PATH } from "@moat8/contract";
import { copy } from "../../src/copy.js";
import { securityHeadersForPath } from "../../src/routing/security-headers.js";
import { expect } from "./fixtures.js";
import { HANDOFF_PATH, cookiesFor, type Handoff } from "./harness.js";
import { STEP_UP_RESUME_KEY } from "../../src/session/step-up-resume.js";

/** Extends the existing walk within its browser-test budget against the real backend. */
export async function checkOAuthConsent(page: Page, context: BrowserContext, handoff: Handoff) {
  const { clientId, name, redirectUri } = handoff.platformApplication;
  const state = "browser-client-session-state";
  const verifier = randomBytes(32).toString("base64url");
  const params = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: "code",
    scope: "connections:read devices:create", state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  });
  // Observe the browser's real callback navigation; the external application is outside this fixture.
  const callbackRequest = () => page.waitForRequest(request => request.isNavigationRequest() && request.url().startsWith(`${redirectUri}?`));
  const decisions: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/decision")) decisions.push(request.postData() ?? "");
  });

  async function start() {
    const document = await page.goto(`${handoff.origin}${OAUTH_BASE_PATH}/authorize?${params}`);
    await page.waitForURL(`${handoff.origin}${OAUTH_CONSENT_PATH}/*`);
    expect(document?.headers()["content-security-policy"]).toBe(securityHeadersForPath(OAUTH_CONSENT_PATH)["content-security-policy"]);
    await expect(page.getByRole("heading", {name, exact: true})).toBeVisible();
    return page.url();
  }

  const approvedRequest = await start();
  await expect(page.getByText(copy.oauthConsent.readSources, {exact: true})).toBeVisible();
  await expect(page.getByText(copy.oauthConsent.createDevices, {exact: true})).toBeVisible();
  await expect(page.getByText(copy.oauthConsent.wholeVault, {exact: true})).toBeVisible();
  expect(decisions).toEqual([]);
  const approvalCallback = callbackRequest();
  await page.getByRole("button", {name: copy.oauthConsent.approve, exact: true}).focus();
  await page.keyboard.press("Enter");
  const approved = new URL((await approvalCallback).url());
  expect(approved.searchParams.get("code")).toBeTruthy();
  expect(approved.searchParams.get("state")).toBe(state);
  expect(decisions).toEqual([JSON.stringify({approve: true})]);

  // Confidential exchange stays in the test's Node backend, never in browser JavaScript/storage.
  const tokenResponse = await fetch(`${handoff.origin}/api/oauth/token`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${clientId}:${handoff.platformApplication.clientSecret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({grant_type: "authorization_code", code: approved.searchParams.get("code")!, redirect_uri: redirectUri, code_verifier: verifier})});
  expect(tokenResponse.status).toBe(200);
  const {access_token} = await tokenResponse.json() as {access_token: string};
  const minted = await fetch(`${handoff.origin}/api/platform/setup-codes`, {method: "POST", headers: {authorization: `Bearer ${access_token}`, "content-type": "application/json"}, body: JSON.stringify({device_name: "Application walk computer"})});
  expect(minted.status).toBe(201);
  const {code} = await minted.json() as {code: string};
  const devicePage = await context.newPage();
  const violations: string[] = [];
  devicePage.on("console", message => { if (message.type() === "error" && /content security policy/i.test(message.text())) violations.push(message.text()); });
  await devicePage.goto(`${handoff.origin}/app/devices`);
  const applicationRow = devicePage.getByRole("listitem").filter({hasText: "Application walk computer"});
  await expect(devicePage.getByText(handoff.walkFactoryDeviceName, {exact: true})).toBeVisible();
  await expect(applicationRow).toHaveCount(0);
  const redeemed = await fetch(`${handoff.origin}/api/device/redeem`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({code, device_name: "Reported application computer"})});
  expect(redeemed.status).toBe(200);
  const device = await redeemed.json() as {access_token: string};
  await devicePage.reload();
  await expect(devicePage.getByText(handoff.walkFactoryDeviceName, {exact: true})).toBeVisible();
  await expect(applicationRow).toHaveCount(0);
  expect((await fetch(`${handoff.origin}/api/device/manifest`, {headers: {authorization: `Bearer ${device.access_token}`}})).status).toBe(200);
  expect((await fetch(`${handoff.origin}/api/platform/connections`, {headers: {authorization: `Bearer ${access_token}`}})).status).toBe(200);
  expect(violations).toEqual([]);
  await checkDevicesApplications(devicePage, handoff, access_token, device.access_token);
  await devicePage.close();

  // Spending an interaction cannot leave a cached Approve button available on a revisit.
  await page.goto(approvedRequest);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toHaveCount(0);

  await start();
  expect(decisions).toHaveLength(1);
  const denialCallback = callbackRequest();
  await page.getByRole("button", {name: copy.oauthConsent.deny, exact: true}).click();
  const denied = new URL((await denialCallback).url());
  expect(denied.searchParams.get("error")).toBe("access_denied");
  expect(denied.searchParams.get("state")).toBe(state);
  expect(denied.searchParams.has("code")).toBe(false);
  expect(decisions).toEqual([JSON.stringify({approve: true}), JSON.stringify({approve: false})]);

  await start();
  await context.clearCookies({name: /moat8_oauth_/});
  await page.reload();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toHaveCount(0);
  expect(decisions).toHaveLength(2);

  await context.clearCookies();
  await context.addCookies(cookiesFor(handoff, handoff.accounts.consent));
  await start();
  const pendingConsent = page.url();
  await expect(page.getByRole("heading", {name: copy.stepUp.firstTitle})).toBeVisible();
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toHaveCount(0);
  await page.evaluate(() => { window.open = () => null; });
  await page.getByRole("button", {name: copy.stepUp.google, exact: true}).click();
  await page.getByRole("button", {name: copy.stepUp.inThisTab, exact: true}).click();
  await page.waitForURL(pendingConsent);
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toBeVisible();
  expect(decisions).toHaveLength(2);

  await context.clearCookies();
  await page.reload();
  await page.waitForURL(`${handoff.origin}/app/sign-in**`);
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toHaveCount(0);
  expect(decisions).toHaveLength(2);

  // A fresh external authorization can begin signed out; Google returns via the fixed app root.
  await page.goto(`${handoff.origin}${OAUTH_BASE_PATH}/authorize?${params}`);
  await page.waitForURL(`${handoff.origin}/app/sign-in**`);
  await page.getByRole("link", {name: copy.signIn.google, exact: true}).click();
  await page.waitForURL(`${handoff.origin}${OAUTH_CONSENT_PATH}/*`);
  await expect(page.getByRole("heading", {name, exact: true})).toBeVisible();
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toBeVisible();
  expect(decisions).toHaveLength(2);

  // Another Session of this owner is still stale. The email door confirms it in another tab.
  await context.addCookies(cookiesFor(handoff, handoff.accounts.consentOther));
  await start();
  await page.getByRole("button", {name: copy.stepUp.orEmail, exact: true}).click();
  let stepUpLink = "";
  await expect.poll(async () => {
    try { stepUpLink = JSON.parse(await readFile(join(dirname(HANDOFF_PATH), "step-up.json"), "utf8")) as string; return true; }
    catch { return false; }
  }).toBe(true);
  const emailTab = await context.newPage();
  await emailTab.goto(stepUpLink);
  await expect(emailTab.getByRole("status")).toHaveText(copy.stepUp.linkDone);
  await page.bringToFront();
  // Headless Chromium keeps tabs visible; deliver the focus event a foreground tab receives.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toBeVisible();
  expect(decisions).toHaveLength(2);
  await emailTab.close();

  // Switching the Dashboard owner cannot rebind a pending consent, even with provider cookies.
  await context.addCookies(cookiesFor(handoff, handoff.accounts.walk));
  await page.reload();
  await expect(page.getByRole("alert")).toHaveText(copy.oauthConsent.unavailable);
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toHaveCount(0);

  // A logged-out email sign-in returns in the requesting tab after the actual mailed link is spent.
  await context.clearCookies();
  await page.goto(`${handoff.origin}${OAUTH_BASE_PATH}/authorize?${params}`);
  await page.waitForURL(`${handoff.origin}/app/sign-in**`);
  await page.getByRole("textbox", {name: copy.signInEmail.emailLabel}).fill(handoff.accounts.walk.email);
  await page.getByRole("button", {name: copy.signInEmail.submit, exact: true}).click();
  let signInLink = "";
  await expect.poll(async () => {
    try { signInLink = JSON.parse(await readFile(join(dirname(HANDOFF_PATH), "sign-in.json"), "utf8")) as string; return true; }
    catch { return false; }
  }).toBe(true);
  const signInTab = await context.newPage();
  await signInTab.goto(signInLink);
  await signInTab.getByRole("button", {name: copy.signInEmail.confirm, exact: true}).click();
  await page.waitForURL(`${handoff.origin}${OAUTH_CONSENT_PATH}/*`);
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toBeVisible();
  expect(decisions).toHaveLength(2);
  await signInTab.close();
  expect(await page.evaluate(key => sessionStorage.getItem(key), STEP_UP_RESUME_KEY)).toBeNull();

  // Browser-expired interaction cookies are as unusable as deleted ones.
  await start();
  const interactionCookies = (await context.cookies()).filter(cookie => cookie.name.startsWith("moat8_oauth_interaction"));
  expect(interactionCookies.length).toBeGreaterThan(0);
  await context.addCookies(interactionCookies.map(cookie => ({...cookie, expires: Math.floor(Date.now() / 1000) - 1})));
  await page.reload();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", {name: copy.oauthConsent.approve, exact: true})).toHaveCount(0);

  // An expired client reference cannot redirect a later sign-in to an old consent.
  await context.clearCookies();
  await page.goto(`${handoff.origin}${OAUTH_BASE_PATH}/authorize?${params}`);
  await page.waitForURL(`${handoff.origin}/app/sign-in**`);
  await page.evaluate(key => {
    const saved = JSON.parse(sessionStorage.getItem(key)!) as {expiresAt: number};
    saved.expiresAt = Date.now() - 1;
    sessionStorage.setItem(key, JSON.stringify(saved));
  }, STEP_UP_RESUME_KEY);
  await context.addCookies(cookiesFor(handoff, handoff.accounts.walk));
  await page.goto(`${handoff.origin}/app/`);
  await expect(page.getByRole("heading", {name: copy.sources.title, exact: true})).toBeVisible();
  expect(await page.evaluate(key => sessionStorage.getItem(key), STEP_UP_RESUME_KEY)).toBeNull();
  expect(decisions).toHaveLength(2);
}

async function checkDevicesApplications(page: Page, handoff: Handoff, accessToken: string, firstDeviceAccessToken: string) {
  const {name, clientId} = handoff.platformApplication;
  const minted = await fetch(`${handoff.origin}/api/platform/setup-codes`, {method: "POST", headers: {authorization: `Bearer ${accessToken}`, "content-type": "application/json"}, body: JSON.stringify({device_name: "Devices disconnect computer"})});
  expect(minted.status).toBe(201);
  const {code} = await minted.json() as {code: string};
  const enrolled = await fetch(`${handoff.origin}/api/device/redeem`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({code, device_name: "Devices disconnect computer"})});
  expect(enrolled.status).toBe(200);
  const device = await enrolled.json() as {access_token: string};
  let releaseList!: () => void;
  const listGate = new Promise<void>(resolve => {releaseList = resolve;});
  let failList = true;
  await page.route("**/api/dashboard/apps", async route => {
    await listGate;
    if (failList) await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "internal_error", message: "Temporarily unavailable"})});
    else await route.continue();
  });
  await page.goto(`${handoff.origin}/app/devices`);
  const applications = page.getByRole("region", {name: copy.applications.title});
  await expect(applications.getByRole("status")).toBeVisible();
  releaseList();
  await expect(applications.getByRole("alert")).toBeVisible();
  failList = false;
  await applications.getByRole("button", {name: copy.failure.retry, exact: true}).click();
  await expect(applications.getByText(name, {exact: true})).toBeVisible();
  await expect(applications.getByText(copy.oauthConsent.readSources, {exact: true})).toBeVisible();
  await expect(applications.getByText(copy.oauthConsent.createDevices, {exact: true})).toBeVisible();
  await expect(applications.getByText(/^Connected /)).toBeVisible();
  let releaseDisconnect!: () => void;
  const disconnectGate = new Promise<void>(resolve => {releaseDisconnect = resolve;});
  await page.route(`**/api/dashboard/apps/${clientId}/revoke`, async route => {
    await disconnectGate;
    await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "internal_error", message: "Temporarily unavailable"})});
  });
  await applications.getByRole("button", {name: copy.applications.disconnect, exact: true}).click();
  await page.getByRole("alertdialog").getByRole("button", {name: copy.applications.disconnect, exact: true}).click();
  await expect(applications.getByRole("button", {name: copy.applications.pending, exact: true})).toBeDisabled();
  await expect(applications.getByText(name, {exact: true})).toBeVisible();
  releaseDisconnect();
  await expect(applications.getByRole("alert")).toBeVisible();
  await expect(applications.getByRole("button", {name: copy.applications.disconnect, exact: true})).toBeEnabled();
  await expect(applications.getByText(name, {exact: true})).toBeVisible();
  expect((await fetch(`${handoff.origin}/api/device/manifest`, {headers: {authorization: `Bearer ${firstDeviceAccessToken}`}})).status).toBe(200);
  expect((await fetch(`${handoff.origin}/api/device/manifest`, {headers: {authorization: `Bearer ${device.access_token}`}})).status).toBe(200);
  await page.unroute(`**/api/dashboard/apps/${clientId}/revoke`);
  await applications.getByRole("button", {name: copy.applications.disconnect, exact: true}).click();
  await page.getByRole("alertdialog").getByRole("button", {name: copy.applications.disconnect, exact: true}).click();
  await expect(applications.getByText(copy.applications.empty, {exact: true})).toBeVisible();
  await expect(applications.getByText(name, {exact: true})).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await fetch(`${handoff.origin}/api/platform/connections`, {headers: {authorization: `Bearer ${accessToken}`}})).status).toBe(401);
  expect((await fetch(`${handoff.origin}/api/device/manifest`, {headers: {authorization: `Bearer ${firstDeviceAccessToken}`}})).status).toBe(401);
  expect((await fetch(`${handoff.origin}/api/device/manifest`, {headers: {authorization: `Bearer ${device.access_token}`}})).status).toBe(401);
  await page.reload();
  await expect(page.getByText(handoff.walkFactoryDeviceName, {exact: true})).toBeVisible();
  await expect(page.getByRole("listitem").filter({hasText: "Application walk computer"})).toHaveCount(0);
  await expect(page.getByRole("listitem").filter({hasText: "Devices disconnect computer"})).toHaveCount(0);
  await expect(page.getByRole("button", {name: /^Show turned off \(/})).toHaveCount(0);
}
