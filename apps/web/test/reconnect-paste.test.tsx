// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type CatalogSourceWire,
  type ConnectionNoticeWire,
  type ConnectionWire,
  type DashboardConnectionWire,
  type SourceInstallGuideWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **A stale pasted key is repaired on the Source's own page**.
 *
 * A pasted key cannot be renewed, so the first time the provider refuses it the Source lands on
 * *Reconnect needed* — the most ordinary thing that happens to one. Before this, the page offered
 * the sign-in reconnect, the server refused it for this kind of Source, and the sentence that came
 * back said *start again*, which means disconnect, which deletes the files. So what is pinned here:
 *
 * 1. **The panel is chosen by the catalog's `connect_via`**, joined on the source type — never by an
 *    AuthKind name, which `catalog-connect-via.test.ts` scans for separately.
 * 2. **The key field is drawn on arrival**, with no step-up in front of it, and the sign-in reconnect is never called.
 * 3. **The paste goes to the Connection's own route** and the page reads the Connection again.
 * 4. **Every refusal shows the sentence the connect screen already shows**, `different_account` among
 *    them, and none of them is *start again*.
 * 5. **The card's *Reconnect needed* has a way to this page.**
 *
 * The Source here is made up, with a made-up guide, so a passing test proves the page learned
 * nothing about Slack or Telegram.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const PASTED = "a-source-you-bring-a-key-to";
const SIGNED_IN = "a-source-you-sign-in-to";
const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000003";

const INSTALL: SourceInstallGuideWire = {
  heading: "Make the app yourself",
  lede: "Six steps, about three minutes.",
  app_url: "https://example.test/apps?new_app=1",
  steps: [{ text: "Copy the Wossname Key.", link: null, warning: null, note: null, copyable: null }],
  missing_grants_repair: "Paste the settings again and reinstall.",
  credential_label: "Wossname Key",
  credential_hint: "From the app's settings page.",
  read_only_note: "This one only reads.",
};

/** A made-up Source's served repair note — the page renders what it is served and types none of its own. */
const REPAIR_NOTE = "Deliveries to your rooms are being dropped until you paste the new key.";

function aCatalogSource(over: Partial<CatalogSourceWire> = {}): CatalogSourceWire {
  return {
    source_type: PASTED,
    display_name: "Wossname",
    blurb: "Your rooms, as text files.",
    auth_kind: "a-kind-the-app-never-reads",
    connect_via: "pasted_token",
    install: INSTALL,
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

function aConnection(over: Partial<DashboardConnectionWire> = {}): DashboardConnectionWire {
  return {
    id: CONNECTION_ID,
    source_type: PASTED,
    source_name: "Northwind Labs",
    account_label: "T024BE7LD",
    via_bastion: false,
    tariff_paused: false,
    state: "needs_reconnect",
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

interface Served {
  /** Every `POST`, with its path and parsed body. */
  readonly posted: { path: string; body: unknown }[];
  /** What the detail route answers from now on. */
  setState(state: DashboardConnectionWire["state"]): void;
}

/**
 * Routes by path. The Connection's state is mutable so a successful paste can be followed by the
 * `active` the server would then answer.
 */
function serve(
  options: {
    source?: CatalogSourceWire;
    catalog?: () => Response;
    connection?: DashboardConnectionWire;
    repaste?: () => Response | Promise<Response>;
    disconnect?: () => Response | Promise<Response>;
    /** What the Connection's configuration view carries as notices. */
    notices?: readonly ConnectionNoticeWire[];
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
    if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) {
      return Promise.resolve(options.catalog?.() ?? json({ sources: [options.source ?? aCatalogSource()] }));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/devices`) return Promise.resolve(json({ devices: [], setup_codes: [] }));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections`) {
      return Promise.resolve(
        json({ plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [connection] }),
      );
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`) {
      return Promise.resolve(json({ connection }));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/config`) {
      const view: ConnectionWire = {
        id: CONNECTION_ID,
        source_type: connection.source_type,
        state: connection.state,
        provider_account_id: "T024BE7LD",
        tariff_paused: false,
        connected_at: null,
        config: {},
        granted_scopes: null,
        sync_mode: "full",
        sync_mode_reason: "never_read",
        last_full_read_at: null,
        cursor_reset: null,
        supports_browse: false,
        notices: [...(options.notices ?? [])],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      return Promise.resolve(json(view));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/token` && init?.method === "POST") {
      return Promise.resolve(options.repaste?.() ?? json({ connection_id: CONNECTION_ID }));
    }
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
  // `mutate()` reads the CSRF cookie and treats its absence as a dead session.
  document.cookie = "session_csrf=a-token-for-the-double-submit";
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* ── The panel ──────────────────────────────────────────────────────────────────────────────── */

describe("a pasted-key Source on Reconnect needed gets a key field, not a sign-in", () => {
  it("⚠ draws the field on arrival, under the Source's own label, with no step-up in front of it", async () => {
    const served = serve();
    renderApp();

    const key = await screen.findByLabelText(INSTALL.credential_label);
    expect((key as HTMLInputElement).type).toBe("password");
    expect(screen.getByText(INSTALL.credential_hint)).toBeTruthy();
    expect(screen.getByRole("heading", { name: copy.sourceDetail.replaceKeyTitle })).toBeTruthy();
    // The gate is out on both token routes and on both screens.
    expect(screen.queryByRole("button", { name: copy.stepUp.confirm })).toBeNull();
    // ⚠ And the sign-in reconnect is not what this page offers: the server refuses it for this kind
    // of Source, and its refusal sentence sends a person towards a disconnect.
    expect(screen.queryByText(copy.sourceDetail.reconnectTitle)).toBeNull();
    expect(served.posted.filter((call) => call.path.endsWith("/reauthorize"))).toEqual([]);
  });

  it("sends the key to the Connection's own route, and the page reads the Connection again", async () => {
    const served = serve({
      repaste: () => {
        served.setState("active");
        return json({ connection_id: CONNECTION_ID });
      },
    });
    renderApp();

    fireEvent.change(await screen.findByLabelText(INSTALL.credential_label), { target: { value: "a-new-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.reconnect }));

    await waitFor(() => expect(served.posted).toHaveLength(1));
    // The key and nothing else: the Connection already exists, with its config, which a repair keeps.
    expect(served.posted[0]).toEqual({
      path: `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/token`,
      body: { token: "a-new-key" },
    });
    // Back to working: the *reconnect needed* words go with the state that called for them, and the
    // key leaves the field — what stays is the quiet section a working pasted-key Source always has.
    expect(await screen.findByText(copy.sources.stateWord("active"))).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(copy.sourceDetail.replaceKeyExplainer)).toBeNull());
    expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe("");
    expect(screen.getAllByRole("heading", { name: copy.sourceDetail.replaceKeyTitle })).toHaveLength(1);
  });

  it("asks for the key before sending anything", async () => {
    const served = serve();
    renderApp();

    await screen.findByLabelText(INSTALL.credential_label);
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.reconnect }));

    expect(await screen.findByText(copy.sourceConnect.fieldRequired)).toBeTruthy();
    expect(served.posted).toEqual([]);
  });

  it("falls back to the app's own label for a Source that declares no install guide", async () => {
    serve({ source: aCatalogSource({ install: null }) });
    renderApp();

    expect(await screen.findByLabelText(copy.sourceConnect.keyLabel)).toBeTruthy();
  });
});

/* ── Replace the key on a working Source  ─────────────────────── */

/**
 * **A pasted key can be replaced while the Source still works**. A key revoked because it leaked dies at once, and waiting for the next read to notice
 * leaves whatever is posted meanwhile at stake — so the same section is offered, quietly, on `active`.
 */
describe("a working pasted-key Source offers Replace the key, quietly", () => {
  it("draws the one section on arrival, with no step-up and none of reconnect needed's words", async () => {
    serve({ connection: aConnection({ state: "active" }), source: aCatalogSource({ repair_note: REPAIR_NOTE }) });
    renderApp();

    expect(await screen.findByLabelText(INSTALL.credential_label)).toBeTruthy();
    expect(screen.getAllByRole("heading", { name: copy.sourceDetail.replaceKeyTitle })).toHaveLength(1);
    expect(screen.getByText(copy.sourceDetail.replaceKeyQuiet)).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.stepUp.confirm })).toBeNull();
    // Nothing is broken, so neither the explainer of a broken key nor the repair note is said.
    expect(screen.queryByText(copy.sourceDetail.replaceKeyExplainer)).toBeNull();
    expect(screen.queryByText(REPAIR_NOTE)).toBeNull();
  });

  it("sends the key to the Connection's own route, and clears the field once it is accepted", async () => {
    const served = serve({ connection: aConnection({ state: "active" }) });
    renderApp();

    fireEvent.change(await screen.findByLabelText(INSTALL.credential_label), { target: { value: "a-new-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.reconnect }));

    await waitFor(() => expect(served.posted).toHaveLength(1));
    expect(served.posted[0]).toEqual({
      path: `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/token`,
      body: { token: "a-new-key" },
    });
    await waitFor(() =>
      expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe(""),
    );
  });

  it("offers nothing new to a working Source added by signing in", async () => {
    serve({
      source: aCatalogSource({ source_type: SIGNED_IN, connect_via: "oauth_redirect", install: null }),
      connection: aConnection({ source_type: SIGNED_IN, state: "active" }),
    });
    renderApp();

    await screen.findByText(copy.sourceDetail.removeTitle);
    expect(screen.queryByRole("heading", { name: copy.sourceDetail.replaceKeyTitle })).toBeNull();
    expect(screen.queryByText(copy.sourceDetail.reconnectExplainer)).toBeNull();
    expect(screen.queryByRole("button", { name: copy.sourceDetail.reconnect })).toBeNull();
  });
});

/* ── The repair note  ─────────────────────────────────────────── */

describe("the Source's served repair note, under reconnect needed", () => {
  it("is in the repair panel, in the Source's own words", async () => {
    serve({ source: aCatalogSource({ repair_note: REPAIR_NOTE }) });
    renderApp();

    const note = await screen.findByText(REPAIR_NOTE);
    const heading = screen.getByRole("heading", { name: copy.sourceDetail.replaceKeyTitle });
    // In the same section as the field it is about.
    expect(heading.parentElement?.contains(note)).toBe(true);
  });

  it("is on the card, under its reconnect needed line — and not on a card that needs nothing", async () => {
    serve({ source: aCatalogSource({ repair_note: REPAIR_NOTE }) });
    renderApp("/");
    expect(await screen.findByText(REPAIR_NOTE)).toBeTruthy();
    cleanup();

    serve({ source: aCatalogSource({ repair_note: REPAIR_NOTE }), connection: aConnection({ state: "active" }) });
    renderApp("/");
    await screen.findByText(copy.sources.stateWord("active"));
    expect(screen.queryByText(REPAIR_NOTE)).toBeNull();
  });

  it("says nothing for a Source that serves none", async () => {
    serve();
    renderApp("/");
    await screen.findByText(copy.sources.stateWord("needs_reconnect"));
    expect(screen.queryByText(REPAIR_NOTE)).toBeNull();
  });
});

/* ── A Source that cannot be repaired  ─────────────────── */

describe("a Source whose catalog row says it cannot be repaired", () => {
  /**
   * ⚠ The repair is **removed**, not left to fail. With a credential's fingerprint for an account, a
   * replacement could only succeed with the very key that died: a fresh one is refused
   * `different_account` by the generic guard, which is a trap for the person who has just made one.
   * What is left is the Source's own note, which says what to do instead.
   */
  const unrepairable = () => aCatalogSource({ repairable: false, repair_note: REPAIR_NOTE });

  it("draws no repair panel on the Source's page, and still says what reconnect needed costs", async () => {
    serve({ source: unrepairable() });
    renderApp();

    // ⚠ Waited on *Disconnect* becoming pressable, which happens only once the catalog has answered: the panel's absence is then a decision this page has made rather than a query
    // that has not come back yet.
    await waitFor(() =>
      expect((screen.getByRole("button", { name: copy.sourceDetail.disconnect }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.getByText(copy.sources.stateWord("needs_reconnect"))).toBeTruthy();
    expect(screen.queryByLabelText(INSTALL.credential_label)).toBeNull();
    expect(screen.queryByRole("heading", { name: copy.sourceDetail.replaceKeyTitle })).toBeNull();
    expect(screen.queryByRole("button", { name: copy.sourceDetail.reconnect })).toBeNull();
    expect(screen.queryByText(copy.sourceDetail.reconnectExplainer)).toBeNull();
  });

  it("offers no Reconnect on its card, and keeps the Source's note under reconnect needed", async () => {
    serve({ source: unrepairable() });
    renderApp("/");

    // The note waits on the catalog, which lands after the cards — so it is what to wait for.
    expect(await screen.findByText(REPAIR_NOTE)).toBeTruthy();
    expect(screen.getByText(copy.sources.stateWord("needs_reconnect"))).toBeTruthy();
    expect(screen.queryByRole("link", { name: copy.sourceDetail.reconnect })).toBeNull();
  });

  it("changes nothing for a Source that says it can be repaired", async () => {
    serve({ source: aCatalogSource({ repairable: true, repair_note: REPAIR_NOTE }) });
    renderApp("/");

    expect(await screen.findByRole("link", { name: copy.sourceDetail.reconnect })).toBeTruthy();
    expect(screen.getByText(REPAIR_NOTE)).toBeTruthy();
  });
});

/* ── Taking a delivery from another service, on the repair  ───── */

describe("the repair asks before taking a delivery from another service", () => {
  const WARNING = "Another service at hooks.example.test has this source's deliveries now. Connecting moves them here.";
  const TAKEN = {
    error: "request_failed",
    message: "taken",
    details: { reason: "webhook_in_use_requires_confirmation", webhook_host: "hooks.example.test", takeover_warning: WARNING },
  };

  /** The first paste is asked the question; every later one is accepted. */
  async function askedFirst() {
    let calls = 0;
    const served = serve({
      repaste: () => {
        calls += 1;
        return calls === 1 ? json(TAKEN, 409) : json({ connection_id: CONNECTION_ID });
      },
    });
    renderApp();

    fireEvent.change(await screen.findByLabelText(INSTALL.credential_label), { target: { value: "a-new-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.reconnect }));
    await screen.findByText(WARNING);
    return served;
  }

  it("⚠⚠ draws the server's warning verbatim with Connect anyway and Cancel, and keeps the key", async () => {
    const served = await askedFirst();

    expect(screen.getByRole("button", { name: copy.sourceConnect.takeover.confirm })).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.sourceConnect.takeover.cancel })).toBeTruthy();
    expect(screen.queryByText(copy.sourceConnect.refused("webhook_in_use_requires_confirmation"))).toBeNull();
    expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe("a-new-key");
    expect(served.posted[0]?.body).toEqual({ token: "a-new-key" });
  });

  it("re-sends the same key with the confirmation on Connect anyway", async () => {
    const served = await askedFirst();

    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.takeover.confirm }));

    await waitFor(() => expect(served.posted).toHaveLength(2));
    expect(served.posted[1]).toEqual({
      path: `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/token`,
      body: { token: "a-new-key", confirm_webhook_takeover: true },
    });
    await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull());
  });
});

/* ── Chosen by connect path ─────────────────────────────────────────────────────────────────── */

describe("the panel is the Source's connect path's, and only a path that exists gets one", () => {
  it("explains Notion capability, sharing and same-owner reauthorization beside its sign-in repair", async () => {
    const note = "Ask the integration maintainer to enable the needed capability in the same Notion integration: Read content for reads, Insert content for page creation/block append, Update content for page/block changes, Markdown edits and trash/restore. These are independent integration capabilities, not OAuth scopes. Reconnect with the same workspace and person and share the target pages, blocks or parents. Capability may remain unknown after sign-in. Expired or revoked access requires this sign-in again; it cannot renew automatically. Sharing a target does not enable Update content.";
    serve({source: aCatalogSource({source_type: "notion", display_name: "Notion", connect_via: "oauth_redirect", install: null, repair_note: note}), connection: aConnection({source_type: "notion"})});
    renderApp();
    expect(await screen.findByText(note)).toBeTruthy();
    expect(screen.getByRole("button", {name: copy.sourceDetail.reconnect})).toBeTruthy();
    expect(screen.queryByLabelText(copy.sourceConnect.keyLabel)).toBeNull();
  });

  it("keeps the sign-in reconnect for a Source that is added by signing in", async () => {
    serve({
      source: aCatalogSource({ source_type: SIGNED_IN, connect_via: "oauth_redirect", install: null }),
      connection: aConnection({ source_type: SIGNED_IN }),
    });
    renderApp();

    expect(await screen.findByText(copy.sourceDetail.reconnectExplainer)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: copy.sourceDetail.replaceKeyTitle })).toBeNull();
    expect(screen.queryByLabelText(copy.sourceConnect.keyLabel)).toBeNull();
  });

  it("offers no repair at all for a Source with no way to connect, rather than one that is refused", async () => {
    // `connect_via: null` is *this build has written no creation path* — both routes would refuse it,
    // so a button here would be a label on a `409`.
    serve({ source: aCatalogSource({ connect_via: null, install: null }) });
    renderApp();

    await screen.findByText(copy.sourceDetail.removeTitle);
    expect(screen.queryByRole("button", { name: copy.sourceDetail.reconnect })).toBeNull();
    expect(screen.queryByText(copy.sourceDetail.reconnectExplainer)).toBeNull();
  });

  it("says so where the panel would be when the catalog cannot be read, because the repair is behind it", async () => {
    serve({ catalog: () => json({ error: "not_found", message: "no" }, 404) });
    renderApp();

    // Said where the panel would be — and in the Remove section too, whose words wait on it.
    expect((await screen.findAllByText(copy.failure.sentence("not_found"))).length).toBeGreaterThan(0);
    expect(screen.queryByLabelText(INSTALL.credential_label)).toBeNull();
  });
});

/* ── Replace and Remove never race ──────────────────────────────────────────────────────────── */

describe("the key and the disconnect are never both in flight", () => {
  /** A write the server has not answered yet, and never will in this test. */
  const unanswered = (): Promise<Response> => new Promise<Response>(() => undefined);

  it("does not offer Disconnect while a new key is being checked", async () => {
    serve({ repaste: unanswered });
    renderApp();

    fireEvent.change(await screen.findByLabelText(INSTALL.credential_label), { target: { value: "a-new-key" } });
    const disconnect = await screen.findByRole("button", { name: copy.sourceDetail.disconnect });
    expect((disconnect as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.reconnect }));

    await waitFor(() =>
      expect((screen.getByRole("button", { name: copy.sourceDetail.disconnect }) as HTMLButtonElement).disabled).toBe(true),
    );
  });

  it("does not take a key while a disconnect is in flight", async () => {
    const served = serve({ disconnect: unanswered });
    renderApp();

    fireEvent.change(await screen.findByLabelText(INSTALL.credential_label), { target: { value: "a-new-key" } });
    fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.disconnect }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: copy.sourceDetail.confirm.confirm }));

    await waitFor(() =>
      expect((screen.getByRole("button", { name: copy.sourceDetail.reconnect }) as HTMLButtonElement).disabled).toBe(true),
    );
    expect(served.posted.filter((call) => call.path.endsWith("/token"))).toEqual([]);
  });
});

/* ── The card ───────────────────────────────────────────────────────────────────────────────── */

describe("the card's Reconnect needed has a way to the repair", () => {
  it("⚠ offers Reconnect on the card, and it goes to the Source's page, where the repair is", async () => {
    serve();
    const router = renderApp("/");

    const reconnect = await screen.findByRole("link", { name: copy.sourceDetail.reconnect });
    fireEvent.click(reconnect);

    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${CONNECTION_ID}`));
    expect(await screen.findByLabelText(INSTALL.credential_label)).toBeTruthy();
  });

  it("offers it for a Source added by signing in too, whose repair is on the same page", async () => {
    serve({
      source: aCatalogSource({ source_type: SIGNED_IN, connect_via: "oauth_redirect", install: null }),
      connection: aConnection({ source_type: SIGNED_IN }),
    });
    renderApp("/");

    expect(await screen.findByRole("link", { name: copy.sourceDetail.reconnect })).toBeTruthy();
  });

  it("offers nothing on a card that needs nothing, or whose Source has no repair to go to", async () => {
    serve({ connection: aConnection({ state: "active" }) });
    renderApp("/");
    await screen.findByText(copy.sources.stateWord("active"));
    expect(screen.queryByRole("link", { name: copy.sourceDetail.reconnect })).toBeNull();
    cleanup();

    // An affordance a person cannot act on is a defect: a link to a page with nothing on it to press
    // moves the dead end one screen along.
    serve({ source: aCatalogSource({ connect_via: null, install: null }) });
    renderApp("/");
    await screen.findByText(copy.sources.stateWord("needs_reconnect"));
    expect(screen.queryByRole("link", { name: copy.sourceDetail.reconnect })).toBeNull();
  });
});

/* ── Refused ────────────────────────────────────────────────────────────────────────────────── */

describe("a refused paste says what the connect screen says, and never *start again*", () => {
  async function refuseWith(body: unknown, status = 409) {
    serve({ repaste: () => json(body, status) });
    renderApp();

    fireEvent.change(await screen.findByLabelText(INSTALL.credential_label), { target: { value: "a-new-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.reconnect }));
  }

  it("⚠⚠ says a key for another account is refused, which this page is the first to make reachable", async () => {
    // The guard that stops a colleague's narrower key silently retiring what the previous owner could
    // see. Nothing was swapped, so the key stays in the field to be corrected.
    await refuseWith({ error: "request_failed", message: "no", details: { reason: "different_account" } });

    expect(await screen.findByText(copy.sourceConnect.refused("different_account"))).toBeTruthy();
    expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe("a-new-key");
    expect(screen.queryByText(copy.sourceConnect.refused("wrong_connect_path"))).toBeNull();
  });
});

/* ── Notices ────────────────────────────────────────────────────────────────────────────────── */

/**
 * **What the Source asks the person to fix outside Moat8, on its own page**. The words are the server's — a made-up notice from a made-up Source, so a passing test
 * proves the page renders what it is served and knows no notice of its own.
 */
describe("the Source's notices", () => {
  const NOTICE = {
    key: "shelf_tilted",
    title: "The shelf is tilted",
    body: "Level it in the shelf's own settings, then everything stops sliding.",
  };

  it("shows each notice the Connection carries, heading and body, above the rest of the page", async () => {
    serve({ notices: [NOTICE] });
    renderApp();

    const heading = await screen.findByRole("heading", { name: NOTICE.title });
    expect(screen.getByText(NOTICE.body)).toBeTruthy();
    // Announced, not interrupting: nothing has failed.
    expect(heading.closest("[role='status']")).not.toBeNull();
    // First among the page's sections.
    const whatItIs = screen.getByRole("heading", { name: copy.sourceDetail.whatItIs });
    expect(heading.compareDocumentPosition(whatItIs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows nothing when there is none", async () => {
    serve({ notices: [] });
    renderApp();

    await screen.findByRole("heading", { name: copy.sourceDetail.whatItIs });
    // The view has answered by now, with nothing to say.
    await waitFor(() =>
      expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).endsWith("/config"))).toBe(true),
    );
    expect(screen.queryByRole("heading", { name: NOTICE.title })).toBeNull();
  });
});
