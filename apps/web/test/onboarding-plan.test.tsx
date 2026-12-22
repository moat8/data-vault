// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import type { BillingSummaryWire, DashboardAccountResponseWire } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";
import { STEP_UP_RESUME_KEY } from "../src/session/step-up-resume.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { copy } from "../src/copy.js";
const id="b2f1e1a4-0000-4000-8000-000000000001",at="2026-10-15T00:00:00.000Z";
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
let account:DashboardAccountResponseWire,billing:BillingSummaryWire;
let billingEnabled: boolean;
let write:"ok"|"failed"|"lost-before"|"lost-after",readFails:boolean,withSource:boolean,writes:number;
beforeEach(()=>{
 vi.stubGlobal("scrollTo",()=>{});document.cookie="session_csrf=fixture; path=/";
 account={email:"owner@example.com",connected_since:at,analytics_objected_at:null,plan_choice_completed_at:null};
 billing={enforcement_enabled:false,plan:{plan:"free",connection_limit:3,connection_usage:0,over_limit:false,effective_until:null,next_change_at:null,server_time:at},subscriptions:[],checkout:{state:"none",attempt_id:null,reference:null,interval:null,transaction_id:null},transactions:[],permitted_intervals:[]};
 billingEnabled=true;write="ok";readFails=false;withSource=false;writes=0;
 vi.stubGlobal("fetch",vi.fn(async(path,init)=>{
  if(path==="/api/auth/session")return json({account_id:id,vault_id:id,expires_at:"2027-01-01T00:00:00.000Z",billing_enabled:billingEnabled});
  if(path==="/api/dashboard/account")return readFails ? json({error:"internal_error",message:"Private error"},503) : json(account);
  if(path==="/api/dashboard/account/plan-choice"){
   writes++;expect(init?.method).toBe("PUT");expect(JSON.parse(String(init?.body))).toEqual({action:"free"});
   if(write==="failed")return json({error:"internal_error",message:"Private error"},503);
   if(write==="lost-before")throw new TypeError("Lost request");
   account.plan_choice_completed_at??=at;
   if(write==="lost-after")throw new TypeError("Lost response");
   return json({plan_choice_completed_at:account.plan_choice_completed_at,plan:billing.plan});
  }
  if(path==="/api/billing/paddle/config")return json({billing_enabled:billingEnabled,enabled:false,environment:null,client_token:null});
  if(path==="/api/dashboard/billing")return json(billing);
  if(path==="/api/dashboard/connections")return json({plan:billing.plan,vault:{line:{kind:"cold"},poll_interval_seconds:45},connections:withSource ? [{id,source_type:"google_drive",source_name:"Google Drive",account_label:"work@example.com",via_bastion:false,tariff_paused:false,state:"active",last_read_at:null,last_read_failed_at:null,file_count:0,reading:false,read_progress:null,coverage:null}] : []});
  if(path==="/api/dashboard/devices")return json({devices:[],setup_codes:[]});
  if(path==="/api/dashboard/catalog")return json({sources:[]});
  return json({error:"not_found",message:"Missing fixture"},404);
 }));
});
afterEach(()=>{cleanup();resetPollRegime();vi.unstubAllGlobals();sessionStorage.clear();localStorage.clear();document.cookie="session_csrf=; Max-Age=0; path=/";});
function app(path="/app/") {const client=createQueryClient();client.setDefaultOptions({queries:{retry:false}});const router=createAppRouter(client,{history:createMemoryHistory({initialEntries:[path]})});render(<QueryClientProvider client={client}><RouterProvider router={router}/></QueryClientProvider>);return router;}
it("skips every plan step and billing request while the server disables billing", async () => {
 billingEnabled=false;app("/app/start");
 await screen.findByRole("heading",{name:copy.start.source.title});
 expect(screen.queryByText(copy.start.stepPlan)).toBeNull();
 expect(screen.queryByRole("button",{name:"Stay on Free"})).toBeNull();
 expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
 expect(screen.getByText(copy.start.stepSource).closest("ol")!.children).toHaveLength(2);
 fireEvent.keyDown(screen.getByRole("button",{name:copy.shell.accountMenu.trigger}),{key:"Enter"});
 expect(screen.queryByRole("menuitem",{name:copy.shell.accountMenu.billing})).toBeNull();
 expect(vi.mocked(fetch).mock.calls.some(([path])=>String(path).includes("billing") || String(path).includes("plan-choice"))).toBe(false);
});
it.each(["/app/billing", "/app/billing/pro", "/app/billing/portal", "/app/billing/pay?_ptxn=txn_01h00000000000000000000000", "/app/sources/select"])("redirects disabled billing URL %s before rendering its contents", async path => {
 billingEnabled=false;const router=app(path);
 await screen.findByRole("heading",{name:copy.start.source.title});
 expect(router.state.location.pathname).toBe("/start");
 expect(vi.mocked(fetch).mock.calls.some(([url])=>String(url).startsWith("/api/dashboard/billing") || String(url).includes("quota-selection"))).toBe(false);
});
it("opens the source catalog past the Free limit without depending on billing", async () => {
 billingEnabled=false;billing.plan.connection_usage=4;billing.plan.over_limit=true;
 app("/app/sources/new");
 await screen.findByText(copy.sourceNew.empty);
 expect(screen.queryByRole("link",{name:"Get Pro"})).toBeNull();
 expect(vi.mocked(fetch).mock.calls.some(([path])=>String(path).includes("billing"))).toBe(false);
});
it("keeps plan names and quota prompts off the ordinary Sources screen", async () => {
 billingEnabled=false;withSource=true;billing.plan.connection_usage=4;billing.plan.over_limit=true;
 app("/app/");await screen.findByRole("heading",{name:copy.sources.title});
 expect(screen.queryByText("Free plan",{exact:false})).toBeNull();
 expect(screen.queryByRole("link",{name:copy.quotaSelection.action})).toBeNull();
 expect(vi.mocked(fetch).mock.calls.some(([path])=>String(path).includes("billing") || String(path).includes("quota-selection"))).toBe(false);
});
it("uses the same client after server enablement without repeating completed onboarding", async () => {
 billingEnabled=false;account.plan_choice_completed_at=at;withSource=true;
 app("/app/start");await screen.findByRole("heading",{name:copy.start.source.listTitle});
 cleanup();billingEnabled=true;
 app("/app/");
 await screen.findByRole("heading",{name:copy.sources.title});
 expect(screen.queryByRole("button",{name:"Stay on Free"})).toBeNull();
 fireEvent.keyDown(screen.getByRole("button",{name:copy.shell.accountMenu.trigger}),{key:"Enter"});
 expect(await screen.findByRole("menuitem",{name:copy.shell.accountMenu.billing})).toBeTruthy();
});
it("shows plan choice as the first of three onboarding steps and advances the shared rail",async()=>{
 withSource=true;app("/app/start");await screen.findByRole("heading",{name:"Free"});
 const labels=[copy.start.stepPlan,copy.start.stepSource,copy.start.stepComputer];
 function expectRail(current:number){
  const rail=screen.getByText(copy.start.stepPlan).closest("ol")!;
  const steps=within(rail).getAllByRole("listitem");
  expect(steps).toHaveLength(3);
  steps.forEach((step,index)=>{
   expect(within(step).getByText(labels[index]!)).toBeTruthy();
   expect(step.getAttribute("aria-current")).toBe(index===current ? "step" : null);
   expect(step.querySelector('[aria-hidden="true"]')?.textContent).toBe(index<current ? "✓" : String(index+1));
   expect(within(step).queryByText(copy.start.stepDone)!==null).toBe(index<current);
  });
 }
 expectRail(0);
 fireEvent.click(screen.getByRole("button",{name:"Stay on Free"}));await screen.findByRole("heading",{name:copy.start.source.listTitle});expectRail(1);
 fireEvent.click(screen.getByRole("link",{name:copy.start.source.next}));await screen.findByRole("heading",{name:copy.start.computer.title});expectRail(2);
 fireEvent.click(screen.getByRole("link",{name:copy.start.stepSource}));await screen.findByRole("heading",{name:copy.start.source.listTitle});expectRail(1);
 expect(writes).toBe(1);
});
it("remembers Free on the Account before a first Connection, including a fresh browser cache",async()=>{
 const router=app();await screen.findByRole("heading",{name:"Free"});expect(router.state.location.pathname).toBe("/start");
 fireEvent.click(screen.getByRole("button",{name:"Stay on Free"}));await screen.findByRole("heading",{name:copy.start.source.title});
 expect(writes).toBe(1);expect(account.plan_choice_completed_at).toBe(at);cleanup();
 app();await screen.findByRole("heading",{name:copy.start.source.title});expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();expect(writes).toBe(1);
 expect(sessionStorage.length).toBe(0);expect(localStorage.length).toBe(0);
});
it.each(["failed","lost-before"] as const)("does not advance after %s completion, and can explicitly retry",async(outcome)=>{
 write=outcome;app("/app/start");fireEvent.click(await screen.findByRole("button",{name:"Stay on Free"}));await screen.findByRole("alert");
 expect(screen.getByRole("heading",{name:"Free"})).toBeTruthy();expect(screen.queryByRole("heading",{name:copy.start.source.title})).toBeNull();expect(account.plan_choice_completed_at).toBeNull();
 write="ok";fireEvent.click(screen.getByRole("button",{name:"Stay on Free"}));await screen.findByRole("heading",{name:copy.start.source.title});expect(writes).toBe(2);
});
it("recovers a lost success only when a fresh Account read proves the write",async()=>{
 write="lost-after";app("/app/start");fireEvent.click(await screen.findByRole("button",{name:"Stay on Free"}));await screen.findByRole("heading",{name:copy.start.source.title});
 expect(account.plan_choice_completed_at).toBe(at);expect(writes).toBe(1);
});
it("does not advance or fabricate completion when the Account read fails",async()=>{
 readFails=true;app("/app/start");await screen.findByRole("alert");expect(screen.queryByRole("button",{name:"Stay on Free"})).toBeNull();expect(screen.queryByRole("heading",{name:copy.start.source.title})).toBeNull();
 readFails=false;fireEvent.click(screen.getByRole("button",{name:"Try again"}));await screen.findByRole("heading",{name:"Free"});expect(writes).toBe(0);
});
it("verifies already-effective Pro through Continue without showing Stay on Free",async()=>{
 billing.plan={...billing.plan,plan:"pro",connection_limit:null};app("/app/start");await screen.findByText("Welcome to Pro");expect(screen.queryByRole("button",{name:"Stay on Free"})).toBeNull();
 fireEvent.click(screen.getByRole("button",{name:"Continue"}));await screen.findByRole("heading",{name:copy.start.source.title});expect(writes).toBe(1);expect(billing.plan.plan).toBe("pro");
});
it.each(["ok","failed"])("retains a %s callback on the Connection step after one-shot banner cleanup",async(connect)=>{
 withSource=true;const router=app(`/app/sources/${id}?connect=${connect}&reason=access_denied`);
 await screen.findByRole("heading",{name:copy.start.source.listTitle});await vi.waitFor(()=>expect(router.state.location.href).toBe("/start"));
 expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();expect(account.plan_choice_completed_at).toBeNull();expect(writes).toBe(0);
 expect(screen.getByRole("status").textContent).toContain(connect==="ok" ? copy.connectReturn.ok : copy.connectReturn.failureUnknown);
});
it("keeps computer/Back navigation derived after completed plan choice",async()=>{
 account.plan_choice_completed_at=at;withSource=true;const router=app("/app/start?step=computer");await screen.findByRole("heading",{name:copy.start.computer.title});
 fireEvent.click(screen.getByRole("link",{name:copy.start.stepSource}));await vi.waitFor(()=>expect(router.state.location.href).toBe("/start"));await screen.findByRole("heading",{name:copy.start.source.listTitle});expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();
});
it("prioritizes a validated connect-app return over the incomplete plan step",async()=>{
 sessionStorage.setItem(STEP_UP_RESUME_KEY,JSON.stringify({path:"/connect",intent:"connect-app"}));const router=app();await vi.waitFor(()=>expect(router.state.location.pathname).toBe("/connect"));
 expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();expect(writes).toBe(0);expect(sessionStorage.length).toBe(0);
});
it("clears an invalid resume key and continues to authoritative first-run choice",async()=>{
 sessionStorage.setItem(STEP_UP_RESUME_KEY,JSON.stringify({path:"https://foreign.test",intent:"connect-app"}));app();await screen.findByRole("heading",{name:"Free"});expect(sessionStorage.length).toBe(0);expect(writes).toBe(0);
});
it("dedicated Free finishes persistence before explicit Sources entry without an untouched redirect loop",async()=>{
 const router=app("/app/billing/pro");fireEvent.click(await screen.findByRole("button",{name:"Stay on Free"}));await vi.waitFor(()=>expect(router.state.location.href).toBe("/?view=sources"));expect(account.plan_choice_completed_at).toBe(at);expect(writes).toBe(1);
 cleanup();app();await screen.findByRole("heading",{name:copy.start.source.title});expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();
});
