// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  ALL_CONNECTIONS,
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type DashboardConnectionsResponseWire,
  type DashboardDevicesResponseWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { QUIET_AFTER_INTERVALS, resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **The Sources screen, on the two claims a pure function cannot make.**
 *
 * Everything about *what* the screen says is proven in `dashboard-lines.test.ts` without a DOM. What
 * needs one is placement.
 *
 * The DOM comes from the pragma at the top of this file — one `pnpm test`, one `unit` project.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

/**
 * Relative to the real clock rather than a fixed instant. Every timestamp on this surface is
 * rendered as a *span*, so a payload pinned to a date in a source file drifts into
 * "3 months ago" the moment the calendar moves past it. The pure functions are where a frozen `now`
 * belongs; a screen test wants a plausible one.
 */
const AN_HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString();

/** Long enough for `query-client.ts`'s three attempts and their backoff on a `5xx` to finish. */
const THROUGH_THE_RETRIES = { timeout: 8_000 };

/**
 * The one card, on its own, so a test that wants it in another state spreads *this* rather than
 * indexing into the payload below — `noUncheckedIndexedAccess` makes `connections[0]` a
 * `Card | undefined`, and spreading an optional silently makes every field optional too.
 */
function aConnection(): DashboardConnectionsResponseWire["connections"][number] {
  return {
    id: "b2f1e1a4-0000-4000-8000-000000000003",
    source_type: "fixture",
    source_name: "Ledger exports",
    account_label: "books@acme.test",
    via_bastion: false,
    tariff_paused: false,
    state: "active",
    last_read_at: AN_HOUR_AGO,
    last_read_failed_at: null,
    file_count: 1834,
    reading: false,
    read_progress: null,
    coverage: null,
  };
}

function connectionsPayload(): DashboardConnectionsResponseWire {
  return {
    plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: {
      line: { kind: "all_connected", connection_count: 1 },
      poll_interval_seconds: 45,
    },
    connections: [aConnection()],
  };
}

/** No computer has ever been added. The other half of `setupState()`'s input. */
function noDevices(): DashboardDevicesResponseWire {
  return { devices: [], setup_codes: [] };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Routes by path, so a screen's own request and the session's cannot be confused for one another. */
function serve(handlers: Record<string, () => Response>) {
  handlers = {[`${DASHBOARD_API_BASE_PATH}/account`]: () => json({email:"owner@example.com",connected_since:"2026-08-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:"2026-08-01T00:00:00.000Z"}), ...handlers};
  vi.mocked(globalThis.fetch).mockImplementation((input) => {
    const path = String(input);
    const handler = handlers[path];
    if (!handler) return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    return Promise.resolve(handler());
  });
}

function renderApp(initialPath: string) {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [initialPath] }) });

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return { router, queryClient };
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

describe("the Sources screen renders what the wire says [spec §1]", () => {
  it("announces the enforced plan-relative limit in the billing bar, with a selector entry, and keeps saved Connections visible", async () => {
    const payload = connectionsPayload();
    payload.plan = {...payload.plan, connection_limit: 3, connection_usage: 4, over_limit: true};
    payload.connections = [1, 2, 3, 4].map((id) => ({...aConnection(),
      id: `b2f1e1a4-0000-4000-8000-${String(id).padStart(12, "0")}`,
      state: id === 2 ? "needs_reconnect" : "active",
    }));
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(payload),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(noDevices()),
      [`${DASHBOARD_API_BASE_PATH}/connections/quota-selection`]: () => json({state: "required", plan: payload.plan, fingerprint: "a".repeat(64), selectable_ids: payload.connections.map((connection) => connection.id), selected_ids: [], connections: []}),
    });
    renderApp("/");
    const notice = await screen.findByRole("region", {name: copy.billing.issue});
    const choose = await screen.findByRole("link", {name: "Choose sources"});
    expect(choose.getAttribute("href")).toBe("/app/sources/select");
    expect(screen.getAllByRole("link", {name: "Ledger exports"})).toHaveLength(4);
    // The plan's count is a line of the Vault line's notice, not a sentence of its own.
    expect(screen.getByText(/4 of 3 allowed sources connected/).parentElement?.textContent).toContain("sources");
    // The computer action shares the notice, with Get Pro still last.
    expect(within(notice).getByRole("link", {name: copy.billing.issue}).getAttribute("href")).toBe("/app/billing/pro");
    expect(screen.getAllByRole("link", {name: copy.billing.buyPro}).map((link) => link.getAttribute("href"))).toEqual(["/app/billing/pro"]);
    await screen.findByRole("link", {name: copy.setupNotice.needsComputerAction});
    expect([...choose.parentElement!.querySelectorAll("a")].map((link) => link.textContent)).toEqual(["Choose sources", copy.setupNotice.needsComputerAction, copy.billing.buyPro]);
    expect(within(notice).queryByRole("link", {name: "Choose sources"})).toBeNull();
    // Over the limit there is no adding a source: the notice holds the ways out.
    expect(screen.queryByRole("link", {name: copy.sources.add})).toBeNull();
    expect(screen.getAllByText("Paused")).toHaveLength(4);
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByText("Reconnect needed")).toBeNull();
  });

  it("offers Get Pro beside the count at the limit, with no billing bar", async () => {
    const payload = connectionsPayload();
    payload.plan = {...payload.plan, connection_limit: 3, connection_usage: 3, over_limit: false};
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(payload),
    });

    renderApp("/");

    expect(await screen.findByText("3 of 3 allowed sources connected")).toBeTruthy();
    expect(screen.getAllByRole("link", {name: copy.billing.buyPro}).map((link) => link.getAttribute("href"))).toEqual(["/app/billing/pro"]);
    expect(screen.queryByRole("region", {name: copy.billing.issue})).toBeNull();
  });

  it("says the Vault line the server ranked, and the card's three lines", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(connectionsPayload()),
    });

    renderApp("/");

    expect(await screen.findByText(copy.sources.vaultAllConnected(1))).toBeTruthy();
    expect(screen.getByText("Free plan")).toBeTruthy();
    expect(screen.getByText("0 of 3 allowed sources connected")).toBeTruthy();
    expect(screen.queryByRole("link", {name: copy.billing.buyPro})).toBeNull();
    expect(screen.getByRole("link", { name: "Ledger exports" })).toBeTruthy();
    expect(screen.getByText("books@acme.test")).toBeTruthy();
    expect(screen.getByText(copy.sources.stateWord("active"))).toBeTruthy();
    expect(screen.getByText(copy.sources.lastRead("1 hour ago"))).toBeTruthy();
    expect(screen.getByText(copy.sources.fileCount("1,834", 1834))).toBeTruthy();
  });

  it("shows no Reconnect on a card whose Source has no repair to go to", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () =>
        json({
          plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: {
            line: { kind: "needs_reconnect", connection_count: 1, needs_reconnect_count: 1, source_name: "Ledger exports" },
            poll_interval_seconds: 45,
          },
          connections: [{ ...aConnection(), state: "needs_reconnect" }],
        } satisfies DashboardConnectionsResponseWire),
    });

    renderApp("/");

    // The state is still said — that is the honest thing, and it is what the person needs to know.
    expect(await screen.findByText(copy.sources.stateWord("needs_reconnect"))).toBeTruthy();
    // An affordance a person cannot act on is a defect (map, standing rules). The catalog is not
    // served here, so nothing says this Source has a connect path and a repair on its page — so no
    // button, and not a disabled one either, which would claim the ability exists and is momentarily
    // unavailable. The card that does get one is `reconnect-paste.test.tsx`'s.
    expect(screen.queryByRole("button", { name: /reconnect/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /reconnect/i })).toBeNull();
  });

  it("shows no account line on a card whose account_label is null", async () => {
    // The server sends `null` for a Source whose account is a bare number (Fathom's user id), and
    // the name the person typed at connect is the whole title. Nothing stands in for the account.
    const numbered = {
      ...aConnection(),
      kind: "standard",
      application: null,
      id: "b2f1e1a4-0000-4000-8000-000000000004",
      source_type: "fathom",
      source_name: "Team calls",
      account_label: null,
      via_bastion: false,
      tariff_paused: false,
    };
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () =>
        json({ ...connectionsPayload(), connections: [aConnection(), numbered] } satisfies DashboardConnectionsResponseWire),
    });

    renderApp("/");

    const readable = await screen.findByRole("link", { name: "Ledger exports" });
    const unreadable = screen.getByRole("link", { name: "Team calls" });
    // The headings block holds the name and, when there is one, the account under it.
    expect(readable.parentElement?.children).toHaveLength(2);
    expect(unreadable.parentElement?.children).toHaveLength(1);
  });

  it("renders two Notion Connections as Notion over two different workspace names", async () => {
    // The type is the same word on both cards — it comes from the plugin, never a row — and the
    // second line is the only thing that tells them apart. Two links of the same accessible name is
    // allowed.
    const first = { ...aConnection(), id: "b2f1e1a4-0000-4000-8000-000000000005", source_type: "notion", source_name: "Notion", account_label: "Anna's workspace" };
    const second = { ...aConnection(), id: "b2f1e1a4-0000-4000-8000-000000000006", source_type: "notion", source_name: "Notion", account_label: "Bramble Co" };
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () =>
        json({ ...connectionsPayload(), connections: [first, second] } satisfies DashboardConnectionsResponseWire),
    });

    renderApp("/");

    const notionLinks = await screen.findAllByRole("link", { name: "Notion" });
    expect(notionLinks).toHaveLength(2);
    expect(screen.getByText("Anna's workspace")).toBeTruthy();
    expect(screen.getByText("Bramble Co")).toBeTruthy();
  });

  it("shows retained archive reach separately from a cold pending import", async () => {
    const connection = { ...aConnection(), source_type: "slack", source_name: "Slack", archive_reach: "2025-12-25",
      archive_status: { available: true, state: "queued" as const, kind: "import" as const, operation_id: "b2f1e1a4-0000-4000-8000-000000000009", accepted_at: AN_HOUR_AGO, next_manual_at: null, waiting_for_device: true, disabled_reason: "unfinished" as const } };
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ ...connectionsPayload(), connections: [connection] } satisfies DashboardConnectionsResponseWire),
    });
    renderApp("/");
    expect(await screen.findByText("Oldest retained day: December 25, 2025.")).toBeTruthy();
    expect(screen.getByText("History import will continue when a Device syncs.")).toBeTruthy();
    expect(screen.queryByText("History import completed.")).toBeNull();
  });

  it("names the Connection in the read-failure sentence the same way the card does", async () => {
    // Two Connections of one type say the same two words on the title line, so the sentence that
    // names one for a failure has to fold the account in to stay distinguishing.
    const failed = {
      ...aConnection(),
      source_type: "notion",
      source_name: "Notion",
      account_label: "Anna's workspace",
      last_read_at: null,
      last_read_failed_at: AN_HOUR_AGO,
    };
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () =>
        json({ ...connectionsPayload(), connections: [failed] } satisfies DashboardConnectionsResponseWire),
    });

    renderApp("/");

    expect(await screen.findByText(copy.sources.readFailed(copy.devices.sourceName("Notion", "Anna's workspace")))).toBeTruthy();
  });

  it("sends a Vault that was never set up to /start", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [] }),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(noDevices()),
    });

    const { router } = renderApp("/");

    expect(await screen.findByText(copy.start.source.lede)).toBeTruthy();
    expect(router.state.location.pathname).toBe("/start");
  });

  /**
   * **A failed first connect goes to the wizard, banner and all**. It used to be kept on
   * `/` so the banner was seen; the wizard is where the retry lives now, so the params travel with
   * the redirect and step one says what happened.
   */
  it("carries a failed first connect on to /start, with its banner", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [] }),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(noDevices()),
    });

    const { router } = renderApp("/?connect=failed");

    expect(await screen.findByText(copy.connectReturn.failureUnknown)).toBeTruthy();
    expect(router.state.location.pathname).toBe("/start");
  });

  it("shows the real screen when every source was disconnected, with one invitation and no notice", async () => {
    // A turned-off computer is what says this Vault was set up once — so no onboarding again.
    const devices = noDevices();
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [] }),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () =>
        json({
          ...devices,
          devices: [
            {
              kind: "standard",
              application: null,
              id: "b2f1e1a4-0000-4000-8000-000000000004",
              name: "Studio laptop",
              sources: ALL_CONNECTIONS,
              last_seen_at: null,
              revoked_at: "2026-09-01T00:00:00.000Z",
              file_filters: null,
              created_at: "2026-08-01T00:00:00.000Z",
              last_pulse_at: null,
              files_confirmed_at: null,
              client_name: null,
              client_version: null,
              client_kind: null,
              scope_edit_supported: false,
              platform: null,
              ip: null,
            },
          ],
        }),
    });

    renderApp("/");

    expect(await screen.findByText(copy.sources.vaultCold)).toBeTruthy();
    expect(screen.getByRole("heading", { name: copy.sources.title })).toBeTruthy();
    expect(screen.getByText(copy.sources.empty.lede)).toBeTruthy();
    expect(screen.getByRole("link", { name: copy.sources.empty.action })).toBeTruthy();

    // ⚠ **Nothing on an untouched Vault.** The empty state is the invitation; a setup notice beside
    // it would be two links saying one thing.
    await waitFor(() => {
      expect(screen.queryByText(copy.setupNotice.needsComputer)).toBeNull();
      expect(screen.queryByText(copy.setupNotice.needsSource)).toBeNull();
    });
  });
});

/**
 * **Half-finished setup, on the screen a person is standing on**.
 *
 * The notice is what makes the two steps survive the trip to a provider: connecting lands on a fixed
 * address, so the second half has to be offered by the screen rather than remembered by the app.
 */
describe("the Vault line offers the missing computer without a second notice", () => {
  it("offers the computer when a source is connected and nothing is receiving", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(connectionsPayload()),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(noDevices()),
    });

    renderApp("/");

    const addComputer = await screen.findByRole("link", { name: copy.setupNotice.needsComputerAction });
    expect(screen.getAllByRole("link", { name: copy.setupNotice.needsComputerAction })).toHaveLength(1);
    expect(screen.queryByText(copy.setupNotice.needsComputer)).toBeNull();
    const vaultNotice = screen.getByText(copy.billing.quota(0, 3)).parentElement?.parentElement;
    expect(vaultNotice?.contains(addComputer)).toBe(true);
    // ⚠ **The step is in the link**. A bare `/start` derives step one,
    // so without the param this arm sends a person who has a source to the screen asking for one.
    expect(screen.getByRole("link", { name: copy.setupNotice.needsComputerAction }).getAttribute("href")).toBe(
      "/app/start?step=computer",
    );
  });

  it("says nothing once a computer is receiving", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(connectionsPayload()),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () =>
        json({
          devices: [
            {
              kind: "standard",
              application: null,
              id: "b2f1e1a4-0000-4000-8000-000000000004",
              name: "Studio laptop",
              sources: ALL_CONNECTIONS,
              last_seen_at: AN_HOUR_AGO,
              revoked_at: null,
              file_filters: null,
              created_at: "2026-08-01T00:00:00.000Z",
              last_pulse_at: null,
              files_confirmed_at: null,
              client_name: null,
              client_version: null,
              client_kind: null,
              scope_edit_supported: false,
              platform: null,
              ip: null,
            },
          ],
          setup_codes: [],
        } satisfies DashboardDevicesResponseWire),
    });

    renderApp("/");

    await screen.findByRole("link", { name: "Ledger exports" });
    await waitFor(() => {
      expect(screen.queryByText(copy.setupNotice.needsComputer)).toBeNull();
      expect(screen.queryByRole("link", { name: copy.setupNotice.needsComputerAction })).toBeNull();
    });
  });

  it("does not count a turned-off computer as one that receives", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(connectionsPayload()),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () =>
        json({
          devices: [
            {
              kind: "standard",
              application: null,
              id: "b2f1e1a4-0000-4000-8000-000000000004",
              name: "Old laptop",
              sources: ALL_CONNECTIONS,
              last_seen_at: AN_HOUR_AGO,
              revoked_at: AN_HOUR_AGO,
              file_filters: null,
              created_at: "2026-08-01T00:00:00.000Z",
              last_pulse_at: null,
              files_confirmed_at: null,
              client_name: null,
              client_version: null,
              client_kind: null,
              scope_edit_supported: false,
              platform: null,
              ip: null,
            },
          ],
          setup_codes: [],
        } satisfies DashboardDevicesResponseWire),
    });

    renderApp("/");

    expect(await screen.findByRole("link", { name: copy.setupNotice.needsComputerAction })).toBeTruthy();
  });
});

describe("a failed background poll changes nothing on screen [spec §11.1, §6]", () => {
  it("keeps the last good data, says nothing, and offers nothing", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(connectionsPayload()),
    });

    const { queryClient } = renderApp("/");
    await screen.findByRole("link", { name: "Ledger exports" });

    // The poll's next round trip fails. The person did not ask for it, and what it failed to fetch
    // was at most one interval newer than what is already on screen.
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ error: "internal_error", message: "boom" }, 503),
    });
    // `act` so React has genuinely re-rendered with the failure before anything is asserted —
    // without it this test would pass by not having looked, which is the one way a
    // "nothing changed" assertion can lie.
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["dashboard", "connections"] });
    });
    // `refetchQueries` resolves before `query-client.ts`'s retry ladder has finished, so waiting on
    // the cache is what makes this assert against a screen that has genuinely seen the failure —
    // without it the test would pass by not having looked, which is the one way a "nothing changed"
    // assertion can lie.
    await waitFor(
      () => expect(queryClient.getQueryState(["dashboard", "connections"])?.error).toBeTruthy(),
      THROUGH_THE_RETRIES,
    );

    // Everything is exactly where it was.
    expect(screen.getByRole("link", { name: "Ledger exports" })).toBeTruthy();
    expect(screen.getByText(copy.sources.fileCount("1,834", 1834))).toBeTruthy();
    expect(screen.getByText(copy.sources.vaultAllConnected(1))).toBeTruthy();

    // And nothing has appeared: no sentence, no retry, no quiet line — that one waits for several
    // consecutive failures, and this was one.
    expect(screen.queryByText(copy.failure.sentence("internal_error"))).toBeNull();
    expect(screen.queryByRole("button", { name: copy.failure.retry })).toBeNull();
    expect(screen.queryByText(copy.sources.notUpdating)).toBeNull();
  });

  it("admits it in one quiet line once several intervals have gone by with no good read", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(connectionsPayload()),
    });

    const { queryClient } = renderApp("/");
    await screen.findByRole("link", { name: "Ledger exports" });

    // Move the clock past `QUIET_AFTER_INTERVALS` of the *served* 45 s interval, then let a poll
    // fail. This is the wiring the predicate's own test cannot reach: that the screen hands it
    // `dataUpdatedAt` and `errorUpdatedAt` and not some other pair.
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => realNow + QUIET_AFTER_INTERVALS * 45_000 + 1_000);

    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ error: "internal_error", message: "boom" }, 503),
    });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["dashboard", "connections"] });
    });

    expect(await screen.findByText(copy.sources.notUpdating, {}, THROUGH_THE_RETRIES)).toBeTruthy();
    // Still one line and nothing more: the cards are untouched and nothing is offered.
    expect(screen.getByRole("link", { name: "Ledger exports" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.failure.retry })).toBeNull();
  });

  it("shows the screen's own error state instead when there was never any good data [spec §11.1]", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ error: "internal_error", message: "boom" }, 503),
    });

    renderApp("/");

    // A blank screen is a lie. One sentence, one retry — and retrying a `5xx` differs from repeating.
    expect(await screen.findByText(copy.failure.sentence("internal_error"), {}, THROUGH_THE_RETRIES)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.failure.retry })).toBeTruthy();
  });
});
