// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type CatalogSourceWire,
  type ConnectionWire,
  type DashboardConnectionWire,
  type SourceInstallGuideWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **A database login is edited and repaired on the Source's own page**  — `RepairPanel`'s third branch, keyed on `connect_via: "direct_connection"`.
 *
 * 1. **On *reconnect needed* the edit form is the main panel**, with the Source's served repair note;
 *    on a working Source it is the same form, quiet and low on the page.
 * 2. **The route is shown read-only, through the name**, with the line that another host, database,
 *    user or bastion is a new source.
 * 3. **Absent means keep**: an empty password field sends no password, and Save with nothing typed
 *    sends an empty body — the re-check that is the diagnosis. The password is sent untrimmed.
 * 4. **TLS is folded**: sent only once *Change TLS* is open, and then as a whole block.
 * 5. **A refusal is the probe's sentence**, host-free: the form holds no host or port.
 *
 * The Source is made up, so a passing test proves the page is keyed on the connect path.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const SOURCE_TYPE = "a-database-you-log-into";
const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000005";
const EDIT_PATH = `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/database`;

const INSTALL: SourceInstallGuideWire = {
  heading: "Make a role that only reads",
  lede: "A login, and a way in.",
  app_url: null,
  steps: [{ text: "Run this as the owner.", link: null, warning: null, note: null, copyable: "CREATE ROLE reader;" }],
  missing_grants_repair: "Grant it more.",
  credential_label: "Role password",
  credential_hint: "The password of the role above.",
  read_only_note: "This one only reads.",
};

/** A made-up Source's served repair note — the page renders what it is served. */
const REPAIR_NOTE = "The shelf can no longer be opened. Save to see why, or type a new password.";

function aDatabaseSource(over: Partial<CatalogSourceWire> = {}): CatalogSourceWire {
  return {
    source_type: SOURCE_TYPE,
    display_name: "Datastore",
    blurb: "The first rows of what you pick.",
    auth_kind: "a-kind-the-app-never-reads",
    connect_via: "direct_connection",
    install: INSTALL,
    disconnect_note: null,
    repair_note: REPAIR_NOTE,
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

function aConnection(over: Partial<DashboardConnectionWire> = {}): DashboardConnectionWire {
  return {
    id: CONNECTION_ID,
    source_type: SOURCE_TYPE,
    source_name: "PostgreSQL",
    account_label: "shop @ db.example.test",
    via_bastion: false,
    tariff_paused: false,
    state: "needs_reconnect",
    last_read_at: new Date(Date.now() - 3_600_000).toISOString(),
    last_read_failed_at: null,
    file_count: 4,
    reading: false,
    read_progress: null,
    coverage: null,
    ...over,
  };
}

/** A synthetic key: its body is not a real key, and nothing here parses it. */
const VAULT_KEYS = {
  current: {
    public_key: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAACAQCsynthetic moat8-data-vault@moat8.example",
    fingerprint: `SHA256:${"k".repeat(43)}`,
    created_at: "2026-09-15T00:00:00.000Z",
  },
  previous: null,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface Served {
  readonly posted: { path: string; body: unknown }[];
  setState(state: DashboardConnectionWire["state"]): void;
}

function serve(
  options: {
    connection?: DashboardConnectionWire;
    edit?: () => Response | Promise<Response>;
    disconnect?: () => Response | Promise<Response>;
  } = {},
): Served {
  const posted: { path: string; body: unknown }[] = [];
  let connection = options.connection ?? aConnection();

  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    if (path === `${DASHBOARD_API_BASE_PATH}/account`) return Promise.resolve(json({email:"owner@example.com",connected_since:"2026-08-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:"2026-08-01T00:00:00.000Z"}));
    if (init?.method === "POST") {
      posted.push({ path, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
    }
    if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
    if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) return Promise.resolve(json({ sources: [aDatabaseSource()] }));
    if (path === `${DASHBOARD_API_BASE_PATH}/devices`) return Promise.resolve(json({ devices: [], setup_codes: [] }));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections`) {
      return Promise.resolve(json({ plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [connection] }));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`) return Promise.resolve(json({ connection }));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/config`) {
      const view: ConnectionWire = {
        id: CONNECTION_ID,
        source_type: connection.source_type,
        state: connection.state,
        provider_account_id: null,
        tariff_paused: false,
        connected_at: null,
        config: {},
        granted_scopes: null,
        sync_mode: "full",
        sync_mode_reason: "never_read",
        last_full_read_at: null,
        cursor_reset: null,
        supports_browse: false,
        notices: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      return Promise.resolve(json(view));
    }
    if (path === EDIT_PATH && init?.method === "POST") {
      return Promise.resolve(options.edit?.() ?? json({ connection_id: CONNECTION_ID }));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/vault/ssh-key` && init?.method !== "POST") return Promise.resolve(json(VAULT_KEYS));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/disconnect` && options.disconnect) {
      return Promise.resolve(options.disconnect());
    }
    return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
  });

  return {
    posted,
    setState: (state) => {
      connection = { ...connection, state };
    },
  };
}

function renderApp(at = `/sources/${CONNECTION_ID}`) {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [at] }) });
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
  document.cookie = "session_csrf=a-token-for-the-double-submit";
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const password = () => screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement;
const save = () => screen.getByRole("button", { name: copy.databaseEdit.save });
const edits = (served: Served) => served.posted.filter((call) => call.path === EDIT_PATH);

describe("a database Source on reconnect needed gets the edit form as its main panel", () => {
  it("⚠ draws it on arrival: the served repair note, the route read-only by its name, and an empty password", async () => {
    const served = serve();
    renderApp();

    const heading = await screen.findByRole("heading", { name: copy.databaseEdit.title });
    const panel = heading.parentElement!;
    expect(within(panel).getByText(REPAIR_NOTE)).toBeTruthy();
    // The route, read-only, through the Connection's name — and why it cannot change here.
    const route = within(panel).getByLabelText(copy.databaseConnect.databaseLabel) as HTMLInputElement;
    expect(route.value).toBe("shop @ db.example.test");
    expect(route.readOnly).toBe(true);
    expect(within(panel).getByText(copy.databaseEdit.newSource)).toBeTruthy();
    // The password is empty, a password field, and says an empty one keeps what is stored.
    expect(password().type).toBe("password");
    expect(password().value).toBe("");
    expect(within(panel).getByText(copy.databaseEdit.keep)).toBeTruthy();
    // TLS is folded: no mode until it is asked for.
    expect(screen.queryByLabelText(copy.databaseConnect.tlsLabel)).toBeNull();
    expect(screen.getByRole("button", { name: copy.databaseEdit.changeTls }).getAttribute("aria-expanded")).toBe("false");
    // The main panel's action is the primary one.
    expect(save().className).toMatch(/primary/);
    // No step-up, no sign-in, no key field: this is the database's repair.
    expect(screen.queryByRole("button", { name: copy.stepUp.confirm })).toBeNull();
    expect(screen.queryByText(copy.sourceDetail.reconnectTitle)).toBeNull();
    expect(screen.queryByRole("heading", { name: copy.sourceDetail.replaceKeyTitle })).toBeNull();
    expect(served.posted).toEqual([]);
  });

  it("sends an empty body on Save with nothing typed — the re-check — and the page reads the Connection again", async () => {
    const served = serve({
      edit: () => {
        served.setState("active");
        return json({ connection_id: CONNECTION_ID });
      },
    });
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.click(save());

    await waitFor(() => expect(edits(served)).toHaveLength(1));
    expect(edits(served)[0]?.body).toEqual({});
    expect(await screen.findByText(copy.sources.stateWord("active"))).toBeTruthy();
    // Back to working: the repair note goes with the state that called for it; the quiet form stays.
    await waitFor(() => expect(screen.queryByText(REPAIR_NOTE)).toBeNull());
    expect(screen.getAllByRole("heading", { name: copy.databaseEdit.title })).toHaveLength(1);
  });

  it("sends a new password as typed, untrimmed, and clears it once it is accepted", async () => {
    const served = serve();
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.change(password(), { target: { value: " a 'new' \\ one " } });
    fireEvent.click(save());

    await waitFor(() => expect(edits(served)).toHaveLength(1));
    expect(edits(served)[0]?.body).toEqual({ password: " a 'new' \\ one " });
    await waitFor(() => expect(password().value).toBe(""));
  });

  it.each(["verify-ca", "verify-full"])("saves %s with standard trust when changing TLS", async (tlsMode) => {
    const served = serve();
    renderApp();
    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.click(screen.getByRole("button", { name: copy.databaseEdit.changeTls }));
    fireEvent.change(screen.getByLabelText(copy.databaseConnect.tlsLabel), { target: { value: tlsMode } });
    expect(screen.queryByLabelText(copy.databaseConnect.caLabel)).toBeNull();
    fireEvent.click(save());
    await waitFor(() => expect(edits(served)).toHaveLength(1));
    expect(edits(served)[0]?.body).toEqual({ tls: { mode: tlsMode } });
  });

  it("sends TLS only once Change TLS is open, as a whole block, and checks its CA at the field", async () => {
    const served = serve();
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    const change = screen.getByRole("button", { name: copy.databaseEdit.changeTls });
    fireEvent.click(change);
    expect(change.getAttribute("aria-expanded")).toBe("true");

    // An explicitly enabled custom CA needs a certificate; standard trust does not.
    fireEvent.change(screen.getByLabelText(copy.databaseConnect.tlsLabel), { target: { value: "verify-ca" } });
    expect(screen.queryByLabelText(copy.databaseConnect.caLabel)).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: copy.databaseConnect.caSwitch }));
    fireEvent.click(save());
    expect(await screen.findByText(copy.databaseConnect.caMissing)).toBeTruthy();
    expect(edits(served)).toEqual([]);

    // *No TLS* is not offered off a bastion.
    const modes = within(screen.getByLabelText(copy.databaseConnect.tlsLabel)).getAllByRole("option");
    expect(modes.map((option) => (option as HTMLOptionElement).value)).not.toContain("off");

    fireEvent.change(screen.getByLabelText(copy.databaseConnect.tlsLabel), { target: { value: "encrypt" } });
    fireEvent.click(save());
    await waitFor(() => expect(edits(served)).toHaveLength(1));
    expect(edits(served)[0]?.body).toEqual({ tls: { mode: "encrypt" } });

    // Folded again, TLS is kept as stored: nothing about it is sent.
    await waitFor(() => expect(screen.getByRole("button", { name: copy.databaseEdit.changeTls }).getAttribute("aria-expanded")).toBe("false"));
    fireEvent.click(screen.getByRole("button", { name: copy.databaseEdit.changeTls }));
    fireEvent.click(screen.getByRole("button", { name: copy.databaseEdit.changeTls }));
    fireEvent.click(save());
    await waitFor(() => expect(edits(served)).toHaveLength(2));
    expect(edits(served)[1]?.body).toEqual({});
  });

  it("says what the re-check found in the probe's host-free sentence, and keeps what was typed", async () => {
    serve({ edit: () => json({ error: "request_failed", message: "no", details: { reason: "login_rejected" } }, 409) });
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.change(password(), { target: { value: "still wrong" } });
    fireEvent.click(save());

    expect(await screen.findByText(copy.sourceConnect.refused("login_rejected"))).toBeTruthy();
    expect(password().value).toBe("still wrong");
  });

  it("names no port it does not hold when the host cannot be reached", async () => {
    serve({ edit: () => json({ error: "request_failed", message: "no", details: { reason: "host_unreachable" } }, 409) });
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.click(save());

    expect(await screen.findByText(copy.sourceConnect.refused("host_unreachable"))).toBeTruthy();
  });

  it("does not read like a refusal when the database could not be checked", async () => {
    serve({ edit: () => json({ error: "request_failed", message: "down" }, 503) });
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.click(save());

    expect(await screen.findByText(copy.failure.sentence("request_failed"))).toBeTruthy();
  });
});

describe("a working database Source offers the same form, quietly", () => {
  it("draws the one section with a secondary Save and none of reconnect needed's words", async () => {
    serve({ connection: aConnection({ state: "active" }) });
    renderApp();

    expect(await screen.findByRole("heading", { name: copy.databaseEdit.title })).toBeTruthy();
    expect(screen.getAllByRole("heading", { name: copy.databaseEdit.title })).toHaveLength(1);
    expect(screen.queryByText(REPAIR_NOTE)).toBeNull();
    expect(save().className).not.toMatch(/primary/);
  });
});

describe("the edit and the disconnect are never both in flight", () => {
  const unanswered = (): Promise<Response> => new Promise<Response>(() => undefined);

  it("does not offer Disconnect while the login is being checked", async () => {
    serve({ edit: unanswered });
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    const disconnect = await screen.findByRole("button", { name: copy.sourceDetail.disconnect });
    expect((disconnect as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(save());

    await waitFor(() =>
      expect((screen.getByRole("button", { name: copy.sourceDetail.disconnect }) as HTMLButtonElement).disabled).toBe(true),
    );
  });

  it("does not save while a disconnect is in flight", async () => {
    const served = serve({ disconnect: unanswered });
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.disconnect }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: copy.sourceDetail.confirm.confirm }));

    await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(true));
    expect(edits(served)).toEqual([]);
  });
});

describe("the card's Reconnect needed leads to the form", () => {
  it("goes to the Source's page, where the edit form is", async () => {
    serve();
    const router = renderApp("/");

    fireEvent.click(await screen.findByRole("link", { name: copy.sourceDetail.reconnect }));

    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${CONNECTION_ID}`));
    expect(await screen.findByRole("heading", { name: copy.databaseEdit.title })).toBeTruthy();
  });
});

/**
 * **A database reached through a bastion, on its own page**. The page tells it by the served `via_bastion`: the edit form
 * gains the SSH user (empty keeps it) and *No TLS*; a bastion whose key changed answers with the
 * host-key box, whose *Trust and connect* saves with that fingerprint; and Moat8's key for the Vault is
 * on the page. A direct database gets none of it.
 */
describe("a database reached through a bastion", () => {
  // The server's boolean, and no route anywhere in the fixture: nothing on the page parses one.
  const TUNNELLED = aConnection({ account_label: "shop @ localhost", via_bastion: true });
  const CHANGED = { fingerprint: `SHA256:${"n".repeat(43)}`, key_type: "ecdsa-sha2-nistp256", changed: true };
  const sshUser = () => screen.queryByLabelText(copy.databaseConnect.sshUserLabel) as HTMLInputElement | null;

  it("sends the SSH user only when one is typed, and keeps it when the field is empty", async () => {
    const served = serve({ connection: TUNNELLED });
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.click(save());
    await waitFor(() => expect(edits(served)).toHaveLength(1));
    expect(edits(served)[0]?.body).toEqual({});

    fireEvent.change(sshUser()!, { target: { value: " reader-two " } });
    fireEvent.click(save());
    await waitFor(() => expect(edits(served)).toHaveLength(2));
    expect(edits(served)[1]?.body).toEqual({ ssh_user: "reader-two" });
  });

  it("offers No TLS under Change TLS", async () => {
    serve({ connection: TUNNELLED });
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.click(screen.getByRole("button", { name: copy.databaseEdit.changeTls }));

    const modes = [...(screen.getByLabelText(copy.databaseConnect.tlsLabel) as HTMLSelectElement).options].map((option) => option.value);
    expect(modes).toContain("off");
  });

  it("shows the changed key with the warning, and Trust and connect saves with its fingerprint", async () => {
    let calls = 0;
    const served = serve({
      connection: TUNNELLED,
      edit: () => (++calls === 1 ? json({ error: "request_failed", message: "x", details: { reason: "ssh_host_key_unconfirmed", ...CHANGED } }, 409) : json({ connection_id: CONNECTION_ID })),
    });
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    fireEvent.click(save());

    expect(await screen.findByText(copy.databaseConnect.hostKeyChanged)).toBeTruthy();
    expect(screen.getByText(copy.databaseConnect.hostKey(CHANGED.fingerprint, "ECDSA", "/etc/ssh/ssh_host_ecdsa_key.pub"))).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: copy.databaseConnect.trust }));

    await waitFor(() => expect(edits(served)).toHaveLength(2));
    expect(edits(served)[1]?.body).toEqual({ ssh_host_key: CHANGED.fingerprint });
  });

  it("puts Moat8's key for the Vault on the page", async () => {
    serve({ connection: TUNNELLED });
    renderApp();

    expect(await screen.findByRole("heading", { name: copy.vaultKey.title })).toBeTruthy();
    expect(screen.getByText(VAULT_KEYS.current.public_key)).toBeTruthy();
  });

  it("gives a direct database no SSH user and no key panel", async () => {
    serve();
    renderApp();

    await screen.findByRole("heading", { name: copy.databaseEdit.title });
    expect(sshUser()).toBeNull();
    expect(screen.queryByRole("heading", { name: copy.vaultKey.title })).toBeNull();
  });
});
