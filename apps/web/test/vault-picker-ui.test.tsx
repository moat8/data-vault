// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type DashboardAccountResponseWire,
  type DashboardConnectionsResponseWire,
  type DashboardDevicesResponseWire,
  VAULT_HEADER,
} from "@moat8/contract";
import { resetVaultContext, setVaultNotice, shownVault } from "../src/api/vault-context.js";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";
import { STEP_UP_RESUME_KEY } from "../src/session/step-up-resume.js";

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const EMAIL = "ms@example.test";

const ACCOUNT: DashboardAccountResponseWire = {
  email: EMAIL,
  connected_since: "2026-09-01T00:00:00.000Z",
  analytics_objected_at: null, plan_choice_completed_at: "2026-08-01T00:00:00.000Z",
};

const CONNECTIONS: DashboardConnectionsResponseWire = {
  plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 },
  connections: [],
};

const DEVICES: DashboardDevicesResponseWire = { devices: [], setup_codes: [] };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const OTHER = "b2f1e1a4-0000-4000-8000-000000000003";

function renderShell(options: {
  readonly path?: string;
  /** The vault list never answers. */
  readonly vaultsPending?: boolean;
  readonly vaultsFail?: boolean;
  readonly switchFails?: boolean;
  readonly current?: string;
  /** The delete answers when this settles. */
  readonly deleteHolds?: Promise<void>;
  /** The create answers when this settles. */
  readonly createHolds?: Promise<void>;
  /** Every read after a switch answers when this settles. */
  readonly readsHoldAfterSwitch?: Promise<void>;
  /** The delete is refused: the vault is busy. */
  readonly deleteRefused?: boolean;
  /** The Account is over its plan's limit with no sources chosen. */
  readonly choosing?: boolean;
} = {}) {
  let current = options.current ?? SESSION.vault_id;
  let switched = false;
  let mainName = "Main";
  let workName = "Work";
  let created = false;
  let otherDeleted = false;
  const entries = () => [{ id: SESSION.vault_id, name: mainName, created_at: "2026-09-01T00:00:00.000Z", source_count: 1, device_count: 0 }, ...(otherDeleted ? [] : [{ id: OTHER, name: workName, created_at: "2026-09-02T00:00:00.000Z", source_count: 1, device_count: 2 }]), ...(created ? [{ id: "b2f1e1a4-0000-4000-8000-000000000004", name: "Home", created_at: "2026-09-03T00:00:00.000Z", source_count: 0, device_count: 0 }] : [])];
  const handlers: Record<string, () => Response> = {
    [`${AUTH_BASE_PATH}/session`]: () => json({ ...SESSION, vault_id: current }),
    [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ ...CONNECTIONS, connections: [{
      id: "b2f1e1a4-0000-4000-8000-000000000005", source_type: "fixture",
      source_name: current === SESSION.vault_id ? "Main source" : "Work source", account_label: null,
      via_bastion: false, tariff_paused: false, state: "active", last_read_at: null,
      last_read_failed_at: null, file_count: 0, reading: false, read_progress: null, coverage: null,
    }] }),
    [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(DEVICES),
    [`${DASHBOARD_API_BASE_PATH}/vaults`]: () => options.vaultsFail ? json({ error: "internal_error", message: "failed" }, 500) : json({ current_vault_id: current, vaults: entries() }),
    [`${DASHBOARD_API_BASE_PATH}/sessions`]: () => json({ sessions: [] }),
    [`${DASHBOARD_API_BASE_PATH}/account`]: () => json(ACCOUNT),
    ...(options.choosing ? { [`${DASHBOARD_API_BASE_PATH}/connections/quota-selection`]: () => json({
      state: "required", plan: { ...CONNECTIONS.plan, connection_usage: 4, over_limit: true }, fingerprint: "a".repeat(64), selectable_ids: [], selected_ids: [], connections: [],
    }) } : {}),
  };
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    if (path === `${DASHBOARD_API_BASE_PATH}/vaults` && init?.method === "POST") { if (JSON.parse(String(init.body)).name === "Home") { return (options.createHolds ?? Promise.resolve()).then(() => { created = true; return json(entries()[2], 201); }); } return Promise.resolve(json({ error: JSON.parse(String(init.body)).name ? "vault_name_taken" : "invalid_vault_name", message: "invalid" }, JSON.parse(String(init.body)).name ? 409 : 400)); }
    if (path === `${DASHBOARD_API_BASE_PATH}/vaults/current` && init?.method === "PUT") { if (options.switchFails) return Promise.resolve(json({ error: "internal_error", message: "failed" }, 500)); current = JSON.parse(String(init.body)).vault_id; switched = true; return Promise.resolve(new Response(null, { status: 204 })); }
    if (path === `${DASHBOARD_API_BASE_PATH}/vaults/${SESSION.vault_id}` && init?.method === "PATCH") { mainName = JSON.parse(String(init.body)).name; return Promise.resolve(json(entries()[0])); }
    if (path === `${DASHBOARD_API_BASE_PATH}/vaults/${OTHER}` && init?.method === "PATCH") { workName = JSON.parse(String(init.body)).name; return Promise.resolve(json(entries()[1])); }
    if (path === `${DASHBOARD_API_BASE_PATH}/vaults/${OTHER}` && init?.method === "DELETE") {
      if (options.deleteRefused) return Promise.resolve(json({ error: "vault_busy", message: "busy" }, 409));
      return (options.deleteHolds ?? Promise.resolve()).then(() => { otherDeleted = true; current = SESSION.vault_id; return new Response(null, { status: 204 }); });
    }
    if (options.vaultsPending && path === `${DASHBOARD_API_BASE_PATH}/vaults`) return new Promise<Response>(() => {});
    const handler = handlers[String(input)];
    if (handler && switched && options.readsHoldAfterSwitch) return options.readsHoldAfterSwitch.then(handler);
    if (!handler) return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    return Promise.resolve(handler());
  });

  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [options.path ?? "/start"] }) });

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

beforeEach(() => {
  document.cookie = "session_csrf=test; path=/";
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  resetVaultContext();
  sessionStorage.clear();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Two triggers carry the picker's name: the menu's and, for a phone, the sheet's. The CSS shows one; jsdom has both.
const isMenuTrigger = (button: HTMLElement) => button.getAttribute("aria-haspopup") === "menu";
const pickerTrigger = (options: { readonly hidden?: boolean } = {}) =>
  screen.getAllByRole("button", { name: /^Switch vault/, ...options }).find(isMenuTrigger)!;
const findPickerTrigger = async (name: string | RegExp = /^Switch vault/) =>
  (await screen.findAllByRole("button", { name })).find(isMenuTrigger)!;

const openPicker = async () => {
  fireEvent.keyDown(await findPickerTrigger(), { key: "Enter" });
  return screen.findByRole("menu");
};

describe("Vault picker", () => {
  it("shows the current vault on the account card's shape and lists the others with a check on it", async () => {
    renderShell();
    const trigger = await findPickerTrigger("Switch vault: Main");
    expect(trigger.title).toBe("Main");
    await openPicker();
    expect(await screen.findByRole("menuitemradio", { name: /Work/ })).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: /Main/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: /Work/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("says a name another vault has, in any case, before asking the server", async () => {
    renderShell();
    await openPicker();
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.vaults.newVault }));
    await screen.findByRole("alertdialog");
    fireEvent.change(screen.getByRole("textbox", { name: copy.vaults.nameLabel }), { target: { value: " work " } });
    expect(screen.getByText(copy.failure.sentence("vault_name_taken"))).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.vaults.createConfirm }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(screen.getByRole("textbox", { name: copy.vaults.nameLabel }), { key: "Enter" });
    expect(vi.mocked(fetch).mock.calls.some(([path, init]) => String(path).endsWith("/vaults") && init?.method === "POST")).toBe(false);
  });

  it("creates in a dialog: a name the server refuses stays in the dialog, nothing switches", async () => {
    renderShell();
    await openPicker();
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.vaults.newVault }));
    const dialog = await screen.findByRole("alertdialog");
    const confirm = screen.getByRole("button", { name: copy.vaults.createConfirm });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    // Not in this tab's list — another tab made it — so only the server knows it is taken.
    fireEvent.change(screen.getByRole("textbox", { name: copy.vaults.nameLabel }), { target: { value: "Studio" } });
    fireEvent.click(confirm);
    expect(await screen.findByText(copy.failure.sentence("vault_name_taken"))).toBeTruthy();
    expect(dialog.isConnected).toBe(true);
    // The open dialog hides the page from the accessibility tree, the trigger included.
    expect(pickerTrigger({ hidden: true }).textContent).toContain("Main");
    expect(vi.mocked(fetch).mock.calls.some(([path, init]) => String(path).endsWith("/vaults/current") && init?.method === "PUT")).toBe(false);
  });

  it("draws a skeleton, not a placeholder name, while the vaults load", async () => {
    renderShell({ vaultsPending: true });
    const trigger = await findPickerTrigger();
    expect(trigger.querySelectorAll('[aria-busy="true"]')).toHaveLength(2);
    expect(trigger.textContent).not.toContain("…");
  });

  it("names the current vault in the recovery notice", async () => {
    setVaultNotice(true);
    renderShell();
    expect(await screen.findByText(copy.vaultSwitched.noticeNamed("Main"))).toBeTruthy();
  });

  it("uses the generic recovery notice when vaults cannot be loaded", async () => {
    setVaultNotice(true);
    renderShell({ vaultsFail: true });
    expect(await screen.findByText(copy.vaultSwitched.notice, {}, { timeout: 10000 })).toBeTruthy();
  });

  it("locks Cancel, the sheet's close button and Escape while the vault is being created", async () => {
    let release!: () => void;
    renderShell({ createHolds: new Promise<void>((resolve) => { release = resolve; }) });
    await openPicker();
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.vaults.newVault }));
    fireEvent.change(await screen.findByRole("textbox", { name: copy.vaults.nameLabel }), { target: { value: "Home" } });
    fireEvent.click(screen.getByRole("button", { name: copy.vaults.createConfirm }));
    await waitFor(() => expect(screen.getByRole("button", { name: copy.vaults.cancel }).hasAttribute("disabled")).toBe(true));
    expect(screen.getByRole("button", { name: copy.shell.closeDialog }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    release();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("closes the dialog from the sheet's close button, as from Cancel", async () => {
    renderShell();
    await openPicker();
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.vaults.newVault }));
    fireEvent.click(await screen.findByRole("button", { name: copy.shell.closeDialog }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("creates a vault without switching and closes the dialog", async () => {
    renderShell();
    await openPicker();
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.vaults.newVault }));
    fireEvent.change(await screen.findByRole("textbox", { name: copy.vaults.nameLabel }), { target: { value: "Home" } });
    fireEvent.click(screen.getByRole("button", { name: copy.vaults.createConfirm }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await openPicker();
    expect(await screen.findByRole("menuitemradio", { name: /Home/ })).toBeTruthy();
    expect(pickerTrigger().textContent).toContain("Main");
  });

  it("switches the session and displays the new vault", async () => {
    const router = renderShell({ path: "/" });
    expect(await screen.findByText("Main source")).toBeTruthy();
    await openPicker();
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Work/ }));
    await waitFor(() => expect(pickerTrigger().textContent).toContain("Work"));
    expect(await screen.findByText("Work source")).toBeTruthy();
    expect(screen.queryByText("Main source")).toBeNull();
    expect(router.state.location.pathname).toBe("/");
    const call = vi.mocked(fetch).mock.calls.find(([path, init]) => String(path).endsWith("/vaults/current") && init?.method === "PUT");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ vault_id: OTHER });
  });

  it("lists the vaults in a sheet on a phone, and switches from it", async () => {
    renderShell({ path: "/" });
    expect(await screen.findByText("Main source")).toBeTruthy();
    fireEvent.click((await screen.findAllByRole("button", { name: /^Switch vault/ })).find((button) => button.getAttribute("aria-haspopup") === "dialog")!);
    const sheet = await screen.findByRole("dialog", { name: copy.vaults.menuTitle });
    expect(within(sheet).getByRole("button", { name: "Main" }).getAttribute("aria-current")).toBe("true");
    fireEvent.click(await within(sheet).findByRole("button", { name: "Work" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: copy.vaults.menuTitle })).toBeNull());
    expect(pickerTrigger().textContent).toContain("Work");
    expect(await screen.findByText("Work source")).toBeTruthy();
  });

  it("keeps the picker, the account card and the billing bar filled while a switch lands", async () => {
    let release!: () => void;
    renderShell({ path: "/", choosing: true, readsHoldAfterSwitch: new Promise<void>((resolve) => { release = resolve; }) });
    expect(await screen.findByText("Main source")).toBeTruthy();
    expect(await screen.findByText(EMAIL)).toBeTruthy();
    expect(await screen.findByText(copy.billing.issue)).toBeTruthy();
    await openPicker();
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Work/ }));
    // Every read is still on its way: the shell shows what it already knew, and the new Vault's name.
    await waitFor(() => expect(pickerTrigger().textContent).toContain("Work"));
    expect(screen.getByText(EMAIL)).toBeTruthy();
    // The limit is the Account's, so it is still said while the new Vault's reads are on their way.
    expect(screen.getByText(copy.billing.issue)).toBeTruthy();
    expect(screen.queryByText("Main source")).toBeNull();
    release();
    expect(await screen.findByText("Work source")).toBeTruthy();
  });

  it("keeps the menu open with the failure when a switch is refused", async () => {
    renderShell({ switchFails: true });
    await openPicker();
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Work/ }));
    expect(await screen.findByText(copy.failure.sentence("internal_error"))).toBeTruthy();
    expect(screen.getByRole("menu").isConnected).toBe(true);
    expect(screen.getByRole("menuitemradio", { name: /Main/ }).getAttribute("aria-checked")).toBe("true");
    expect(pickerTrigger().textContent).toContain("Main");
  });

  it("opens the Vaults page from the picker's menu", async () => {
    const router = renderShell();
    await openPicker();
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.vaults.manage }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/vaults"));
  });
});

describe("Vaults page", () => {
  it("lists every vault with what it holds, and offers to delete every one but Main", async () => {
    renderShell({ path: "/vaults" });
    expect(await screen.findByText(/1 source · 2 computers$/)).toBeTruthy();
    expect(screen.getByText(/1 source · 0 computers$/)).toBeTruthy();
    expect(screen.getByText(copy.vaults.pageSummary(2))).toBeTruthy();
    // Every button names its vault; Main has no Delete.
    expect(screen.getByRole("button", { name: copy.vaults.renameNamed("Main") })).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.vaults.renameNamed("Work") })).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.vaults.deleteNamed("Work") })).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.vaults.deleteNamed("Main") })).toBeNull();
  });

  it("opens another vault from its row and stays on the page", async () => {
    const router = renderShell({ path: "/vaults" });
    fireEvent.click(await screen.findByRole("button", { name: copy.vaults.open("Work") }));
    await waitFor(() => expect(pickerTrigger().textContent).toContain("Work"));
    expect(router.state.location.pathname).toBe("/vaults");
  });

  it("renames the open vault in a dialog and updates the picker", async () => {
    renderShell({ path: "/vaults" });
    fireEvent.click(await screen.findByRole("button", { name: copy.vaults.renameNamed("Main") }));
    const input = await screen.findByRole("textbox", { name: copy.vaults.nameLabel });
    expect(screen.getByRole("button", { name: copy.vaults.save }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(input, { target: { value: "Home" } });
    fireEvent.click(screen.getByRole("button", { name: copy.vaults.save }));
    await waitFor(() => expect(pickerTrigger().textContent).toContain("Home"));
    const call = vi.mocked(fetch).mock.calls.find(([path, init]) => String(path).endsWith(`/vaults/${SESSION.vault_id}`) && init?.method === "PATCH");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ name: "Home" });
  });

  it("renames a vault that is not open without opening it", async () => {
    renderShell({ path: "/vaults" });
    fireEvent.click(await screen.findByRole("button", { name: copy.vaults.renameNamed("Work") }));
    fireEvent.change(await screen.findByRole("textbox", { name: copy.vaults.nameLabel }), { target: { value: "Office" } });
    fireEvent.click(screen.getByRole("button", { name: copy.vaults.save }));
    expect(await screen.findByText("Office")).toBeTruthy();
    const calls = vi.mocked(fetch).mock.calls;
    const renamed = calls.find(([path, init]) => String(path).endsWith(`/vaults/${OTHER}`) && init?.method === "PATCH");
    expect(JSON.parse(String(renamed?.[1]?.body))).toEqual({ name: "Office" });
    expect(calls.some(([path, init]) => String(path).endsWith("/vaults/current") && init?.method === "PUT")).toBe(false);
    expect(pickerTrigger().textContent).toContain("Main");
  });

  it("renaming says another vault's name is taken, but not the vault's own in another case", async () => {
    renderShell({ path: "/vaults" });
    fireEvent.click(await screen.findByRole("button", { name: copy.vaults.renameNamed("Work") }));
    const input = await screen.findByRole("textbox", { name: copy.vaults.nameLabel });
    fireEvent.change(input, { target: { value: "MAIN" } });
    expect(screen.getByText(copy.failure.sentence("vault_name_taken"))).toBeTruthy();
    fireEvent.change(input, { target: { value: "WORK" } });
    expect(screen.queryByText(copy.failure.sentence("vault_name_taken"))).toBeNull();
    expect(screen.getByRole("button", { name: copy.vaults.save }).hasAttribute("disabled")).toBe(false);
  });

  const deleteWork = async () => {
    fireEvent.click(await screen.findByRole("button", { name: copy.vaults.deleteNamed("Work") }));
    await screen.findByRole("alertdialog");
    const confirm = screen.getByRole("button", { name: copy.vaults.deleteConfirm });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: copy.vaults.deleteFieldLabel }), { target: { value: "Work" } });
    fireEvent.click(confirm);
  };

  it("deletes the open vault once its name is typed back, and lands on Main", async () => {
    const router = renderShell({ path: "/vaults", current: OTHER });
    await deleteWork();
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    await waitFor(() => expect(pickerTrigger().textContent).toContain("Main"));
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.some(([path, init]) => String(path).endsWith(`/vaults/${OTHER}`) && init?.method === "DELETE")).toBe(true);
    // The server already moved the Session to Main; the tab reads it rather than switching.
    expect(calls.some(([path, init]) => String(path).endsWith("/vaults/current") && init?.method === "PUT")).toBe(false);
  });

  it("deletes a vault that is not open by opening it in the Session first, and lands on Main", async () => {
    const router = renderShell({ path: "/vaults" });
    await deleteWork();
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    await waitFor(() => expect(pickerTrigger().textContent).toContain("Main"));
    const calls = vi.mocked(fetch).mock.calls;
    const opened = calls.findIndex(([path, init]) => String(path).endsWith("/vaults/current") && init?.method === "PUT");
    const deleted = calls.findIndex(([path, init]) => String(path).endsWith(`/vaults/${OTHER}`) && init?.method === "DELETE");
    expect(opened).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(String(calls[opened]?.[1]?.body))).toEqual({ vault_id: OTHER });
    expect(deleted).toBeGreaterThan(opened);
    // The Session shows Work now; the tab still shows Main, so the delete names Work itself.
    expect(new Headers(calls[deleted]?.[1]?.headers).get(VAULT_HEADER)).toBe(OTHER);
  });

  it("keeps the page busy, and the tab on Main, while a vault that is not open is being deleted", async () => {
    let release = () => {};
    const router = renderShell({ path: "/vaults", deleteHolds: new Promise<void>((resolve) => { release = resolve; }) });
    await deleteWork();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true));
    // The tab never shows the Vault being deleted.
    expect(shownVault()).toBe(SESSION.vault_id);
    expect(pickerTrigger().textContent).toContain("Main");
    const busy = await screen.findByRole("button", { name: copy.vaults.deleteNamed("Work") });
    expect(busy.hasAttribute("disabled")).toBe(true);
    expect(busy.textContent).toBe(copy.vaults.deleting);
    release();
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("says why a delete was refused on the page, which stays on the vault it opened", async () => {
    const router = renderShell({ path: "/vaults", deleteRefused: true });
    await deleteWork();
    expect(await screen.findByText(copy.failure.sentence("vault_busy"))).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.vaults.deleteNamed("Work") }).hasAttribute("disabled")).toBe(false);
    // The Session was moved, so the next screen asks for Work and not for the Vault the tab showed before.
    await act(async () => { await router.navigate({ to: "/devices" }); });
    expect(shownVault()).toBe(OTHER);
    // The refusal is not kept for the next visit.
    await act(async () => { await router.navigate({ to: "/vaults" }); });
    expect(await screen.findByText(copy.vaults.pageSummary(2))).toBeTruthy();
    expect(screen.queryByText(copy.failure.sentence("vault_busy"))).toBeNull();
  });

  it("puts a person back in front of the delete after Google, for the vault the session shows", async () => {
    sessionStorage.setItem(STEP_UP_RESUME_KEY, JSON.stringify({ path: "/vaults", intent: "delete-vault" }));
    renderShell({ path: "/vaults", current: OTHER });
    expect(await screen.findByText(copy.vaults.deleteTitle("Work"))).toBeTruthy();
  });

  it("offers no delete after Google when the session shows Main", async () => {
    sessionStorage.setItem(STEP_UP_RESUME_KEY, JSON.stringify({ path: "/vaults", intent: "delete-vault" }));
    renderShell({ path: "/vaults" });
    expect(await screen.findByText(copy.vaults.pageSummary(2))).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
