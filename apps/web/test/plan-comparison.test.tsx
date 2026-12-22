// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, RouterContextProvider, createMemoryHistory } from "@tanstack/react-router";
import type { BillingSummaryWire, BillingPricesResponseWire } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";
import { PlanComparison } from "../src/billing/PlanComparison.js";
import { copy } from "../src/copy.js";
import type { Paddle } from "../src/billing/paddle.js";
const id="b2f1e1a4-0000-4000-8000-000000000001";
const txn="txn_01h00000000000000000000000";
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
let current:BillingSummaryWire;
let preview:BillingPricesResponseWire;
let event:(event:{name:string})=>void;
const paddle:Paddle={Environment:{set:vi.fn()},Initialize:vi.fn(options=>{event=options.eventCallback;}),Checkout:{open:vi.fn(),close:vi.fn()}};
beforeEach(()=>{
 vi.clearAllMocks();vi.stubGlobal("Paddle",paddle);vi.stubGlobal("scrollTo",()=>{});
 vi.mocked(paddle.Checkout.close).mockImplementation(()=>event({name:"checkout.closed"}));
 document.cookie="session_csrf=test-token; path=/";
 current={enforcement_enabled:false,plan:{plan:"free",connection_limit:3,connection_usage:0,over_limit:false,effective_until:null,next_change_at:null,server_time:"2026-10-11T00:00:00.000Z"},subscriptions:[],checkout:{state:"none",attempt_id:null,reference:null,interval:null,transaction_id:null},transactions:[],permitted_intervals:["monthly","yearly"]};
 preview={environment:"sandbox",currency:"USD",location:{country_code:"US",postal_code:null},offers:[{interval:"yearly",offer_id:"a".repeat(64),price_id:"pri_year",product_id:"pro_1",subtotal:"10000",formatted_subtotal:"$100.00"},{interval:"monthly",offer_id:"b".repeat(64),price_id:"pri_month",product_id:"pro_1",subtotal:"1234",formatted_subtotal:"$12.34"}]};
 vi.stubGlobal("fetch",vi.fn(async(path,init)=>{
  if(path==="/api/auth/session")return json({account_id:id,vault_id:id,expires_at:"2027-01-01T00:00:00.000Z"});
  if(path==="/api/dashboard/account")return json({email:"owner@example.com",connected_since:"2026-10-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:"2026-10-01T00:00:00.000Z"});
  if(path==="/api/dashboard/account/plan-choice")return json({plan_choice_completed_at:"2026-10-01T00:00:00.000Z",plan:current.plan});
  if(path==="/api/dashboard/billing")return json(current);
  if(path==="/api/dashboard/billing/prices")return json(preview);
  if(path==="/api/dashboard/billing/checkout")return json({state:"ready",attempt_id:id,transaction_id:txn,environment:"sandbox",client_token:"test_public",offer:{...preview,offers:preview.offers.filter(offer=>offer.interval===JSON.parse(String(init?.body)).interval)}});
  if(path==="/api/dashboard/connections")return json({connections:[],plan:current.plan,vault:{line:{kind:"cold"},poll_interval_seconds:45}});
  if(path==="/api/dashboard/devices")return json({devices:[],setup_codes:[]});
  return json({error:"not_found"},404);
 }));
});
afterEach(()=>{cleanup();vi.useRealTimers();vi.unstubAllGlobals();document.cookie="session_csrf=; Max-Age=0; path=/";});
function app(path="/app/billing/pro") {const queryClient=createQueryClient();queryClient.setDefaultOptions({queries:{retry:false}});const router=createAppRouter(queryClient,{history:createMemoryHistory({initialEntries:[path]})});render(<QueryClientProvider client={queryClient}><RouterProvider router={router}/></QueryClientProvider>);return {queryClient,router};}
it.each(["free","pro"] as const)("shows only a skeleton until the initial billing read confirms %s",async(plan)=>{
 current.plan={...current.plan,plan,connection_limit:plan==="pro" ? null : 3};
 let finish!:(response:Response)=>void;const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/dashboard/billing" ? new Promise(resolve=>{finish=resolve;}) : ordinary(path,init));
 comparison({onFree:vi.fn(),onContinue:vi.fn()});
 await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
 expect(screen.getByRole("status").textContent).toBe(copy.loading);
 expect(screen.getByRole("status").closest('[aria-busy="true"]')).not.toBeNull();
 expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();
 expect(screen.queryByRole("heading",{name:"Pro"})).toBeNull();
 expect(screen.queryByRole("group",{name:"Billing interval"})).toBeNull();
 expect(screen.queryByRole("button")).toBeNull();
 await act(async()=>finish(json(current)));
 await screen.findByRole("heading",{name:plan==="pro" ? copy.billing.currentPlan : "Free"});
 expect(screen.queryByText(copy.loading)).toBeNull();
 if(plan==="pro")expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();
});
it("keeps tariffs hidden after an initial billing error and allows a fresh read",async()=>{
 let failed=true;const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/dashboard/billing"&&failed ? json({error:"internal_error",message:"Private error"},503) : ordinary(path,init));
 comparison({onFree:vi.fn()});await screen.findByRole("alert");
 expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();
 expect(screen.queryByRole("button",{name:"Stay on Free"})).toBeNull();
 expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
 failed=false;fireEvent.click(screen.getByRole("button",{name:"Try again"}));
 await screen.findByRole("heading",{name:"Free"});
});
it("loads the price, billing total and tax note together",async()=>{
 let finish!:(response:Response)=>void;const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/dashboard/billing/prices" ? new Promise(resolve=>{finish=resolve;}) : ordinary(path,init));
 app();await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
 const placeholder=screen.getByText("Excluding VAT. Final total calculated at checkout.");
 expect(placeholder.getAttribute("aria-hidden")).toBe("true");
 expect(placeholder.closest('[aria-live="polite"]')?.getAttribute("aria-busy")).toBe("true");
 expect(screen.queryByText("$8.33 / month")).toBeNull();
 await act(async()=>finish(json(preview)));
 await screen.findByText("$8.33 / month");
 expect(screen.getByText("$100.00 billed annually")).toBeTruthy();
 const note=screen.getByText("Excluding VAT. Final total calculated at checkout.");
 expect(note.hasAttribute("aria-hidden")).toBe(false);
 expect(note.closest('[aria-live="polite"]')?.getAttribute("aria-busy")).toBe("false");
});
it("defaults to Annual and displays annual subtotal and monthly equivalent without an approximation label",async()=>{
 app(); expect(await screen.findByRole("radio",{name:"Annual"})).toHaveProperty("checked",true);
 await screen.findByText("$8.33 / month");
 expect(screen.getByRole("group",{name:"Billing interval"})).toBeTruthy();
 expect(screen.queryByText(/Approximately/)).toBeNull();
 expect(screen.getByText("$100.00 billed annually")).toBeTruthy();
 expect(screen.getByText("Excluding VAT. Final total calculated at checkout.")).toBeTruthy();
 expect(screen.getByRole("button",{name:"Stay on Free"}).hasAttribute("disabled")).toBe(false);
 expect(screen.queryByText(/savings|priority|SLA/i)).toBeNull();
});
it.each([
 ["JPY","1001",/¥83 \/ month/,"¥1,001 billed annually"],
 ["KWD","10001",/KWD\s*0.833 \/ month/,/KWD\s*10.001 billed annually/],
 ["USD","10002","$8.34 / month","$100.02 billed annually"],
 ["USD","12000","$10.00 / month","$120.00 billed annually"],
 ["USD","900719925474100200","$750,599,937,895,083.50 / month","$9,007,199,254,741,002.00 billed annually"],
] as const)("rounds %s annual minor units exactly once: %s",async(currency,subtotal,equivalent,total)=>{
 preview.currency=currency;preview.offers[0]!.subtotal=subtotal;app();
 await screen.findByText(equivalent);expect(screen.getByText(total)).toBeTruthy();
});
it("loads both intervals once even when Monthly is chosen before prices arrive",async()=>{
 let finish!:(response:Response)=>void;
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>{
  if(path!=="/api/dashboard/billing/prices")return ordinary(path,init);
  expect(JSON.parse(String(init?.body))).toEqual({intervals:["monthly","yearly"]});
  return new Promise(resolve=>{finish=resolve;});
 });
 app();await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
 expect(screen.getByRole("button",{name:"Stay on Free"}).hasAttribute("disabled")).toBe(false);
 fireEvent.click(screen.getByRole("radio",{name:"Monthly"}));
 await act(async()=>finish(json(preview)));
 await screen.findByText("$12.34 / month");
 expect(screen.queryByText(/billed annually/)).toBeNull();
 expect(screen.getByText("$12.34 / month")).toBeTruthy();
 fireEvent.click(screen.getByRole("radio",{name:"Annual"}));
 expect(screen.getByText("$100.00 billed annually")).toBeTruthy();
 fireEvent.click(screen.getByRole("radio",{name:"Monthly"}));
 expect(screen.getByText("$12.34 / month")).toBeTruthy();
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>String(path).endsWith("/prices"))).toHaveLength(1);
});
it("requests only permitted intervals while switching remains local",async()=>{
 current.permitted_intervals=["monthly"];
 app();await screen.findByText("Payments are currently unavailable. Please try again later.");
 fireEvent.click(screen.getByRole("radio",{name:"Monthly"}));
 await screen.findByText("$12.34 / month");
 const calls=vi.mocked(fetch).mock.calls.filter(([path])=>String(path).endsWith("/prices"));
 expect(calls).toHaveLength(1);
 expect(JSON.parse(String(calls[0]![1]?.body))).toEqual({intervals:["monthly"]});
});
it("keeps Free available while prices fail, and Retry requests a fresh trusted price",async()=>{
 const ordinary=vi.mocked(fetch).getMockImplementation()!;let refused=true;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/dashboard/billing/prices"&&refused ? json({error:"billing_provider_unavailable",message:"Private provider details"},503) : ordinary(path,init));
 app();await screen.findByRole("alert");
 expect(screen.queryByText(/Private provider|\$8/)).toBeNull();
 expect(screen.getByRole("button",{name:"Get Pro"}).hasAttribute("disabled")).toBe(true);
 expect(screen.getByRole("button",{name:"Stay on Free"}).hasAttribute("disabled")).toBe(false);
 refused=false;fireEvent.click(screen.getByRole("button",{name:"Try again"}));
 await screen.findByText("$8.33 / month");
 expect(screen.getByRole("button",{name:"Get Pro"}).hasAttribute("disabled")).toBe(false);
});
it("uses only the server-created transaction, renders a changed offer before opening, and revalidates after close",async()=>{
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>{
  if(path!=="/api/dashboard/billing/checkout")return ordinary(path,init);
  expect(JSON.parse(String(init?.body))).toEqual({interval:"yearly"});
  current.checkout={state:"ready",attempt_id:id,reference:null,interval:"yearly",transaction_id:"txn_stored"};
  return json({state:"ready",attempt_id:id,transaction_id:txn,environment:"sandbox",client_token:"test_public",offer:{...preview,offers:[{...preview.offers[0],subtotal:"12000"}]}});
 });
 vi.mocked(paddle.Checkout.open).mockImplementation(()=>{expect(screen.getByText("$120.00 billed annually")).toBeTruthy();});
 app();await screen.findByText("$8.33 / month");
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalledExactlyOnceWith({transactionId:txn}));
 await screen.findByRole("button",{name:"Get Pro"});
 await act(async()=>event({name:"checkout.closed"}));
 expect(document.activeElement).toBe(screen.getByRole("button",{name:"Get Pro"}));
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalledTimes(2));
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>path==="/api/dashboard/billing/checkout")).toHaveLength(2);
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>String(path).endsWith("/cancel"))).toHaveLength(0);
 expect(screen.queryByRole("button",{name:/Continue to payment|Cancel checkout/})).toBeNull();
 expect(sessionStorage.length).toBe(0);expect(localStorage.length).toBe(0);
 fireEvent.click(screen.getByRole("radio",{name:"Monthly"}));
 expect(screen.getByText("$12.34 / month")).toBeTruthy();
 fireEvent.click(screen.getByRole("radio",{name:"Annual"}));
 expect(screen.getByText("$120.00 billed annually")).toBeTruthy();
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>String(path).endsWith("/prices"))).toHaveLength(1);
});
it("refreshes both prices if checkout changes currency without mixing cached amounts",async()=>{
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 const fresh={...preview,currency:"JPY",location:{country_code:"JP",postal_code:null},offers:preview.offers.map(offer=>({...offer,subtotal:offer.interval==="yearly" ? "12000" : "1500"}))};
 let purchased=false;
 vi.mocked(fetch).mockImplementation(async(path,init)=>{
  if(path==="/api/dashboard/billing/prices" && purchased)return json(fresh);
  if(path==="/api/dashboard/billing/checkout"){
   purchased=true;
   return json({state:"ready",attempt_id:id,transaction_id:txn,environment:"sandbox",client_token:"test_public",offer:{...fresh,offers:[fresh.offers[0]]}});
  }
  return ordinary(path,init);
 });
 vi.mocked(paddle.Checkout.open).mockImplementation(()=>{expect(screen.getByText("¥12,000 billed annually")).toBeTruthy();});
 app();await screen.findByText("$8.33 / month");
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalled());
 await screen.findByText("¥1,000 / month");
 fireEvent.click(screen.getByRole("radio",{name:"Monthly"}));
 expect(screen.getByText("¥1,500 / month")).toBeTruthy();
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>String(path).endsWith("/prices"))).toHaveLength(2);
});
it("switches an existing ready checkout through the server rather than opening its stored ID",async()=>{
 current.checkout={state:"ready",attempt_id:id,reference:null,interval:"monthly",transaction_id:"txn_stale"};
 app();await screen.findByText("$8.33 / month");
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalledExactlyOnceWith({transactionId:txn}));
 const call=vi.mocked(fetch).mock.calls.find(([path])=>path==="/api/dashboard/billing/checkout")!;
 expect(JSON.parse(String(call[1]?.body))).toEqual({interval:"yearly"});
});
it("closes checkout on completion, focuses confirmation and waits for server confirmation before continuing",async()=>{
 const {queryClient}=app();await screen.findByText("$8.33 / month");
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalled());
 await act(async()=>event({name:"checkout.payment.initiated"}));
 expect(paddle.Checkout.close).not.toHaveBeenCalled();
 await act(async()=>event({name:"checkout.completed"}));
 expect(paddle.Checkout.close).toHaveBeenCalledExactlyOnceWith();
 await screen.findByText("Checking payment…");
 expect(screen.queryByText("Welcome to Pro")).toBeNull();
 expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
 expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();
 expect(screen.queryByRole("group",{name:"Billing interval"})).toBeNull();
 expect(screen.queryByRole("button",{name:"Stay on Free"})).toBeNull();
 expect(screen.queryByRole("button",{name:"Continue"})).toBeNull();
 expect(document.activeElement).toBe(screen.getByText("Checking payment…").closest('[role="status"]'));
 await act(()=>queryClient.invalidateQueries({queryKey:["billing"]}));
 expect(screen.getByText("Checking payment…")).toBeTruthy();
 expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();
 current.checkout={...current.checkout,state:"none",attempt_id:id,transaction_id:txn};
 await act(async()=>{
  await queryClient.invalidateQueries({queryKey:["billing"]});
  await new Promise(resolve=>setTimeout(resolve,10));
 });
 expect(screen.queryByText("Checking payment…")).not.toBeNull();
 expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
 current.plan={...current.plan,plan:"pro",connection_limit:null};
 await act(()=>queryClient.invalidateQueries({queryKey:["billing"]}));
 await screen.findByText("Welcome to Pro");
 expect(screen.queryByRole("button",{name:"Stay on Free"})).toBeNull();
 expect(screen.queryByText("Checking payment…")).toBeNull();
 fireEvent.click(screen.getByRole("button",{name:"Continue"}));
 await screen.findByRole("heading",{name:"Sources"});
 expect(paddle.Checkout.close).toHaveBeenCalledTimes(1);
});
it("shows confirmed Pro when the server updates before checkout completion and close",async()=>{
 const {queryClient}=app();await screen.findByText("$8.33 / month");
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalled());
 current.plan={...current.plan,plan:"pro",connection_limit:null};
 await act(()=>queryClient.invalidateQueries({queryKey:["billing"]}));
 await screen.findByText("Welcome to Pro");
 await act(async()=>event({name:"checkout.completed"}));
 await act(async()=>event({name:"checkout.closed"}));
 expect(screen.queryByText("Checking payment…")).toBeNull();
 expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();
 expect(screen.getByRole("button",{name:"Continue"})).toBeTruthy();
});
it("retains confirmation after a failed status read and lets an explicit retry recover",async()=>{
 const ordinary=vi.mocked(fetch).getMockImplementation()!;let readFails=false;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/dashboard/billing"&&readFails ? json({error:"internal_error",message:"Private error"},503) : ordinary(path,init));
 app();await screen.findByText("$8.33 / month");
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalled());
 readFails=true;await act(async()=>event({name:"checkout.completed"}));
 await screen.findByRole("button",{name:"Check status"});
 expect(screen.getByText("Checking payment…")).toBeTruthy();
 expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
 readFails=false;current.plan={...current.plan,plan:"pro",connection_limit:null};
 fireEvent.click(screen.getByRole("button",{name:"Check status"}));
 await screen.findByText("Welcome to Pro");
 expect(screen.queryByRole("button",{name:"Check status"})).toBeNull();
});
it.each(["pending","unresolved","operator"])("waits without competing purchases for %s, with prolonged support",async(state)=>{
 vi.useFakeTimers();
 if(state==="operator")current.purchase_checking=true;
 else current.checkout={state:state as "pending"|"unresolved",attempt_id:id,reference:id,interval:"monthly",transaction_id:null};
 app();await vi.waitFor(()=>expect(screen.getByText("Checking payment…")).toBeTruthy());
 expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
 await act(()=>vi.advanceTimersByTimeAsync(120_000));
 expect(screen.getByText(/Contact support.*before trying another purchase/)).toBeTruthy();
 expect(screen.getByRole("button",{name:"Check status"})).toBeTruthy();
 expect(vi.mocked(fetch).mock.calls.filter(([path,init])=>String(path).endsWith("/checkout")&&init?.method==="POST")).toHaveLength(0);
});
it("leaves a known refused purchase retryable through fresh server validation",async()=>{
 const ordinary=vi.mocked(fetch).getMockImplementation()!;let refused=true;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/dashboard/billing/checkout"&&refused ? json({error:"billing_checkout_refused",message:"Not displayed"},503) : ordinary(path,init));
 app();await screen.findByText("$8.33 / month");fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await screen.findByRole("alert");expect(screen.queryByText("Checking payment…")).toBeNull();
 refused=false;fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalledExactlyOnceWith({transactionId:txn}));
});
it("treats a lost checkout response as uncertain and does not issue another purchase",async()=>{
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>{if(path==="/api/dashboard/billing/checkout")throw new TypeError("Offline");return ordinary(path,init);});
 app();await screen.findByText("$8.33 / month");fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await screen.findByText("Checking payment…");expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();expect(paddle.Checkout.open).not.toHaveBeenCalled();
});
it.each(["paused","past_due","active"])("sends existing Paddle %s obligations to Billing recovery",async(status)=>{
 current.subscriptions=[{id,source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status,eligible_period_end:null,grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 app();await screen.findByText(/existing Paddle subscription needs billing management/);
 expect(screen.getByRole("link",{name:"Open Billing"}).getAttribute("href")).toBe("/app/billing");
 expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();expect(screen.queryByRole("button",{name:/pause/i})).toBeNull();
});
it("keeps unavailable prices empty while Free can enter Sources without restarting setup",async()=>{
 current.permitted_intervals=[];const {router}=app();
 await screen.findByText("Payments are currently unavailable. Please try again later.");
 expect(screen.queryByText(/\$[0-9]/)).toBeNull();
 fireEvent.click(screen.getByRole("button",{name:"Stay on Free"}));
 await vi.waitFor(()=>expect(router.state.location.href).toBe("/?view=sources"));
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>String(path).endsWith("/cancel"))).toHaveLength(0);
});
it("routes over-limit Free to the explicit selector without selecting or disconnecting",async()=>{
 current.plan.over_limit=true;const {router}=app();await screen.findByRole("button",{name:"Stay on Free"});
 fireEvent.click(screen.getByRole("button",{name:"Stay on Free"}));
 await vi.waitFor(()=>expect(router.state.location.pathname).toBe("/sources/select"));
 expect(vi.mocked(fetch).mock.calls.filter(([,init])=>init?.method==="DELETE")).toHaveLength(0);
});
it("refuses arbitrary Sources hints while the closed literal bypasses untouched setup",async()=>{
 const {router}=app("/app/?view=https%3A%2F%2Fforeign.test");
 await vi.waitFor(()=>expect(router.state.location.pathname).toBe("/start"));
 expect(router.state.location.search).not.toHaveProperty("view","https://foreign.test");
});
it("does not open a remembered transaction when fresh validation is unavailable",async()=>{
 current.checkout={state:"ready",attempt_id:id,reference:null,interval:"yearly",transaction_id:"txn_stale"};
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/dashboard/billing/checkout" ? json({error:"billing_provider_unavailable",message:"Unavailable"},503) : ordinary(path,init));
 app();await screen.findByText("$8.33 / month");fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));await screen.findByRole("alert");
 expect(paddle.Checkout.open).not.toHaveBeenCalled();
});
it("waits when interval replacement returns pending instead of opening another checkout",async()=>{
 current.checkout={state:"ready",attempt_id:id,reference:null,interval:"monthly",transaction_id:"txn_previous"};
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>{
  if(path!=="/api/dashboard/billing/checkout")return ordinary(path,init);
  current.checkout={...current.checkout,state:"pending",transaction_id:null};
  return json({state:"pending",attempt_id:id,retry_after_seconds:5},202);
 });
 app();await screen.findByText("$8.33 / month");fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));await screen.findByText("Checking payment…");
 expect(paddle.Checkout.open).not.toHaveBeenCalled();expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
});
it("keeps a failed SDK open retryable through the checkout API",async()=>{
 vi.mocked(paddle.Checkout.open).mockImplementationOnce(()=>{throw Error("SDK fixture failure");});
 app();await screen.findByText("$8.33 / month");fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));await screen.findByRole("alert");
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalledTimes(2));
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>path==="/api/dashboard/billing/checkout")).toHaveLength(2);
});
it("polls only visibly and keeps support/recovery state after the deadline",async()=>{
 vi.useFakeTimers();current.checkout={state:"pending",attempt_id:id,reference:id,interval:"yearly",transaction_id:null};
 app();await vi.waitFor(()=>expect(screen.getByText("Checking payment…")).toBeTruthy());
 const reads=()=>vi.mocked(fetch).mock.calls.filter(([path])=>path==="/api/dashboard/billing").length;
 vi.spyOn(document,"visibilityState","get").mockReturnValue("hidden");const before=reads();
 await act(()=>vi.advanceTimersByTimeAsync(120_000));expect(reads()).toBe(before);
 expect(screen.getByText(/Contact support.*before trying another purchase/)).toBeTruthy();
 vi.spyOn(document,"visibilityState","get").mockReturnValue("visible");await act(()=>vi.advanceTimersByTimeAsync(5_000));expect(reads()).toBeGreaterThan(before);
});

function comparison(props: Parameters<typeof PlanComparison>[0]) {
 const queryClient=createQueryClient();queryClient.setDefaultOptions({queries:{retry:false}});
 const router=createAppRouter(queryClient,{history:createMemoryHistory({initialEntries:["/app/billing/pro"]})});
 const tree=(next: typeof props)=><QueryClientProvider client={queryClient}><RouterContextProvider router={router}><PlanComparison {...next}/></RouterContextProvider></QueryClientProvider>;
 const mounted=render(tree(props));return {rerender:(next: typeof props)=>mounted.rerender(tree(next))};
}
it.each(["manual","paid"])("shows effective %s Pro and supplies Continue in reusable onboarding mode",async(source)=>{
 current.plan={...current.plan,plan:"pro",connection_limit:null};
 if(source==="manual")current.subscriptions=[{id,source:"manual",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:true,manual:{revoked_at:null}}];
 else current.subscriptions=[{id,source:"paddle",plan:"pro",created_at:"2026-10-01T00:00:00.000Z",starts_at:"2026-10-01T00:00:00.000Z",expires_at:null,indefinite:false,interval:"monthly",status:"active",eligible_period_end:"2026-11-01T00:00:00.000Z",grace_deadline:null,scheduled_action:null,scheduled_effective_at:null,unresolved:false}];
 const onFree=vi.fn(),onContinue=vi.fn();comparison({onFree,onContinue});
 await screen.findByText("Welcome to Pro");expect(screen.queryByRole("button",{name:"Stay on Free"})).toBeNull();
 expect(screen.queryByText(/existing Paddle subscription needs billing management/)).toBeNull();
 expect(screen.queryByRole("link",{name:"Open Billing"})).toBeNull();
 fireEvent.click(screen.getByRole("button",{name:"Continue"}));expect(onContinue).toHaveBeenCalledExactlyOnceWith();expect(onFree).not.toHaveBeenCalled();
 expect(screen.queryByRole("heading",{name:"Free"})).toBeNull();
 expect(screen.queryByRole("group",{name:"Billing interval"})).toBeNull();
 expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>String(path).endsWith("/prices"))).toHaveLength(1);
});
it("discards an old pricing context and sends only the current validated location on Buy",async()=>{
 let finish!:(response:Response)=>void;
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>{
  const body=init?.body ? JSON.parse(String(init.body)) : null;
  if(path==="/api/dashboard/billing/prices" && body.location.country_code==="US")return new Promise(resolve=>{finish=resolve;});
  if(path==="/api/dashboard/billing/prices")return json({...preview,currency:"JPY",location:{country_code:"JP",postal_code:null},offers:[{...preview.offers[0],subtotal:"1001"}]});
  if(path==="/api/dashboard/billing/checkout")expect(body).toEqual({interval:"yearly",location:{country_code:"JP"}});
  return ordinary(path,init);
 });
 const onFree=vi.fn();const mounted=comparison({onFree,location:{country_code:"US"}});
 await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
 mounted.rerender({onFree,location:{country_code:"JP"}});await screen.findByText("¥83 / month");
 await act(async()=>finish(json(preview)));expect(screen.queryByText(/\$100.00/)).toBeNull();
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalled());
});
it("does not open a checkout response belonging to a superseded context",async()=>{
 let finish!:(response:Response)=>void;const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/dashboard/billing/checkout" ? new Promise(resolve=>{finish=resolve;}) : ordinary(path,init));
 const onFree=vi.fn();const mounted=comparison({onFree,location:{country_code:"US"}});await screen.findByText("$8.33 / month");
 fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
 mounted.rerender({onFree,location:{country_code:"JP"}});
 await act(async()=>finish(json({state:"ready",attempt_id:id,transaction_id:txn,environment:"sandbox",client_token:"test_public",offer:preview})));
 expect(paddle.Checkout.open).not.toHaveBeenCalled();
});
it("does not use stale ready facts to clear an unknown purchase before readback succeeds",async()=>{
 current.checkout={state:"ready",attempt_id:id,reference:null,interval:"monthly",transaction_id:"txn_old"};
 let purchasing=false;const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>{
  if(path==="/api/dashboard/billing/checkout"){purchasing=true;throw new TypeError("Lost replacement response");}
  if(path==="/api/dashboard/billing"&&purchasing)return new Promise(()=>{});
  return ordinary(path,init);
 });
 app();await screen.findByText("$8.33 / month");fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));
 await screen.findByRole("alert");expect(screen.getByText("Checking payment…")).toBeTruthy();expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
});
it("requires a Session before the comparison or private pricing can load",async()=>{
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/auth/session" ? json({error:"unauthorized",message:"Sign in"},401) : ordinary(path,init));
 const {router}=app();await vi.waitFor(()=>expect(router.state.location.pathname).toBe("/sign-in"));
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>String(path).startsWith("/api/dashboard/billing"))).toHaveLength(0);
});
it("leaves an existing ready checkout unchanged when Stay on Free is chosen",async()=>{
 current.checkout={state:"ready",attempt_id:id,reference:null,interval:"monthly",transaction_id:"txn_prepared"};
 const {router}=app();await screen.findByText("$8.33 / month");fireEvent.click(screen.getByRole("button",{name:"Stay on Free"}));
 await vi.waitFor(()=>expect(router.state.location.href).toBe("/?view=sources"));
 expect(current.checkout.transaction_id).toBe("txn_prepared");
 expect(vi.mocked(fetch).mock.calls.filter(([path])=>String(path).endsWith("/checkout")||String(path).endsWith("/cancel"))).toHaveLength(0);
});
it("keeps submitted-and-closed payment checking, then retries a known failure only after server readback",async()=>{
 current.checkout={state:"ready",attempt_id:id,reference:null,interval:"yearly",transaction_id:txn};
 let finish!:(response:Response)=>void;let hold=false;
 const ordinary=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async(path,init)=>path==="/api/dashboard/billing"&&hold ? new Promise(resolve=>{finish=resolve;}) : ordinary(path,init));
 app();await screen.findByText("$8.33 / month");fireEvent.click(screen.getByRole("button",{name:"Get Pro"}));await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalled());
 await act(async()=>event({name:"checkout.payment.initiated"}));await screen.findByText("Checking payment…");
 await act(async()=>event({name:"checkout.closed"}));expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
 hold=true;await act(async()=>event({name:"checkout.payment.failed"}));
 await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));expect(screen.queryByRole("button",{name:"Get Pro"})).toBeNull();
 await new Promise(resolve=>setTimeout(resolve,5));
 await act(async()=>finish(json(current)));hold=false;
 fireEvent.click(await screen.findByRole("button",{name:"Get Pro"}));await vi.waitFor(()=>expect(paddle.Checkout.open).toHaveBeenCalledTimes(2));
 expect(current.plan.plan).toBe("free");
});
it("awaits the onboarding Free callback and leaves failure visible without completing a local choice",async()=>{
 let refuse!:(reason:unknown)=>void;const onFree=vi.fn(()=>new Promise<void>((_resolve,reject)=>{refuse=reject;}));const onContinue=vi.fn();
 comparison({onFree,onContinue});await screen.findByText("$8.33 / month");fireEvent.click(screen.getByRole("button",{name:"Stay on Free"}));
 expect(screen.getByRole("button",{name:"Stay on Free"}).hasAttribute("disabled")).toBe(true);
 await act(async()=>refuse(new TypeError("Unknown write outcome")));
 await screen.findByRole("alert");expect(screen.getByRole("button",{name:"Stay on Free"}).hasAttribute("disabled")).toBe(false);
 expect(onContinue).not.toHaveBeenCalled();expect(screen.queryByText("Welcome to Pro")).toBeNull();expect(sessionStorage.length).toBe(0);
});
