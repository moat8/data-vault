// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  ALL_CONNECTIONS,
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type DashboardDeviceWire,
  type DashboardDevicesResponseWire,
} from "@moat8/contract";
import { createQueryClient } from "../../src/api/query-client.js";
import { copy } from "../../src/copy.js";
import { resetPollRegime } from "../../src/dashboard/poll.js";
import { createAppRouter } from "../../src/router.js";

/**
 * **Renaming a device, in place** — the name line becomes a field; Save writes, Escape and Cancel
 * leave, and an unchanged name writes nothing.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const LAPTOP = "b2f1e1a4-0000-4000-8000-00000000000a";
const OLD_BOX = "b2f1e1a4-0000-4000-8000-00000000000b";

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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * A server with state: the devices list answers whatever the last rename stored, and every rename is
 * recorded — normalised the way `deviceNameSchema` normalises, so the list shows what was *kept*.
 */
function serve(options: { readonly failRename?: boolean } = {}) {
  const screenState: DashboardDevicesResponseWire = {
    devices: [
      device(LAPTOP, "Studio laptop"),
      device(OLD_BOX, "Old box", { revoked_at: "2026-09-01T00:00:00.000Z" }),
    ],
    setup_codes: [],
  };
  const renames: { readonly deviceId: string; readonly body: unknown }[] = [];

  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections`) {
      return Promise.resolve(json({ plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [] }));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/devices` && method === "GET") return Promise.resolve(json(screenState));

    const rename = /\/devices\/([^/]+)\/name$/.exec(path);
    if (rename && method === "PUT") {
      const deviceId = decodeURIComponent(rename[1] ?? "");
      const body = JSON.parse(String(init?.body)) as { name: string };
      renames.push({ deviceId, body });
      if (options.failRename) return Promise.resolve(json({ error: "internal", message: "It broke" }, 500));
      const name = body.name.trim().replaceAll(/\s+/g, " ");
      screenState.devices = screenState.devices.map((each) => (each.id === deviceId ? { ...each, name } : each));
      return Promise.resolve(json({ name }));
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  });

  return { renames };
}

async function openDevices() {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: ["/devices"] }) });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByText("Studio laptop");
}

const rowOf = (name: string) => within(screen.getByText(name).closest("li") as HTMLElement);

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

describe("renaming a device", () => {
  it("turns the name into a field, saves what was typed, and shows the name the server kept", async () => {
    const { renames } = serve();
    await openDevices();

    fireEvent.click(rowOf("Studio laptop").getByRole("button", { name: copy.devices.rename }));
    const field = screen.getByLabelText(copy.devices.renameLabel("Studio laptop")) as HTMLInputElement;
    expect(field.value).toBe("Studio laptop");
    expect(document.activeElement).toBe(field);

    fireEvent.change(field, { target: { value: "  Work   laptop " } });
    fireEvent.click(screen.getByRole("button", { name: copy.devices.renameSave }));

    expect(await screen.findByText("Work laptop")).toBeTruthy();
    expect(renames).toEqual([{ deviceId: LAPTOP, body: { name: "  Work   laptop " } }]);
    expect(screen.queryByLabelText(copy.devices.renameLabel("Studio laptop"))).toBeNull();
  });

  it("leaves on Escape and on Cancel without writing anything", async () => {
    const { renames } = serve();
    await openDevices();

    fireEvent.click(rowOf("Studio laptop").getByRole("button", { name: copy.devices.rename }));
    const field = screen.getByLabelText(copy.devices.renameLabel("Studio laptop"));
    fireEvent.change(field, { target: { value: "Something else" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.getByText("Studio laptop")).toBeTruthy();

    fireEvent.click(rowOf("Studio laptop").getByRole("button", { name: copy.devices.rename }));
    fireEvent.click(screen.getByRole("button", { name: copy.devices.renameCancel }));
    expect(screen.getByText("Studio laptop")).toBeTruthy();

    expect(renames).toEqual([]);
  });

  it("keeps Save off for a blank name, and writes nothing for an unchanged one", async () => {
    const { renames } = serve();
    await openDevices();

    fireEvent.click(rowOf("Studio laptop").getByRole("button", { name: copy.devices.rename }));
    const field = screen.getByLabelText(copy.devices.renameLabel("Studio laptop"));
    const save = screen.getByRole("button", { name: copy.devices.renameSave }) as HTMLButtonElement;

    fireEvent.change(field, { target: { value: "   " } });
    expect(save.disabled).toBe(true);

    // Only whitespace differs: the server would store the same name, so nothing is sent.
    fireEvent.change(field, { target: { value: " Studio   laptop " } });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByLabelText(copy.devices.renameLabel("Studio laptop"))).toBeNull());
    expect(renames).toEqual([]);
  });

  it("keeps the field and says so at the field when the rename fails", async () => {
    serve({ failRename: true });
    await openDevices();

    fireEvent.click(rowOf("Studio laptop").getByRole("button", { name: copy.devices.rename }));
    const field = screen.getByLabelText(copy.devices.renameLabel("Studio laptop"));
    fireEvent.change(field, { target: { value: "Work laptop" } });
    fireEvent.click(screen.getByRole("button", { name: copy.devices.renameSave }));

    // The field stays with what was typed, and the failure is beside it rather than a page banner.
    const form = field.closest("form") as HTMLElement;
    await waitFor(() => expect(within(form).getByRole("alert")).toBeTruthy());
    expect((screen.getByLabelText(copy.devices.renameLabel("Studio laptop")) as HTMLInputElement).value).toBe(
      "Work laptop",
    );
  });

  it("offers Rename on a turned-off device too", async () => {
    const { renames } = serve();
    await openDevices();

    fireEvent.click(screen.getByRole("button", { name: copy.devices.showTurnedOff(1) }));
    fireEvent.click(rowOf("Old box").getByRole("button", { name: copy.devices.rename }));
    fireEvent.change(screen.getByLabelText(copy.devices.renameLabel("Old box")), { target: { value: "Retired Mac" } });
    fireEvent.click(screen.getByRole("button", { name: copy.devices.renameSave }));

    expect(await screen.findByText("Retired Mac")).toBeTruthy();
    expect(renames).toEqual([{ deviceId: OLD_BOX, body: { name: "Retired Mac" } }]);
  });
});
