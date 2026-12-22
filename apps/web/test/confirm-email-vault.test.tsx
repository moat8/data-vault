// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { createQueryClient } from "../src/api/query-client.js";
import { setShownVault } from "../src/api/vault-context.js";
import { copy } from "../src/copy.js";
import { createAppRouter } from "../src/router.js";

afterEach(() => { cleanup(); setShownVault(undefined); document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT"; vi.unstubAllGlobals(); });

function openConfirm() {
  const client = createQueryClient();
  const router = createAppRouter(client, { history: createMemoryHistory({ initialEntries: ["/confirm/email?token=t"] }) });
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
}

it("a step-up link opened in a fresh tab reads the session first and confirms with its vault", async () => {
  document.cookie = "session_csrf=nonce.mac";
  const vault = "b2f1e1a4-0000-4000-8000-000000000002";
  const fetch = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.endsWith("/session")
    ? { account_id: "b2f1e1a4-0000-4000-8000-000000000001", vault_id: vault, expires_at: "2027-01-01T00:00:00.000Z" }
    : { confirmed: true }))));
  vi.stubGlobal("fetch", fetch);
  openConfirm();
  expect(await screen.findByText(copy.stepUp.linkDone)).toBeTruthy();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/auth/session", "/api/auth/step-up/email/confirm"]);
  expect(fetch.mock.calls[0]?.[1].headers["x-moat8-vault"]).toBeUndefined();
  expect(fetch.mock.calls[1]?.[1].headers["x-moat8-vault"]).toBe(vault);
});

it("a fresh tab with no session says signed out and sends nothing", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  openConfirm();
  expect(await screen.findByText(copy.stepUp.linkSignedOut)).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

it("does not confirm when the session cannot be read", async () => {
  document.cookie = "session_csrf=nonce.mac";
  const fetch = vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  openConfirm();
  expect(await screen.findByText(copy.stepUp.linkInvalid)).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/auth/session");
});
