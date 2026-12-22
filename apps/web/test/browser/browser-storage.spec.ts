import { type Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { APP_BASE_PATH } from "@moat8/contract";
import { securityHeadersForPath } from "../../src/routing/security-headers.js";
import { copy } from "../../src/copy.js";
import { STEP_UP_RESUME_KEY } from "../../src/session/step-up-resume.js";
import { cookiesFor, readHandoff } from "./harness.js";

/**
 * **Invariant 1, as a real browser sees it**:
 *
 * > After sign-in, after navigation, after logout: `localStorage` empty; `sessionStorage` holding at
 * > most the one step-up resume key, and **nothing after logout**.
 *
 * `test/browser-storage.test.ts` is the unit half and pins what *this app's own module* writes. It
 * cannot see what anything else wrote: TanStack Query's cache, TanStack Router's scroll restoration,
 * Radix, or a library added next month. This half runs the real bundle in a real browser and looks
 * at the two stores directly, which is the only way that claim can be about the *page* rather than
 * about one module.
 *
 * *no authentication material in
 * `localStorage`/`sessionStorage`, ever*. and that held by accident in the
 * prototype, because nobody happened to write anything. What both halves guard against is not a
 * malicious commit but an ordinary one: somebody caching a user object "so the sidebar does not
 * flicker".
 */

/** Both stores, as the page holds them right now. */
async function storage(page: Page): Promise<{ local: string[]; session: string[] }> {
  return page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }));
}

/** The rule, in one place: nothing in `localStorage`, and at most the one resume key beside it. */
async function expectNothingButTheResumeKey(page: Page, where: string): Promise<void> {
  const { local, session } = await storage(page);
  expect(local, `localStorage is not empty ${where}`).toEqual([]);
  expect(session.filter((key) => key !== STEP_UP_RESUME_KEY), `sessionStorage has a stray key ${where}`).toEqual([]);
}

test("the browser holds no authentication material, on any screen or after logout", async ({ page, context, browser }, testInfo) => {
  const handoff = await readHandoff();
  await context.addCookies(cookiesFor(handoff, handoff.accounts.storage));

  // After sign-in. The cookies are the session; the page has just asked `GET /api/auth/session`
  // and rendered a screen from the answer, which is exactly the moment somebody would be tempted to
  // keep a copy of it.
  //
  // ⚠ `${APP_BASE_PATH}/` and not the bare origin: `/` belongs to the landing page, which is not in
  // this container at all, and the router answers it `404`.
  await page.goto(`${handoff.origin}${APP_BASE_PATH}/`);
  await expect(page.getByRole("heading", { name: copy.sources.title, level: 1 })).toBeVisible();
  await expectNothingButTheResumeKey(page, "after sign-in");

  // After navigation, across every screen a signed-in person can reach — each of which loads and
  // caches an authenticated response.
  const accountMenu = page.getByRole("button", { name: copy.shell.accountMenu.trigger });
  for (const [go, heading] of [
    [() => page.getByRole("link", { name: copy.shell.nav.devices }).click(), copy.devices.title],
    [
      async () => {
        await accountMenu.click();
        await page.getByRole("menuitem", { name: copy.shell.accountMenu.settings }).click();
      },
      copy.account.title,
    ],
    [() => page.getByRole("link", { name: copy.shell.nav.sources }).click(), copy.sources.title],
  ] as const) {
    await go();
    await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
    await expectNothingButTheResumeKey(page, `on ${heading}`);
  }

  // Real built document boundaries and house UI; the overlay is deliberately a local SDK double.
  const billing = await (await page.request.get(`${handoff.origin}/api/dashboard/billing`)).json();
  billing.permitted_intervals = ["monthly", "yearly"];
  await page.route("**/api/dashboard/billing", route => route.fulfill({json:billing}));
  const preview = (interval: string, subtotal = interval === "yearly" ? "10002" : "1234") => ({environment:"sandbox",currency:"USD",location:{country_code:"US",postal_code:null},offers:[{interval,offer_id:"a".repeat(64),price_id:`pri_${interval}`,product_id:"pro_fixture",subtotal,formatted_subtotal:"provider formatted"}]});
  await page.route("**/api/dashboard/billing/prices", route => route.fulfill({json:{...preview("yearly"),offers:route.request().postDataJSON().intervals.flatMap((interval: string) => preview(interval).offers)}}));
  let checkoutRequests = 0;
  await page.route("**/api/dashboard/billing/checkout", route => {
    checkoutRequests++;
    const {interval} = route.request().postDataJSON();
    expect(route.request().postDataJSON()).toEqual({interval});
    billing.checkout = {state:"ready",attempt_id:"b2f1e1a4-0000-4000-8000-000000000001",interval,transaction_id:`txn_01h0000000000000000000000${interval === "yearly" ? "1" : "0"}`,reference:null};
    return route.fulfill({json:{...billing.checkout,environment:"sandbox",client_token:"test_public",offer:preview(interval, interval === "yearly" ? "12000" : "1234")}});
  });
  await page.route("https://cdn.paddle.com/paddle/v2/paddle.js", route => route.fulfill({contentType:"application/javascript",body:`
    window.Paddle = {
      Environment: { set() {} },
      Initialize(options) { window.paddleEvent = options.eventCallback; },
      Checkout: {
        open(options) {
          document.documentElement.dataset.paddleTransaction = options.transactionId;
          document.documentElement.dataset.priceAtOpen = document.body.textContent;
        },
        close() {}
      }
    };
  `}));
  const billingDocument = page.waitForResponse(response => response.request().resourceType() === "document" && response.url().endsWith("/app/billing"));
  await accountMenu.click();
  await page.getByRole("menuitem", {name:copy.shell.accountMenu.billing}).click();
  expect((await billingDocument).headers()["content-security-policy"]).toBe(securityHeadersForPath("/app/billing")["content-security-policy"]);
  await page.getByRole("link", {name:copy.billing.buyPro}).click();
  await expect(page).toHaveURL(`${handoff.origin}/app/billing/pro`);
  await expect(page.getByRole("radio",{name:"Annual"})).toBeChecked();
  await expect(page.getByText("$8.34 / month")).toBeVisible();
  await expect(page.getByText("$100.02 billed annually")).toBeVisible();
  await expect(page.getByText(copy.billing.taxNote)).toHaveAttribute("class", /note/);
  const proCard = page.locator('[aria-labelledby="pro-plan-title"]');
  expect(await proCard.evaluate(element => getComputedStyle(element).borderRadius)).toBe("0px");
  expect(await proCard.evaluate(element => getComputedStyle(element).fontFamily)).toContain("JetBrains Mono");
  expect(await proCard.locator("h2").evaluate(element => getComputedStyle(element).fontFamily)).toContain("Archivo");
  await page.screenshot({path:testInfo.outputPath("comparison-desktop.png"),fullPage:true});

  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:testInfo.outputPath("comparison-mobile.png"),fullPage:true});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const freeBox = await page.locator('[aria-labelledby="free-plan-title"]').boundingBox();
  const proBox = await proCard.boundingBox();
  expect(proBox!.y).toBeGreaterThan(freeBox!.y + freeBox!.height);
  await page.setViewportSize({width:1280,height:720});

  // Free is an explicit entry into Sources even for an untouched Account; it never cancels.
  const freeDocument = page.waitForResponse(response => response.request().resourceType() === "document" && response.url().endsWith("/app/?view=sources"));
  await page.getByRole("button",{name:copy.billing.stayFree}).click();
  expect((await freeDocument).headers()["content-security-policy"]).toBe(securityHeadersForPath("/app/")["content-security-policy"]);
  await expect(page).toHaveURL(`${handoff.origin}/app/?view=sources`);
  // Enter through a real app link after the ordinary document was loaded.
  await accountMenu.click();await page.getByRole("menuitem",{name:copy.shell.accountMenu.billing}).click();
  await page.getByRole("link",{name:copy.billing.buyPro}).click();
  await expect(page.getByRole("radio",{name:"Annual"})).toBeChecked();
  await page.getByRole("radio",{name:"Annual"}).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio",{name:"Monthly"})).toBeChecked();
  await expect(page.getByText("$12.34 / month")).toBeVisible();
  const buy = page.getByRole("button",{name:copy.billing.buyPro});
  await buy.focus();await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.paddleTransaction)).toBe("txn_01h00000000000000000000000");
  await page.evaluate(() => (window as unknown as {paddleEvent:(event:{name:string})=>void}).paddleEvent({name:"checkout.closed"}));
  await expect(buy).toBeFocused();await buy.press("Enter");
  await expect.poll(() => checkoutRequests).toBe(2);
  await page.evaluate(() => (window as unknown as {paddleEvent:(event:{name:string})=>void}).paddleEvent({name:"checkout.closed"}));
  await page.getByRole("radio",{name:"Annual"}).check();
  await expect(page.getByText("$100.02 billed annually")).toBeVisible();
  await buy.click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.paddleTransaction)).toBe("txn_01h00000000000000000000001");
  expect(await page.evaluate(() => document.documentElement.dataset.priceAtOpen)).toContain("$120.00 billed annually");
  await page.evaluate(() => (window as unknown as {paddleEvent:(event:{name:string})=>void}).paddleEvent({name:"checkout.payment.initiated"}));
  await expect(page.getByText(copy.billing.checking,{exact:true})).toBeVisible();
  await page.evaluate(() => (window as unknown as {paddleEvent:(event:{name:string})=>void}).paddleEvent({name:"checkout.completed"}));
  await expect(page.getByText(copy.billing.checking,{exact:true})).toBeVisible();
  await expect(page.getByText(copy.billing.currentPlan)).toHaveCount(0);
  expect(billing.plan.plan).toBe("free");
  billing.plan = {...billing.plan,plan:"pro",connection_limit:null};
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText(copy.billing.currentPlan)).toBeVisible();
  await expect(page.getByRole("button",{name:copy.billing.stayFree})).toHaveCount(0);
  await expectNothingButTheResumeKey(page, "after verified Pro on comparison");
  const startDocument = await page.goto(`${handoff.origin}/app/start`);
  expect(startDocument?.headers()["content-security-policy"]).toBe(securityHeadersForPath("/app/start")["content-security-policy"]);
  await page.evaluate((key) => sessionStorage.setItem(key, JSON.stringify({path:"/billing/portal",intent:"billing-portal"})), STEP_UP_RESUME_KEY);
  const ordinaryDocument = await page.goto(`${handoff.origin}/app/`);
  expect(ordinaryDocument?.headers()["content-security-policy"]).toBe(securityHeadersForPath("/app/billing/portal")["content-security-policy"]);
  await expect(page).toHaveURL(`${handoff.origin}/app/billing/portal`);
  await expect(page.getByRole("heading",{name:copy.billing.portalTitle,exact:true})).toBeVisible();
  await expect(page.getByRole("link",{name:copy.billing.portalContinue})).toHaveAttribute("href","/api/dashboard/billing/portal");
  expect(await storage(page)).toEqual({local:[],session:[]});
  expect(await page.evaluate(() => document.documentElement.dataset.paddleTransaction)).toBeUndefined();
  await page.getByRole("link", {name:copy.shell.nav.devices}).click();
  await expect(page.getByRole("heading", {name:copy.devices.title,level:1})).toBeVisible();

  // Browser interaction uses a stateful wire double; real selection authority is proved by the API suite.
  const ids = [1,2,3,4].map(id => `b2f1e1a4-0000-4000-8000-${String(id).padStart(12,"0")}`);
  const plan = {...billing.plan,plan:"free",connection_limit:3,connection_usage:4,over_limit:true};
  const cards = ids.map((id,index) => ({id,source_type:"google_drive",source_name:"Google Drive",account_label:`Account ${index+1}`,
    via_bastion:false,tariff_paused:false,state:index===1?"needs_reconnect":"active",last_read_at:null,last_read_failed_at:null,
    file_count:2,reading:false,read_progress:null,coverage:null}));
  let selection = {state:"required",plan,fingerprint:"a".repeat(64),selectable_ids:ids,selected_ids:[] as string[],connections:cards.map(card => ({id:card.id,vault_id:ids[0]!,vault_name:"Main",source_type:card.source_type,account_label:card.account_label}))};
  let selections = 0;
  await page.route("**/api/dashboard/connections",route => route.fulfill({json:{plan:selection.plan,vault:{line:{kind:"cold"},poll_interval_seconds:45},connections:cards}}));
  await page.route("**/api/dashboard/connections/quota-selection",route => {
    if(route.request().method()==="POST") {
      const body=route.request().postDataJSON();
      expect(body).toEqual({fingerprint:"a".repeat(64),selected_ids:ids.slice(0,3)});selections++;
      cards[3]!.tariff_paused=true;
      selection={...selection,state:"confirmed",fingerprint:"b".repeat(64),selected_ids:body.selected_ids,plan:{...plan,connection_usage:3,over_limit:false}};
    }
    return route.fulfill({json:selection});
  });
  await page.goto(`${handoff.origin}/app/sources/select`);
  await expect(page.getByRole("heading",{name:copy.quotaSelection.title})).toBeVisible();
  const confirmSelection=page.getByRole("button",{name:copy.quotaSelection.confirm});
  await expect(confirmSelection).toBeDisabled();
  for(let index=0;index<3;index++) await page.getByRole("checkbox").nth(index).check();
  await expect(page.getByRole("checkbox").nth(3)).toBeDisabled();
  expect(selections).toBe(0);
  await confirmSelection.click();
  await expect(page).toHaveURL(`${handoff.origin}/app/`);
  await expect(page.getByText(copy.quotaSelection.paused, {exact:true})).toBeVisible();
  await expect(page.getByText(/Your source choice is confirmed/)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(copy.quotaSelection.paused, {exact:true})).toBeVisible();
  await expect(page.getByText(/Your source choice is confirmed/)).toHaveCount(0);
  expect(selections).toBe(1);
  await expectNothingButTheResumeKey(page,"after one-time selector confirmation and reload");
  await page.unroute("**/api/dashboard/connections");await page.unroute("**/api/dashboard/connections/quota-selection");

  // After logout. `sign-out.ts` drops the query cache and the one key on `onSettled`, so this holds
  // whether the server answered or the network hiccuped.
  await accountMenu.click();
  await page.getByRole("menuitem", { name: copy.shell.signOut.trigger }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText(copy.shell.signOut.description);
  await confirm.getByRole("button", { name: copy.shell.signOut.confirm }).click();

  await page.waitForURL(`${handoff.origin}${APP_BASE_PATH}/sign-in`);
  await expect(page.getByRole("heading", { name: copy.signIn.title, level: 1 })).toBeVisible();

  // **Nothing** after logout — not "nothing but the resume key".
  expect(await storage(page)).toEqual({ local: [], session: [] });

  // Exercise the built public payment page under its real route-only headers, without Paddle I/O.
  await page.route("**/api/billing/paddle/config", (route) => route.fulfill({json:{enabled:true,environment:"sandbox",client_token:"test_public"}}));
  await page.route("https://cdn.paddle.com/paddle/v2/paddle.js", (route) => route.fulfill({contentType:"application/javascript",body:`
    window.Paddle = {
      Environment: { set(environment) { if(environment !== "sandbox") throw Error("Wrong environment"); } },
      Initialize(options) {
        document.documentElement.dataset.paddleInitializations = String(Number(document.documentElement.dataset.paddleInitializations || 0) + 1);
        document.documentElement.dataset.paddleSettings = JSON.stringify(options.checkout.settings);
      },
      Checkout: { open() { throw Error("Must preserve automatic transaction recovery"); } }
    };
  `}));
  const paymentPath = "/app/billing/pay?_ptxn=txn_01h00000000000000000000000";
  const response = await page.goto(`${handoff.origin}${paymentPath}`);
  expect(response?.headers()["content-security-policy"]).toBe(securityHeadersForPath(paymentPath)["content-security-policy"]);
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  expect(response?.headers()["permissions-policy"]).toContain("payment=()");
  await expect(page.getByRole("heading",{name:copy.billing.paymentTitle})).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>document.documentElement.dataset.paddleInitializations)).toBe("1");
  expect(await page.evaluate(()=>JSON.parse(document.documentElement.dataset.paddleSettings ?? "null"))).toEqual({displayMode:"overlay",variant:"one-page",allowLogout:false,showAddDiscounts:true});
  expect(page.url()).toBe(`${handoff.origin}${paymentPath}`);
  await expect(page.getByRole("link",{name:copy.billing.signIn})).toHaveAttribute("target","_blank");
  await expect(page.getByRole("link",{name:copy.billing.signIn})).toHaveAttribute("rel",/noopener/);
  await context.clearCookies();
  await page.reload();
  await expect(page.getByRole("heading",{name:copy.billing.paymentTitle})).toBeVisible();
  expect(page.url()).toBe(`${handoff.origin}${paymentPath}`);
  expect(await storage(page)).toEqual({local:[],session:[]});
  // A real Free write with a lost HTTP response is remembered across distinct browser Sessions.
  await page.unroute("**/api/dashboard/billing");
  await context.clearCookies();await context.addCookies(cookiesFor(handoff,handoff.accounts.onboarding));
  await page.goto(`${handoff.origin}/app/`);
  await expect(page).toHaveURL(`${handoff.origin}/app/start`);
  await expect(page.getByRole("heading",{name:copy.billing.freeTitle,exact:true})).toBeVisible();
  await page.route("**/api/dashboard/account/plan-choice",async route=>{
    const response=await route.fetch();expect(response.status()).toBe(200);await route.abort("failed");
  },{times:1});
  await page.getByRole("button",{name:copy.billing.stayFree}).focus();await page.keyboard.press("Enter");
  await expect(page.getByRole("heading",{name:copy.start.source.title})).toBeVisible();
  await page.reload();await expect(page.getByRole("heading",{name:copy.start.source.title})).toBeVisible();
  await expect(page.getByRole("heading",{name:copy.billing.freeTitle,exact:true})).toHaveCount(0);
  await expectNothingButTheResumeKey(page,"after remembered first-run Free choice");
  const other=await browser.newContext();
  try {
    await other.addCookies(cookiesFor(handoff,handoff.accounts.onboardingOther));const next=await other.newPage();
    await next.goto(`${handoff.origin}/app/`);await expect(next.getByRole("heading",{name:copy.start.source.title})).toBeVisible();
    await expect(next.getByRole("heading",{name:copy.billing.freeTitle,exact:true})).toHaveCount(0);
    expect(await storage(next)).toEqual({local:[],session:[]});
  } finally {await other.close();}

});
