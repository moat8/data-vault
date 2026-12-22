// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}});
}

const DETAILS = {
  application: {client_id: "b2f1e1a4-0000-4000-8000-000000000003", name: "Research assistant"},
  scopes: ["connections:read"],
  vault: {id: "b2f1e1a4-0000-4000-8000-000000000002", name: "Home"},
  connected_elsewhere: null,
};

function openConsent(details: Response) {
  const paths: string[] = [];
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    paths.push(input);
    if (input === "/api/auth/session") return json({account_id: "b2f1e1a4-0000-4000-8000-000000000001", vault_id: DETAILS.vault.id, expires_at: "2099-01-01T00:00:00.000Z"});
    if (input.endsWith("/details")) return details;
    return json({}, 404);
  }));
  const client = createQueryClient();
  const history = createMemoryHistory({initialEntries: ["/app/authorize/pending-request"]});
  const router = createAppRouter(client, {history});
  render(<QueryClientProvider client={client}><RouterProvider router={router}/></QueryClientProvider>);
  return {paths, history};
}

it("the consent screen names the vault the application will read", async () => {
  openConsent(json(DETAILS));
  expect(await screen.findByText("This application will access the Vault “Home”.")).toBeTruthy();
  expect(screen.getByRole("button", {name: "Approve"}).hasAttribute("disabled")).toBe(false);
});

it("an application connected elsewhere cannot be allowed here", async () => {
  openConsent(json({...DETAILS, connected_elsewhere: {vault_name: "Main"}}));
  expect(await screen.findByText(/already has access to your Vault “Main”/)).toBeTruthy();
  expect(screen.getByRole("button", {name: "Approve"}).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", {name: "Deny"}).hasAttribute("disabled")).toBe(false);
});

it("a consent pinned to another vault shows the restart line and starts no vault recovery", async () => {
  const {paths, history} = openConsent(json({error: "forbidden", message: "Vault changed; restart authorization"}, 403));
  expect(await screen.findByText("This authorization request is no longer available. Restart from the application.")).toBeTruthy();
  // Recovery would read the session again; whatever was read before the refusal is the whole list.
  expect(paths.slice(paths.findIndex(p => p.endsWith("/details")) + 1).filter(p => p === "/api/auth/session")).toEqual([]);
  expect(history.location.pathname).toBe("/app/authorize/pending-request");
});
