// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type CatalogSourceWire,
  type DashboardConnectionsResponseWire,
  type SourceInstallGuideWire,
  MAX_CONNECTION_NAME_LENGTH,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **Connecting by pasting a key**.
 *
 * What needs a rendered tree here is the set of decisions that are only visible as *placement*:
 *
 * 1. **No step-up in front of the form**: the field is drawn on
 *    arrival, and Google is not visited on the way.
 * 2. **The order of the fields** — name, then the settings, then the key last — which is three
 *    rulings against shipped defaults and is invisible anywhere but in a tree.
 * 3. **A refusal replaces the button's neighbourhood and leaves every field as it was**, and
 *    `token_missing_scopes` carries the Source's own list plus the repair link.
 *
 * Every provider word on the screen comes from `install`, served on the catalog row: the fixture
 * below is a **made-up** Source with a made-up guide, precisely so that a passing test proves the
 * screen learned nothing about Slack. The real guide is `apps/api/test/slack-install.test.ts`'s.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const SOURCE_TYPE = "a-source-you-bring-a-key-to";
const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000003";

const INSTALL: SourceInstallGuideWire = {
  heading: "Make the app yourself",
  lede: "Six steps, about three minutes.",
  app_url: "https://example.test/apps?new_app=1",
  steps: [
    {
      text: "Open the prefilled app, then pick a place.",
      link: "Open the prefilled app",
      warning: null,
      note: null,
      copyable: null,
    },
    {
      text: "Press **Create**.",
      link: null,
      warning: { title: 'Not "Create and Install"', body: "That button installs a bot and this app has none." },
      note: null,
      copyable: null,
    },
    {
      text: "Paste this into the app's settings.",
      link: null,
      warning: null,
      note: null,
      copyable: '{\n  "rooms": "read"\n}',
    },
    {
      text: "Press Install.",
      link: null,
      warning: null,
      note: { text: "If approval is on, this asks an admin instead.", copyable: "Please approve the app." },
      copyable: null,
    },
    { text: "Copy the Wossname Key.", link: null, warning: null, note: null, copyable: null },
    // The link sits inside a label, so cutting the sentence at the link must not split the `**` pair.
    { text: "Open **Settings → Developer** and choose **API tokens**.", link: "Developer", warning: null, note: null, copyable: null },
  ],
  missing_grants_repair: "Paste the settings again and reinstall.",
  credential_label: "Wossname Key",
  credential_hint: "From the app's settings page.",
  read_only_note: "This one only reads.",
};

function aPastedTokenSource(over: Partial<CatalogSourceWire> = {}): CatalogSourceWire {
  return {
    source_type: SOURCE_TYPE,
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
    // ⚠ `false`, exactly as a pasted-key Source's really is: the derived claim reads the AuthKind's
    // *declared* scopes and this one declares none, which is why the guide's own sentence is what
    // the screen must show.
    read_only: false,
    config_schema: {
      type: "object",
      properties: {
        horizonDays: { type: "integer", default: 30, title: "How far back", description: "In days." },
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
    ...over,
  };
}

type ConnectionWire = DashboardConnectionsResponseWire["connections"][number];

function noConnections(): DashboardConnectionsResponseWire {
  return { plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [] };
}

/** One Connection on the dashboard wire, for the name prefill to count. */
function oneConnection(over: Partial<ConnectionWire> = {}): ConnectionWire {
  return {
    id: "b2f1e1a4-0000-4000-8000-000000000004",
    source_type: SOURCE_TYPE,
    source_name: "Wossname",
    account_label: null,
    via_bastion: false,
    tariff_paused: false,
    state: "active",
    last_read_at: null,
    last_read_failed_at: null,
    file_count: 0,
    reading: false,
    read_progress: null,
    coverage: null,
    ...over,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface Written {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

/** Routes by path, and records what the connect call sent. */
function serve(
  options: { source?: CatalogSourceWire; connections?: readonly ConnectionWire[]; connect?: () => Response } = {},
) {
  const written: Written[] = [];

  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
    if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) {
      return Promise.resolve(json({ sources: [options.source ?? aPastedTokenSource()] }));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/connections`) {
      return Promise.resolve(json({ ...noConnections(), connections: options.connections ?? [] }));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/token`) {
      written.push({ path, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return Promise.resolve(options.connect?.() ?? json({ connection_id: CONNECTION_ID }, 201));
    }
    return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
  });

  return written;
}

function renderApp(at = `/sources/new/${SOURCE_TYPE}`) {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, {
    history: createMemoryHistory({ initialEntries: [at] }),
  });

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

/* ── The guide ──────────────────────────────────────────────────────────────────────────────── */

describe("the install guide", () => {
  it("⚠ draws the form on arrival, with no trip to Google in front of it", async () => {
    // The step-up card that stood here is gone, and so is the server's gate.
    serve();
    renderApp();

    expect(await screen.findByLabelText(INSTALL.credential_label)).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.stepUp.confirm })).toBeNull();
  });

  it("⚠ draws the steps, uncompressed, with the trap box and the approval aside", async () => {
    serve();
    renderApp();

    for (const step of INSTALL.steps) {
      // Matched on the whole sentence, because a link or a label splits it across nodes; the `**`
      // markers are markup and never reach the screen.
      const shown = step.text.replaceAll("**", "");
      expect(
        (await screen.findAllByText((_, element) => element?.tagName === "P" && element.textContent === shown))
          .length,
      ).toBe(1);
    }
    // A provider label is drawn as one, not as text with asterisks.
    expect(screen.getByText("Create").tagName).toBe("B");
    // The one failure that looks like our fault and is not, so it is a box and it survives whole.
    expect(screen.getByText('Not "Create and Install"')).toBeTruthy();
    expect(screen.getByText("That button installs a bot and this app has none.")).toBeTruthy();
    // Hedged once, inside the step whose button changes, ending in something to send.
    expect(screen.getByText("If approval is on, this asks an admin instead.")).toBeTruthy();
    expect(screen.getByText("Please approve the app.")).toBeTruthy();
  });

  it("draws a step's block to paste verbatim, line breaks and all", async () => {
    serve();
    renderApp();

    const block = await screen.findByText((_, element) => element?.tagName === "PRE");
    expect(block.textContent).toBe(INSTALL.steps[2]!.copyable);
  });

  it("puts a Copy button beside the block, and it copies the block", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    serve();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceConnect.copyBlock }));
    expect(writeText).toHaveBeenCalledWith(INSTALL.steps[2]!.copyable);
  });

  it("draws the prefilled link on the words the step names, inside that step", async () => {
    serve();
    renderApp();

    const link = await screen.findByRole("link", { name: INSTALL.steps[0]!.link! });
    expect(link.getAttribute("href")).toBe(INSTALL.app_url);
    expect(link.closest("li")?.textContent).toContain(INSTALL.steps[0]!.text);
  });

  it("draws a link inside a label without breaking the label", async () => {
    serve();
    renderApp();

    const link = await screen.findByRole("link", { name: "Developer" });
    expect(link.closest("b")?.textContent).toBe("Settings → Developer");
    expect(screen.getByText("API tokens").tagName).toBe("B");
    expect(link.closest("p")?.textContent).toBe("Open Settings → Developer and choose API tokens.");
  });

  it("⚠ says nothing about reading or writing on the form, least of all the one derived from a `false`", async () => {
    // `read_only` is `false` for every pasted-key Source, so the derived sentence would claim this
    // one can change things inside the account. The catalog card carries the plugin's own line; the
    // form carries none.
    serve();
    renderApp();

    await screen.findByLabelText(INSTALL.credential_label);
    expect(screen.queryByText(INSTALL.read_only_note)).toBeNull();
    expect(screen.queryByText(copy.sourceNew.canWrite)).toBeNull();
  });

  it("puts the plugin's hint under the key field", async () => {
    serve();
    renderApp();

    const key = await screen.findByLabelText(INSTALL.credential_label);
    const hint = screen.getByText(INSTALL.credential_hint);
    expect(hint.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

});

/* ── The form ───────────────────────────────────────────────────────────────────────────────── */

describe("the form", () => {
  it("⚠ draws the form in one order: the settings, then the key last, and asks for no name", async () => {
    serve();
    renderApp();

    const horizon = await screen.findByLabelText("How far back");
    const key = screen.getByLabelText(INSTALL.credential_label);

    // ⚠ The key is **last**, inverting the prototype's autofocus-first layout: the horizon has to be
    // decided before connecting, and a field below a password box does not get read.
    expect(horizon.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect((key as HTMLInputElement).type).toBe("password");
    // No name: the server takes the account's own from the probe, so the form has two inputs.
    expect(key.closest("form")?.querySelectorAll("input")).toHaveLength(2);

  });

  it("⚠ offers no second button that would do the same call for a smaller outcome", async () => {
    // The probe runs before any write, so *Connect* **is** the test.
    serve();
    renderApp();

    const key = await screen.findByLabelText(INSTALL.credential_label);
    const form = key.closest("form");
    const buttons = [...(form?.querySelectorAll("button") ?? [])].map((button) => button.textContent);
    expect(buttons).toEqual([copy.sourceConnect.connect]);
  });

  it("sends the key beside the config bag and never inside it, then goes to the new source", async () => {
    const written = serve();
    const router = renderApp();

    fireEvent.change(await screen.findByLabelText("How far back"), { target: { value: "14" } });
    fireEvent.change(screen.getByLabelText(INSTALL.credential_label), { target: { value: "a-pasted-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]?.body).toEqual({
      source_type: SOURCE_TYPE,
      // ⚠ The bag holds the plugin's declared fields and nothing else. `config` is closed to secrets
      // at boot, so the key travelling inside it would be the one shape that could leak it back out
      // of `GET …/config`.
      config: { horizonDays: 14 },
      token: "a-pasted-key",
    });

    // No `authorize_url` and nowhere to travel: the row is `active` already, because the probe ran
    // before the insert.
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${CONNECTION_ID}`));
  });
});

/* ── Refused ────────────────────────────────────────────────────────────────────────────────── */

describe("a refusal replaces the button's neighbourhood and leaves every field as it was", () => {
  it("explains the Connection limit, keeps the key and settings, and retries the same connect", async () => {
    let full = true;
    const written = serve({connect: () => full
      ? json({error: "connection_limit_reached", message: "limit", details: {plan: "free", connection_limit: 3, connection_usage: 3, connections_path: "/app/", billing_path: "/app/billing"}}, 409)
      : json({connection_id: CONNECTION_ID}, 201)});
    const router = renderApp();
    fireEvent.change(await screen.findByLabelText(INSTALL.credential_label), {target: {value: "retained-key"}});
    fireEvent.click(screen.getByRole("button", {name: copy.sourceConnect.connect}));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("three sources"));
    expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe("retained-key");
    expect(screen.getByRole("link", {name: "Manage sources"}).getAttribute("href")).toBe("/app/");
    full = false;
    fireEvent.click(screen.getByRole("button", {name: copy.sourceConnect.connect}));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${CONNECTION_ID}`));
    expect(written[1]!.body).toEqual(written[0]!.body);
  });

  async function refuseWith(body: unknown) {
    serve({ connect: () => json(body, 409) });
    renderApp();

    fireEvent.change(await screen.findByLabelText(INSTALL.credential_label), { target: { value: "a-pasted-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));
  }

  it("⚠⚠ names what the install is short of, and the repair, both in the source's own words", async () => {
    // *That key works, but the install is short of something* is a different mistake from *that key
    // is wrong*, and the difference is the repair: a fix in a console the person still has open,
    // against a Source that quietly reads nothing for months.
    await refuseWith({
      // `ConnectService.refusal` answers `409` with the transport code unchanged; the domain fact
      // travels in `details` [`api-failure.ts`].
      error: "request_failed",
      message: "not everything",
      details: { reason: "token_missing_scopes", missing: "rooms:history" },
    });

    expect(await screen.findByText(copy.sourceConnect.refused("token_missing_scopes"))).toBeTruthy();
    // Named under our own sentence.
    expect(screen.getByText(`${copy.sourceConnect.missingGrants} rooms:history`)).toBeTruthy();
    expect(screen.getByText(INSTALL.missing_grants_repair)).toBeTruthy();

    // Nothing was written, so there is nothing to explain and nothing to retype.
    expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe("a-pasted-key");
  });

  it("says the key was not accepted, and offers no list, when the key is the problem", async () => {
    await refuseWith({ error: "request_failed", message: "no", details: { reason: "token_rejected" } });

    expect(await screen.findByText(copy.sourceConnect.refused("token_rejected"))).toBeTruthy();
    expect(screen.queryByText(INSTALL.missing_grants_repair)).toBeNull();
  });

  it("says the account is live in another Vault, and nothing more, for a push source held elsewhere", async () => {
    // The server tells the screen nothing about the other Vault, so
    // the sentence is the web's own, keyed on the reason alone.
    await refuseWith({ error: "request_failed", message: "elsewhere", details: { reason: "connected_in_another_vault" } });

    expect(await screen.findByText(copy.sourceConnect.refused("connected_in_another_vault"))).toBeTruthy();
    expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe("a-pasted-key");
  });

  it("falls to the floor sentence, with nothing to confirm, when the takeover refusal carries no warning", async () => {
    // A `details` that does not parse is never rendered raw, and a
    // button that confirms a question nobody could read is not offered.
    await refuseWith({
      error: "request_failed",
      message: "taken",
      details: { reason: "webhook_in_use_requires_confirmation", webhook_host: "hooks.example.net" },
    });

    expect(
      await screen.findByText(copy.sourceConnect.refused("webhook_in_use_requires_confirmation")),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.sourceConnect.takeover.confirm })).toBeNull();
    expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe("a-pasted-key");
  });

  it("⚠ does not read like a refusal when the provider could not be reached", async () => {
    // The key may well be fine, and saying it was rejected would be a lie — so a `503` falls to the
    // ordinary failure rather than to any of the five sentences.
    serve({ connect: () => json({ error: "request_failed", message: "down" }, 503) });
    renderApp();

    fireEvent.change(await screen.findByLabelText(INSTALL.credential_label), { target: { value: "a-pasted-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    expect(await screen.findByText(copy.failure.sentence("request_failed"))).toBeTruthy();
    expect(screen.queryByText(copy.sourceConnect.refused("token_rejected"))).toBeNull();
  });
});

/* ── Taking the delivery from another service ───────────────────────────────────────────────── */

describe("taking the delivery from another service asks first", () => {
  // The warning is the **server's** sentence, drawn verbatim —
  // a made-up one here, so a passing test proves the screen typed none of it. The box is keyed on the
  // refusal reason and never on an AuthKind.
  const WARNING = "Another service at hooks.example.test has this source's deliveries now. Connecting moves them here.";
  const TAKEN = {
    error: "request_failed",
    message: "taken",
    details: {
      reason: "webhook_in_use_requires_confirmation",
      webhook_host: "hooks.example.test",
      takeover_warning: WARNING,
    },
  };

  /** The first connect is asked the question; every later one is answered with `later`. */
  async function askedFirst(later: () => Response = () => json({ connection_id: CONNECTION_ID }, 201)) {
    let calls = 0;
    const written = serve({
      connect: () => {
        calls += 1;
        return calls === 1 ? json(TAKEN, 409) : later();
      },
    });
    const router = renderApp();

    fireEvent.change(await screen.findByLabelText("How far back"), { target: { value: "14" } });
    fireEvent.change(screen.getByLabelText(INSTALL.credential_label), { target: { value: "a-pasted-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));
    await screen.findByText(WARNING);

    return { written, router };
  }

  it("⚠⚠ draws the server's warning verbatim with Connect anyway and Cancel, and keeps every field", async () => {
    const { written } = await askedFirst();

    expect(screen.getByRole("button", { name: copy.sourceConnect.takeover.confirm })).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.sourceConnect.takeover.cancel })).toBeTruthy();
    // The server's sentence stands in for the floor's, not beside it.
    expect(screen.queryByText(copy.sourceConnect.refused("webhook_in_use_requires_confirmation"))).toBeNull();
    expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe("a-pasted-key");
    expect((screen.getByLabelText("How far back") as HTMLInputElement).value).toBe("14");
    // The first request asked nothing to be taken: absent is the only spelling of *not confirmed*.
    expect("confirm_webhook_takeover" in (written[0]?.body ?? {})).toBe(false);
  });

  it("re-sends the same form with the confirmation on Connect anyway, then goes to the new source", async () => {
    const { written, router } = await askedFirst();

    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.takeover.confirm }));

    await waitFor(() => expect(written).toHaveLength(2));
    expect(written[1]?.body).toEqual({
      source_type: SOURCE_TYPE,
      config: { horizonDays: 14 },
      token: "a-pasted-key",
      confirm_webhook_takeover: true,
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${CONNECTION_ID}`));
  });

  it("shows what the confirmed connect is refused for next, as any other refusal", async () => {
    // The confirmation releases the question and nothing else.
    await askedFirst(() =>
      json({ error: "request_failed", message: "elsewhere", details: { reason: "connected_in_another_vault" } }, 409),
    );

    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.takeover.confirm }));

    expect(await screen.findByText(copy.sourceConnect.refused("connected_in_another_vault"))).toBeTruthy();
    expect(screen.queryByText(WARNING)).toBeNull();
  });

  it("withdraws the question on Cancel, sends nothing, and keeps every field", async () => {
    const { written } = await askedFirst();

    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.takeover.cancel }));

    expect(screen.queryByText(WARNING)).toBeNull();
    expect(screen.queryByRole("button", { name: copy.sourceConnect.takeover.confirm })).toBeNull();
    expect(written).toHaveLength(1);
    expect((screen.getByLabelText(INSTALL.credential_label) as HTMLInputElement).value).toBe("a-pasted-key");
  });

  it("⚠ withdraws the question when a field changes, so a confirmation is only ever for the form it was asked about", async () => {
    // A different key is a different account, whose delivery nobody has been asked about.
    await askedFirst();

    fireEvent.change(screen.getByLabelText(INSTALL.credential_label), { target: { value: "another-pasted-key" } });

    await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull());
    expect(screen.queryByRole("button", { name: copy.sourceConnect.takeover.confirm })).toBeNull();
  });
});

/* ── A source with no settings at all ───────────────────────────────────────────────────────── */

describe("a pasted-key source whose configuration is the empty object", () => {
  it("asks for the key and nothing else, and sends an empty bag beside it", async () => {
    // Telegram's `config_schema` is a strict `{}`: the form is the key
    // field and the button, drawn on arrival.
    const written = serve({
      source: aPastedTokenSource({ config_schema: { type: "object", properties: {}, additionalProperties: false } }),
    });
    renderApp();

    const key = await screen.findByLabelText(INSTALL.credential_label);
    expect(key.closest("form")?.querySelectorAll("input")).toHaveLength(1);

    fireEvent.change(key, { target: { value: "a-pasted-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]?.body).toEqual({ source_type: SOURCE_TYPE, config: {}, token: "a-pasted-key" });
  });
});

/* ── A source with no guide at all ──────────────────────────────────────────────────────────── */

describe("a pasted-key source that declares no install", () => {
  it("still draws the form, with the app's own generic labels", async () => {
    // The Fixture is one. A source whose key needs no instructions is a source with no instructions
    // to render, not a source that cannot be added.
    serve({ source: aPastedTokenSource({ install: null }) });
    renderApp();

    expect(await screen.findByLabelText(copy.sourceConnect.keyLabel)).toBeTruthy();
  });
});

/* ── A source whose account can name nothing ────────────────────────────────────────────────── */

describe("a pasted-key source whose account means nothing to a person", () => {
  /**
   * ⚠ **The paste form asks for a name when nothing else can give one**.
   *
   * The OAuth panel has had this field since Fathom; the paste panel had
   * none, because for Slack the probe answers a workspace name. tl;dv's account is a fingerprint of
   * the key — no `/me`, nothing in any header — so without a field two Connections would both be
   * called *tl;dv*. The gate is the served `account_nameless` and nothing else: the row below is
   * hand-built and no plugin needs to exist for the screen to be right about it.
   */
  const unreadable = (over: Partial<CatalogSourceWire> = {}) =>
    aPastedTokenSource({ display_name: "tl;dv", account_nameless: true, ...over });

  it("⚠ asks for a name first, prefilled with the next free number, and posts it as `typed_name`", async () => {
    const written = serve({
      source: unreadable(),
      // The name that is taken is skipped; N counts the Connections on the wire, so a disconnected
      // one does not hold a name.
      connections: [oneConnection({ account_label: "tl;dv 1" })],
    });
    renderApp();

    const name = await screen.findByLabelText<HTMLInputElement>(copy.sourceConnect.nameLabel);
    expect(name.value).toBe("tl;dv 2");

    // ⚠ **First**, above the settings and far above the key: it is the one thing on this form the
    // person will see again, because it is the card's whole title and part of every file's path.
    const key = screen.getByLabelText(INSTALL.credential_label);
    const horizon = screen.getByLabelText("How far back");
    expect(name.compareDocumentPosition(horizon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(horizon.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.change(horizon, { target: { value: "14" } });
    fireEvent.change(key, { target: { value: "a-pasted-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    await waitFor(() => expect(written).toHaveLength(1));
    // Beside `token` and `config`, never inside the bag: the name is not configuration.
    expect(written[0]?.body).toEqual({
      source_type: SOURCE_TYPE,
      typed_name: "tl;dv 2",
      config: { horizonDays: 14 },
      token: "a-pasted-key",
    });
  });

  it("refuses a name that is blank once trimmed, and trims the one it sends", async () => {
    const written = serve({ source: unreadable() });
    const router = renderApp();

    const name = await screen.findByLabelText<HTMLInputElement>(copy.sourceConnect.nameLabel);
    expect(name.value).toBe("tl;dv 1");
    fireEvent.change(screen.getByLabelText(INSTALL.credential_label), { target: { value: "a-pasted-key" } });

    fireEvent.change(name, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));
    expect(await screen.findByText(copy.sourceConnect.fieldRequired)).toBeTruthy();
    expect(written).toEqual([]);

    fireEvent.change(name, { target: { value: "  Team calls  " } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]?.body).toMatchObject({ typed_name: "Team calls" });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${CONNECTION_ID}`));
  });

  it("holds the contract's own ceiling on the field, so the only refusal is a blank one", async () => {
    serve({ source: unreadable() });
    renderApp();

    const name = await screen.findByLabelText<HTMLInputElement>(copy.sourceConnect.nameLabel);
    expect(name.maxLength).toBe(MAX_CONNECTION_NAME_LENGTH);
  });

  it("asks for no name, and posts none, when the account is readable", async () => {
    // Slack's is: the probe answers the workspace's name, so the server names the Connection and
    // asking the person would be a field with no reader.
    const written = serve();
    renderApp();

    const key = await screen.findByLabelText(INSTALL.credential_label);
    expect(screen.queryByLabelText(copy.sourceConnect.nameLabel)).toBeNull();

    fireEvent.change(key, { target: { value: "a-pasted-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    await waitFor(() => expect(written).toHaveLength(1));
    expect("typed_name" in (written[0]?.body ?? {})).toBe(false);
  });
});

/* ── A source whose person supplies its address ─────────────────────────────────────────────── */

describe("a pasted-key source that asks for its address", () => {
  const selfHosted = () =>
    aPastedTokenSource({
      config_schema: { type: "object", properties: {} },
      needs_instance_address: true,
      needs_client_id: false,
    });

  it("draws the address above the key, requires it, and sends it trimmed beside the key", async () => {
    const written = serve({ source: selfHosted() });
    renderApp();

    const address = await screen.findByLabelText(copy.sourceConnect.addressLabel);
    const key = screen.getByLabelText(INSTALL.credential_label);
    expect(address.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.change(key, { target: { value: "a-pasted-key" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));
    expect(await screen.findByText(copy.sourceConnect.fieldRequired)).toBeTruthy();
    expect(written).toEqual([]);

    fireEvent.change(address, { target: { value: "  https://analytics.example.com  " } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]?.body).toEqual({
      source_type: SOURCE_TYPE,
      config: {},
      token: "a-pasted-key",
      instance_address: "https://analytics.example.com",
    });
  });

  it("asks for no address when the catalog does not", async () => {
    serve();
    renderApp();

    await screen.findByLabelText(INSTALL.credential_label);
    expect(screen.queryByLabelText(copy.sourceConnect.addressLabel)).toBeNull();
  });
});

/* ── A source that exchanges a client ID and a secret ───────────────────────────────────────── */

describe("a pasted-secret source that asks for a client ID", () => {
  const session = () =>
    aPastedTokenSource({
      config_schema: { type: "object", properties: {} },
      needs_instance_address: true,
      needs_client_id: true,
    });

  it("requires the client ID and sends it trimmed beside the address and the secret", async () => {
    const written = serve({ source: session() });
    renderApp();

    const clientId = await screen.findByLabelText(copy.sourceConnect.clientIdLabel);
    fireEvent.change(screen.getByLabelText(copy.sourceConnect.addressLabel), { target: { value: "https://acme.myshopify.com" } });
    fireEvent.change(screen.getByLabelText(INSTALL.credential_label), { target: { value: "a-client-secret" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));
    expect(await screen.findByText(copy.sourceConnect.fieldRequired)).toBeTruthy();
    expect(written).toEqual([]);

    fireEvent.change(clientId, { target: { value: "  app-client-id  " } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]?.body).toEqual({
      source_type: SOURCE_TYPE,
      config: {},
      token: "a-client-secret",
      instance_address: "https://acme.myshopify.com",
      client_id: "app-client-id",
    });
  });

  it("asks for no client ID when the catalog does not", async () => {
    serve();
    renderApp();

    await screen.findByLabelText(INSTALL.credential_label);
    expect(screen.queryByLabelText(copy.sourceConnect.clientIdLabel)).toBeNull();
  });
});
