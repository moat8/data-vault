// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  ALL_CONNECTIONS,
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type DashboardDeviceWire,
  type DashboardDevicesResponseWire,
  type DashboardSetupCodeWire,
} from "@moat8/contract";
import { createQueryClient } from "../../src/api/query-client.js";
import { copy } from "../../src/copy.js";
import { resetPollRegime } from "../../src/dashboard/poll.js";
import { createAppRouter } from "../../src/router.js";
import { ScopeChoice } from "../../src/screens/setup-code.js";

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

function device(id: string, name: string, facts: Partial<DashboardDeviceWire> = {}): DashboardDeviceWire {
  return {
    kind: "standard",
    application: null,
    id,
    name,
    sources: ALL_CONNECTIONS,
    last_seen_at: null,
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
    ...facts,
  };
}

function setupCode(id: string, facts: Partial<DashboardSetupCodeWire> = {}): DashboardSetupCodeWire {
  return {
    kind: "standard",
    application: null,
    id,
    sources: ALL_CONNECTIONS,
    expires_in_seconds: 600,
    file_filters: null,
    device_name: null,
    ...facts,
  };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function serve(handlers: Record<string, () => Response>) {
  vi.mocked(globalThis.fetch).mockImplementation((input) => {
    const handler = handlers[String(input)];
    return Promise.resolve(handler ? handler() : new Response("{}", { status: 404 }));
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
});

afterEach(() => {
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("naming a device at mint", () => {
  it("allows empty and whitespace names, omits them, and sends a provided name trimmed", () => {
    serve({ [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ connections: [] }) });
    const onCreate = vi.fn();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <ScopeChoice pending={false} failure={null} onCreate={onCreate} />
      </QueryClientProvider>,
    );

    const create = screen.getByRole("button", { name: copy.deviceNew.create }) as HTMLButtonElement;
    const name = screen.getByLabelText(copy.deviceNew.nameLabel) as HTMLInputElement;
    expect(name.required).toBe(false);
    expect(name.getAttribute("aria-required")).toBeNull();
    expect(create.disabled).toBe(false);
    fireEvent.click(create);
    expect(onCreate).toHaveBeenLastCalledWith({ sources: ALL_CONNECTIONS });

    fireEvent.change(name, { target: { value: "   " } });
    expect(create.disabled).toBe(false);
    fireEvent.click(create);
    expect(onCreate).toHaveBeenLastCalledWith({ sources: ALL_CONNECTIONS });

    fireEvent.change(name, { target: { value: "  CI runner " } });
    fireEvent.click(create);
    expect(onCreate).toHaveBeenLastCalledWith({ device_name: "CI runner", sources: ALL_CONNECTIONS });
  });
});

describe("a device row's details", () => {
  it("lists standard devices and pending codes alongside connected applications", async () => {
    const application = { client_id: "b2f1e1a4-0000-4000-8000-000000000010", name: "External reader" };
    const devices: DashboardDevicesResponseWire = {
      devices: [
        device("b2f1e1a4-0000-4000-8000-00000000000a", "Studio laptop"),
        device("b2f1e1a4-0000-4000-8000-00000000000b", "Old laptop", { revoked_at: "2026-08-02T00:00:00.000Z" }),
        device("b2f1e1a4-0000-4000-8000-00000000000c", "Application worker", { kind: "application", application }),
        device("b2f1e1a4-0000-4000-8000-00000000000d", "Old application worker", {
          kind: "application", application, revoked_at: "2026-08-02T00:00:00.000Z",
        }),
      ],
      setup_codes: [
        setupCode("b2f1e1a4-0000-4000-8000-00000000000e", { device_name: "Future laptop" }),
        setupCode("b2f1e1a4-0000-4000-8000-00000000000f", { device_name: "Future application worker", kind: "application", application }),
        setupCode("b2f1e1a4-0000-4000-8000-000000000011"),
      ],
    };
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(devices),
      [`${DASHBOARD_API_BASE_PATH}/apps`]: () => json({ apps: [{ ...application, scopes: ["devices:create"], created_at: "2026-08-01T00:00:00.000Z" }] }),
    });
    const queryClient = createQueryClient();
    const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: ["/devices"] }) });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    await screen.findByText("Studio laptop");
    const devicesPanel = screen.getByRole("heading", { name: "Devices", level: 2 }).parentElement!.parentElement!;
    expect(within(devicesPanel).getByRole("link", { name: copy.devices.add }).getAttribute("href")).toBe("/app/devices/new");
    expect(within(devicesPanel).getByRole("heading", { name: copy.devices.codesTitle, level: 3 })).toBeTruthy();
    expect(within(devicesPanel).getByText("Future laptop")).toBeTruthy();
    const pending = within(devicesPanel).getByText("Future laptop").closest("li")!;
    expect([...pending.querySelectorAll("p")].map((line) => line.textContent)).toEqual([
      "Future laptop", "Reads all your sources", "Stops working in 10 minutes",
    ]);
    const unnamed = within(devicesPanel).getByText("Unnamed device").closest("li")!;
    expect([...unnamed.querySelectorAll("p")].map((line) => line.textContent)).toEqual([
      "Unnamed device", "Reads all your sources", "Stops working in 10 minutes",
    ]);
    expect(within(unnamed).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByText("Standard device")).toBeNull();
    expect(screen.queryByText("Application worker")).toBeNull();
    expect(screen.queryByText("Future application worker")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show turned off (1)" }));
    expect(screen.getByText("Old laptop")).toBeTruthy();
    expect(screen.queryByText("Old application worker")).toBeNull();
    const applications = await screen.findByRole("region", { name: "Applications" });
    expect(within(applications).getByText("External reader")).toBeTruthy();
    expect(within(applications).getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("keeps connected applications accessible when the device list fails", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => new Response("{}", { status: 500 }),
      [`${DASHBOARD_API_BASE_PATH}/apps`]: () => json({ apps: [{
        client_id: "b2f1e1a4-0000-4000-8000-000000000010",
        name: "External reader",
        scopes: ["devices:create"],
        created_at: "2026-08-01T00:00:00.000Z",
      }] }),
    });
    const queryClient = createQueryClient();
    queryClient.setDefaultOptions({ queries: { retry: false } });
    const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: ["/devices"] }) });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    await screen.findByRole("alert");
    const applications = await screen.findByRole("region", { name: "Applications" });
    expect(within(applications).getByText("External reader")).toBeTruthy();
    expect(within(applications).getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("refreshes last-known scope compatibility and keeps the previous facts if refresh fails", async () => {
    let current = device("b2f1e1a4-0000-4000-8000-00000000000a", "Reporting laptop");
    let refreshFails = false;
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ plan: {plan: "free", connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [] }),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => refreshFails
        ? new Response(JSON.stringify({ error: "internal", message: "unavailable" }), {status: 500, headers: {"content-type": "application/json"}})
        : json({ devices: [current], setup_codes: [] }),
      [`${DASHBOARD_API_BASE_PATH}/apps`]: () => json({ apps: [] }),
    });
    const queryClient = createQueryClient();
    queryClient.setDefaultOptions({ queries: { retry: false } });
    const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: ["/devices"] }) });
    render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: copy.devices.detailsFor("Reporting laptop") }));
    expect(screen.getByText(/Update and run the client on this computer/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    current = { ...current, client_kind: "desktop", client_version: "0.0.1", scope_edit_supported: true };
    fireEvent.click(screen.getByRole("button", { name: "Refresh client information" }));
    expect(await screen.findByText("This client's last report supports scope editing.")).toBeTruthy();
    expect(screen.getByText("Desktop")).toBeTruthy();
    expect(screen.queryByText(/Update and run/)).toBeNull();

    refreshFails = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh client information" }));
    await screen.findByRole("alert");
    expect(screen.getByText("This client's last report supports scope editing.")).toBeTruthy();
    expect(screen.getByText("Desktop")).toBeTruthy();
  });

  it("shows only the facts the device reported, one row open at a time", async () => {
    const devices: DashboardDevicesResponseWire = {
      devices: [
        device("b2f1e1a4-0000-4000-8000-00000000000a", "Studio laptop", {
          client_name: "moat8",
          client_version: "1.2.3",
          client_kind: null,
          scope_edit_supported: false,
          platform: "darwin-arm64",
          ip: "203.0.113.7",
        }),
        device("b2f1e1a4-0000-4000-8000-00000000000b", "Home server"),
        device("b2f1e1a4-0000-4000-8000-00000000000c", "CI runner", { client_version: "2.0.0" }),
      ],
      setup_codes: [setupCode("b2f1e1a4-0000-4000-8000-00000000000d", {
        device_name: "Future box", sources: ["b2f1e1a4-0000-4000-8000-000000000012"],
      })],
    };
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () =>
        json({ plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [] }),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(devices),
      [`${DASHBOARD_API_BASE_PATH}/apps`]: () => json({ apps: [] }),
    });
    const queryClient = createQueryClient();
    const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: ["/devices"] }) });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    await screen.findByText("Studio laptop");
    const first = screen.getByRole("button", { name: copy.devices.detailsFor("Studio laptop") });
    const second = screen.getByRole("button", { name: copy.devices.detailsFor("Home server") });
    const rowOf = (name: string) => screen.getByText(name).closest("li") as HTMLElement;

    fireEvent.click(first!);
    expect(first!.getAttribute("aria-expanded")).toBe("true");
    const details = within(rowOf("Studio laptop"));
    expect(details.getByText("moat8 1.2.3")).toBeTruthy();
    expect(details.getByText("darwin-arm64")).toBeTruthy();
    expect(details.getByText("203.0.113.7")).toBeTruthy();
    expect(details.getByText(copy.devices.detail.added)).toBeTruthy();
    expect(details.queryByText(copy.devices.detail.lastPulse)).toBeNull();
    expect(details.queryByText(copy.devices.notCheckedIn)).toBeNull();
    // The disclosure names the device it discloses, and points at the block it expands.
    const controlsId = first!.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(document.getElementById(controlsId!)).toBe(rowOf("Studio laptop").querySelector("dl"));

    fireEvent.click(second!);
    expect(first!.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("203.0.113.7")).toBeNull();
    // Only `created_at` is known: the row says when it was added, and that nothing checked in.
    expect(within(rowOf("Home server")).getByText(copy.devices.detail.added)).toBeTruthy();
    expect(within(rowOf("Home server")).getByText(copy.devices.notCheckedIn)).toBeTruthy();

    // A client_version with no client_name still shows — the two are independent facts.
    fireEvent.click(screen.getByRole("button", { name: copy.devices.detailsFor("CI runner") }));
    expect(within(rowOf("CI runner")).getByText("2.0.0")).toBeTruthy();

    // Pending codes keep name, scope, then expiry, including an explicitly chosen source.
    const pendingRow = screen.getByText("Future box").closest("li") as HTMLElement;
    await within(pendingRow).findByText(copy.devices.sourceGone);
    expect([...pendingRow.querySelectorAll("p")].map((line) => line.textContent)).toEqual([
      "Future box", "A source that is no longer connected", "Stops working in 10 minutes",
    ]);
  });
});

 it("prefills the shared editor with a missing saved Source and keeps the draft on failed Save", async () => {
    const id = "b2f1e1a4-0000-4000-8000-00000000000a";
    const gone = "b2f1e1a4-0000-4000-8000-00000000000b";
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json({devices: [device(id, "Saved laptop", {sources: [gone.toUpperCase()], file_filters: {[gone.toUpperCase()]: {include: ["invoice"]}}, scope_edit_supported: true})], setup_codes: []}),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ plan: {plan: "free", connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: {line: {kind: "cold"}, poll_interval_seconds: 45}, connections: []}),
      [`${DASHBOARD_API_BASE_PATH}/devices/${id}/scope`]: () => new Response(JSON.stringify({error: "device_scope_unsupported", message: "Update the client"}), {status: 409, headers: {"content-type": "application/json"}}),
    });
    const queryClient = createQueryClient();
    const router = createAppRouter(queryClient, {history: createMemoryHistory({initialEntries: [`/devices/${id}/scope`]})});
    render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>);
    const field = await screen.findByLabelText(copy.deviceNew.filterInclude) as HTMLTextAreaElement;
    expect(field.value).toBe("invoice");
    expect(screen.getByRole("checkbox", {name: copy.devices.sourceGone}).getAttribute("checked")).not.toBeNull();
    expect((screen.getByRole("button", {name: "Save"}) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, {target: {value: "receipt"}});
    fireEvent.click(screen.getByRole("button", {name: "Save"}));
    await screen.findByRole("alert");
    expect(field.value).toBe("receipt");
  });

describe("turning off a Device with local-data deletion", () => {
  it.each([false, true])("offers deletion only when supported (%s), unchecked by default", async supported => {
    document.cookie = "session_csrf=local-test-csrf";
    const id = "b2f1e1a4-0000-4000-8000-00000000000a";
    let submitted: unknown;
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
      if (url === `${DASHBOARD_API_BASE_PATH}/devices`) return Promise.resolve(json({devices: [device(id, "Laptop", {data_deletion_supported: supported})], setup_codes: []}));
      if (url === `${DASHBOARD_API_BASE_PATH}/apps`) return Promise.resolve(json({apps: []}));
      if (url === `${DASHBOARD_API_BASE_PATH}/connections`) return Promise.resolve(json({connections: []}));
      if (url.endsWith(`/devices/${id}/revoke`)) {
        submitted = init?.body ? JSON.parse(String(init.body)) : null;
        return Promise.resolve(json({revoked: true}));
      }
      return Promise.resolve(new Response("{}", {status: 404}));
    });
    const queryClient = createQueryClient();
    const router = createAppRouter(queryClient, {history: createMemoryHistory({initialEntries: ["/devices"]})});
    render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", {name: copy.devices.turnOff}));
    const checkbox = screen.getByRole("checkbox", {name: copy.devices.turnOffConfirm.deleteData}) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(!supported);
    if (supported) fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", {name: copy.devices.turnOffConfirm.confirm}));
    await vi.waitFor(() => expect(submitted).toEqual(supported ? {delete_data: true} : null));
  });
});
