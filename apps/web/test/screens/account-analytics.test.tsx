// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { AUTH_BASE_PATH, DASHBOARD_API_BASE_PATH, type DashboardAccountResponseWire } from "@moat8/contract";
import { createQueryClient } from "../../src/api/query-client.js";
import { copy } from "../../src/copy.js";
import { resetPollRegime } from "../../src/dashboard/poll.js";
import { calendarDate } from "../../src/format/intl.js";
import { createAppRouter } from "../../src/router.js";

/**
 * **The *Usage analytics* switch on Settings**  — one button that
 * objects and withdraws, the sentence saying which is in force, and a failed write that says so.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const OBJECTED_AT = "2026-10-07T10:00:00.000Z";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A server with state: the account read answers what the last write stored, and every write is kept. */
function serve(options: { readonly objectedAt?: string | null; readonly failWrite?: boolean } = {}) {
  const account: DashboardAccountResponseWire = {
    email: "ada@example.com",
    connected_since: "2026-09-01T00:00:00.000Z",
    analytics_objected_at: options.objectedAt ?? null,
    plan_choice_completed_at: "2026-08-01T00:00:00.000Z",
  };
  const writes: unknown[] = [];

  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
    if (path === `${DASHBOARD_API_BASE_PATH}/account` && method === "GET") return Promise.resolve(json(account));
    if (path === `${DASHBOARD_API_BASE_PATH}/sessions`) return Promise.resolve(json({ sessions: [] }));
    if (path === `${DASHBOARD_API_BASE_PATH}/account/analytics` && method === "PUT") {
      const body = JSON.parse(String(init?.body)) as { objected: boolean };
      writes.push(body);
      if (options.failWrite) return Promise.resolve(json({ error: "internal", message: "It broke" }, 500));
      account.analytics_objected_at = body.objected ? OBJECTED_AT : null;
      return Promise.resolve(json({ analytics_objected_at: account.analytics_objected_at }));
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  });

  return { writes };
}

async function openSettings() {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: ["/account"] }) });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByText(copy.account.analyticsTitle);
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  document.cookie = "session_csrf=a-token-for-the-double-submit";
});

afterEach(() => {
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the Usage analytics switch", () => {
  it("says what is recorded, and turning it off objects and says since when", async () => {
    const { writes } = serve();
    await openSettings();
    expect(screen.getByText(copy.account.analyticsOn)).toBeTruthy();
    expect(screen.getByText(copy.account.analyticsDelete)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Applications" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: copy.account.analyticsTurnOff }));

    expect(await screen.findByText(copy.account.analyticsOff(calendarDate(OBJECTED_AT)))).toBeTruthy();
    expect(writes).toEqual([{ objected: true }]);
    expect(screen.getByRole("button", { name: copy.account.analyticsTurnOn })).toBeTruthy();
  });

  it("turns back on from an objection", async () => {
    const { writes } = serve({ objectedAt: OBJECTED_AT });
    await openSettings();
    expect(screen.getByText(copy.account.analyticsOff(calendarDate(OBJECTED_AT)))).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: copy.account.analyticsTurnOn }));

    expect(await screen.findByText(copy.account.analyticsOn)).toBeTruthy();
    expect(writes).toEqual([{ objected: false }]);
  });

  it("says a write failed and leaves the switch where it was", async () => {
    serve({ failWrite: true });
    await openSettings();

    fireEvent.click(screen.getByRole("button", { name: copy.account.analyticsTurnOff }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText(copy.account.analyticsOn)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.account.analyticsTurnOff })).toBeTruthy();
  });
});
