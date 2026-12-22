// @vitest-environment jsdom
import { copy } from "../src/copy.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import type { DashboardConnectionWire, QuotaSelectionResponse } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";
import { resetPollRegime } from "../src/dashboard/poll.js";

const ids = [1, 2, 3, 4].map((id) => `b2f1e1a4-0000-4000-8000-${String(id).padStart(12, "0")}`);
const plan = {plan: "free" as const, connection_limit: 3, connection_usage: 4, over_limit: true, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"};
const cards: DashboardConnectionWire[] = ids.map((id, index) => ({id, source_type: "google_drive", source_name: "Google Drive", account_label: `Account ${index + 1}`,
  via_bastion: false, tariff_paused: false, state: index === 1 ? "needs_reconnect" : "active", last_read_at: null, last_read_failed_at: null,
  file_count: 2, reading: false, read_progress: null, coverage: null}));
let state: QuotaSelectionResponse;
let writes: unknown[];
let failPost: "stale" | "before" | "after" | null;
let selectionReads: number;
let failReads: boolean;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}});

beforeEach(() => {
  state = {state: "required", plan, fingerprint: "a".repeat(64), selectable_ids: ids, selected_ids: [], connections: cards.map((card) => ({id: card.id, vault_id: ids[0]!, vault_name: "Main", source_type: card.source_type, account_label: card.account_label}))};
  writes = []; failPost = null; selectionReads = 0; failReads = false;
  for (const card of cards) card.tariff_paused = false;
  document.cookie = "session_csrf=synthetic";
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/dashboard/account") return json({email:"owner@example.com",connected_since:"2026-08-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:"2026-08-01T00:00:00.000Z"});
    if (path === "/api/auth/session") return json({account_id: ids[0], vault_id: ids[1], expires_at: "2027-01-01T00:00:00.000Z"});
    if (path === "/api/dashboard/connections/quota-selection") {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)); writes.push(body);
        const failure = failPost; failPost = null;
        if (failure === "before") throw new TypeError("Synthetic response loss before write");
        if (failure === "stale") {
          state = {...state, fingerprint: "c".repeat(64)};
          return json({error: "connection_selection_stale", message: "Refresh"}, 409);
        }
        for (const card of cards) card.tariff_paused = !body.selected_ids.includes(card.id);
        state = {...state, state: "confirmed", fingerprint: "b".repeat(64), selected_ids: body.selected_ids, plan: {...plan, connection_usage: 3, over_limit: false}};
        if (failure === "after") throw new TypeError("Synthetic response loss after write");
      } else {selectionReads++; if (failReads) throw new TypeError("Synthetic read outage");}
      return json(state);
    }
    if (path === "/api/dashboard/connections") return json({plan: state.plan, vault: {line: {kind: "cold"}, poll_interval_seconds: 45}, connections: cards});
    if (path === "/api/dashboard/devices") return json({devices: [], setup_codes: []});
    if (path === "/api/dashboard/catalog") return json({sources: []});
    return json({error: "not_found", message: "No fixture route"}, 404);
  }));
});
afterEach(() => {cleanup(); sessionStorage.clear(); resetPollRegime(); vi.unstubAllGlobals(); vi.restoreAllMocks();});
function mount(path = "/sources/select") {
  const client = createQueryClient();
  client.setDefaultOptions({queries: {retry: false}});
  const router = createAppRouter(client, {history: createMemoryHistory({initialEntries: [path]})});
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
  return router;
}

it("shows distinct house cards and authorization, counts exact selection, and confirms only explicitly", async () => {
  const router = mount();
  const boxes = await screen.findAllByRole("checkbox");
  expect(boxes).toHaveLength(4);
  expect(screen.getByRole("checkbox", {name: /Account 2/})).toBeTruthy();
  expect(screen.queryByText("Reconnect needed")).toBeNull();
  expect(screen.queryByRole("button", {name: /refresh/i})).toBeNull();
  expect(screen.queryByRole("link", {name: "Google Drive"})).toBeNull();
  expect(screen.queryByText(/^Keep Google Drive/)).toBeNull();
  for (const [index, box] of boxes.entries()) {
    const card = box.closest("[data-selected]") as HTMLElement;
    expect(within(card).getAllByRole("paragraph").map((line) => line.textContent)).toEqual([`Account ${index + 1}`]);
  }
  const confirm = screen.getByRole("button", {name: "Confirm selection"}) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  for (const box of boxes.slice(0, 3)) fireEvent.click(box.closest("label")!);
  expect(screen.getByRole("status").textContent).toContain("3 of 3");
  expect((boxes[3] as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(boxes[3]!.closest("label")!);
  expect((boxes[3] as HTMLInputElement).checked).toBe(false);
  expect(confirm.disabled).toBe(false);
  expect(writes).toEqual([]);
  fireEvent.click(confirm);
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  expect(writes).toEqual([{fingerprint: "a".repeat(64), selected_ids: ids.slice(0, 3)}]);
  expect(await screen.findByText(copy.quotaSelection.paused)).toBeTruthy();
  expect(screen.getByText("Paused")).toBeTruthy();
  expect(screen.getAllByText("Connected")).toHaveLength(2);
  expect(screen.queryByText(/Your source choice is confirmed/)).toBeNull();
});


it("says what the choice fixes on Free, and that disconnecting a kept source frees its place", async () => {
  mount();
  await screen.findAllByRole("checkbox");
  // It used to say the choice could never be replaced or added to, but disconnecting frees a place.
  expect(screen.getByText("The others will be paused and their saved files kept. While you stay on Free, this choice cannot be changed and paused sources cannot be resumed. Disconnecting a source frees its place for another and deletes its files. Pro resumes all paused sources.")).toBeTruthy();
  expect(screen.queryByText(/cannot replace or add to it later/)).toBeNull();
});

it("leaves draft unapplied when navigating back", async () => {
  const router = mount();
  fireEvent.click((await screen.findAllByRole("checkbox"))[0]!);
  fireEvent.click(screen.getByRole("link", {name: "Back to sources"}));
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  expect(writes).toEqual([]);
});

it("refreshes a stale choice, keeps valid checkboxes and requires another explicit confirmation", async () => {
  mount();
  const boxes = await screen.findAllByRole("checkbox");
  for (const box of boxes.slice(0, 3)) fireEvent.click(box);
  failPost = "stale";
  fireEvent.click(screen.getByRole("button", {name: "Confirm selection"}));
  expect(await screen.findByText(/Your plan or sources changed/)).toBeTruthy();
  await waitFor(() => expect(selectionReads).toBeGreaterThan(1));
  expect(writes).toHaveLength(1);
  for (const box of boxes.slice(0, 3)) expect((box as HTMLInputElement).checked).toBe(true);
  await waitFor(() => expect((screen.getByRole("button", {name: "Confirm selection"}) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", {name: "Confirm selection"}));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]).toEqual({fingerprint: "c".repeat(64), selected_ids: ids.slice(0, 3)});
});

it.each(["before", "after"] as const)("reads authoritative state after an unknown %s-write outcome before retry or exit", async (when) => {
  const router = mount();
  for (const box of (await screen.findAllByRole("checkbox")).slice(0, 3)) fireEvent.click(box);
  failPost = when;
  fireEvent.click(screen.getByRole("button", {name: "Confirm selection"}));
  await waitFor(() => expect(selectionReads).toBeGreaterThan(1));
  expect(writes).toHaveLength(1);
  if (when === "after") await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  else {
    expect(router.state.location.pathname).toBe("/sources/select");
    await waitFor(() => expect((screen.getByRole("button", {name: "Confirm selection"}) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", {name: "Confirm selection"}));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(writes).toHaveLength(2);
  }
});

it.each(["disconnect", "pro"])("leaves an unnecessary selector automatically after %s", async (reason) => {
  state = {...state, state: "not_needed", plan: {...plan, over_limit: false, ...(reason === "pro" ? {plan: "pro", connection_limit: null} : {connection_usage: 3})}};
  const router = mount();
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(writes).toEqual([]);
});


it("keeps loading read-only, shows a failed initial read and refreshes before offering choices", async () => {
  const original = vi.mocked(fetch).getMockImplementation()!;
  let release: (response: Response) => void = () => {};
  let hold = true;
  vi.mocked(fetch).mockImplementation((input, init) => {
    if (String(input) === "/api/dashboard/connections/quota-selection" && hold) return new Promise<Response>((resolve) => {release = resolve;});
    return original(input, init);
  });
  mount();
  expect(await screen.findByRole("heading", {name: "Choose sources to keep updating"})).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(writes).toEqual([]);
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).endsWith("quota-selection"))).toBe(true));
  hold = false;
  release(json({error: "request_failed", message: "Synthetic initial failure"}, 503));
  const retry = await screen.findByRole("button", {name: copy.failure.retry});
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findAllByRole("checkbox")).toHaveLength(4);
  expect(writes).toEqual([]);
});


it("blocks blind retry when an unknown saved outcome cannot be read back", async () => {
  const router = mount();
  for (const box of (await screen.findAllByRole("checkbox")).slice(0, 3)) fireEvent.click(box);
  failPost = "after"; failReads = true;
  fireEvent.click(screen.getByRole("button", {name: "Confirm selection"}));
  expect(await screen.findByText(/check whether your choice was saved/)).toBeTruthy();
  await waitFor(() => expect((screen.getByRole("button", {name: "Confirm selection"}) as HTMLButtonElement).disabled).toBe(true));
  expect(writes).toHaveLength(1);
  failReads = false;
  fireEvent.click(screen.getByRole("button", {name: copy.failure.retry}));
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  expect(writes).toHaveLength(1);
});
