// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { createQueryClient } from "../src/api/query-client.js";
import { onSessionEnded } from "../src/api/session-ended.js";
import { onVaultSwitched, publishVaultSwitched, setShownVault, setVaultNotice, setVaultRecovery, shownVault, useVaultNotice } from "../src/api/vault-context.js";
import { copy } from "../src/copy.js";
import { createAppRouter } from "../src/router.js";
import { recoverShownVault } from "../src/session/vault-recovery.js";
import { handleSessionEnded } from "../src/session/session-ended-handler.js";
import { get, mutate } from "../src/api/request.js";
import { VAULT_SSH_KEY_QUERY_KEY, useEnsureVaultSshKey } from "../src/dashboard/queries.js";
import { z } from "zod";

let unsubscribeSwitched: (() => void) | undefined;

beforeEach(() => { vi.stubGlobal("scrollTo", () => {}); });
afterEach(() => { unsubscribeSwitched?.(); cleanup(); setShownVault(undefined); setVaultRecovery("idle"); setVaultNotice(false); document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT"; vi.unstubAllGlobals(); });

const vaultA = "b2f1e1a4-0000-4000-8000-000000000002";
const vaultB = "b2f1e1a4-0000-4000-8000-000000000003";
const sessionResponse = (vault: string) => new Response(JSON.stringify({ account_id: "b2f1e1a4-0000-4000-8000-000000000001", vault_id: vault, expires_at: "2027-01-01T00:00:00.000Z" }));
const switchedResponse = () => new Response(JSON.stringify({ error: "vault_switched", message: "changed" }), { status: 409 });

/** The app on `path`, with a vault switch answered the way `main.tsx` answers it. */
function mountApp(path: string, beside?: ReactNode) {
  const client = createQueryClient();
  const router = createAppRouter(client, { history: createMemoryHistory({ initialEntries: [path] }) });
  unsubscribeSwitched = onVaultSwitched(() => { void recoverShownVault(client, router); });
  render(<QueryClientProvider client={client}><RouterProvider router={router} />{beside}</QueryClientProvider>);
  return { client, router };
}

it("clears the switch notice when the session ends", () => {
  setVaultNotice(true);
  const client = createQueryClient();
  const router = createAppRouter(client, { history: createMemoryHistory({ initialEntries: ["/devices"] }) });
  const notice = renderHook(() => useVaultNotice());
  expect(notice.result.current).toBe(true);
  act(() => handleSessionEnded(client, router));
  expect(notice.result.current).toBe(false);
});

function EnsureKey() {
  const mutation = useEnsureVaultSshKey();
  return <><button onClick={() => mutation.mutate()}>Ensure key</button>{mutation.isError && <span>Write rejected</span>}</>;
}

it("a vault_switched answer refetches the session without the header and shows the new vault", async () => {
  let sessions = 0;
  const fetch = vi.fn((path: string, _init?: RequestInit) => {
    if (path === "/api/auth/session") return Promise.resolve(sessionResponse(++sessions === 1 ? vaultA : vaultB));
    if (path === "/switch") return Promise.resolve(switchedResponse());
    return Promise.resolve(new Response(JSON.stringify({ connections: [], devices: [], setup_codes: [] })));
  });
  vi.stubGlobal("fetch", fetch);
  mountApp("/devices");
  await screen.findByRole("heading", { name: "Devices" });
  await get({ path: "/switch", schema: z.unknown() }).catch(() => {});
  await screen.findByText(copy.vaultSwitched.notice);
  const reload = fetch.mock.calls.filter(([path]) => path === "/api/auth/session")[1];
  expect((reload?.[1]?.headers as Record<string, string>)["x-moat8-vault"]).toBeUndefined();
  await get({ path: "/probe", schema: z.unknown() });
  const probe = fetch.mock.calls.find(([path]) => path === "/probe");
  expect((probe?.[1]?.headers as Record<string, string>)["x-moat8-vault"]).toBe(vaultB);
});

it("a write answered after the switch does not reach the new vault's screen", async () => {
  document.cookie = "session_csrf=nonce.mac";
  let finishWrite!: (response: Response) => void;
  let sessions = 0;
  const fetch = vi.fn((path: string, init?: RequestInit) => {
    if (path === "/api/auth/session") return Promise.resolve(sessionResponse(++sessions === 1 ? vaultA : vaultB));
    if (path.endsWith("/vault/ssh-key") && init?.method === "POST") return new Promise<Response>((resolve) => { finishWrite = resolve; });
    if (path === "/switch") return Promise.resolve(switchedResponse());
    if (path === "/api/dashboard/account") return Promise.resolve(new Response(JSON.stringify({ email: "owner@example.com", connected_since: "2026-08-01T00:00:00.000Z", analytics_objected_at: null, plan_choice_completed_at: "2026-08-01T00:00:00.000Z" })));
    if (path === "/api/dashboard/connections") return Promise.resolve(new Response("{}"));
    return Promise.resolve(new Response(JSON.stringify({ connections: [], devices: [], setup_codes: [] })));
  });
  vi.stubGlobal("fetch", fetch);
  const { client, router } = mountApp("/devices", <EnsureKey />);
  await screen.findByRole("heading", { name: "Devices" });
  fireEvent.click(screen.getByRole("button", { name: "Ensure key" }));
  await waitFor(() => expect(finishWrite).toBeDefined());
  await get({ path: "/switch", schema: z.unknown() }).catch(() => {});
  await screen.findByText(copy.vaultSwitched.notice);
  finishWrite(new Response(JSON.stringify({ current: { public_key: "ssh-ed25519 key", fingerprint: `SHA256:${"a".repeat(43)}`, created_at: "2026-01-01T00:00:00.000Z" }, previous: null })));
  await screen.findByText("Write rejected");
  expect(client.getQueryData(VAULT_SSH_KEY_QUERY_KEY)).toBeUndefined();
  expect(router.state.location.pathname).toBe("/");
});

it("the refused write is not sent again", async () => {
  document.cookie = "session_csrf=nonce.mac";
  let sessions = 0;
  const fetch = vi.fn((path: string) => {
    if (path === "/api/auth/session") return Promise.resolve(sessionResponse(++sessions === 1 ? vaultA : vaultB));
    if (path === "/write") return Promise.resolve(switchedResponse());
    return Promise.resolve(new Response(JSON.stringify({ connections: [], devices: [], setup_codes: [] })));
  });
  vi.stubGlobal("fetch", fetch);
  mountApp("/devices");
  await screen.findByRole("heading", { name: "Devices" });
  await mutate({ method: "POST", path: "/write", schema: z.unknown() }).catch(() => {});
  await screen.findByText(copy.vaultSwitched.notice);
  expect(fetch.mock.calls.filter(([path]) => path === "/write")).toHaveLength(1);
});

it("a half-filled form is empty after recovery", async () => {
  let sessions = 0;
  vi.stubGlobal("fetch", vi.fn((path: string) => {
    if (path === "/api/auth/session") return Promise.resolve(sessionResponse(++sessions === 1 ? vaultA : vaultB));
    if (path === "/switch") return Promise.resolve(switchedResponse());
    return Promise.resolve(new Response(JSON.stringify({ connections: [], devices: [], setup_codes: [] })));
  }));
  const { router } = mountApp("/devices/new");
  fireEvent.change(await screen.findByLabelText(copy.deviceNew.nameLabel), { target: { value: "unfinished" } });
  await get({ path: "/switch", schema: z.unknown() }).catch(() => {});
  await screen.findByText(copy.vaultSwitched.notice);
  await router.navigate({ to: "/devices/new" });
  expect((await screen.findByLabelText(copy.deviceNew.nameLabel) as HTMLInputElement).value).toBe("");
  expect(screen.queryByText(copy.vaultSwitched.notice)).toBeNull();
});

it("while the session reloads, only the session check is sent and no vault screen or assistant is mounted", async () => {
  let reload!: (response: Response) => void;
  let sessions = 0;
  const fetch = vi.fn((path: string, _init?: RequestInit) => {
    if (path === "/api/auth/session") return ++sessions === 1 ? Promise.resolve(sessionResponse(vaultA)) : new Promise<Response>((resolve) => { reload = resolve; });
    return Promise.resolve(new Response(JSON.stringify({ devices: [], setup_codes: [] })));
  });
  vi.stubGlobal("fetch", fetch);
  mountApp("/devices");
  await screen.findByRole("heading", { name: "Devices" });
  fetch.mockClear();
  publishVaultSwitched();
  expect(await screen.findByText(copy.vaultSwitched.recovering)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Devices" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Ask Moat8" })).toBeNull();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/auth/session"]);
  expect((fetch.mock.calls[0]?.[1]?.headers as Record<string, string>)["x-moat8-vault"]).toBeUndefined();
  reload(sessionResponse(vaultB));
  await waitFor(() => expect(shownVault()).toBe(vaultB));
  expect(await screen.findByText(copy.vaultSwitched.notice)).toBeTruthy();
});

it("a failed session reload shows the retry line, and retry recovers", async () => {
  let sessions = 0;
  vi.stubGlobal("fetch", vi.fn((path: string) => {
    if (path === "/api/auth/session") return Promise.resolve(++sessions === 2 ? new Response("error", { status: 503 }) : sessionResponse(vaultA));
    return Promise.resolve(new Response(JSON.stringify({ devices: [], setup_codes: [] })));
  }));
  mountApp("/devices");
  await screen.findByRole("heading", { name: "Devices" });
  publishVaultSwitched();
  expect(await screen.findByText(copy.vaultSwitched.failed)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: copy.failure.retry }));
  expect(await screen.findByText(copy.vaultSwitched.notice)).toBeTruthy();
  expect(sessions).toBe(3);
});

it("a 401 while recovering lands on sign-in", async () => {
  let sessions = 0;
  vi.stubGlobal("fetch", vi.fn((path: string) => {
    if (path === "/api/auth/session") return Promise.resolve(++sessions === 1
      ? sessionResponse(vaultA)
      : new Response(JSON.stringify({ error: "unauthorized", message: "expired" }), { status: 401 }));
    return Promise.resolve(new Response(JSON.stringify({ devices: [], setup_codes: [] })));
  }));
  const { client, router } = mountApp("/devices");
  const unsubscribeSession = onSessionEnded(() => handleSessionEnded(client, router));
  await screen.findByRole("heading", { name: "Devices" });
  publishVaultSwitched();
  await screen.findByRole("link", { name: /continue with google/i });
  expect(router.state.location.pathname).toBe("/sign-in");
  expect(shownVault()).toBeUndefined();
  unsubscribeSession();
});
