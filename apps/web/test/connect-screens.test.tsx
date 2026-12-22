// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  ALL_CONNECTIONS,
  APP_BASE_PATH,
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  REQUESTABLE_SOURCES,
  connectFailureReasonSchema,
  type CatalogResponseWire,
  type CatalogSourceWire,
  type BillingSummaryWire,
  type DashboardConnectionsResponseWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **The four screens of the connect path, on the claims that need a DOM**.
 *
 * What is proven elsewhere is not proven again: the reduction of a `config_schema` to fields is
 * `test/config-form.test.ts`'s, the sentences are `test/copy.test.ts`'s, the routes and the search
 * validator are `test/connect-routes.test.ts`'s. What needs a rendered tree is the set of decisions
 * that are only visible as *placement*:
 *
 * 1. **`available: false` is a card with no button** — never a disabled one. That argument was
 *    settled on the Sources screen in pass 1 and it binds the catalog too.
 * 2. **The consent screen leaves by assigning the browser's own location**, because a `302` followed
 *    by `fetch` hands the SPA Google's consent HTML as a response body.
 * 3. **The return banner branches over the whole refusal union** and clears itself from the address,
 *    so a reload does not repeat a thing that happened once.
 * 4. **`Reconnect` is offered on `needs_reconnect` and on nothing else**.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000003";

/** Drive's real `config_schema`, as `test/fixtures/registry-config-schemas.json` captured it. */
const DRIVE_CONFIG_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { selection: { default: [], type: "array", items: { type: "string" } } },
};

function aCatalogSource(over: Partial<CatalogSourceWire> = {}): CatalogSourceWire {
  return {
    source_type: "google_drive",
    display_name: "Google Drive",
    blurb: "Your Google documents and spreadsheets, saved as text files.",
    auth_kind: "oauth2-refresh",
    connect_via: "oauth_redirect",
    install: null,
    disconnect_note: null,
    repair_note: null,
    connect_note: null,
    pairing: null,
    admissions: null,
    scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    read_only: true,
    config_schema: DRIVE_CONFIG_SCHEMA,
    available: true,
    unavailable_reason: null,
    account_nameless: false,
    repairable: true,
    experimental: false,
    needs_own_oauth_client: false,
    needs_instance_address: false,
    needs_client_id: false,
    oauth_redirect_uri: null,
    ...over,
  };
}

function noConnections(): DashboardConnectionsResponseWire {
  return { plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [] };
}

function oneConnection(over: Partial<DashboardConnectionsResponseWire["connections"][number]> = {}): DashboardConnectionsResponseWire["connections"][number] {
  return {
    id: CONNECTION_ID,
    source_type: "google_drive",
    source_name: "Google Drive",
    account_label: "person@example.test",
    via_bastion: false,
    tariff_paused: false,
    state: "active" as const,
    last_read_at: new Date(Date.now() - 3_600_000).toISOString(),
    last_read_failed_at: null,
    file_count: 12,
    reading: false,
    read_progress: null,
    coverage: null,
    ...over,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * Routes by path, so a screen's own request and the session's cannot be confused for one another.
 *
 * **`devices` is answered by default and a case may override it**. `SetupNotice` mounts
 * on `/` and `/sources/:id` and reads it, and an unstubbed read here would 404 — which the notice
 * treats as *say nothing*, so every case below would pass while quietly exercising its failure path
 * instead of the branch it is about.
 */
/** A Vault that was set up once: without it, an empty `/` is sent to `/start`. */
const TURNED_OFF_DEVICE = {
  id: "b2f1e1a4-0000-4000-8000-0000000000d1",
  name: "Old laptop",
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
};

function serve(handlers: Record<string, () => Response | Promise<Response>>) {
  handlers = {[`${DASHBOARD_API_BASE_PATH}/account`]: () => json({email:"owner@example.com",connected_since:"2026-08-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:"2026-08-01T00:00:00.000Z"}), ...handlers};
  const withDefaults: Record<string, () => Response | Promise<Response>> = {
    [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json({ devices: [], setup_codes: [] }),
    ...handlers,
  };

  vi.mocked(globalThis.fetch).mockImplementation((input) => {
    const handler = withDefaults[String(input)];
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

  return router;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  // `mutate()` reads the CSRF cookie and treats its absence as a dead session.
  document.cookie = "session_csrf=a-token-for-the-double-submit";
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* ── /sources/new — the catalog  ────────────────────────────────── */

describe("the source limit is explained before provider setup", () => {
  function atCapacity(usage = 3): DashboardConnectionsResponseWire {
    const data = noConnections();
    return { ...data, plan: { ...data.plan, connection_usage: usage, over_limit: usage > 3 } };
  }

  function billing(data: DashboardConnectionsResponseWire, enforcement = true): BillingSummaryWire {
    return {
      enforcement_enabled: enforcement,
      plan: data.plan,
      subscriptions: [],
      checkout: { state: "none", attempt_id: null, interval: null, transaction_id: null, reference: null },
      permitted_intervals: [],
      transactions: [],
    };
  }

  function handlers(data: DashboardConnectionsResponseWire, enforcement = true) {
    return {
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(data),
      [`${DASHBOARD_API_BASE_PATH}/billing`]: () => json(billing(data, enforcement)),
    };
  }

  it.each([3, 4])("keeps the catalog browsable at %i connections, under the notice Sources has, and sends its CTA to Pro", async (usage) => {
    serve(handlers(atCapacity(usage)));
    renderApp("/sources/new");

    // The plan's notice from Sources, not one of the catalog's own [screens/vault-line.tsx].
    expect(await screen.findByText(copy.billing.quota(usage, 3))).toBeTruthy();
    expect(screen.getByText(copy.billing.plan("free"))).toBeTruthy();
    expect(await screen.findByText("Google Drive")).toBeTruthy();
    expect(screen.getByRole("link", { name: copy.sourceNew.connectWithPro }).getAttribute("href")).toBe(`${APP_BASE_PATH}/billing/pro`);
    expect(screen.getByRole("link", { name: copy.billing.buyPro }).getAttribute("href")).toBe(`${APP_BASE_PATH}/billing/pro`);
    expect(screen.queryByRole("link", { name: copy.sourceNew.connect })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "drive" } });
    expect(screen.getByText("Google Drive")).toBeTruthy();
  });

  it.each([
    ["the third connection", { ...atCapacity(2) }, true],
    ["Pro", { ...atCapacity(10), plan: { ...atCapacity(10).plan, plan: "pro", connection_limit: null, over_limit: false } }, true],
    ["enforcement switched off", atCapacity(), false],
  ] as const)("allows setup for %s", async (_, data, enforcement) => {
    serve(handlers(data, enforcement));
    renderApp("/sources/new");

    const connect = await screen.findByRole("link", { name: copy.sourceNew.connect });
    expect(screen.queryByText(copy.billing.plan("free"))).toBeNull();
    fireEvent.click(connect);
    expect(await screen.findByRole("button", { name: copy.sourceConnect.submit })).toBeTruthy();
  });

  it.each(["oauth_redirect", "pasted_token", "direct_connection"] as const)("guards a direct %s setup link before showing fields or external instructions", async (connectVia) => {
    serve({
      ...handlers(atCapacity()),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [{ ...OWN_CLIENT_ROW, connect_via: connectVia }] }),
    });
    renderApp("/sources/new/own_client_source");

    expect(await screen.findByText(copy.billing.quota(3, 3))).toBeTruthy();
    expect(screen.queryByText(OWN_CLIENT_INSTALL.heading)).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: copy.sourceConnect.submit })).toBeNull();
    expect(screen.queryByRole("button", { name: copy.sourceConnect.connect })).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("waits for the plan check before exposing setup", async () => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    serve({ ...handlers(atCapacity()), [`${DASHBOARD_API_BASE_PATH}/billing`]: () => pending });
    renderApp("/sources/new/google_drive");

    await screen.findByRole("heading", { name: copy.sourceConnect.title("Google Drive") });
    expect(screen.queryByRole("button", { name: copy.sourceConnect.submit })).toBeNull();
    release(json(billing(atCapacity())));
    expect(await screen.findByText(copy.billing.quota(3, 3))).toBeTruthy();
  });

  it("offers a retry when the plan check fails and reveals setup after recovery", async () => {
    let failed = true;
    serve({
      ...handlers(atCapacity()),
      [`${DASHBOARD_API_BASE_PATH}/billing`]: () => failed
        ? json({ error: "internal_error", message: "unavailable" }, 503)
        : json(billing(atCapacity(), false)),
    });
    renderApp("/sources/new/google_drive");

    await screen.findByRole("alert", {}, { timeout: 8_000 });
    expect(screen.queryByRole("button", { name: copy.sourceConnect.submit })).toBeNull();
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: copy.failure.retry }));
    expect(await screen.findByRole("button", { name: copy.sourceConnect.submit })).toBeTruthy();
  });

  it("keeps Add a source reachable at capacity without a limit hint on the main screen", async () => {
    const data = { ...atCapacity(), connections: [oneConnection()] };
    serve(handlers(data));
    renderApp("/");

    const add = await screen.findByRole("link", { name: copy.sources.add });
    expect(screen.queryByText("Free plan limit reached")).toBeNull();
    // At the limit and not past it: Get Pro beside the count, as the catalog will say it.
    expect(screen.getByRole("link", { name: copy.billing.buyPro }).getAttribute("href")).toBe(`${APP_BASE_PATH}/billing/pro`);
    fireEvent.click(add);
    expect(await screen.findByText(copy.billing.quota(3, 3))).toBeTruthy();
  });
});

describe("the catalog says what each Source is, in the plugin's own words", () => {
  it("renders the served name, blurb and a way in", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] } satisfies CatalogResponseWire),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new");

    // Every word on the card is the **plugin's**, through the catalog — adding a Source is zero
    // edits here.
    expect(await screen.findByText("Google Drive")).toBeTruthy();
    expect(screen.getByText("Your Google documents and spreadsheets, saved as text files.")).toBeTruthy();
    expect(screen.getByRole("link", { name: copy.sourceNew.connect })).toBeTruthy();
  });

  it("says nothing about reading or writing on the card (owner, 2026-09-12)", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () =>
        json({ sources: [aCatalogSource(), aCatalogSource({ source_type: "other", display_name: "Other", read_only: false })] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new");

    expect(await screen.findByText("Google Drive")).toBeTruthy();
    expect(screen.queryByText(copy.sourceNew.readsOnly)).toBeNull();
    expect(screen.queryByText(copy.sourceNew.canWrite)).toBeNull();
  });

  it("offers no button at all when a Source cannot be connected — not a disabled one", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () =>
        json({
          sources: [aCatalogSource({ available: false, unavailable_reason: "not_configured" })],
        }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new");

    // The card is there, and it says why. `sources.tsx` settled this in pass 1: a disabled control
    // claims the ability exists and is momentarily unavailable, which is a worse lie than silence.
    expect(await screen.findByText(copy.sourceNew.unavailable("not_configured"))).toBeTruthy();
    expect(screen.queryByRole("link", { name: copy.sourceNew.connect })).toBeNull();
    expect(screen.queryByRole("button", { name: copy.sourceNew.connect })).toBeNull();
  });


  it("puts every Source that can be added before the ones that cannot", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () =>
        json({
          sources: [
            aCatalogSource({ source_type: "fathom", display_name: "Fathom", available: false, unavailable_reason: "not_configured" }),
            aCatalogSource(),
            aCatalogSource({ source_type: "linear", display_name: "Linear", available: false, unavailable_reason: "not_connectable" }),
            aCatalogSource({ source_type: "gmail", display_name: "Gmail" }),
          ],
        }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new");

    await screen.findByText("Google Drive");
    const names = ["Google Drive", "Gmail", "Fathom", "Linear"].map((name) => screen.getByText(name));
    const order = [...names].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    expect(order.map((node) => node.textContent)).toEqual(["Google Drive", "Gmail", "Fathom", "Linear"]);
  });

  it("filters the catalog by name as you type", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () =>
        json({ sources: [aCatalogSource(), aCatalogSource({ source_type: "other", display_name: "Other" })] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new");

    const box = await screen.findByRole("searchbox", { name: copy.sourceNew.searchLabel });
    fireEvent.change(box, { target: { value: " DRIVE " } });
    expect(screen.getByText("Google Drive")).toBeTruthy();
    expect(screen.queryByText("Other")).toBeNull();
    fireEvent.change(box, { target: { value: "zzz" } });
    expect(screen.getByText(copy.sourceNew.noMatch("zzz"))).toBeTruthy();
  });

  it("counts what is already added and still offers another [spec §7.7]", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ ...noConnections(), connections: [oneConnection()] }),
    });

    renderApp("/sources/new");

    expect(await screen.findByText(copy.sourceNew.alreadyAdded(1))).toBeTruthy();
    expect(screen.getByRole("link", { name: copy.sourceNew.connectAnother })).toBeTruthy();
  });

  it("reports the click to the server and navigates even when the report fails [posthog-analytics spec § Transport]", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
      [`${DASHBOARD_API_BASE_PATH}/analytics/events`]: () => json({ error: "internal_error", message: "boom" }, 500),
    });

    const router = renderApp("/sources/new");
    fireEvent.click(await screen.findByRole("link", { name: copy.sourceNew.connect }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/sources/new/google_drive"));
    const reports = vi
      .mocked(globalThis.fetch)
      .mock.calls.filter(([input]) => String(input) === `${DASHBOARD_API_BASE_PATH}/analytics/events`);
    expect(reports).toHaveLength(1);
    const report = reports[0];
    expect(report?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(report?.[1]?.body))).toEqual({ event: "source_clicked", source_type: "google_drive" });
  });

  it("states the empty catalog rather than rendering a blank grid [spec §2.3]", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new");

    expect(await screen.findByText(copy.sourceNew.empty)).toBeTruthy();
  });
});

/* ── the Request tile  ──────────────────────────────────────────── */

describe("a Source the catalog lacks can be asked for", () => {
  const catalogWithDrive = () => ({
    [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
    [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] }),
    [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
  });

  it("shows the tile after the Sources", async () => {
    serve(catalogWithDrive());
    renderApp("/sources/new");

    expect(await screen.findByText(copy.sourceNew.request.tileTitle)).toBeTruthy();
    expect(screen.getByText(copy.sourceNew.request.tileLine)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.sourceNew.request.open })).toBeTruthy();
  });

  it("pre-fills the field with the search that matched nothing", async () => {
    serve(catalogWithDrive());
    renderApp("/sources/new");

    fireEvent.change(await screen.findByRole("searchbox", { name: copy.sourceNew.searchLabel }), {
      target: { value: " Snowflake " },
    });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceNew.request.open }));

    const field = await screen.findByLabelText<HTMLInputElement>(copy.sourceNew.request.fieldLabel);
    expect(field.value).toBe("Snowflake");
    // A pre-filled field still waits for typing: a list on open reads as "pick one of these".
    fireEvent.focus(field);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(field.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps Request disabled while the field is blank", async () => {
    serve(catalogWithDrive());
    renderApp("/sources/new");

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceNew.request.open }));
    const field = await screen.findByLabelText(copy.sourceNew.request.fieldLabel);
    const send = () => screen.getByRole<HTMLButtonElement>("button", { name: copy.sourceNew.request.confirm });

    expect(send().disabled).toBe(true);
    fireEvent.change(field, { target: { value: "   " } });
    expect(send().disabled).toBe(true);
    fireEvent.change(field, { target: { value: "Snowflake" } });
    expect(send().disabled).toBe(false);
  });

  it("posts what was typed and switches the dialog to its sent state, even when the send fails", async () => {
    serve({
      ...catalogWithDrive(),
      [`${DASHBOARD_API_BASE_PATH}/analytics/source-requests`]: () => json({ error: "internal_error", message: "boom" }, 500),
    });
    renderApp("/sources/new");

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceNew.request.open }));
    fireEvent.change(await screen.findByLabelText(copy.sourceNew.request.fieldLabel), { target: { value: "Snowflake" } });
    const note = screen.getByLabelText(copy.sourceNew.request.noteLabel);
    expect(document.getElementById(note.getAttribute("aria-describedby") ?? "")?.textContent).toBe(copy.sourceNew.request.noteHint);
    fireEvent.change(note, { target: { value: "Our warehouse" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceNew.request.confirm }));

    const dialog = await screen.findByRole("alertdialog", { name: copy.sourceNew.request.sentTitle });
    expect(dialog.textContent).toContain(copy.sourceNew.request.sentLine);
    const ok = screen.getByRole("button", { name: copy.sourceNew.request.sentOk });
    expect(document.activeElement).toBe(ok);
    expect(screen.queryByRole("button", { name: copy.sourceNew.request.cancel })).toBeNull();
    expect(screen.queryByLabelText(copy.sourceNew.request.fieldLabel)).toBeNull();
    const sends = vi
      .mocked(globalThis.fetch)
      .mock.calls.filter(([input]) => String(input) === `${DASHBOARD_API_BASE_PATH}/analytics/source-requests`);
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(sends[0]?.[1]?.body))).toEqual({ requested: "Snowflake", note: "Our warehouse" });

    // OK closes; the tile keeps its line; reopening starts from an empty form.
    fireEvent.click(ok);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByText(copy.sourceNew.request.tileLine)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: copy.sourceNew.request.open }));
    const field = await screen.findByLabelText<HTMLInputElement>(copy.sourceNew.request.fieldLabel);
    expect(field.value).toBe("");
    expect(screen.getByLabelText<HTMLTextAreaElement>(copy.sourceNew.request.noteLabel).value).toBe("");
    expect(screen.getByRole("button", { name: copy.sourceNew.request.cancel })).toBeTruthy();
  });

  it("closes the sent state on Escape", async () => {
    serve(catalogWithDrive());
    renderApp("/sources/new");

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceNew.request.open }));
    fireEvent.change(await screen.findByLabelText(copy.sourceNew.request.fieldLabel), { target: { value: "Snowflake" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceNew.request.confirm }));
    const ok = await screen.findByRole("button", { name: copy.sourceNew.request.sentOk });
    fireEvent.keyDown(ok, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  /** Opens the dialog and returns the Source field, focused. */
  async function openField() {
    serve(catalogWithDrive());
    renderApp("/sources/new");
    fireEvent.click(await screen.findByRole("button", { name: copy.sourceNew.request.open }));
    const field = await screen.findByRole<HTMLInputElement>("combobox", { name: copy.sourceNew.request.fieldLabel });
    fireEvent.focus(field);
    return field;
  }

  const suggested = () => screen.queryAllByRole("option").map((option) => option.textContent);

  it("opens the list on typing, not on focus, and closes it when the text is cleared", async () => {
    const field = await openField();

    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.change(field, { target: { value: "sn" } });
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(field.getAttribute("aria-expanded")).toBe("true");
    fireEvent.change(field, { target: { value: " " } });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("does not suggest a Source the catalog already has", async () => {
    const field = await openField();

    fireEvent.change(field, { target: { value: "Google" } });
    expect(suggested()).toContain("Google Calendar");
    expect(suggested()).not.toContain("Google Drive");
  });

  it("narrows the suggestions to what was typed, names that start with it first", async () => {
    const field = await openField();

    fireEvent.change(field, { target: { value: "HUB" } });
    expect(suggested()).toEqual(["HubSpot", "GitHub"]);

  });

  it("offers the typed text itself when nothing matches, and Enter keeps it without sending", async () => {
    const field = await openField();

    fireEvent.change(field, { target: { value: " Our own CRM " } });
    const own = screen.getByRole("option", { name: copy.sourceNew.request.useOwn("Our own CRM") });
    expect(suggested()).toEqual([copy.sourceNew.request.useOwn("Our own CRM")]);
    expect(field.getAttribute("aria-activedescendant")).toBe(own.id);
    fireEvent.keyDown(field, { key: "Enter" });

    expect(field.value).toBe(" Our own CRM ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(
      vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).endsWith("/analytics/source-requests")),
    ).toBe(false);
  });

  it("picks a suggestion with the arrows and Enter, without sending", async () => {
    const field = await openField();

    fireEvent.change(field, { target: { value: "snowf" } });
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(field.getAttribute("aria-activedescendant")).toBe(screen.getByRole("option", { name: "Snowflake" }).id);
    fireEvent.keyDown(field, { key: "Enter" });

    expect(field.value).toBe("Snowflake");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(
      vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).endsWith("/analytics/source-requests")),
    ).toBe(false);
  });

  it("closes the list on the first Escape and the dialog only on the second", async () => {
    const field = await openField();

    fireEvent.change(field, { target: { value: "sn" } });
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("alertdialog")).toBeTruthy();

    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  /* ── an entry a served Source already syncs  ── */

  const send = () => screen.getByRole<HTMLButtonElement>("button", { name: copy.sourceNew.request.confirm });
  const notice = () => screen.queryByText(copy.sourceNew.request.covered("Google Sheets", "Google Drive"));

  it("says Drive already syncs Sheets when it is typed, links there, and requires the note", async () => {
    const field = await openField();

    fireEvent.change(field, { target: { value: "  google   SHEETS " } });
    const callout = notice()?.parentElement;
    expect(callout).toBeTruthy();
    expect(field.getAttribute("aria-describedby")).toBe(callout?.id);
    const link = screen.getByRole("link", { name: copy.sourceNew.request.connectCovered("Google Drive") });
    expect(link.getAttribute("href")).toBe(`${APP_BASE_PATH}/sources/new/google_drive`);

    const note = screen.getByLabelText<HTMLTextAreaElement>(copy.sourceNew.request.coveredNoteLabel("Google Drive"));
    expect(document.getElementById(note.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      copy.sourceNew.request.coveredNoteHint,
    );
    expect(note.required).toBe(true);
    expect(send().disabled).toBe(true);
    fireEvent.change(note, { target: { value: "  " } });
    expect(send().disabled).toBe(true);
    fireEvent.change(note, { target: { value: "Formulas" } });
    expect(send().disabled).toBe(false);

    // Leaving the entry restores the ordinary, optional note.
    fireEvent.change(field, { target: { value: "Google Sheets 2" } });
    expect(notice()).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>(copy.sourceNew.request.noteLabel).required).toBe(false);
    expect(screen.getByText(copy.sourceNew.request.noteHint)).toBeTruthy();
  });

  it("shows the same notice when the Google Sheets row is picked, and names Drive on the row", async () => {
    const field = await openField();

    fireEvent.change(field, { target: { value: "sheets" } });
    const row = screen.getByRole("option");
    expect(row.textContent).toBe(`Google Sheets${copy.sourceNew.request.via("Google Drive")}`);
    fireEvent.click(row);

    expect(field.value).toBe("Google Sheets");
    expect(notice()).toBeTruthy();
    expect(screen.getByRole("link", { name: copy.sourceNew.request.connectCovered("Google Drive") }).getAttribute("href")).toBe(
      `${APP_BASE_PATH}/sources/new/google_drive`,
    );
  });

  /** Adds list entries for one test — the real list carries no hints yet. */
  async function withEntries(entries: (typeof REQUESTABLE_SOURCES)[number][], body: () => Promise<void>) {
    const list = REQUESTABLE_SOURCES as (typeof REQUESTABLE_SOURCES)[number][];
    list.push(...entries);
    try {
      await body();
    } finally {
      list.splice(list.length - entries.length);
    }
  }

  it.each([
    ["with no cover", { slug: "hint_only", name: "Hint Only", hint: "Coming soon." }],
    ["whose cover is not served", { slug: "hint_only", name: "Hint Only", hint: "Coming soon.", covered_by: "nowhere" }],
  ])("shows a hint %s alone in the callout, with no link and nothing required", (_, entry) =>
    withEntries([entry], async () => {
      const field = await openField();
      fireEvent.change(field, { target: { value: "hint" } });
      expect(screen.getByRole("option").textContent).toBe("Hint Only");
      fireEvent.change(field, { target: { value: "hint only" } });

      expect(screen.getByRole("status").textContent).toBe("Coming soon.");
      expect(field.getAttribute("aria-describedby")).toBe(screen.getByRole("status").id);
      expect(screen.queryByRole("link", { name: /Connect/ })).toBeNull();
      expect(screen.getByText(copy.sourceNew.request.noteHint)).toBeTruthy();
      expect(send().disabled).toBe(false);
    }));

  it("lets a hint replace the template on a covered entry, keeping the link and the required note", () =>
    withEntries([{ slug: "drive_test", name: "Drive Test", hint: "Drive has it.", covered_by: "google_drive" }], async () => {
      const field = await openField();
      fireEvent.change(field, { target: { value: "drive test" } });

      expect(screen.getByText("Drive has it.")).toBeTruthy();
      expect(screen.queryByText(copy.sourceNew.request.covered("Drive Test", "Google Drive"))).toBeNull();
      expect(screen.getByRole("link", { name: copy.sourceNew.request.connectCovered("Google Drive") })).toBeTruthy();
      expect(screen.getByLabelText(copy.sourceNew.request.coveredNoteLabel("Google Drive"))).toBeTruthy();
      expect(send().disabled).toBe(true);
    }));

  it("keeps an ordinary entry's note optional and Request enabled", async () => {
    const field = await openField();

    fireEvent.change(field, { target: { value: "snowf" } });
    expect(screen.getByRole("option").textContent).toBe("Snowflake");
    fireEvent.change(field, { target: { value: "Snowflake" } });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(copy.sourceNew.request.noteHint)).toBeTruthy();
    expect(send().disabled).toBe(false);
  });

  it.each([
    ["not in the catalog", [aCatalogSource({ source_type: "notion", display_name: "Notion" })]],
    ["unavailable", [aCatalogSource({ available: false, unavailable_reason: "not_configured" })]],
  ])("says nothing and requires nothing when Drive is %s", async (_, catalog) => {
    serve({
      ...catalogWithDrive(),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: catalog }),
    });
    renderApp("/sources/new");
    fireEvent.click(await screen.findByRole("button", { name: copy.sourceNew.request.open }));
    const field = await screen.findByRole<HTMLInputElement>("combobox", { name: copy.sourceNew.request.fieldLabel });

    fireEvent.change(field, { target: { value: "sheets" } });
    expect(screen.getByRole("option").textContent).toBe("Google Sheets");
    fireEvent.change(field, { target: { value: "Google Sheets" } });
    expect(notice()).toBeNull();
    expect(field.getAttribute("aria-describedby")).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>(copy.sourceNew.request.noteLabel).required).toBe(false);
    expect(send().disabled).toBe(false);
  });
});

/* ── the experimental mark  ───────────────────────────── */

const FIREFLIES = {
  source_type: "fireflies",
  display_name: "Fireflies",
  blurb: "Your Fireflies meeting transcripts and summaries, saved as text files.",
  auth_kind: "apiKey",
  connect_via: "pasted_token" as const,
  scopes: [],
  read_only: false,
  config_schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  experimental: true,
};

describe("a connect note is the plugin's words with a link to send on", () => {
  const NOTE = { text: "Ask your administrator to approve this first.", copyable: "https://vault.example/approve" };

  function serveDrive(over: Partial<CatalogSourceWire>) {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource(over)] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });
  }

  it("a redirect Source with a connect note shows it with a copy button", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    serveDrive({ connect_note: NOTE });

    renderApp("/sources/new/google_drive");

    expect(await screen.findByText(NOTE.text)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.copyBlock }));
    expect(writeText).toHaveBeenCalledWith(NOTE.copyable);
  });

  it("a Source without one shows nothing extra", async () => {
    serveDrive({});

    renderApp("/sources/new/google_drive");

    await screen.findByRole("button", { name: copy.sourceConnect.submit });
    expect(screen.queryByRole("button", { name: copy.sourceConnect.copyBlock })).toBeNull();
  });
});

describe("experimental Sources are grouped apart and say what the mark means", () => {
  it("lists them after the verified ones, under an Experimental heading, each tagged", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      // Served first, so the order on screen is the screen's, not the server's.
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource(FIREFLIES), aCatalogSource()] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new");

    const heading = await screen.findByRole("heading", { name: copy.sourceNew.experimentalHeading });
    const drive = screen.getByText("Google Drive");
    const fireflies = screen.getByText("Fireflies");
    expect(drive.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(heading.compareDocumentPosition(fireflies) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText(copy.sourceNew.experimentalTag)).toHaveLength(1);
  });

  it("draws no Experimental heading when every Source is verified", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new");

    expect(await screen.findByText("Google Drive")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: copy.sourceNew.experimentalHeading })).toBeNull();
    expect(screen.queryByText(copy.sourceNew.experimentalTag)).toBeNull();
  });

  it("repeats the tag on the connect screen", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource(FIREFLIES)] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new/fireflies");

    expect(await screen.findByRole("heading", { name: copy.sourceConnect.title("Fireflies") })).toBeTruthy();
    expect(screen.getByText(copy.sourceNew.experimentalTag)).toBeTruthy();
  });
});

/* ── /sources/new/:sourceType — the form and the consent  ─────────────── */

/**
 * The browser's own navigation, made observable. `globalThis.location.assign` cannot be spied on in
 * jsdom — the property is not redefinable — so the whole object is stubbed for the test, which is
 * also the honest shape: what is being asserted is that the app hands the address to the *browser*
 * rather than to `fetch`.
 */
function stubLocation() {
  const assign = vi.fn();
  vi.stubGlobal("location", { assign, href: "http://localhost/", origin: "http://localhost", pathname: "/", search: "" });
  return assign;
}

/**
 * A Source whose account is a bare number, the way Fathom's user id is.
 * Hand-built, because Fathom's plugin does not exist yet — and the screen only reads the row.
 */
const FATHOM_ROW = aCatalogSource({
  source_type: "fathom",
  display_name: "Fathom",
  blurb: "Your meetings, saved as text files.",
  scopes: ["public_api"],
  read_only: false,
  config_schema: { type: "object", properties: {} },
  account_nameless: true,
});

const FATHOM_CREATED = { connection_id: CONNECTION_ID, authorize_url: "https://fathom.test/authorize?state=y" };

/** The catalog serving {@link FATHOM_ROW}, the given Connections, and a create that records its body. */
function serveUnreadable(posted: unknown[], connections: readonly ReturnType<typeof oneConnection>[]) {
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
    if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) return Promise.resolve(json({ sources: [FATHOM_ROW] }));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections` && init?.method === "GET")
      return Promise.resolve(json({ ...noConnections(), connections }));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections`) {
      posted.push(JSON.parse(String(init?.body)));
      return Promise.resolve(json(FATHOM_CREATED, 201));
    }
    return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
  });
}

describe("the form and the consent are one screen, and it leaves by navigating", () => {
  it("asks Drive for nothing and hands `authorize_url` to the browser, never to fetch", async () => {
    const assign = stubLocation();
    const created = {
      connection_id: CONNECTION_ID,
      authorize_url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y",
    };
    const posted: unknown[] = [];

    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const path = String(input);
      if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
      if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) return Promise.resolve(json({ sources: [aCatalogSource()] }));
      if (path === `${DASHBOARD_API_BASE_PATH}/connections` && init?.method === "GET") return Promise.resolve(json(noConnections()));
      if (path === `${DASHBOARD_API_BASE_PATH}/connections`) {
        posted.push(JSON.parse(String(init?.body)));
        return Promise.resolve(json(created, 201));
      }
      return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    });

    renderApp("/sources/new/google_drive");

    // Drive's `config_schema` has one optional array with a default, which the reduction leaves out
    // deliberately — so there is nothing to fill in and the screen is a sentence and a button.
    expect(await screen.findByRole("button", { name: copy.sourceConnect.submit })).toBeTruthy();
    expect(screen.getByText(copy.sourceConnect.whatHappens)).toBeTruthy();
    expect(screen.getByText(copy.sourceNew.readsOnly)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();

    screen.getByRole("button", { name: copy.sourceConnect.submit }).click();

    await waitFor(() => expect(assign).toHaveBeenCalledWith(created.authorize_url));
    // ⚠ **No name travels at all.** Drive's catalog row says `account_nameless: false`, so
    // siblings are told apart by it and nobody is asked to name a thing they just picked
    // — and the catalog's own name for the Source *type* is not sent in place of one, which is how a
    // row came to hold the string `Google Drive`.
    expect(posted).toEqual([{ source_type: "google_drive", config: {} }]);
  });

  it("says one honest sentence and offers no button when the form cannot be drawn [spec §7.2]", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () =>
        json({
          sources: [
            aCatalogSource({
              config_schema: {
                type: "object",
                properties: { region: { type: "array", items: { type: "string" } } },
                required: ["region"],
              },
            }),
          ],
        }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new/google_drive");

    expect(await screen.findByText(copy.sourceConnect.unrenderable)).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.sourceConnect.submit })).toBeNull();
  });

  it("draws the closed vocabulary a plugin can declare, and refuses to submit an empty required one", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () =>
        json({
          sources: [
            aCatalogSource({
              config_schema: {
                type: "object",
                properties: {
                  directory: { type: "string", title: "Folder", description: "Where the files are." },
                  depth: { type: "number", default: 3 },
                  hidden: { type: "boolean" },
                  mode: { type: "string", enum: ["fast", "thorough"] },
                },
                required: ["directory"],
              },
            }),
          ],
        }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new/google_drive");

    // `title` wins over the generated humanisation, and `description` is the hint beside it.
    expect(await screen.findByLabelText("Folder")).toBeTruthy();
    expect(screen.getByText("Where the files are.")).toBeTruthy();
    expect(screen.getByLabelText("Depth")).toBeTruthy();
    expect(screen.getByLabelText("Hidden")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Mode" })).toBeTruthy();

    screen.getByRole("button", { name: copy.sourceConnect.submit }).click();

    // At the field, and nothing was sent.
    expect(await screen.findByText(copy.sourceConnect.fieldRequired)).toBeTruthy();
  });

  it("asks for a name when the account means nothing, prefilled with the next free number", async () => {
    const assign = stubLocation();
    const posted: unknown[] = [];
    serveUnreadable(posted, [
      oneConnection({ source_type: "fathom", source_name: "Fathom", account_label: "Fathom 1" }),
      // Another Source's Connection carrying the next name does not take it: N counts this Source only.
      oneConnection({ id: "b2f1e1a4-0000-4000-8000-000000000009", account_label: "Fathom 2" }),
    ]);

    renderApp("/sources/new/fathom");

    const name = await screen.findByLabelText<HTMLInputElement>(copy.sourceConnect.nameLabel);
    expect(name.value).toBe("Fathom 2");

    screen.getByRole("button", { name: copy.sourceConnect.submit }).click();

    await waitFor(() => expect(assign).toHaveBeenCalledWith(FATHOM_CREATED.authorize_url));
    // The name rides `typed_name`, which travels only when the form asked for one.
    expect(posted).toEqual([{ source_type: "fathom", typed_name: "Fathom 2", config: {} }]);
  });

  it("refuses a blank name and trims the one it sends", async () => {
    const assign = stubLocation();
    const posted: unknown[] = [];
    serveUnreadable(posted, []);

    renderApp("/sources/new/fathom");

    const name = await screen.findByLabelText<HTMLInputElement>(copy.sourceConnect.nameLabel);
    expect(name.value).toBe("Fathom 1");

    fireEvent.change(name, { target: { value: "   " } });
    screen.getByRole("button", { name: copy.sourceConnect.submit }).click();
    expect(await screen.findByText(copy.sourceConnect.fieldRequired)).toBeTruthy();
    expect(posted).toEqual([]);

    fireEvent.change(name, { target: { value: "  Team calls  " } });
    screen.getByRole("button", { name: copy.sourceConnect.submit }).click();

    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(posted).toEqual([{ source_type: "fathom", typed_name: "Team calls", config: {} }]);
  });

  it("answers a Source it has never heard of with the app's own 404, not an invented sentence", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new/nothing_like_this");

    expect(await screen.findByRole("heading", { name: copy.notFound.title })).toBeTruthy();
  });
});

/* ── Own OAuth client  ─────────────────────────────── */

const OWN_CLIENT_REDIRECT_URI = "https://vault.example.test/api/oauth/callback";

const OWN_CLIENT_INSTALL = {
  heading: "Register your own app",
  lede: "This one connects through an app you register yourself.",
  app_url: "https://example.test/app-console",
  steps: [{ text: "Open the app console.", link: null, warning: null, note: null, copyable: null }],
  missing_grants_repair: "Register the app again, then reconnect.",
  credential_label: "Client secret",
  credential_hint: "From the app you just registered.",
  read_only_note: "Only reads. Nothing is changed.",
};

/** A Source that connects with the person's own OAuth app — todoist's real shape, renamed generic. */
const OWN_CLIENT_ROW = aCatalogSource({
  source_type: "own_client_source",
  display_name: "Own Client Source",
  blurb: "Your own-client items, saved as text files.",
  needs_own_oauth_client: true,
  install: OWN_CLIENT_INSTALL,
  oauth_redirect_uri: OWN_CLIENT_REDIRECT_URI,
});

const OWN_CLIENT_CREATED = { connection_id: CONNECTION_ID, authorize_url: "https://example.test/authorize?state=z" };

function serveOwnClientCatalog(posted: unknown[]) {
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
    if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) return Promise.resolve(json({ sources: [OWN_CLIENT_ROW] }));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections` && init?.method === "GET") return Promise.resolve(json(noConnections()));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections`) {
      posted.push(JSON.parse(String(init?.body)));
      return Promise.resolve(json(OWN_CLIENT_CREATED, 201));
    }
    return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
  });
}

describe("own OAuth client — the connect screen draws the guide, the redirect URI and the two fields", () => {
  it("renders the guide, the redirect URI with a copy button, and a password field for the secret", async () => {
    serveOwnClientCatalog([]);

    renderApp("/sources/new/own_client_source");

    expect(await screen.findByText(OWN_CLIENT_INSTALL.heading)).toBeTruthy();
    expect(screen.getByText(OWN_CLIENT_REDIRECT_URI)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.sourceConnect.copyBlock })).toBeTruthy();

    const clientId = screen.getByLabelText<HTMLInputElement>(copy.sourceConnect.clientIdLabel);
    const clientSecret = screen.getByLabelText<HTMLInputElement>(copy.sourceConnect.clientSecretLabel);
    expect(clientId.type).toBe("text");
    expect(clientSecret.type).toBe("password");
  });

  it("draws no credential fields for a Source that connects with our own client", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new/google_drive");

    expect(await screen.findByRole("button", { name: copy.sourceConnect.submit })).toBeTruthy();
    expect(screen.queryByLabelText(copy.sourceConnect.clientIdLabel)).toBeNull();
    expect(screen.queryByLabelText(copy.sourceConnect.clientSecretLabel)).toBeNull();
  });

  it("shows a shared-app guide without client credentials, a redirect URL or a connection write", async () => {
    const install = { ...OWN_CLIENT_INSTALL, heading: "Connect your workspace", app_url: null };
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource({ install })] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/sources/new/google_drive");

    expect(await screen.findByText(install.heading)).toBeTruthy();
    expect(screen.getByText(install.steps[0]!.text)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.sourceConnect.submit })).toBeTruthy();
    expect(screen.queryByLabelText(copy.sourceConnect.clientIdLabel)).toBeNull();
    expect(screen.queryByLabelText(copy.sourceConnect.clientSecretLabel)).toBeNull();
    expect(screen.queryByText(copy.sourceConnect.redirectUriLabel)).toBeNull();
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("sends the pasted client in the body, and nothing else changes about the request", async () => {
    const assign = stubLocation();
    const posted: unknown[] = [];
    serveOwnClientCatalog(posted);

    renderApp("/sources/new/own_client_source");

    fireEvent.change(await screen.findByLabelText(copy.sourceConnect.clientIdLabel), { target: { value: "the-client-id" } });
    fireEvent.change(screen.getByLabelText(copy.sourceConnect.clientSecretLabel), { target: { value: "the-client-secret" } });
    screen.getByRole("button", { name: copy.sourceConnect.submit }).click();

    await waitFor(() => expect(assign).toHaveBeenCalledWith(OWN_CLIENT_CREATED.authorize_url));
    expect(posted).toEqual([
      {
        source_type: "own_client_source",
        config: {},
        oauth_client: { client_id: "the-client-id", client_secret: "the-client-secret" },
      },
    ]);
  });

  // `oauth_client_rejected`'s own sentence is already proved by "branches over the whole refusal
  // union" above — `connectFailureReasonSchema.options` includes it, so a dedicated case here would
  // duplicate that loop rather than prove anything it does not.
});

describe("own OAuth client — Reconnect asks for the client again", () => {
  it("draws the two fields and sends {oauth_client} on reauthorize", async () => {
    const assign = stubLocation();
    const posted: unknown[] = [];
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const path = String(input);
      if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
      if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) return Promise.resolve(json({ sources: [OWN_CLIENT_ROW] }));
      if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`)
        return Promise.resolve(
          json({ connection: oneConnection({ source_type: "own_client_source", state: "needs_reconnect" }) }),
        );
      if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/reauthorize` && init?.method === "POST") {
        posted.push(JSON.parse(String(init?.body ?? "null")));
        return Promise.resolve(json({ authorize_url: OWN_CLIENT_CREATED.authorize_url }));
      }
      return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    });

    renderApp(`/sources/${CONNECTION_ID}`);

    // Reconnect is always paste again — nothing of an old client is shown or carried over.
    const clientId = await screen.findByLabelText<HTMLInputElement>(copy.sourceConnect.clientIdLabel);
    const clientSecret = screen.getByLabelText<HTMLInputElement>(copy.sourceConnect.clientSecretLabel);
    expect(clientId.value).toBe("");
    expect(clientSecret.type).toBe("password");

    fireEvent.change(clientId, { target: { value: "new-client-id" } });
    fireEvent.change(clientSecret, { target: { value: "new-client-secret" } });
    screen.getByRole("button", { name: copy.sourceDetail.reconnect }).click();

    await waitFor(() => expect(assign).toHaveBeenCalledWith(OWN_CLIENT_CREATED.authorize_url));
    expect(posted).toEqual([{ oauth_client: { client_id: "new-client-id", client_secret: "new-client-secret" } }]);
  });

  it("draws no fields, and sends no body, for a Source that connects with our own client", async () => {
    const assign = stubLocation();
    const posted: unknown[] = [];
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const path = String(input);
      if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
      if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) return Promise.resolve(json({ sources: [aCatalogSource()] }));
      if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`)
        return Promise.resolve(json({ connection: oneConnection({ state: "needs_reconnect" }) }));
      if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/reauthorize` && init?.method === "POST") {
        posted.push(init?.body === undefined ? undefined : JSON.parse(String(init.body)));
        return Promise.resolve(json({ authorize_url: "https://accounts.google.com/again" }));
      }
      return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    });

    renderApp(`/sources/${CONNECTION_ID}`);

    await screen.findByText(copy.sourceDetail.reconnectExplainer);
    expect(screen.queryByLabelText(copy.sourceConnect.clientIdLabel)).toBeNull();
    screen.getByRole("button", { name: copy.sourceDetail.reconnect }).click();

    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://accounts.google.com/again"));
    expect(posted).toEqual([undefined]);
  });
});

describe("the Sources screen now has somewhere to send a person", () => {
  it("invites from the empty state, and only from there — and the invitation is the guided one", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
    [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json({ devices: [TURNED_OFF_DEVICE], setup_codes: [] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/");

    // `copy.sources.add` is *the way in from the header of a screen that already has sources on it*;
    // an empty screen's invitation is the empty state's own, and rendering both would put two links
    // with the same accessible name on one screen.
    //
    // ⚠ The rendered `href` is the **address-bar** form. `<Link to="/sources/new">` is written
    // against the route tree, and the router adds its `basepath` on the way out. The empty state used to offer `/sources/new` directly,
    // beside a second link to `/devices/new`; it offers `/start` now, which is those two steps with
    // an order the screen knows and the person does not have to infer.
    const invitation = await screen.findByRole("link", { name: copy.sources.empty.action });
    expect(invitation.getAttribute("href")).toBe(`${APP_BASE_PATH}/start`);
    // The header's own way in stays absent while the empty state is up, which is what keeps the one
    // action one. `queryAllBy` rather than `getAllBy`: nothing is the expected answer.
    expect(screen.queryAllByRole("link", { name: copy.sources.add })).toHaveLength(0);
  });

  it("offers it from the header once there is something on the screen", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ ...noConnections(), connections: [oneConnection()] }),
    });

    renderApp("/");

    const add = await screen.findByRole("link", { name: copy.sources.add });
    expect(add.getAttribute("href")).toBe(`${APP_BASE_PATH}/sources/new`);
  });
});

/* ── The return from the provider  ──────────────────────────────────── */

const CONFIG_VIEW = {
  id: CONNECTION_ID,
  source_type: "google_drive",
  state: "active",
  provider_account_id: "person@example.test",
  tariff_paused: false,
  connected_at: new Date().toISOString(),
  config: { selection: [] },
  granted_scopes: ["https://www.googleapis.com/auth/drive.readonly"],
  sync_mode: "incremental",
  sync_mode_reason: null,
  last_full_read_at: null,
  cursor_reset: null,
  supports_browse: false,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

/**
 * `/sources/:id`, with one Connection behind it and nothing to browse.
 *
 * **A Device row is served** — turned off, but present. And these cases are about what the banner *says* on a Vault
 * that is past onboarding. not about where a first connect lands.
 */
function serveOneSource(state: "active" | "needs_reconnect") {
  serve({
    [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
    [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json({ devices: [TURNED_OFF_DEVICE], setup_codes: [] }),
    [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ ...noConnections(), connections: [oneConnection({ state })] }),
    [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json({ connection: oneConnection({ state }) }),
    [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/config`]: () => json({ ...CONFIG_VIEW, state }),
  });
}

describe("the return says what happened, once, and then leaves the address alone [spec §7.4]", () => {
  it("says the one good outcome and takes it out of the URL, so a reload does not repeat it", async () => {
    serveOneSource("active");
    const router = renderApp(`/sources/${CONNECTION_ID}?connect=ok`);

    expect(await screen.findByText(copy.connectReturn.ok)).toBeTruthy();
    // Replaced rather than pushed: Back does not walk into a statement about a past moment either.
    await waitFor(() => expect(router.state.location.searchStr).toBe(""));
    expect(screen.getByText(copy.connectReturn.ok)).toBeTruthy();
  });

  it("branches over the whole refusal union, and never renders the code itself", async () => {
    for (const reason of connectFailureReasonSchema.options) {
      serveOneSource("needs_reconnect");
      renderApp(`/sources/${CONNECTION_ID}?connect=failed&reason=${reason}`);

      // `person@example.test` is the **expected** account, read off the Connection this screen is
      // already showing. The one that actually signed in is not on the wire, deliberately. No
      // catalog is served here, so the Source's name is not known and the sentence does without it.
      expect(
        await screen.findByText(copy.connectReturn.failure(reason, "person@example.test", null)),
        `no banner for ${reason}`,
      ).toBeTruthy();
      cleanup();
    }
  });

  it("names the Source the provider error came from, when the catalog knows it", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      // Past onboarding — see `serveOneSource`.
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json({ devices: [TURNED_OFF_DEVICE], setup_codes: [] }),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [FATHOM_ROW] }),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () =>
        json({
          connection: oneConnection({ source_type: "fathom", source_name: "Fathom", account_label: null, state: "needs_reconnect" }),
        }),
    });

    renderApp(`/sources/${CONNECTION_ID}?connect=failed&reason=provider_error`);

    // The Source's name from the catalog, not the Connection's own: *"Team calls could not finish
    // this"* would blame the person's label.
    const sentence = copy.connectReturn.failure("provider_error", null, "Fathom");
    expect(sentence).toContain("Fathom");
    expect(await screen.findByText(sentence)).toBeTruthy();
  });

  it("blames no provider by name when it cannot tell which one", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/?connect=failed&reason=provider_error");

    const sentence = copy.connectReturn.failure("provider_error", null, null);
    expect(sentence).not.toContain("Google");
    expect(await screen.findByText(sentence)).toBeTruthy();
  });

  it("lands on the Sources screen when there was no Connection to name", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    // `wrong_browser` is decided from the per-flow cookie alone, before the record is looked up, so
    // there is no Connection id — which is why it can only ever arrive here.
    renderApp("/?connect=failed&reason=wrong_browser");

    expect(await screen.findByText(copy.connectReturn.failure("wrong_browser", null, null))).toBeTruthy();
  });

  it("says the smaller true thing for a refusal this build cannot name", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/?connect=failed&reason=solar_flare");

    expect(await screen.findByText(copy.connectReturn.failureUnknown)).toBeTruthy();
  });

  it("shows nothing at all on an ordinary visit", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
    [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json({ devices: [TURNED_OFF_DEVICE], setup_codes: [] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(noConnections()),
    });

    renderApp("/");

    await screen.findByText(copy.sources.vaultCold);
    expect(screen.queryByRole("button", { name: copy.connectReturn.dismiss })).toBeNull();
  });
});

/* ── Reconnect  ───────────────────────────────────────────────── */

describe("Reconnect is offered on needs_reconnect and on nothing else", () => {
  it("explains what it does and what is not lost, and leaves by navigating", async () => {
    const assign = stubLocation();
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const path = String(input);
      if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
      // The panel is chosen by the catalog's `connect_via`, joined on the source type: a sign-in Source gets this one, a pasted-key Source the key field
      // (`reconnect-paste.test.tsx`).
      if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) return Promise.resolve(json({ sources: [aCatalogSource()] }));
      if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`)
        return Promise.resolve(json({ connection: oneConnection({ state: "needs_reconnect" }) }));
      if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/reauthorize` && init?.method === "POST")
        return Promise.resolve(json({ authorize_url: "https://accounts.google.com/again" }));
      return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    });

    renderApp(`/sources/${CONNECTION_ID}`);

    // The three things a person needs: what broke, what fixes it, and what does *not* happen.
    expect(await screen.findByText(copy.sourceDetail.reconnectExplainer)).toBeTruthy();
    screen.getByRole("button", { name: copy.sourceDetail.reconnect }).click();

    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://accounts.google.com/again"));
  });

  it("offers nothing on a working Source — each authorization spends one of a hundred [item 7.2]", async () => {
    serveOneSource("active");
    renderApp(`/sources/${CONNECTION_ID}`);

    await screen.findByText(copy.sourceDetail.removeTitle);
    expect(screen.queryByRole("button", { name: copy.sourceDetail.reconnect })).toBeNull();
  });
});

/* ── The Source's settings panel  ─────────────────────────────────────────────────── */

describe("the settings panel does not wait forever on a catalog that answers with no entry for it", () => {
  it("renders nothing, rather than a skeleton that never resolves, once the catalog has no matching source type", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json({ devices: [TURNED_OFF_DEVICE], setup_codes: [] }),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json({ ...noConnections(), connections: [oneConnection({ state: "active" })] }),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json({ connection: oneConnection({ state: "active" }) }),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/config`]: () => json({ ...CONFIG_VIEW, state: "active" }),
      // Answers, but never with `google_drive` — the case that used to leave `schema` (and so the
      // skeleton) undefined forever, since it is neither pending nor an error.
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [] }),
    });

    renderApp(`/sources/${CONNECTION_ID}`);

    // Something else on the page, so the assertion below is about settling rather than about a tree
    // that has not rendered yet.
    expect(await screen.findByText(copy.sourceDetail.whatItIs)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(copy.sourceDetail.settingsTitle)).toBeNull());
    expect(screen.queryByText(copy.loading)).toBeNull();
  });
});
