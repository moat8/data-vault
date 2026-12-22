// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { Applications } from "../src/screens/applications.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.cookie = "session_csrf=; Max-Age=0; path=/";
});

const apps = [
  { client_id: "b2f1e1a4-0000-4000-8000-000000000001", name: "First application", scopes: ["connections:read"], created_at: "2026-10-01T00:00:00.000Z" },
  { client_id: "b2f1e1a4-0000-4000-8000-000000000002", name: "Second application", scopes: ["devices:create"], created_at: "2026-10-01T00:00:00.000Z" },
];

function openApplications(rows = apps) {
  const requests: string[] = [];
  let finish!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { finish = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") { requests.push(path); return response; }
    return new Response(JSON.stringify({ apps: rows }), { headers: { "content-type": "application/json" } });
  }));
  document.cookie = "session_csrf=test-token; path=/";
  const client = createQueryClient();
  render(<QueryClientProvider client={client}><Applications /></QueryClientProvider>);
  return { requests, finish };
}

it.each(["Cancel", "Escape"])("does not disconnect when confirmation is dismissed with %s", async dismiss => {
  const { requests } = openApplications();
  const buttons = await screen.findAllByRole("button", { name: copy.applications.disconnect });
  fireEvent.click(buttons[1]!);
  const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Second application?" });
  expect(within(dialog).getByText(copy.applications.disconnectConfirm.description)).toBeTruthy();
  expect(requests).toHaveLength(0);
  if (dismiss === "Cancel") fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  else fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(requests).toHaveLength(0);
  expect(screen.getByText("Second application")).toBeTruthy();
});

it("disconnects only the selected application after confirmation and keeps failure visible", async () => {
  const { requests, finish } = openApplications();
  const buttons = await screen.findAllByRole("button", { name: copy.applications.disconnect });
  fireEvent.click(buttons[1]!);
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: copy.applications.disconnect }));
  await waitFor(() => expect(requests).toEqual([`/api/dashboard/apps/${apps[1]!.client_id}/revoke`]));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByRole("button", { name: copy.applications.pending }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: copy.applications.disconnect }).hasAttribute("disabled")).toBe(true);
  finish(new Response(JSON.stringify({ error: "internal_error", message: "Temporarily unavailable" }), {
    status: 503, headers: { "content-type": "application/json" },
  }));
  const row = screen.getByText("Second application").closest("li")!;
  expect(await within(row).findByRole("alert")).toBeTruthy();
  expect(within(row).getByRole("button", { name: copy.applications.disconnect }).hasAttribute("disabled")).toBe(false);
  expect(requests).toHaveLength(1);
});

it("shows Source execution rights separately from Device enrollment", async () => {
  openApplications([{...apps[0]!, scopes: ["sources:execute"]}]);
  expect(await screen.findByText(/Read original data and make supported changes/)).toBeTruthy();
  expect(screen.queryByText(copy.oauthConsent.createDevices)).toBeNull();
});
