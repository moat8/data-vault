import { sessionVaultOf } from "../support/sign-in.js";
import { readFileSync } from "node:fs";
import { dashboardAccountResponseSchema, completePlanChoiceResponseSchema, billingCheckoutResponseSchema } from "@moat8/contract";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { BillingOperatorService } from "../../src/modules/billing/billing-operator.service.js";
import { BillingReconciliation } from "../../src/modules/billing/billing.reconciliation.js";
import { PaddleClient } from "../../src/modules/billing/paddle.js";
import { FetchHttpTransport } from "../../src/modules/ingestion/transport.js";
import { mintEmailSignInToken } from "../../src/modules/identity/email-sign-in-token.js";
import { startFakePaddle, type FakePaddle } from "../support/fake-paddle.js";
import { createTestAccount } from "../support/account-fixture.js";
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, afterAll, afterEach, expect, it, vi } from "vitest";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, getAsBrowser, putAsBrowser, postAsBrowser, signInThroughGoogle, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, type BrowserCredentials } from "../support/sign-in.js";

describeIntegration("Account-owned onboarding plan choice", () => {
 const schema=useIntegrationSchema();let api:TestApi,google:FakeGoogle,paddle:FakePaddle,browser:BrowserCredentials,accountId:string;
 beforeAll(async()=>{
  google=await startFakeGoogle(TEST_CLIENT_ID,TEST_CLIENT_SECRET);paddle=await startFakePaddle();api=await bootApi({schema:schema.name,googleUrl:google.url, env: {BILLING_ENABLED: "true"}});
  Object.assign(api.app.get(ConfigService).config.billing,{environment:"sandbox",purchasesEnabled:true,apiKey:"fixture",clientToken:"test_fixture",productId:paddle.productId,monthlyPriceId:paddle.monthlyPriceId,yearlyPriceId:paddle.yearlyPriceId,paymentPageUrl:"https://sandbox.example.test/app/billing/pay"});
  api.app.get(PaddleClient).useFixture(new FetchHttpTransport({allowedHosts:[new URL(paddle.url).host],allowedOrigin:paddle.url,authorize:r=>r,defaultTimeoutMs:1000,maxResponseBytes:2*1024*1024}),paddle.url);
 });
 beforeEach(async()=>{api.resetRegistrationLimit();const uid=randomUUID();const signed=await signInThroughGoogle({api,google,identity:{sub:uid,email:`${uid}@example.com`}});browser={session:signed.sessionCookie!,csrf:signed.csrfCookie,vault:await sessionVaultOf(api,signed.sessionCookie!)};accountId=(await schema.query<{id:string}>("select id from accounts")).rows[0]!.id;
 paddle.customers.clear();paddle.transactions.clear();paddle.subscriptions.clear();paddle.adjustments.clear();paddle.history.clear();paddle.faults.length=0;paddle.requests.length=0;});
 afterEach(()=>vi.useRealTimers());
 afterAll(async()=>{await api?.close();await google?.close();await paddle?.close();});
 const account=async()=>{const response=await getAsBrowser(api,"/api/dashboard/account",browser);expect(response.status).toBe(200);return dashboardAccountResponseSchema.parse(await response.json());};
 const choose=()=>putAsBrowser(api,"/api/dashboard/account/plan-choice",browser,{action:"free"});
 it("starts incomplete and remembers the first authenticated Free choice without creating a subscription",async()=>{
  expect((await account()).plan_choice_completed_at).toBeNull();
  const response=await choose();expect(response.status).toBe(200);expect(response.headers.get("cache-control")).toBe("no-store");
  const first=completePlanChoiceResponseSchema.parse(await response.json());expect(first).toMatchObject({plan:{plan:"free"},plan_choice_completed_at:expect.any(String)});
  expect((await account()).plan_choice_completed_at).toBe(first.plan_choice_completed_at);
  expect(await (await choose()).json()).toMatchObject({plan_choice_completed_at:first.plan_choice_completed_at});
  const billing=await getAsBrowser(api,"/api/dashboard/billing",browser);expect(await billing.json()).toMatchObject({subscriptions:[]});
 });
 const operator=(action:string,extras:Record<string,unknown>={})=>api.app.get(BillingOperatorService).execute({action,accountId,operationId:randomUUID(),actor:"local-test",reason:"Plan choice acceptance",...extras});
 it.each([{}, {action:"pro"}, {action:"free",account_id:randomUUID()}, {action:"free",plan_choice_completed_at:"2020-01-01T00:00:00.000Z"}, {action:"free",interval:"yearly"}])("rejects non-Free or browser-authoritative choice input %j",async body=>{
  expect((await putAsBrowser(api,"/api/dashboard/account/plan-choice",browser,body)).status).toBe(400);
  expect((await account()).plan_choice_completed_at).toBeNull();
 });
 it("requires Session and CSRF and never writes another Account",async()=>{
  expect((await putAsBrowser(api,"/api/dashboard/account/plan-choice",{},{action:"free"})).status).toBe(401);
  expect((await putAsBrowser(api,"/api/dashboard/account/plan-choice",{session:browser.session},{action:"free"})).status).toBe(403);
  const other=await signInThroughGoogle({api,google,identity:{sub:randomUUID(),email:"other-choice@example.com"}});
  await choose();
  const response=await getAsBrowser(api,"/api/dashboard/account",{session:other.sessionCookie!,csrf:other.csrfCookie});
  expect(dashboardAccountResponseSchema.parse(await response.json()).plan_choice_completed_at).toBeNull();
 });
 it("creates email-link Accounts incomplete and Free without a subscription",async()=>{
  const {token}=mintEmailSignInToken("new-email-choice@example.com",api.app.get(ConfigService).config.sessionSecret);
  const confirmed=await postAsBrowser(api,"/api/auth/email/confirm",{},{token});expect(confirmed.status).toBe(200);
  const session=confirmed.headers.getSetCookie().find(cookie=>cookie.startsWith("session="))!.split(";")[0]!.slice("session=".length);
  const response=await getAsBrowser(api,"/api/dashboard/account",{session});expect(dashboardAccountResponseSchema.parse(await response.json()).plan_choice_completed_at).toBeNull();
  const billing=await getAsBrowser(api,"/api/dashboard/billing",{session});expect(await billing.json()).toMatchObject({plan:{plan:"free"},subscriptions:[]});
 });
 it("completes verified manual Pro durably and never resets or moves its first timestamp",async()=>{
  expect((await account()).plan_choice_completed_at).toBeNull();
  const until=new Date(Date.now()+86_400_000).toISOString();const issued=await operator("grant",{until});expect(issued.exitCode).toBe(0);
  const first=(await account()).plan_choice_completed_at;expect(first).toEqual(expect.any(String));
  const free=completePlanChoiceResponseSchema.parse(await(await choose()).json());expect(free).toMatchObject({plan:{plan:"pro"},plan_choice_completed_at:first});
  const grantId=issued.result.grant_id;
  expect((await operator("revoke",{grantId})).exitCode).toBe(0);
  expect((await account()).plan_choice_completed_at).toBe(first);
  expect(await(await getAsBrowser(api,"/api/dashboard/billing",browser)).json()).toMatchObject({plan:{plan:"free"}});
 });
 it("keeps Account GET pure for already-effective Pro and verifies/preserves it on Continue PUT",async()=>{
  expect((await operator("grant",{indefinite:true})).exitCode).toBe(0);
  // Existing effective terms with a still-null step (for example, a future term just became current).
  await schema.query("update accounts set plan_choice_completed_at=null where id=$1",[accountId]);
  expect((await account()).plan_choice_completed_at).toBeNull();
  expect((await account()).plan_choice_completed_at).toBeNull();
  const result=completePlanChoiceResponseSchema.parse(await(await choose()).json());expect(result.plan.plan).toBe("pro");expect(result.plan_choice_completed_at).toEqual(expect.any(String));
 });
 it("does not complete from an open, closed, canceled or unknown checkout; verified Paddle collection does",async()=>{
  const opened=await postAsBrowser(api,"/api/dashboard/billing/checkout",browser,{interval:"monthly"});expect(opened.status).toBe(200);
  const purchase=await opened.json() as {attempt_id:string;transaction_id:string};
  expect((await account()).plan_choice_completed_at).toBeNull();
  // Closing an overlay sends no server mutation; a read cannot complete the step either.
  await getAsBrowser(api,"/api/dashboard/billing",browser);expect((await account()).plan_choice_completed_at).toBeNull();
  await postAsBrowser(api,"/api/dashboard/billing/checkout/cancel",browser,{attempt_id:purchase.attempt_id});expect((await account()).plan_choice_completed_at).toBeNull();
  paddle.faults.push({path:"/transactions",kind:"lose_response"});
  const unknown=await postAsBrowser(api,"/api/dashboard/billing/checkout",browser,{interval:"yearly"});expect(unknown.status).toBe(202);expect((await account()).plan_choice_completed_at).toBeNull();
  const transaction=[...paddle.transactions.values()].at(-1)!;
  paddle.complete(transaction.id);expect((await account()).plan_choice_completed_at).toBeNull();
  await api.app.get(BillingReconciliation).reconcile(accountId);
  const first=(await account()).plan_choice_completed_at;expect(first).toEqual(expect.any(String));
  await api.app.get(BillingReconciliation).reconcile(accountId);expect((await account()).plan_choice_completed_at).toBe(first);
 });
 it("Free choice leaves a prepared checkout and Connection/Device identities untouched",async()=>{
  const fixture=await createTestAccount({api,google,schema,identity:{sub:randomUUID(),email:"choice-with-device@example.com"}});browser=fixture.browser;
  const checkout=await postAsBrowser(api,"/api/dashboard/billing/checkout",browser,{interval:"monthly"});const prepared=billingCheckoutResponseSchema.parse(await checkout.json());
  const before=await(await getAsBrowser(api,"/api/dashboard/devices",browser)).json();
  await choose();expect(await(await getAsBrowser(api,"/api/dashboard/devices",browser)).json()).toEqual(before);
  expect(await(await getAsBrowser(api,"/api/dashboard/billing",browser)).json()).toMatchObject({checkout:{attempt_id:prepared.attempt_id,state:"ready"},plan:{plan:"free"}});
  expect(paddle.requests.filter(r=>r.method==="PATCH")).toHaveLength(0);
 });
 it("completes every existing Account at one schema cutover, including zero Connections, without changing other facts",async()=>{
  await createTestAccount({api,google,schema,identity:{sub:randomUUID(),email:"legacy-device@example.com"}});
  const beforeAccounts=(await schema.query("select id,google_sub,email,created_at,updated_at,analytics_objected_at from accounts order by id")).rows;
  const beforeVaults=(await schema.query("select * from vaults order by id")).rows;const beforeDevices=(await schema.query("select * from devices order by id")).rows;
  await schema.query("alter table accounts drop column plan_choice_completed_at");
  await schema.query(readFileSync(new URL("../../drizzle/0048_plan_choice_completed.sql",import.meta.url),"utf8"));
  expect((await schema.query("select id,google_sub,email,created_at,updated_at,analytics_objected_at from accounts order by id")).rows).toEqual(beforeAccounts);
  expect((await schema.query("select * from vaults order by id")).rows).toEqual(beforeVaults);expect((await schema.query("select * from devices order by id")).rows).toEqual(beforeDevices);
  expect((await schema.query("select plan_choice_completed_at from accounts")).rows.every(row=>row.plan_choice_completed_at instanceof Date)).toBe(true);
  const registered=await signInThroughGoogle({api,google,identity:{sub:randomUUID(),email:"after-cutover@example.com"}});
  const response=await getAsBrowser(api,"/api/dashboard/account",{session:registered.sessionCookie!,csrf:registered.csrfCookie});expect(dashboardAccountResponseSchema.parse(await response.json()).plan_choice_completed_at).toBeNull();
 });
 it("deletes completion with the Account and refuses the old browser afterwards",async()=>{
  await choose();expect((await account()).plan_choice_completed_at).toEqual(expect.any(String));
  expect((await operator("delete-account")).exitCode).toBe(0);
  expect((await schema.query("select id from accounts where id=$1",[accountId])).rows).toEqual([]);
  expect((await getAsBrowser(api,"/api/dashboard/account",browser)).status).toBe(401);
 });

 it("retains completion after a verified finite Pro term expires",async()=>{
  const now=Date.now();expect((await operator("grant",{until:new Date(now+86_400_000).toISOString()})).exitCode).toBe(0);
  const first=(await account()).plan_choice_completed_at;
  vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(now+2*86_400_000);
  expect(await(await getAsBrowser(api,"/api/dashboard/billing",browser)).json()).toMatchObject({plan:{plan:"free"}});
  expect((await account()).plan_choice_completed_at).toBe(first);
 });

 it("rolls verified Pro and completion back together if the completion write cannot commit",async()=>{
  await schema.query("alter table accounts add constraint refuse_plan_completion check (plan_choice_completed_at is null) not valid");
  try {
    expect((await operator("grant",{indefinite:true})).exitCode).not.toBe(0);
    expect((await account()).plan_choice_completed_at).toBeNull();
    expect(await(await getAsBrowser(api,"/api/dashboard/billing",browser)).json()).toMatchObject({plan:{plan:"free"},subscriptions:[]});
  } finally {await schema.query("alter table accounts drop constraint refuse_plan_completion");}
 });

});
