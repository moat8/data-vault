// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { createQueryClient } from "../src/api/query-client.js";
import { resetVaultContext } from "../src/api/vault-context.js";
import { createAppRouter } from "../src/router.js";

configure({ asyncUtilTimeout: 3000 });

afterEach(() => { cleanup(); resetVaultContext(); document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT"; vi.unstubAllGlobals(); });

const HOME = "b2f1e1a4-0000-4000-8000-0000000000a1";
const WORK = "b2f1e1a4-0000-4000-8000-0000000000a2";
const SOURCE = "b2f1e1a4-0000-4000-8000-0000000000c1";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}});
}

function land(search: string, broken?: "list" | "switch") {
  document.cookie = "session_csrf=test-token; path=/";
  const calls: string[] = [];
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${input}`);
    if (broken === "list" && input === "/api/dashboard/vaults") return json({error: "request_failed", message: "unavailable"}, 503);
    if (broken === "switch" && input === "/api/dashboard/vaults/current") return json({error: "request_failed", message: "unavailable"}, 503);
    if (input === "/api/auth/session") return json({account_id: "b2f1e1a4-0000-4000-8000-000000000001", vault_id: HOME, expires_at: "2099-01-01T00:00:00.000Z"});
    if (input === "/api/dashboard/vaults" && (init?.method ?? "GET") === "GET") return json({
      vaults: [{id: HOME, name: "Home", created_at: "2026-01-01T00:00:00.000Z", source_count: 0, device_count: 0}, {id: WORK, name: "Work", created_at: "2026-02-01T00:00:00.000Z", source_count: 0, device_count: 0}],
      current_vault_id: HOME,
    });
    if (input === "/api/dashboard/vaults/current") return new Response(null, {status: 204});
    return json({}, 404);
  }));
  const client = createQueryClient();
  client.setDefaultOptions({queries: {retry: false}});
  const history = createMemoryHistory({initialEntries: [`/app/sources/${SOURCE}?${search}`]});
  render(<QueryClientProvider client={client}><RouterProvider router={createAppRouter(client, {history})}/></QueryClientProvider>);
  return {calls, history};
}

it("names the Vault a connect finished in and asks nothing about the Source or the Devices", async () => {
  const {calls} = land(`connect=ok&vault=${WORK}`);

  expect(await screen.findByText("A source was connected in “Work”. You are looking at “Home”.")).toBeTruthy();
  expect(calls.filter(call => call.includes(SOURCE) || call.includes("/devices"))).toEqual([]);
});

it("says a connect did not finish when it failed in the other Vault", async () => {
  land(`connect=failed&reason=different_account&vault=${WORK}`);

  expect(await screen.findByText("Connecting a source in “Work” did not finish. You are looking at “Home”.")).toBeTruthy();
});

it("goes to Sources when the Vault is not one of the Account's", async () => {
  const {history} = land(`connect=ok&vault=b2f1e1a4-0000-4000-8000-0000000000ff`);

  await waitFor(() => expect(history.location.pathname).not.toContain("/sources/"));
});

it("Open switches to that Vault and stays on the Source", async () => {
  const {calls, history} = land(`connect=ok&vault=${WORK}`);

  fireEvent.click(await screen.findByRole("button", {name: "Open “Work”"}));

  await waitFor(() => expect(calls.some(call => call.startsWith("GET") && call.includes(SOURCE))).toBe(true));
  expect(calls).toContain("PUT /api/dashboard/vaults/current");
  expect(history.location.pathname).toContain(`/sources/${SOURCE}`);
});

it("a return into the Vault already shown is the ordinary screen", async () => {
  const {calls} = land(`connect=ok&vault=${HOME}`);

  await waitFor(() => expect(calls.some(call => call.includes(SOURCE))).toBe(true));
  expect(screen.queryByText(/was connected in/)).toBeNull();
});

it("shows a failure with a retry when the Vault list cannot be read", async () => {
  land(`connect=ok&vault=${WORK}`, "list");

  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("button", {name: /try again/i})).toBeTruthy();
});

it("says why Open did not switch when the switch is refused", async () => {
  land(`connect=ok&vault=${WORK}`, "switch");

  fireEvent.click(await screen.findByRole("button", {name: "Open “Work”"}));

  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("button", {name: "Open “Work”"}).hasAttribute("disabled")).toBe(false);
});
