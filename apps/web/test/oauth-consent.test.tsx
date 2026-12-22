// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.cookie = "session_csrf=; Max-Age=0; path=/"; });

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}});
}

function openConsent(details: Promise<Response>, decide: () => Promise<Response>) {
  const requests: RequestInit[] = [];
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    if (input === "/api/auth/session") return json({account_id: "b2f1e1a4-0000-4000-8000-000000000001", vault_id: "b2f1e1a4-0000-4000-8000-000000000002", expires_at: "2099-01-01T00:00:00.000Z"});
    if (input.endsWith("/details")) return details;
    if (input.endsWith("/decision")) { requests.push(init!); return decide(); }
    return json({}, 404);
  }));
  document.cookie = "session_csrf=consent-csrf; path=/";
  const client = createQueryClient();
  const router = createAppRouter(client, {history: createMemoryHistory({initialEntries: ["/app/authorize/pending-request?name=Forged%20name"]})});
  render(<QueryClientProvider client={client}><RouterProvider router={router}/></QueryClientProvider>);
  return requests;
}

const DETAILS = {application: {client_id: "b2f1e1a4-0000-4000-8000-000000000003", name: "Research assistant"}, scopes: ["connections:read", "devices:create"], vault: {id: "b2f1e1a4-0000-4000-8000-000000000002", name: "Main"}, connected_elsewhere: null};

it("loads authoritative consent, waits for an explicit decision and blocks duplicate clicks while saving", async () => {
  let finishDetails!: (response: Response) => void;
  const requests = openConsent(new Promise(resolve => { finishDetails = resolve; }), () => new Promise(() => {}));
  await screen.findByRole("status");
  expect(screen.queryByRole("button", {name: "Approve"})).toBeNull();
  finishDetails(json(DETAILS));
  await screen.findByRole("heading", {name: "Research assistant"});
  expect(screen.queryByText("Forged name")).toBeNull();
  expect(screen.getByText("Read the names and status of your sources.")).toBeTruthy();
  expect(screen.getByText("Create application devices that can download your files.")).toBeTruthy();
  expect(screen.getByText("Access covers your whole Vault, including sources you add in the future.")).toBeTruthy();
  expect(requests).toHaveLength(0);
  const approve = screen.getByRole("button", {name: "Approve"});
  fireEvent.click(approve);
  fireEvent.click(approve);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(String(requests[0]!.body))).toEqual({approve: true});
  expect(requests[0]!.headers).toMatchObject({"x-moat8-csrf": "consent-csrf"});
  expect(screen.getByRole("button", {name: "Deny"}).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("status").textContent).toBe("Saving your decision…");
});

it("offers existing step-up doors when authentication expires before approval and never replays the decision", async () => {
  const requests = openConsent(Promise.resolve(json(DETAILS)), async () => json({error: "step_up_required", message: "Recent authentication required", details: {step_up_path: "/api/auth/google/step-up", reauthenticated_within_ms: 3600000}}, 403));
  fireEvent.click(await screen.findByRole("button", {name: "Approve"}));
  expect(await screen.findByRole("alertdialog")).toBeTruthy();
  expect(requests).toHaveLength(1);
  expect(screen.getByRole("button", {name: "Approve", hidden: true})).toBeTruthy();
});

it("explains live service access beyond synchronization before Source consent", async () => {
  openConsent(Promise.resolve(json({...DETAILS, scopes: ["sources:execute"]})), () => new Promise(() => {}));
  expect(await screen.findByText(/Read original data and make supported changes/)).toBeTruthy();
  expect(screen.getByText(/A successful change happens in the service/)).toBeTruthy();
  expect(screen.getByRole("button", {name: "Approve"})).toBeTruthy();
});
