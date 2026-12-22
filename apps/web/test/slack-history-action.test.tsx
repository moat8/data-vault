// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { ArchiveStatusWire } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { connectionQueryOptions } from "../src/dashboard/queries.js";
import { HistoryAction } from "../src/screens/source-settings.js";

const ID = "b2f1e1a4-0000-4000-8000-000000000003";
const PATH = `/api/dashboard/connections/${ID}`;
const idle: ArchiveStatusWire = { available: true, state: "idle", kind: null, operation_id: null,
  accepted_at: null, next_manual_at: null, waiting_for_device: false, disabled_reason: null };
const queued: ArchiveStatusWire = { ...idle, state: "queued", kind: "reread", operation_id: ID,
  accepted_at: "2026-10-14T10:00:00.000Z", next_manual_at: "2026-10-15T10:00:00.000Z",
  waiting_for_device: true, disabled_reason: "unfinished" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});
beforeEach(() => { vi.stubGlobal("fetch", vi.fn()); document.cookie = "session_csrf=history-test"; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("keeps the same request identity after a lost response and displays durable cold work", async () => {
  let status = idle;
  const requests: string[] = [];
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (String(input) === `${PATH}/reread-history`) {
      requests.push((JSON.parse(String(init?.body)) as { request_id: string }).request_id);
      if (requests.length === 1) throw new TypeError("connection lost");
      status = queued;
      return json({ archive_status: queued }, 202);
    }
    if (String(input) === PATH) return json({ connection: { id: ID, source_type: "slack", source_name: "Slack",
      account_label: "Workspace", via_bastion: false, state: "active", tariff_paused: false, last_read_at: null,
      last_read_failed_at: null, file_count: 2, reading: false, read_progress: null, coverage: null, archive_status: status } });
    return json({ error: "not_found", message: "not under test" }, 404);
  });
  function Settings() {
    const detail = useQuery(connectionQueryOptions(ID));
    return <HistoryAction sourceId={ID} status={detail.data?.connection.archive_status} />;
  }
  render(<QueryClientProvider client={createQueryClient()}><Settings /></QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.history.title }));
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.history.title }));
  await screen.findByText(copy.sources.rereadCold);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(requests[1]).toBe(requests[0]);
  expect((screen.getByRole("button", { name: copy.sourceDetail.history.title }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(copy.sourceDetail.history.description)).toBeTruthy();
});

it("uses the server cooldown and re-enables the action after a fresh server projection", async () => {
  vi.mocked(fetch).mockResolvedValue(json({ error: "not_found", message: "not under test" }, 404));
  const client = createQueryClient();
  const show = (status: ArchiveStatusWire | undefined) => <QueryClientProvider client={client}>
    <HistoryAction sourceId={ID} status={status} />
  </QueryClientProvider>;
  const view = render(show(undefined));
  expect(screen.queryByRole("button", { name: copy.sourceDetail.history.title })).toBeNull();
  const completed: ArchiveStatusWire = { ...queued, state: "completed", waiting_for_device: false, disabled_reason: "cooldown" };
  view.rerender(show(completed));
  expect(screen.getByText(copy.sources.rereadCompleted)).toBeTruthy();
  expect((screen.getByRole("button", { name: copy.sourceDetail.history.title }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/Next reread available/)).toBeTruthy();
  view.rerender(show({ ...completed, disabled_reason: null }));
  await waitFor(() => expect((screen.getByRole("button", { name: copy.sourceDetail.history.title }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByText(/warning|no changes|%/i)).toBeNull();
});
