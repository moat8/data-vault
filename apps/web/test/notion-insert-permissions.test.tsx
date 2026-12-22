// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { sourcePermissionCatalogSchema } from "@moat8/contract";
import fixture from "./fixtures/notion-insert-permissions.json";
import { SourceOperationPermissions } from "../src/screens/source-operation-permissions.js";

afterEach(() => {cleanup(); vi.unstubAllGlobals();});
it("explains independent capability and parent sharing, then starts reauthorization only after an explicit owner choice", async () => {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {requests.push(init); return new Response(JSON.stringify({error: "source_operations_unavailable", message: "Unavailable"}), {status: 503, headers: {"content-type": "application/json"}});}));
  document.cookie = "session_csrf=notion-owner-csrf; path=/";
  const client = new QueryClient({defaultOptions: {mutations: {retry: false}, queries: {retry: false}}});
  render(<QueryClientProvider client={client}><SourceOperationPermissions sourceId="00000000-0000-4000-8000-000000000001" permissions={sourcePermissionCatalogSchema.parse(fixture)} needsOwnClient={false} /></QueryClientProvider>);
  expect(screen.getByText(/integration maintainer/)).toBeTruthy();
  expect(screen.getByText(/independent capabilities, not alternatives/)).toBeTruthy();
  expect(screen.getByText(/same Connection with the same workspace and person/)).toBeTruthy();
  expect(screen.getByText(/Capabilities may remain unknown/)).toBeTruthy();
  expect(screen.queryByLabelText("Key")).toBeNull();
  const submit = screen.getByRole("button", {name: "Continue to service"}) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  expect(requests).toHaveLength(0);
  fireEvent.change(screen.getByLabelText("Permission profile"), {target: {value: "insert-content"}});
  fireEvent.click(submit);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(requests[0]!.body as string)).toEqual({choices: [{family: "insert-content", profile: "insert-content"}]});
  await screen.findByText("Direct service access is temporarily unavailable.");
});
