// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import type { BillingSummaryWire } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";
const id="b2f1e1a4-0000-4000-8000-000000000001";
export const summary:BillingSummaryWire={enforcement_enabled:false,plan:{plan:"free",connection_limit:3,connection_usage:0,over_limit:false,effective_until:null,next_change_at:null,server_time:"2026-10-11T00:00:00.000Z"},subscriptions:[],checkout:{state:"none",attempt_id:null,reference:null,interval:null,transaction_id:null},transactions:[],permitted_intervals:["monthly","yearly"]};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
let current:BillingSummaryWire;
beforeEach(()=>{vi.clearAllMocks();current=structuredClone(summary);document.cookie="session_csrf=test-token; path=/";vi.stubGlobal("scrollTo",()=>{});vi.stubGlobal("fetch",vi.fn(async (path,init)=>{
  if(path==="/api/auth/session")return json({account_id:id,vault_id:id,expires_at:"2027-01-01T00:00:00.000Z"});
  if(path==="/api/dashboard/account")return json({email:"owner@example.com",connected_since:"2026-10-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:"2026-08-01T00:00:00.000Z"});
  if(path==="/api/dashboard/sessions")return json({sessions:[]});
  if(path==="/api/dashboard/billing")return json(current);
  if(path==="/api/billing/paddle/config")return json({enabled:true,environment:"sandbox",client_token:"test_token"});

  return json({error:"not_found"},404);
}));});
afterEach(()=>{cleanup();vi.useRealTimers();vi.unstubAllGlobals();document.cookie="session_csrf=; Max-Age=0; path=/";});
function app(path="/app/billing"){const queryClient=createQueryClient();const router=createAppRouter(queryClient,{history:createMemoryHistory({initialEntries:[path]})});render(<QueryClientProvider client={queryClient}><RouterProvider router={router}/></QueryClientProvider>);return queryClient;}
it("updates paid access from visible summary polling without a reconciliation request",async()=>{
 vi.useFakeTimers();
 current.checkout={state:"pending",attempt_id:id,reference:id,interval:"monthly",transaction_id:null};app();
 await vi.waitFor(()=>expect(screen.getByText("Free plan")).toBeTruthy());
 current.checkout={...current.checkout,state:"none"};
 current.subscriptions=[{id:"11111111-1111-4111-8111-111111111111",source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status:"active",eligible_period_end:"2026-11-11T00:00:00.000Z",grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 await act(()=>vi.advanceTimersByTimeAsync(5_000));
 expect(screen.getByText("Renews on November 11, 2026")).toBeTruthy();
 expect(screen.queryByText("Confirming payment")).toBeNull();
 if (current.subscriptions[0]?.source === "paddle") {
 current.subscriptions[0].scheduled_action="cancel";
 current.subscriptions[0].scheduled_effective_at="2026-11-11T00:00:00.000Z";
 }
 await act(async()=>{fireEvent.focus(window);await vi.advanceTimersByTimeAsync(50);});
 expect(screen.queryByText(/Renewal ends/)).toBeNull();
 expect(screen.getByText("Valid until November 11, 2026")).toBeTruthy();
 expect(screen.queryByText(/Renews on/)).toBeNull();
 expect(vi.mocked(fetch).mock.calls.filter(([path,init])=>String(path).includes("/billing")&&init?.method==="POST")).toHaveLength(0);
});
it("keeps portal recovery available under Free without requesting a capability from the frontend",async()=>{
 current.subscriptions=[{id:"11111111-1111-4111-8111-111111111111",source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status:"past_due",eligible_period_end:null,grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 app();
 const link=await screen.findByRole("link",{name:/Manage subscription/});
 expect(link.getAttribute("href")).toBe("/api/dashboard/billing/portal");
 expect(link.getAttribute("target")).toBe("_blank");
 expect(link.getAttribute("rel")).toBe("noopener noreferrer");
 expect(link.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
 expect(vi.mocked(fetch).mock.calls.some(([path])=>path==="/api/dashboard/billing/portal")).toBe(false);
 expect(sessionStorage.length).toBe(0);
 expect(localStorage.length).toBe(0);
});

it.each([false, true])("asks for confirmation on Billing before opening a tab (expires while open: %s)", async (expiresWhileOpen) => {
 current.subscriptions=[{id:"11111111-1111-4111-8111-111111111111",source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status:"active",eligible_period_end:null,grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 const deadline=Date.now()+60_000;
 let until=expiresWhileOpen ? new Date(deadline).toISOString() : "2000-01-01T00:00:00.000Z";
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path === "/api/auth/session" ? json({account_id:id,vault_id:id,expires_at:"2999-01-01T00:00:00.000Z",reauthenticated_until:until,google_linked:false,sign_in_method:"email"}) : path === "/api/auth/step-up/email/request" ? json({sent:true,to:"o…@example.com"}) : ordinary(path,init));
 const open=vi.fn();
 vi.stubGlobal("open",open);
 app();
 const link=await screen.findByRole("link",{name:/Manage subscription/});
 const now=vi.spyOn(Date,"now");
 try {
  if(expiresWhileOpen) now.mockReturnValue(deadline);
  expect(fireEvent.click(link)).toBe(false);
  const dialog=await screen.findByRole("alertdialog");
  expect(screen.getByText("Billing",{selector:"h1"})).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button",{name:"Email me a link"}));
  await within(dialog).findByText(/o…@example.com/);
  until="2999-01-01T00:00:00.000Z";
  fireEvent.focus(window);
  fireEvent.click(await within(dialog).findByRole("button",{name:"Close"}));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(open).not.toHaveBeenCalled();
  expect(vi.mocked(fetch).mock.calls.some(([path])=>path === "/api/dashboard/billing/portal")).toBe(false);
  // A second, explicit click is left to the browser's native target=_blank navigation.
  const click=vi.fn((event:MouseEvent)=>{expect(event.defaultPrevented).toBe(false);event.preventDefault();});
  document.addEventListener("click",click,{once:true});
  fireEvent.click(link);
  expect(click).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
 } finally {
  now.mockRestore();
 }
});

it.each([undefined, "2999-01-01T00:00:00.000Z"])("keeps native new-tab navigation when confirmation is not known to be expired: %s", async until => {
 current.subscriptions=[{id:"11111111-1111-4111-8111-111111111111",source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status:"active",eligible_period_end:null,grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path === "/api/auth/session" ? json({account_id:id,vault_id:id,expires_at:"2999-01-01T00:00:00.000Z",reauthenticated_until:until}) : ordinary(path,init));
 app();
 const link=await screen.findByRole("link",{name:/Manage subscription/});
 const click=vi.fn((event:MouseEvent)=>{expect(event.defaultPrevented).toBe(false);event.preventDefault();});
 document.addEventListener("click",click,{once:true});
 fireEvent.click(link);
 expect(click).toHaveBeenCalledOnce();
 expect(screen.queryByRole("alertdialog")).toBeNull();
 expect(vi.mocked(fetch).mock.calls.some(([path])=>path === "/api/dashboard/billing/portal")).toBe(false);
});

it("offers Pro while Free has no payment deadline",async()=>{
 current.enforcement_enabled=false;
 current.subscriptions=[{id:"22222222-2222-4222-8222-222222222222",source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status:"canceled",eligible_period_end:null,grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 app();
 await screen.findByText("Free plan");
 expect(screen.queryByText("No subscription")).toBeNull();
 expect(screen.queryByText(/Trial ends|Platform access has ended/)).toBeNull();
 expect(screen.queryByText("Monthly subscription · Ended")).toBeNull();
 expect(screen.queryByRole("link",{name:/Manage subscription/})).toBeNull();
 expect(screen.getByRole("link",{name:"Get Pro"}).getAttribute("href")).toBe("/app/billing/pro");
});
it.each([
 {status:"active",paidUntil:"2026-11-11T00:00:00.000Z",deadline:"2026-11-14T00:00:00.000Z",dateLabel:"Renews on November 11, 2026"},
 {status:"active",paidUntil:"2026-10-10T00:00:00.000Z",deadline:"2026-10-13T00:00:00.000Z",dateLabel:"Valid until October 10, 2026"},
 {status:"past_due",paidUntil:"2026-10-01T00:00:00.000Z",deadline:"2026-10-04T00:00:00.000Z",dateLabel:"Valid until October 1, 2026"},
])("keeps grace hidden while showing plan, payment date and management: %j",async({status,paidUntil,deadline,dateLabel})=>{
 current.subscriptions=[{id:"11111111-1111-4111-8111-111111111111",source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status,eligible_period_end:paidUntil,grace_deadline:deadline,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 app();await screen.findByRole("link",{name:/Manage subscription/});
 expect(screen.queryByText(/Recover payment by/)).toBeNull();
 expect(screen.getByText("Free plan")).toBeTruthy();
 expect(screen.getByText("Pro plan (Monthly)")).toBeTruthy();
 expect(screen.getByText(dateLabel)).toBeTruthy();
 expect(screen.queryByText(/Trial ends|No subscription|No trial has been issued/)).toBeNull();
 expect(screen.queryByText(/Paddle shows your offer and total before you pay/)).toBeNull();
});

it.each([
 {status:"active",period:"2026-11-11T00:00:00.000Z",scheduledAction:null,unresolved:false,renews:true},
 {status:"active",period:"2026-11-11T00:00:00.000Z",scheduledAction:"cancel" as const,unresolved:false,renews:false},
 {status:"active",period:"2026-11-11T00:00:00.000Z",scheduledAction:"pause" as const,unresolved:false,renews:false},
 {status:"paused",period:"2026-11-11T00:00:00.000Z",scheduledAction:null,unresolved:false,renews:false},
 {status:"past_due",period:"2026-11-11T00:00:00.000Z",scheduledAction:null,unresolved:false,renews:false},
 {status:"trialing",period:"2026-11-11T00:00:00.000Z",scheduledAction:null,unresolved:false,renews:false},
 {status:"active",period:"2026-10-10T00:00:00.000Z",scheduledAction:null,unresolved:false,renews:false},
 {status:"active",period:summary.plan.server_time,scheduledAction:null,unresolved:false,renews:false},
 {status:"active",period:"2026-11-11T00:00:00.000Z",scheduledAction:null,unresolved:true,renews:false},
 {status:"active",period:null,scheduledAction:null,unresolved:false,renews:false},
])("labels only a confirmed future renewal as renewing: %j",async({status,period,scheduledAction,unresolved,renews})=>{
 const subscriptionId="11111111-1111-4111-8111-111111111111";
 current.plan={...current.plan,plan:"pro",connection_limit:null};
 current.subscriptions=[{id:subscriptionId,source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:renews ? "yearly" : "monthly",status,trial_end:status === "trialing" ? period : null,eligible_period_end:status === "trialing" ? null : period,grace_deadline:null,scheduled_action:scheduledAction,scheduled_effective_at:scheduledAction ? period : null,unresolved}];
 app();await screen.findByRole("link",{name:"Manage subscription via Paddle (opens in a new tab)"});
 expect(screen.getByText(`Pro plan (${renews ? "Annual" : "Monthly"})`)).toBeTruthy();
 expect(screen.queryByText(/^(Annual|Monthly|Pro plan)$/)).toBeNull();
 expect(screen.queryByText(/Renews on/) !== null).toBe(renews);
 expect(screen.queryByText(/Valid until/) !== null).toBe(period !== null && !renews && status !== "trialing");
 expect(screen.queryByText(/Trial until/) !== null).toBe(period !== null && status === "trialing");
 if(status === "trialing" && period !== null) expect(screen.getByText("Trial until November 11, 2026")).toBeTruthy();
 expect(screen.queryByText(/Billed through Paddle|Subscription reference|Current|Payment overdue|Awaiting confirmation|connected sources|sources used/)).toBeNull();
 expect(screen.queryByText(subscriptionId)).toBeNull();
 expect(screen.queryByText(/Renewal ends/)).toBeNull();
 if(scheduledAction === "pause") expect(screen.getByText("Pauses on November 11, 2026")).toBeTruthy();
 if(unresolved) expect(screen.getByText("Billing is still being checked. Contact support if this continues.")).toBeTruthy();
});

it("offers only Get Pro when there is no subscription or payment history",async()=>{
 app();
 await screen.findByText("Free plan");
 expect(screen.queryByText("No subscription")).toBeNull();
 expect(screen.getByText("0 of 3 sources used")).toBeTruthy();
 expect(screen.getByRole("link",{name:"Get Pro"})).toBeTruthy();
 expect(screen.queryByRole("link",{name:/Manage subscription/})).toBeNull();
 expect(screen.queryByRole("button",{name:"Payment history in Paddle"})).toBeNull();
});
it("shows the user's transactions without a Paddle history button after cancellation",async()=>{
 current.subscriptions=[];
 current.transactions=[{id:"55555555-5555-4555-8555-555555555555",source:"paddle",interval:"monthly",invoice_available:true,subscription_id:null,created_at:"2026-10-11T00:00:00.000Z",updated_at:"2026-10-11T00:00:00.000Z",collected_at:"2026-10-11T00:00:00.000Z",currency:"USD",purchase_amount:"1000",payable_amount:"1089",collected_amount:"1089",outcome:"paid"}];
 app();
 await screen.findByText("$10.00");
 expect(screen.queryByText("55555555-5555-4555-8555-555555555555")).toBeNull();
 expect(screen.queryByRole("link",{name:/Manage subscription/})).toBeNull();
 expect(screen.queryByRole("button",{name:"Payment history in Paddle"})).toBeNull();
});
it("offers only Manage subscription for managing an active subscription",async()=>{
 const subscriptionId="33333333-3333-4333-8333-333333333333";
 current.subscriptions=[{id:subscriptionId,source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status:"active",eligible_period_end:"2026-11-11T00:00:00.000Z",grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 app();
 const link=await screen.findByRole("link",{name:/Manage subscription/});
 expect(link.getAttribute("href")).toBe("/api/dashboard/billing/portal");
 expect(screen.queryByRole("button",{name:"Cancel subscription"})).toBeNull();
});
it("keeps Billing separate from account settings and exposes it in the account menu",async()=>{
 app("/app/account");
 await screen.findByRole("heading",{name:"Settings"});
 expect(screen.queryByRole("button",{name:"Buy for a month"})).toBeNull();
 expect(screen.queryByRole("link",{name:"Open Billing"})).toBeNull();
 fireEvent.pointerDown(screen.getByRole("button",{name:"Account menu"}),{button:0,ctrlKey:false,pointerType:"mouse"});
 expect((await screen.findByRole("menuitem",{name:"Billing"})).getAttribute("href")).toBe("/app/billing");
});
it("refreshes Pro expiry back to Free while billing is open without a pending checkout", async () => {
 vi.useFakeTimers();
 current.plan={...current.plan,plan:"pro",connection_limit:null,effective_until:"2026-10-11T00:00:05.000Z",next_change_at:"2026-10-11T00:00:05.000Z"};
 app();
 await vi.waitFor(()=>expect(screen.getByText("Pro plan")).toBeTruthy());
 expect(screen.queryByText(/sources used|connected sources|Unlimited/)).toBeNull();
 expect(screen.getByText("No subscription")).toBeTruthy();
 current.plan={...summary.plan};
 await act(()=>vi.advanceTimersByTimeAsync(5_000));
 expect(screen.getByText("Free plan")).toBeTruthy();
 expect(screen.getByText("0 of 3 sources used")).toBeTruthy();
 expect(screen.queryByText("No subscription")).toBeNull();
 expect(screen.queryByText(/Platform access has ended|Trial ends/)).toBeNull();
});

it.each([false, true])("shows manual Pro terms without a recurring interval or provider management: indefinite=%s", async (indefinite) => {
 current.plan={...current.plan,plan:"pro",connection_limit:null};
 current.subscriptions=[{id:"44444444-4444-4444-8444-444444444444",source:"manual",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:indefinite ? null : "2026-11-11T00:00:00.000Z",indefinite,manual:{revoked_at:null}}];
 app(); await screen.findByText(indefinite ? "Lifetime" : "Expires on November 11, 2026");
 expect(screen.getByText("Pro plan")).toBeTruthy();
 expect(screen.queryByText(/Manual Pro|Subscription reference|44444444-4444-4444-8444-444444444444/)).toBeNull();
 expect(screen.queryByRole("link",{name:/Manage subscription/})).toBeNull();
 expect(screen.queryByRole("button",{name:"Buy for a month"})).toBeNull();
});

it.each(["pending", "failed", "paid", "canceled", "checking"] as const)("shows only paid and failed purchases: %s", async outcome => {
 current.transactions=[{id:"66666666-6666-4666-8666-666666666666",source:"paddle",interval:"monthly",invoice_available:outcome === "paid",subscription_id:null,created_at:"2026-10-11T00:00:00.000Z",updated_at:"2026-10-11T00:00:00.000Z",collected_at:null,currency:"JPY",purchase_amount:"1001",payable_amount:"1101",collected_amount:"0",outcome}];
 app(); await screen.findByRole("heading",{name:"Recent transactions"});
 if(outcome === "paid" || outcome === "failed") {
   expect(screen.getByText(outcome)).toBeTruthy();
   expect(screen.getByText("¥1,001")).toBeTruthy();
 } else expect(screen.getByText("No transactions yet.")).toBeTruthy();
 expect(screen.queryByText(/Purchase|Payable|Collected|Checking payment details|Payment pending|Canceled/)).toBeNull();
});
it("keeps unknown purchase amounts unknown for a failed payment", async () => {
 current.transactions=[{id:"77777777-7777-4777-8777-777777777777",source:"paddle",interval:null,invoice_available:false,subscription_id:null,created_at:"2026-10-11T00:00:00.000Z",updated_at:"2026-10-11T00:00:00.000Z",collected_at:null,currency:"USD",purchase_amount:null,payable_amount:null,collected_amount:null,outcome:"failed"}];
 app(); await screen.findByText("failed");
 expect(screen.getByText("—")).toBeTruthy();
 expect(screen.getByText("Pro")).toBeTruthy();
 expect(screen.queryByText(/\$0.00/)).toBeNull();
});

it("renders exact zero-decimal purchase in its payment currency",async()=>{
 current.transactions=[{id,source:"paddle",interval:"monthly",invoice_available:true,subscription_id:null,created_at:"2026-10-15T00:00:00.000Z",updated_at:"2026-10-15T00:00:00.000Z",collected_at:"2026-10-15T00:00:00.000Z",currency:"JPY",purchase_amount:"15000",payable_amount:"15000",collected_amount:"15000",outcome:"paid"}];
 app();
 expect(await screen.findByText("¥15,000")).toBeTruthy();
 expect(screen.queryByText(/¥150\.00/)).toBeNull();
});


it("links Free to comparison and keeps technical checkout management off Billing", async()=>{
 current.checkout={state:"ready",attempt_id:id,reference:id,interval:"monthly",transaction_id:"txn_internal"};
 app();expect((await screen.findByRole("link",{name:"Get Pro"})).getAttribute("href")).toBe("/app/billing/pro");
 expect(screen.queryByText(/Ready to pay|Confirming payment|txn_internal/)).toBeNull();
 expect(screen.queryByRole("button",{name:/Continue to payment|Cancel checkout|Buy for/})).toBeNull();
});

it("confirms identity on the portal landing and waits for an explicit continuation", async () => {
 let until="2000-01-01T00:00:00.000Z";
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path === "/api/auth/session" ? json({account_id:id,vault_id:id,expires_at:"2999-01-01T00:00:00.000Z",reauthenticated_until:until,google_linked:false,sign_in_method:"email"}) : path === "/api/auth/step-up/email/request" ? json({sent:true,to:"o…@example.com"}) : ordinary(path,init));
 app("/app/billing/portal");
 fireEvent.click(await screen.findByRole("button",{name:"Email me a link"}));
 await screen.findByText(/o…@example.com/);
 expect(screen.queryByRole("link",{name:"Continue to Paddle"})).toBeNull();
 until="2999-01-01T00:00:00.000Z";
 fireEvent.focus(window);
 const link=await screen.findByRole("link",{name:"Continue to Paddle"});
 expect(link.getAttribute("href")).toBe("/api/dashboard/billing/portal");
 expect(vi.mocked(fetch).mock.calls.some(([path])=>path === "/api/dashboard/billing/portal")).toBe(false);
});

it("does not replay portal navigation when an already confirmed session resumes", async () => {
 app("/app/billing/portal");
 const link=await screen.findByRole("link",{name:"Continue to Paddle"});
 expect(link.getAttribute("href")).toBe("/api/dashboard/billing/portal");
 expect(vi.mocked(fetch).mock.calls.some(([path])=>path === "/api/dashboard/billing/portal")).toBe(false);
});


it.each(["monthly", "yearly"] as const)("uses the separate confirmed trial end for %s",async interval=>{
 current.plan={...current.plan,plan:"pro",connection_limit:null};
 current.subscriptions=[{id:"11111111-1111-4111-8111-111111111111",source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval,status:"trialing",trial_end:"2026-11-11T00:00:00.000Z",eligible_period_end:"2027-10-01T00:00:00.000Z",grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 app();expect(await screen.findByText("Trial until November 11, 2026")).toBeTruthy();
 expect(screen.queryByText(/Renews on|Valid until|Billing is still being checked/)).toBeNull();
});
it("does not display a paid period as an unconfirmed trial end",async()=>{
 current.subscriptions=[{id:"11111111-1111-4111-8111-111111111111",source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status:"trialing",trial_end:null,eligible_period_end:"2027-10-01T00:00:00.000Z",grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:true}];
 app();await screen.findByText("Billing is still being checked. Contact support if this continues.");
 expect(screen.queryByText(/Trial until|Renews on|Valid until/)).toBeNull();
});
