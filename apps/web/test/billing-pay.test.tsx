// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";
import { handleSessionEnded } from "../src/session/session-ended-handler.js";
import { initializePaddle, type Paddle } from "../src/billing/paddle.js";

let event: (event: {name: string}) => void;
const paddle: Paddle = {Environment: {set: vi.fn()}, Initialize: vi.fn(options => {event = options.eventCallback;}), Checkout: {open: vi.fn(), close: vi.fn()}};
beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal("Paddle", paddle); vi.stubGlobal("fetch",vi.fn(async () => new Response(JSON.stringify({enabled:false,environment:null,client_token:null}),{headers:{"content-type":"application/json"}}))); vi.stubGlobal("scrollTo",()=>{}); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function app(path:string) {
  const queryClient=createQueryClient();
  const router=createAppRouter(queryClient,{history:createMemoryHistory({initialEntries:[path]})});
  render(<QueryClientProvider client={queryClient}><RouterProvider router={router}/></QueryClientProvider>);
  return {router,queryClient};
}
it("lets customers enter discount codes in the Paddle checkout", async () => {
  await initializePaddle({enabled: true, environment: "sandbox", client_token: "test_local"});
  expect(paddle.Initialize).toHaveBeenCalledWith(expect.objectContaining({
    checkout: {settings: {displayMode: "overlay", variant: "one-page", allowLogout: false, showAddDiscounts: true}},
  }));
});
it.each(["sandbox", "live"] as const)("closes a completed public %s checkout and shows a continuation without reading the Account", async (environment) => {
  vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({enabled:true,environment,client_token:environment === "live" ? "live_local" : "test_local"}),{headers:{"content-type":"application/json"}}));
  const {router} = app("/app/billing/pay?_ptxn=txn_01h00000000000000000000000");
  await screen.findByRole("heading",{name:"Payment"});
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  // The SDK owns _ptxn recovery; initialization must finish before its events arrive.
  await waitFor(() => expect(event).toBeTypeOf("function"));
  await act(async () => event({name:"checkout.completed"}));
  expect(paddle.Checkout.close).toHaveBeenCalledExactlyOnceWith();
  await screen.findByText("Checkout complete. You can return to Billing to check your plan.");
  expect(screen.queryByText("Opening secure payment…")).toBeNull();
  expect(screen.getByRole("link",{name:"Billing"}).getAttribute("href")).toBe("/app/billing");
  expect(router.state.location.searchStr).toBe("?_ptxn=txn_01h00000000000000000000000");
  expect(vi.mocked(fetch).mock.calls.map(([path]) => path)).toEqual(["/api/billing/paddle/config"]);
  expect(paddle.Checkout.open).not.toHaveBeenCalled();
});
it("keeps an emailed transaction public through Session loss, with separate sign-in and no Account read", async () => {
  const path="/app/billing/pay?_ptxn=txn_01h00000000000000000000000";
  const {router,queryClient}=app(path);
  await screen.findByRole("heading",{name:"Payment"});
  await screen.findByText("Payments are currently unavailable. Please try again later.");
  expect(vi.mocked(fetch).mock.calls.map(([p])=>p)).toEqual(["/api/billing/paddle/config"]);
  expect(router.state.location.searchStr).toBe("?_ptxn=txn_01h00000000000000000000000");
  queryClient.setQueryData(["private-own-account"], {account_id:"expired-owner"});
  handleSessionEnded(queryClient,router);
  expect(queryClient.getQueryData(["private-own-account"])).toBeUndefined();
  expect(router.latestLocation.pathname).toBe("/billing/pay");
  const signIn=screen.getByRole("link",{name:"Sign in"});
  expect(signIn.getAttribute("target")).toBe("_blank");
  expect(signIn.getAttribute("rel")).toContain("noopener");
  expect(sessionStorage.length).toBe(0);
});
it("rejects malformed transaction capabilities without initializing checkout", async () => {
  app("/app/billing/pay?_ptxn=bad");
  await screen.findByText("This payment link is invalid. Open the original link from your email.");
  expect(vi.mocked(fetch).mock.calls.map(([path])=>path)).toEqual(["/api/billing/paddle/config"]);
  expect(paddle.Initialize).not.toHaveBeenCalled();
});
