// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { AUTH_BASE_PATH, DASHBOARD_API_BASE_PATH, type ConnectionWire } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **The Source's own settings, and the one write this app is refused until a person confirms it**.
 *
 * Four properties live here and none of them is visible by reading one component:
 *
 * 1. **The form is generated.** Its fields, labels and hints come from the Source's own
 *    `config_schema`; this app knows no Source's vocabulary and this file asserts it by putting a
 *    plugin's own sentence on the screen without ever naming it in `copy.ts`.
 * 2. ⚠⚠ **The warning is the server's, word for word.** The client never authors it — one author,
 *    and it is the route, because the route is what enforces the deletion.
 * 3. **Two buttons and no third, and the destructive one is not the default.** The dialog's initial
 *    focus is the cancelling action.
 * 4. **Confirming re-sends the same document with the flag**, and the whole document goes — a key
 *    this screen has never heard of survives.
 */

const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000003";
const SOURCE_TYPE = "a-source-with-a-horizon";

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

/** The plugin's own words, which this app must render and must not know. */
const HORIZON_HINT = "How many days of history to keep. Older messages are not copied.";

const CATALOG = {
  sources: [
    {
      source_type: SOURCE_TYPE,
      display_name: "A source with a horizon",
      blurb: "Stands in for a Source whose config carries a cost lever.",
      auth_kind: "apiKey",
      connect_via: "pasted_token",
      install: null,
      disconnect_note: null,
      repair_note: null,
      connect_note: null,
      pairing: null,
      admissions: null,
      scopes: [],
      read_only: true,
      config_schema: {
        type: "object",
        properties: {
          // ⚠ Not in the form: it carries a `default`, so omitting it still produces a config the
          // server accepts, and it is picked from a tree rather than typed [`config-form.ts`].
          selection: { type: "array", items: { type: "string" }, default: [] },
          horizonDays: {
            type: "integer",
            minimum: 1,
            maximum: 30,
            default: 30,
            title: "How far back",
            description: HORIZON_HINT,
          },
        },
      },
      available: true,
      unavailable_reason: null,
      account_nameless: false,
      repairable: true,
      experimental: false,
      needs_own_oauth_client: false,
      needs_instance_address: false,
      needs_client_id: false,
      oauth_redirect_uri: null,
    },
  ],
};

function aCard() {
  return {
    id: CONNECTION_ID,
    source_type: SOURCE_TYPE,
    source_name: "A source with a horizon",
    account_label: "T024BE7LD",
    via_bastion: false,
    tariff_paused: false,
    state: "active" as const,
    last_read_at: null,
    last_read_failed_at: null,
    file_count: 0,
  };
}

/**
 * ⚠ **`horizon_days`, snake-cased, and `shelf` nobody has heard of.**
 *
 * The Dashboard API's response edge snake-cases every key it walks and it walks into the plugin's
 * own `config`, so the served bag does **not** spell its keys the way the `config_schema` served
 * beside it does. This fixture reproduces that rather than tidying it away: a form that read
 * `config.horizonDays` would silently show the schema's default instead of what is stored, which
 * is a person's setting quietly resetting itself every time they open the screen.
 */
function aConfigView(over: Partial<ConnectionWire> = {}): ConnectionWire {
  return {
    id: CONNECTION_ID,
    source_type: SOURCE_TYPE,
    state: "active",
    provider_account_id: "T024BE7LD",
    tariff_paused: false,
    connected_at: new Date().toISOString(),
    config: { selection: [], horizon_days: 14, shelf: "left" },
    granted_scopes: [],
    sync_mode: "full",
    sync_mode_reason: null,
    last_full_read_at: null,
    cursor_reset: null,
    supports_browse: false,
    notices: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...over,
  };
}

/** The server's own sentence. Nothing in `copy.ts` says it, which is the property under test. */
const NARROWING_WARNING =
  "Narrowing the horizon removes everything older than it from your Vault, and that cannot be undone.";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const CONFIG = `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/config`;

/** Every write this screen makes, so the body can be read off — including the confirmation flag. */
function serve() {
  const view = aConfigView();
  const written: { config: Record<string, unknown>; confirm_narrowing?: boolean }[] = [];

  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
    if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) return Promise.resolve(json(CATALOG));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`)
      return Promise.resolve(json({ connection: aCard() }));
    if (path === CONFIG && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { config: Record<string, unknown>; confirm_narrowing?: boolean };
      written.push(body);
      // The gate, as the route works it: only a narrowing, only without the flag, and **before the
      // write** — so a refusal leaves the served document exactly as it was.
      const narrowed = Number(body.config["horizonDays"]) < 14;
      if (narrowed && body.confirm_narrowing !== true) {
        return Promise.resolve(
          json(
            {
              error: "request_failed",
              message: NARROWING_WARNING,
              details: { reason: "horizon_narrowing_requires_confirmation", narrowing_warning: NARROWING_WARNING },
            },
            409,
          ),
        );
      }
      return Promise.resolve(json({ connection: { ...view, config: { ...view.config, ...body.config } } }));
    }
    if (path === CONFIG) return Promise.resolve(json(view));
    return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
  });

  return written;
}

function renderApp() {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, {
    history: createMemoryHistory({ initialEntries: [`/sources/${CONNECTION_ID}`] }),
  });

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function narrowTo(days: string) {
  const field = (await screen.findByLabelText("How far back")) as HTMLInputElement;
  fireEvent.change(field, { target: { value: days } });
  fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.settingsSave }));
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  document.cookie = "session_csrf=a-token-for-the-double-submit";
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the settings a Source declares for itself", () => {
  it("draws the field from the schema, with the plugin's own label and hint", async () => {
    serve();
    renderApp();

    expect(await screen.findByLabelText("How far back")).toBeTruthy();
    // ⚠ The sentence is the plugin's `.describe()`, carried through the generated document
    // untouched. Nothing in `copy.ts` writes it.
    expect(screen.getByText(HORIZON_HINT)).toBeTruthy();
  });

  it("⚠ shows what is stored rather than the schema's default, whichever way the wire spelled it", async () => {
    serve();
    renderApp();

    expect(((await screen.findByLabelText("How far back")) as HTMLInputElement).value).toBe("14");
  });
});

describe("narrowing the horizon", () => {
  it("⚠⚠ renders the server's own sentence, under our heading, with two buttons and no third", async () => {
    serve();
    renderApp();
    await narrowTo("7");

    expect(await screen.findByText(copy.sourceDetail.narrowing.title)).toBeTruthy();
    // The body is the server's, word for word. The client never authors this sentence.
    expect(screen.getByText(NARROWING_WARNING)).toBeTruthy();

    // The sheet's close button (a phone's) closes, as Cancel does; it is not a third choice.
    const inDialog = screen.getAllByRole("button").filter((button) => button.closest("[role='alertdialog']") !== null);
    expect(inDialog.filter((button) => button.getAttribute("aria-label") === copy.shell.closeDialog)).toHaveLength(1);
    expect(inDialog.filter((button) => button.getAttribute("aria-label") !== copy.shell.closeDialog).map((button) => button.textContent)).toEqual([
      copy.sourceDetail.narrowing.cancel,
      copy.sourceDetail.narrowing.confirm,
    ]);
    // ⚠ **The destructive one is not the default**: focus is on the cancelling action.
    expect(document.activeElement?.textContent).toBe(copy.sourceDetail.narrowing.cancel);
  });

  it("changes nothing when the person keeps it as it is", async () => {
    const written = serve();
    renderApp();
    await narrowTo("7");

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.narrowing.cancel }));

    // One request, and it was refused before the write — so the Connection is untouched and the
    // person is exactly where they started.
    expect(written).toHaveLength(1);
    expect(written[0]?.confirm_narrowing).toBeUndefined();
    expect(screen.queryByText(copy.sourceDetail.settingsSaved)).toBeNull();
  });

  it("re-sends the same document with the confirmation, and the whole document goes", async () => {
    const written = serve();
    renderApp();
    await narrowTo("7");

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.narrowing.confirm }));

    expect(await screen.findByText(copy.sourceDetail.settingsSaved)).toBeTruthy();
    expect(written).toHaveLength(2);
    expect(written[1]?.confirm_narrowing).toBe(true);
    // The whole document: the value that was changed, in the schema's own spelling and **once**, and
    // a key this screen has never heard of carried through untouched.
    expect(written[1]?.config).toEqual({ selection: [], horizonDays: 7, shelf: "left" });
  });

  it("does not ask about a widening, which fills in on its own and deletes nothing", async () => {
    const written = serve();
    renderApp();
    await narrowTo("30");

    expect(await screen.findByText(copy.sourceDetail.settingsSaved)).toBeTruthy();
    expect(written).toHaveLength(1);
    expect(screen.queryByText(copy.sourceDetail.narrowing.title)).toBeNull();
  });
});
