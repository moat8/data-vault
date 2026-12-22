// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SourceOperationPermissions } from "../src/screens/source-operation-permissions.js";

afterEach(() => {cleanup(); vi.unstubAllGlobals();});
const requirements = {any_of: [{all: [{kind: "oauth_scope" as const, value: "write"}]}]};
const families = [{family: "documents", description: "Document changes", flow: "oauth" as const, profiles: [{id: "app", description: "Only app files", requested_scopes: ["write"], requirements}]}];
function show(permissions: Parameters<typeof SourceOperationPermissions>[0]["permissions"] = {enabled: true, families}) {
  document.cookie = "session_csrf=owner-test-csrf; path=/";
  const client = new QueryClient({defaultOptions: {mutations: {retry: false}, queries: {retry: false}}});
  const panel = (sourceId: string) => <QueryClientProvider client={client}><SourceOperationPermissions sourceId={sourceId} permissions={permissions} needsOwnClient={false} /></QueryClientProvider>;
  const view = render(panel("00000000-0000-4000-8000-000000000001"));
  return {...view, showConnection: (id: string) => view.rerender(panel(id))};
}
it("offers Sheets profiles in least-access order without carrying a choice to another Connection", async () => {
  const requests: {url: string; init?: RequestInit}[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {requests.push({url: String(url), init}); return new Response(JSON.stringify({error: "provider_permissions_missing", message: "Denied"}), {status: 403, headers: {"content-type": "application/json"}});}));
  const profile = (id: string, scope: string) => ({id, description: scope, requested_scopes: [scope], requirements: {any_of: [{all: [{kind: "oauth_scope" as const, value: scope}]}]}});
  const view = show({enabled: true, families: [{family: "sheets", description: "Create and change Google spreadsheets", flow: "oauth", instructions: "App-file refusal never enables broader access.", profiles: [profile("app-files", "https://www.googleapis.com/auth/drive.file"), profile("spreadsheets", "https://www.googleapis.com/auth/spreadsheets")]}]});
  expect(screen.getByText("Create and change Google spreadsheets")).toBeTruthy();
  const select = screen.getByLabelText("Permission profile") as HTMLSelectElement;
  expect([...select.options].map(option => option.value)).toEqual(["", "app-files", "spreadsheets"]);
  expect(screen.getByText(/App-file refusal never enables broader access/)).toBeTruthy();
  fireEvent.change(select, {target: {value: "app-files"}});
  fireEvent.click(screen.getByRole("button", {name: "Continue to service"}));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(requests[0]!.init!.body as string)).toEqual({choices: [{family: "sheets", profile: "app-files"}]});
  expect(requests[0]!.url).toContain("00000000-0000-4000-8000-000000000001");
  await waitFor(() => expect((screen.getByRole("button", {name: "Continue to service"}) as HTMLButtonElement).disabled).toBe(false));
  expect(select.value).toBe("app-files");
  expect(requests).toHaveLength(1);
  view.showConnection("00000000-0000-4000-8000-000000000002");
  expect((screen.getByLabelText("Permission profile") as HTMLSelectElement).value).toBe("");
  expect((screen.getByRole("button", {name: "Continue to service"}) as HTMLButtonElement).disabled).toBe(true);
});
it("requires an explicit owner profile choice and explains upstream grant changes on failure", async () => {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {requests.push(init); return new Response(JSON.stringify({error: "source_operations_unavailable", message: "Unavailable"}), {status: 503, headers: {"content-type": "application/json"}});}));
  show();
  const submit = screen.getByRole("button", {name: "Continue to service"});
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  expect(requests).toHaveLength(0);
  expect(screen.getByText(/cannot undo changes already made by the service/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Permission profile"), {target: {value: "app"}});
  fireEvent.click(submit);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(requests[0]!.body as string)).toEqual({choices: [{family: "documents", profile: "app"}]});
  await screen.findByText("Direct service access is temporarily unavailable.");
});
it("does not offer a new upgrade while the gate is off", () => {
  show({enabled: false, families});
  expect(screen.queryByRole("button")).toBeNull();
});
it("submits a manually replaced token only with the selected profile", async () => {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {requests.push(init); return new Response(JSON.stringify({connection_id: "00000000-0000-4000-8000-000000000001"}), {status: 200, headers: {"content-type": "application/json"}});}));
  show({enabled: true, families: [{...families[0]!, flow: "manual", instructions: "Reinstall the existing app, then paste its new token."}]});
  fireEvent.change(screen.getByLabelText("Permission profile"), {target: {value: "app"}});
  fireEvent.change(screen.getByLabelText("Key"), {target: {value: "replacement-token"}});
  fireEvent.click(screen.getByRole("button", {name: "Save replacement key"}));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(requests[0]!.body as string)).toEqual({choices: [{family: "documents", profile: "app"}], token: "replacement-token"});
  await screen.findByText("Permissions updated.");
});

it("shows Gmail sending consequences and submits only an explicitly chosen send profile", async () => {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {requests.push(init); return new Response(JSON.stringify({error: "provider_permissions_missing", message: "Permission missing"}), {status: 403, headers: {"content-type": "application/json"}});}));
  show({enabled: true, families: [{family: "gmail-send", description: "Send email, replies and attachments through this Gmail Connection", flow: "oauth", instructions: "Gmail confirms accepted sending, not delivery or reading. Sending cannot be undone here. After an unknown outcome, the application must reconcile Gmail before a new send; Message-ID and threadId do not prevent duplicates.", profiles: [{id: "send", description: "Allow Gmail sending (gmail.send); keep existing reading permissions", requested_scopes: ["https://www.googleapis.com/auth/gmail.send"], requirements}]}]});
  const submit = screen.getByRole("button", {name: "Continue to service"});
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/accepted sending, not delivery/)).toBeTruthy();
  expect(screen.getByText(/cannot undo changes already made by the service/)).toBeTruthy();
  expect(requests).toHaveLength(0);
  fireEvent.change(screen.getByLabelText("Permission profile"), {target: {value: "send"}});
  fireEvent.click(submit);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(requests[0]!.body as string)).toEqual({choices: [{family: "gmail-send", profile: "send"}]});
  expect(screen.getByRole("combobox").querySelectorAll("option")).toHaveLength(2);
});

it("shows the Drive app-file choice and explains that sync selection grants no file access", async () => {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {requests.push(init); return new Response(JSON.stringify({error: "source_operations_unavailable", message: "Unavailable"}), {status: 503, headers: {"content-type": "application/json"}});}));
  show({enabled: true, families: [{family: "drive-files", description: "Read, create, rename and replace binary Drive files", flow: "oauth", instructions: "Only files created or opened with this Google application are available. Selecting a file for sync or knowing its ID does not grant access. Creation, renaming and byte replacement are allowed for ordinary binary files. An overwrite can replace concurrent edits; unknown outcomes require reconciliation before another command. Your existing read access for sync is kept; general file search, sharing and Workspace export are not offered.", profiles: [{id: "app-files", description: "Files opened or created with this app (drive.file)", requested_scopes: ["https://www.googleapis.com/auth/drive.file"], requirements: {any_of: [{all: [{kind: "oauth_scope", value: "https://www.googleapis.com/auth/drive.file"}]}]}}]}]});
  expect(screen.getByText(/Selecting a file for sync or knowing its ID does not grant access/)).toBeTruthy();
  expect(screen.getByText(/An overwrite can replace concurrent edits; unknown outcomes require reconciliation/)).toBeTruthy();
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["Choose a profile", "Files opened or created with this app (drive.file)"]);
  expect((screen.getByRole("button", {name: "Continue to service"}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Permission profile"), {target: {value: "app-files"}});
  fireEvent.click(screen.getByRole("button", {name: "Continue to service"}));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(requests[0]!.body as string)).toEqual({choices: [{family: "drive-files", profile: "app-files"}]});
});

it("shows Slack user-scope reinstall instructions and submits an explicit search profile with the replacement user token", async () => {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {requests.push(init); return new Response(JSON.stringify({connection_id: "00000000-0000-4000-8000-000000000001"}), {status: 200, headers: {"content-type": "application/json"}});}));
  show({enabled: true, families: [{family: "slack-search", description: "Search Slack channel messages", flow: "manual", instructions: "Open OAuth & Permissions → User Token Scopes in the existing Slack app, add search:read and keep the seven synchronization scopes. Reinstall and authorize as the same workspace/user, then reconnect with the new User OAuth Token. Administrator approval may be required; admin policy cannot be bypassed. The legacy search.messages method has unverified installation availability; search is optional for synchronization.", profiles: [{id: "search", description: "Allow legacy message search", requested_scopes: ["search:read"], requirements: {any_of: [{all: [{kind: "oauth_scope", value: "search:read"}, {kind: "oauth_scope", value: "channels:read"}]}, {all: [{kind: "oauth_scope", value: "search:read"}, {kind: "oauth_scope", value: "groups:read"}]}]}}]}]});
  expect(screen.getByText(/User Token Scopes/)).toBeTruthy();
  expect(screen.getByText(/admin policy cannot be bypassed/)).toBeTruthy();
  expect(screen.getByText(/unverified installation availability/)).toBeTruthy();
  expect((screen.getByRole("button", {name: "Continue to service"}) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByLabelText("Key")).toBeNull();
  fireEvent.change(screen.getByLabelText("Permission profile"), {target: {value: "search"}});
  fireEvent.change(screen.getByLabelText("Key"), {target: {value: "replacement-user-token"}});
  fireEvent.click(screen.getByRole("button", {name: "Save replacement key"}));
  await screen.findByText("Permissions updated.");
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0]!.body as string)).toEqual({choices: [{family: "slack-search", profile: "search"}], token: "replacement-user-token"});
});
