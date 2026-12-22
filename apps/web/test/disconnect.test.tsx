// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { AUTH_BASE_PATH, type CatalogSourceWire, DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";
import { STEP_UP_RESUME_KEY } from "../src/session/step-up-resume.js";

/**
 * **Disconnect: the only destructive write in this build**.
 *
 * Three claims need a DOM, and each of them is a rule rather than a behaviour worth pinning:
 *
 * - The dialog is a **confirmation, not a form**. the screen does not move until the server has agreed.
 */

const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000003";

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const DETAIL = {
  connection: {
    id: CONNECTION_ID,
    source_type: "fixture",
    source_name: "Ledger exports",
    account_label: "books@acme.test",
    via_bastion: false,
    tariff_paused: false,
    state: "active",
    last_read_at: new Date(Date.now() - 3_600_000).toISOString(),
    last_read_failed_at: null,
    file_count: 1834,
  },
};

/**
 * A catalog row for the Source under test. `disconnect_note` is the served fact the dialog's wording
 * turns on; every other field is the smallest valid value.
 */
function aCatalogSource(over: Partial<CatalogSourceWire> = {}): CatalogSourceWire {
  return {
    source_type: "fixture",
    display_name: "Ledger exports",
    blurb: "Your ledgers, as text files.",
    auth_kind: "a-kind-the-app-never-reads",
    connect_via: "pasted_token",
    install: null,
    disconnect_note: null,
    repair_note: null,
    connect_note: null,
    pairing: null,
    admissions: null,
    scopes: [],
    read_only: false,
    config_schema: { type: "object", properties: {} },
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

/** Words a server serves for a Source it cannot read again — synthetic, not any plugin's. */
const SERVED_NOTE =
  "Everything kept from this source is deleted too, and it cannot be fetched again. Copy the folder first.";

const catalogOf = (...sources: CatalogSourceWire[]) => () => json({ sources });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * **`devices` is answered by default and a case may override it**. `SetupNotice` mounts
 * on `/sources/:id` and reads it; an unstubbed read would 404, which the notice renders as nothing —
 * so a case would pass while exercising its failure path rather than the branch it is about.
 */
function serve(handlers: Record<string, () => Response>) {
  const withDefaults: Record<string, () => Response> = {
    [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json({ devices: [], setup_codes: [] }),
    [`${DASHBOARD_API_BASE_PATH}/catalog`]: catalogOf(aCatalogSource()),
    ...handlers,
  };

  vi.mocked(globalThis.fetch).mockImplementation((input) => {
    const handler = withDefaults[String(input)];
    if (!handler) return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    return Promise.resolve(handler());
  });
}

/**
 * Presses the dialog's confirm control, scoped **inside the dialog**.
 *
 * The scoping is not incidental. The trigger and the confirmation carry the same word — *Disconnect*
 * — which is correct on screen (the dialog restates the action rather than saying "OK") and means a
 * document-wide query would find the trigger sitting behind the scrim and press that instead.
 */
async function confirmDialog(label: string) {
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: label }));
}

/**
 * The *Disconnect* button once it is offered — it waits for the catalog, whose words the dialog says, so a click before then would press a disabled control.
 */
async function disconnectOnceOffered(): Promise<HTMLButtonElement> {
  const button = (await screen.findByRole("button", { name: copy.sourceDetail.disconnect })) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  return button;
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
  // `mutate()` reads the CSRF cookie and treats its absence as a dead session, so a write test needs
  // one.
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

describe("/sources/:id", () => {
  it("names what is deleted, where it goes and what does not change — and offers no choice", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json(DETAIL),
    });

    renderApp(`/sources/${CONNECTION_ID}`);

    const disconnect = await disconnectOnceOffered();
    disconnect.click();

    const dialog = await screen.findByRole("alertdialog");
    const description = within(dialog).getByText(new RegExp(copy.sourceDetail.confirm.files));
    expect(description.textContent).toMatch(/deleted/i);
    expect(description.textContent).toMatch(/next sync/i);
    expect(description.textContent).toMatch(/nothing changes inside the account/i);
    expect(dialog.textContent).toContain(copy.sourceDetail.confirm.readAgain);

    // A confirmation, not a form.
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("adds what stays on the customer's side for a database login, after the generic clauses [postgres-connector spec §8.7]", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json(DETAIL),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: catalogOf(aCatalogSource({ connect_via: "direct_connection" })),
    });

    renderApp(`/sources/${CONNECTION_ID}`);
    (await disconnectOnceOffered()).click();

    const dialog = await screen.findByRole("alertdialog");
    const description = within(dialog).getByText(new RegExp(copy.sourceDetail.confirm.files));
    // Keyed on the connect path, and naming our key's comment with this site's own host.
    expect(description.textContent).toBe(
      `${copy.sourceDetail.confirm.files} ${copy.sourceDetail.confirm.account} ${copy.sourceDetail.confirm.databaseLogin(globalThis.location.host)}`,
    );
    expect(description.textContent).toContain(`moat8-data-vault@${globalThis.location.host}`);
    expect(dialog.textContent).toContain(copy.sourceDetail.confirm.readAgain);
  });

  it("says the served disconnect note in place of the two clauses that are false for a Source that cannot be read again", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json(DETAIL),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: catalogOf(aCatalogSource({ disconnect_note: SERVED_NOTE })),
    });

    renderApp(`/sources/${CONNECTION_ID}`);

    // The Remove section says it before the button is pressed…
    const explainer = await screen.findByText(new RegExp(SERVED_NOTE));
    expect(explainer.textContent).toContain(copy.sourceDetail.removeFiles);
    expect(explainer.textContent).not.toContain(copy.sourceDetail.removeAccount);

    (await disconnectOnceOffered()).click();

    // …and the dialog keeps its generic first sentence, then the note, then what is always true.
    const dialog = await screen.findByRole("alertdialog");
    const description = within(dialog).getByText(new RegExp(copy.sourceDetail.confirm.files));
    expect(description.textContent).toBe(`${copy.sourceDetail.confirm.files} ${SERVED_NOTE}`);
    expect(dialog.textContent).toContain(copy.sourceDetail.confirm.final);
    // The two clauses the note replaces are nowhere in it: nothing can be downloaded again, and the
    // disconnect does change something at the provider.
    expect(dialog.textContent).not.toContain(copy.sourceDetail.confirm.account);
    expect(dialog.textContent).not.toContain(copy.sourceDetail.confirm.readAgain);
  });

  it("does not offer Disconnect until it knows what to warn about, and says why with a retry", async () => {
    // The catalog decides the dialog's words — for a Source that cannot
    // be read again, the only warning that its archive goes too. So a catalog that cannot be read is a
    // failure shown with a retry, as the repair panel shows it, and the button waits.
    let catalogUp = false;
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json(DETAIL),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: () =>
        catalogUp
          ? json({ sources: [aCatalogSource({ disconnect_note: SERVED_NOTE })] })
          : json({ error: "request_failed", message: "down" }, 503),
    });

    renderApp(`/sources/${CONNECTION_ID}`);

    // A `5xx` is retried on the person's behalf first (`query-client.ts`), so the failure takes a moment.
    const retry = await screen.findByRole("button", { name: copy.failure.retry }, { timeout: 10_000 });
    const disconnect = screen.getByRole("button", { name: copy.sourceDetail.disconnect }) as HTMLButtonElement;
    expect(disconnect.disabled).toBe(true);
    // What is true of every Source is still said; nothing that depends on the catalog is.
    expect(screen.getByText(copy.sourceDetail.removeFiles)).toBeTruthy();
    expect(screen.queryByText(new RegExp(copy.sourceDetail.removeAccount))).toBeNull();

    catalogUp = true;
    fireEvent.click(retry);

    expect(await screen.findByText(new RegExp(SERVED_NOTE))).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByRole("button", { name: copy.sourceDetail.disconnect }) as HTMLButtonElement).disabled).toBe(false),
    );
  }, 20_000);

  it("says only what is true of every Source for one the catalog no longer lists, and still lets it go", async () => {
    // A Connection of a Source this build does not have: neither wording can be backed, and the row
    // must still be removable.
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json(DETAIL),
      [`${DASHBOARD_API_BASE_PATH}/catalog`]: catalogOf(aCatalogSource({ source_type: "another-source" })),
    });

    renderApp(`/sources/${CONNECTION_ID}`);

    await waitFor(() =>
      expect((screen.getByRole("button", { name: copy.sourceDetail.disconnect }) as HTMLButtonElement).disabled).toBe(false),
    );
    screen.getByRole("button", { name: copy.sourceDetail.disconnect }).click();

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(copy.sourceDetail.confirm.files)).toBeTruthy();
    expect(dialog.textContent).toContain(copy.sourceDetail.confirm.final);
    expect(dialog.textContent).not.toContain(copy.sourceDetail.confirm.account);
    expect(dialog.textContent).not.toContain(copy.sourceDetail.confirm.readAgain);
  });

  it("turns a step-up refusal into an authentication warning, not into an error", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json(DETAIL),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/disconnect`]: () =>
        json(
          {
            error: "step_up_required",
            message: "Recent authentication is required for this operation",
            details: { step_up_path: `${AUTH_BASE_PATH}/google/step-up` },
          },
          403,
        ),
    });

    renderApp(`/sources/${CONNECTION_ID}`);

    (await disconnectOnceOffered()).click();
    await confirmDialog(copy.sourceDetail.confirm.confirm);

    // The warning, and it says what is about to happen before the browser leaves.
    expect(await screen.findByText(copy.stepUp.description)).toBeTruthy();
    // Nothing failed, so nothing is presented as a failure.
    expect(screen.queryByText(copy.failure.sentence("step_up_required"))).toBeNull();
    expect(screen.queryByText(copy.failure.sentence("forbidden"))).toBeNull();
    // And nothing was written to storage yet — the one-shot key is written at the moment of leaving.
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).toBeNull();
  });

  it("stays on the screen and says one sentence when the write genuinely fails [spec §11.1]", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json(DETAIL),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/disconnect`]: () =>
        json({ error: "not_found", message: "gone" }, 404),
    });

    const router = renderApp(`/sources/${CONNECTION_ID}`);

    (await disconnectOnceOffered()).click();
    await confirmDialog(copy.sourceDetail.confirm.confirm);

    // Inline, at the control, which is back at rest and pressable again.
    expect(await screen.findByText(copy.failure.sentence("not_found"))).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.sourceDetail.disconnect })).toBeTruthy();
    // No retry beside it: a `4xx` repeated is a `4xx`.
    expect(screen.queryByRole("button", { name: copy.failure.retry })).toBeNull();
    // **Nothing optimistic**: the screen did not move, because the server never agreed.
    expect(router.state.location.pathname).toBe(`/sources/${CONNECTION_ID}`);
  });
});
