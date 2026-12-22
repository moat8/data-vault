// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";
import { resetPollRegime } from "../src/dashboard/poll.js";

const ids = [1, 2, 3, 4, 5, 6].map((n) => `b2f1e1a4-0000-4000-8000-${String(n).padStart(12, "0")}`);
const json = (body: unknown) => new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}});
afterEach(() => {cleanup(); sessionStorage.clear(); resetPollRegime(); vi.unstubAllGlobals();});

it("groups selectable sources by vault and confirms three chosen across vaults", async () => {
  document.cookie = "session_csrf=synthetic";
  const connections = ids.slice(0, 4).map((id, index) => ({id, vault_id: ids[index < 2 ? 4 : 5], vault_name: index < 2 ? "Work" : "Home", source_type: "gmail", account_label: `Account ${index + 1}`}));
  const state = {state: "required", plan: {plan: "free", connection_limit: 3, connection_usage: 4, over_limit: true, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, fingerprint: "a".repeat(64), selectable_ids: ids.slice(0, 4), selected_ids: [], connections};
  const writes: unknown[] = [];
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/dashboard/account") return json({email: "owner@example.com", connected_since: "2026-08-01T00:00:00.000Z", analytics_objected_at: null, plan_choice_completed_at: "2026-08-01T00:00:00.000Z"});
    if (path === "/api/auth/session") return json({account_id: ids[0], vault_id: ids[4], expires_at: "2027-01-01T00:00:00.000Z"});
    if (path === "/api/dashboard/connections/quota-selection") {
      if (init?.method === "POST") writes.push(JSON.parse(String(init.body)));
      return json(state);
    }
    if (path === "/api/dashboard/catalog") return json({sources: []});
    return json({devices: [], setup_codes: []});
  }));
  const client = createQueryClient();
  client.setDefaultOptions({queries: {retry: false}});
  const router = createAppRouter(client, {history: createMemoryHistory({initialEntries: ["/sources/select"]})});
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
  expect(await screen.findByRole("heading", {name: "Sources in “Work”"})).toBeTruthy();
  expect(screen.getByRole("heading", {name: "Sources in “Home”"})).toBeTruthy();
  for (const box of (await screen.findAllByRole("checkbox")).slice(0, 3)) fireEvent.click(box);
  expect(screen.getByRole("status").textContent).toContain("3 of 3");
  fireEvent.click(screen.getByRole("button", {name: "Confirm selection"}));
  await waitFor(() => expect(writes).toEqual([{fingerprint: "a".repeat(64), selected_ids: ids.slice(0, 3)}]));
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === "/api/dashboard/connections")).toBe(false);
});

it("retries a failed catalog before offering choices", async () => {
  const state = {state: "required", plan: {plan: "free", connection_limit: 3, connection_usage: 4, over_limit: true, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, fingerprint: "a".repeat(64), selectable_ids: ids.slice(0, 4), selected_ids: [], connections: ids.slice(0, 4).map((id) => ({id, vault_id: ids[4], vault_name: "Work", source_type: "gmail", account_label: null}))};
  let fail = true;
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const path = String(input);
    if (path === "/api/dashboard/account") return json({email: "owner@example.com", connected_since: "2026-08-01T00:00:00.000Z", analytics_objected_at: null, plan_choice_completed_at: "2026-08-01T00:00:00.000Z"});
    if (path === "/api/auth/session") return json({account_id: ids[0], vault_id: ids[4], expires_at: "2027-01-01T00:00:00.000Z"});
    if (path === "/api/dashboard/connections/quota-selection") return json(state);
    if (path === "/api/dashboard/catalog") return fail ? new Response("error", {status: 503}) : json({sources: []});
    return json({devices: [], setup_codes: []});
  }));
  const client = createQueryClient();
  client.setDefaultOptions({queries: {retry: false}});
  const router = createAppRouter(client, {history: createMemoryHistory({initialEntries: ["/sources/select"]})});
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
  const retry = await screen.findByRole("button", {name: /try again/i});
  expect(screen.queryByRole("checkbox")).toBeNull();
  fail = false;
  fireEvent.click(retry);
  expect(await screen.findAllByRole("checkbox")).toHaveLength(4);
});
