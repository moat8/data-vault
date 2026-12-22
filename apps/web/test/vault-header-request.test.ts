// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { get, mutate } from "../src/api/request.js";
import { onVaultSwitched, setShownVault } from "../src/api/vault-context.js";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";
import { createMemoryHistory } from "@tanstack/react-router";
import { handleSessionEnded } from "../src/session/session-ended-handler.js";

beforeEach(() => { document.cookie = "session_csrf=nonce.mac"; });
afterEach(() => { setShownVault(undefined); vi.unstubAllGlobals(); document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT"; });

it("attaches x-moat8-vault with the shown vault", async () => {
  setShownVault("vault-a");
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
  vi.stubGlobal("fetch", fetch);
  await get({ path: "/x", schema: z.object({ ok: z.boolean() }) });
  expect(fetch.mock.calls[0]?.[1].headers["x-moat8-vault"]).toBe("vault-a");
});

const staleCall = {
  get: () => get({ path: "/x", schema: z.object({ ok: z.boolean() }) }),
  mutate: () => mutate({ method: "POST", path: "/x", schema: z.object({ ok: z.boolean() }) }),
};

it.each(["get", "mutate"] as const)("%s: an answer to a request sent before the vault changed rejects as vault_switched and publishes nothing", async (kind) => {
  setShownVault("vault-a");
  let respond!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
  const listener = vi.fn();
  const unsubscribe = onVaultSwitched(listener);
  const result = staleCall[kind]();
  setShownVault("vault-b");
  respond(new Response(JSON.stringify({ ok: true })));
  await expect(result).rejects.toMatchObject({ status: 409, error: "vault_switched" });
  expect(listener).not.toHaveBeenCalled();
  unsubscribe();
});

it("sends no x-moat8-vault while no vault is shown", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
  vi.stubGlobal("fetch", fetch);
  await get({ path: "/x", schema: z.object({ ok: z.boolean() }) });
  expect(fetch.mock.calls[0]?.[1].headers["x-moat8-vault"]).toBeUndefined();
});

it("a 409 vault_switched publishes once and rethrows", async () => {
  setShownVault("vault-a");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "vault_switched", message: "changed" }), { status: 409 })));
  const listener = vi.fn();
  const unsubscribe = onVaultSwitched(listener);
  await expect(get({ path: "/x", schema: z.unknown() })).rejects.toMatchObject({ status: 409, error: "vault_switched" });
  expect(listener).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it("a request sent without a vault is never dropped", async () => {
  let respond!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
  const result = get({ path: "/x", schema: z.object({ ok: z.boolean() }) });
  setShownVault("vault-b");
  respond(new Response(JSON.stringify({ ok: true })));
  await expect(result).resolves.toEqual({ ok: true });
});

it("a late 401 remains unauthorized after the vault is cleared", async () => {
  setShownVault("vault-a");
  let respond!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
  const result = get({ path: "/x", schema: z.unknown() });
  setShownVault(undefined);
  respond(new Response(JSON.stringify({ error: "unauthorized", message: "expired" }), { status: 401 }));
  await expect(result).rejects.toMatchObject({ status: 401, error: "unauthorized" });
});

it("after session end the next session read has no vault header", async () => {
  setShownVault("vault-a");
  const client = createQueryClient();
  const router = createAppRouter(client, { history: createMemoryHistory({ initialEntries: ["/devices"] }) });
  handleSessionEnded(client, router);
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
  vi.stubGlobal("fetch", fetch);
  await get({ path: "/api/auth/session", schema: z.object({ ok: z.boolean() }) });
  expect(fetch.mock.calls[0]?.[1].headers["x-moat8-vault"]).toBeUndefined();
});
