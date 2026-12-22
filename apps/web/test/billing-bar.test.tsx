// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { createQueryClient } from "../src/api/query-client.js";
import { billingQueryOptions } from "../src/billing/queries.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **A billing problem is said above every screen, not only on Sources** — the sources over the
 * plan's limit with nothing chosen yet, and a Paddle payment that did not go through.
 */

const PLAN = { plan: "free" as const, connection_limit: 3, connection_usage: 4, over_limit: true, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z" };
const SUBSCRIPTION = {
  id: "b2f1e1a4-0000-4000-8000-000000000009", plan: "pro", source: "paddle", created_at: "2026-09-01T00:00:00.000Z",
  starts_at: "2026-09-01T00:00:00.000Z", expires_at: null, indefinite: false, interval: "monthly", trial_end: null,
  eligible_period_end: "2026-10-01T00:00:00.000Z", grace_deadline: "2026-10-20T00:00:00.000Z",
  scheduled_action: null, scheduled_effective_at: null, unresolved: false,
};

let requested: string[];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Read on every request, so a test can change what the server says next. */
function renderAt(path: string, answers: { billing?: boolean; choose?: boolean; status?: string }) {
  const handlers: Record<string, () => Response> = {
    "/api/auth/session": () => json({ account_id: SUBSCRIPTION.id, vault_id: SUBSCRIPTION.id, expires_at: "2027-01-01T00:00:00.000Z", billing_enabled: answers.billing ?? true }),
    "/api/dashboard/devices": () => json({ devices: [], setup_codes: [] }),
    "/api/dashboard/connections/quota-selection": () => json({
      state: answers.choose ? "required" : "not_needed", plan: PLAN, fingerprint: "a".repeat(64), selectable_ids: [], selected_ids: [], connections: [],
    }),
    "/api/dashboard/billing": () => json({
      enforcement_enabled: true, plan: PLAN, subscriptions: [{ ...SUBSCRIPTION, status: answers.status ?? "active" }],
      checkout: { state: "none", attempt_id: null, interval: null, transaction_id: null, reference: null },
      permitted_intervals: ["monthly", "yearly"], transactions: [],
    }),
  };
  vi.mocked(globalThis.fetch).mockImplementation((input) => {
    requested.push(String(input));
    const handler = handlers[String(input)];
    return Promise.resolve(handler ? handler() : json({ error: "not_found", message: "no handler" }, 404));
  });
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { retry: false } });
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [path] }) });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, queryClient };
}

beforeEach(() => {
  requested = [];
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

it("is one Billing Issue link to Pro on Devices too, over the limit", async () => {
  renderAt("/devices", { choose: true });

  const bar = await screen.findByRole("region", { name: copy.billing.issue });
  expect(within(bar).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([[copy.billing.issue, "/app/billing/pro"]]);
  expect(within(bar).queryByRole("button")).toBeNull();
});

it("has no close: it stays until the problem is gone, then goes", async () => {
  const answers = { choose: false, status: "past_due" };
  const { router, queryClient } = renderAt("/devices", answers);

  const bar = await screen.findByRole("region", { name: copy.billing.issue });
  expect(within(bar).getAllByRole("link")).toHaveLength(1);
  expect(within(bar).queryByRole("button")).toBeNull();

  await router.navigate({ to: "/account" });
  await vi.waitFor(() => expect(router.state.status).toBe("idle"));
  expect(screen.getByRole("region", { name: copy.billing.issue })).toBeTruthy();

  answers.status = "active";
  await queryClient.invalidateQueries({ queryKey: billingQueryOptions().queryKey });
  await vi.waitFor(() => expect(screen.queryByText(copy.billing.issue)).toBeNull());
});

it("leads to Billing when a payment did not go through", async () => {
  renderAt("/devices", { status: "past_due" });

  const bar = await screen.findByRole("region", { name: copy.billing.issue });
  expect(within(bar).getByRole("link", { name: copy.billing.issue }).getAttribute("href")).toMatch(/\/billing$/);
});

it("is still one link, to Billing, when both are true", async () => {
  renderAt("/devices", { choose: true, status: "past_due" });

  const bar = await screen.findByRole("region", { name: copy.billing.issue });
  await vi.waitFor(() => expect(within(bar).getByRole("link", { name: copy.billing.issue }).getAttribute("href")).toMatch(/\/billing$/));
  expect(within(bar).getAllByRole("link")).toHaveLength(1);
  expect(screen.getAllByText(copy.billing.issue)).toHaveLength(1);
});

it("draws nothing while the plan holds and the payment went through", async () => {
  renderAt("/devices", {});

  await screen.findByRole("heading", { name: copy.devices.title });
  await vi.waitFor(() => expect(requested).toContain("/api/dashboard/billing"));
  expect(screen.queryByText(copy.billing.issue)).toBeNull();
});

it("asks nothing about billing when billing is switched off", async () => {
  renderAt("/devices", { billing: false, choose: true, status: "past_due" });

  await screen.findByRole("heading", { name: copy.devices.title });
  expect(screen.queryByText(copy.billing.issue)).toBeNull();
  expect(requested.filter((path) => path.includes("billing") || path.includes("quota-selection"))).toEqual([]);
});
