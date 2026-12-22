// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { sourcePermissionCatalogSchema } from "@moat8/contract";
import fixture from "./fixtures/google-docs-operation-permissions.json";
import { SourceOperationPermissions } from "../src/screens/source-operation-permissions.js";

afterEach(() => {cleanup(); vi.unstubAllGlobals();});
it.each(["app-files", "documents"])("requires explicit Google Docs owner choice: %s", async profile => {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {requests.push(init); return new Response(JSON.stringify({error: "source_operations_unavailable", message: "Unavailable"}), {status: 503, headers: {"content-type": "application/json"}});}));
  document.cookie = "session_csrf=docs-owner-csrf; path=/";
  const client = new QueryClient({defaultOptions: {mutations: {retry: false}, queries: {retry: false}}});
  render(<QueryClientProvider client={client}><SourceOperationPermissions sourceId="00000000-0000-4000-8000-000000000001" permissions={sourcePermissionCatalogSchema.parse(fixture)} needsOwnClient={false} /></QueryClientProvider>);
  const select = screen.getByLabelText("Permission profile") as HTMLSelectElement;
  expect([...select.options].map(option => option.value)).toEqual(["", "app-files", "documents"]);
  expect(select.value).toBe("");
  const submit = screen.getByRole("button", {name: "Continue to service"}) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  expect(screen.getByText(/sync selection does not grant access/)).toBeTruthy();
  expect(screen.getByText(/cannot undo changes already made by the service/)).toBeTruthy();
  fireEvent.change(select, {target: {value: profile}});
  fireEvent.click(submit);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(requests[0]!.body as string)).toEqual({choices: [{family: "documents", profile}]});
  await screen.findByText("Direct service access is temporarily unavailable.");
});
