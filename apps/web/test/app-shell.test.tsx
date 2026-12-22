// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type DashboardAccountResponseWire,
  type DashboardConnectionsResponseWire,
  type DashboardDevicesResponseWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **The frame says whose session it is, beside the control that ends it.** The session answer
 * carries no email by design, so the shell reads `GET /api/dashboard/account` — and must never wait
 * on it: a frame that blocks on a side request is a blank page on a slow one.
 */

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

function renderShell(options: { readonly account: boolean; readonly sessionOverrides?: Record<string, unknown> }) {
  const handlers: Record<string, () => Response> = {
    [`${AUTH_BASE_PATH}/session`]: () => json({ ...SESSION, ...options.sessionOverrides }),
    [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(CONNECTIONS),
    [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(DEVICES),
    ...(options.account ? { [`${DASHBOARD_API_BASE_PATH}/account`]: () => json(ACCOUNT) } : {}),
  };
  vi.mocked(globalThis.fetch).mockImplementation((input) => {
    const handler = handlers[String(input)];
    if (!handler) return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    return Promise.resolve(handler());
  });

  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: ["/start"] }) });

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the shell's account card opens a menu with Settings and Sign out", () => {
  it("shows an account card — avatar, Signed in as, the email — as the menu's trigger", async () => {
    renderShell({ account: true });

    const email = await screen.findByText(EMAIL);
    const trigger = screen.getByRole("button", { name: copy.shell.accountMenu.trigger });
    expect(trigger.contains(email)).toBe(true);
    expect(email.getAttribute("title")).toBe(EMAIL);
    expect(email.previousElementSibling?.textContent).toBe(copy.shell.signedInAs);
    // The avatar is decoration, the email's first letter, and hidden from assistive technology.
    const avatar = trigger.firstElementChild;
    expect(avatar?.textContent).toBe("M");
    expect(avatar?.getAttribute("aria-hidden")).toBe("true");
    // Settings left the navigation for the menu.
    expect(screen.queryByRole("link", { name: copy.shell.accountMenu.settings })).toBeNull();
  });

  it("opens a menu with Add a device, Settings linking to /account, and Sign out", async () => {
    renderShell({ account: true });

    const trigger = await screen.findByRole("button", { name: copy.shell.accountMenu.trigger });
    fireEvent.keyDown(trigger, { key: "Enter" });

    const settings = await screen.findByRole("menuitem", { name: copy.shell.accountMenu.settings });
    expect(settings.getAttribute("href")).toMatch(/\/account$/);
    const addDevice = screen.getByRole("menuitem", { name: copy.shell.accountMenu.addDevice });
    expect(addDevice.getAttribute("href")).toMatch(/\/devices\/new$/);
    expect(screen.getByRole("menuitem", { name: copy.shell.signOut.trigger })).toBeTruthy();
  });

  it("still frames the page, with no email line, when the account read is not answered", async () => {
    renderShell({ account: false });

    expect(await screen.findByRole("button", { name: copy.shell.accountMenu.trigger })).toBeTruthy();
    expect(screen.queryByText(EMAIL)).toBeNull();
  });
});

describe("a phone's menu sheet holds the foot of the sidebar", () => {
  it("says whose session it is, and offers the account's pages, help and Sign out", async () => {
    renderShell({ account: true });

    fireEvent.click(await screen.findByRole("button", { name: copy.shell.menu }));

    const sheet = await screen.findByRole("dialog", { name: copy.shell.menu });
    expect(within(sheet).getByText(`${copy.shell.signedInAs} ${EMAIL}`)).toBeTruthy();
    expect(within(sheet).getByRole("link", { name: copy.shell.accountMenu.addDevice }).getAttribute("href")).toMatch(/\/devices\/new$/);
    expect(within(sheet).getByRole("link", { name: copy.shell.accountMenu.settings }).getAttribute("href")).toMatch(/\/account$/);
    expect(within(sheet).getByRole("button", { name: copy.support.sidebar })).toBeTruthy();
    expect(within(sheet).getByRole("button", { name: copy.shell.signOut.trigger })).toBeTruthy();
  });

  it("closes into the sign-out confirmation", async () => {
    renderShell({ account: true });

    fireEvent.click(await screen.findByRole("button", { name: copy.shell.menu }));
    const sheet = await screen.findByRole("dialog", { name: copy.shell.menu });
    fireEvent.click(within(sheet).getByRole("button", { name: copy.shell.signOut.trigger }));

    expect(await screen.findByRole("alertdialog", { name: copy.shell.signOut.title })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: copy.shell.menu })).toBeNull();
  });
});

describe("the sidebar's Help & support", () => {
  it("opens the help panel on the person's requests", async () => {
    renderShell({ account: true });

    fireEvent.click(await screen.findByRole("button", { name: copy.support.sidebar }));

    const panel = screen.getByRole("region", { name: copy.assistant.title });
    expect(panel.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(copy.support.tab);
    // The button pressed stays on the page, but the keyboard follows the panel it opened.
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: copy.support.tab }));
    expect(screen.queryByRole("button", { name: copy.assistant.launcher })).toBeNull();
  });

  it("hides Help & support and the assistant launcher when assistant_enabled is false", async () => {
    renderShell({ account: true, sessionOverrides: { assistant_enabled: false } });

    await screen.findByText(EMAIL);
    expect(screen.queryByRole("button", { name: copy.support.sidebar })).toBeNull();
    expect(screen.queryByRole("button", { name: copy.assistant.launcher })).toBeNull();
  });
});
