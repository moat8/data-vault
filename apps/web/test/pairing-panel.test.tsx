// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  type CatalogSourceWire,
  DASHBOARD_API_BASE_PATH,
  type PairingStateResponseWire,
  type SourcePairingWordsWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { calendarDate } from "../src/format/intl.js";
import { createAppRouter } from "../src/router.js";

/**
 * **The pairing panel on a Source's page**.
 *
 * What needs a DOM: the panel is drawn only for a Source whose catalog row serves `pairing` words, and
 * says only those words; *Create link* shows the link, a QR code and a countdown, and polls the read
 * until the link is used or runs out; a `step_up_required` refusal is the step-up warning, not a
 * failure. The switch turns off only after the served warning, and on at once. The server's half is
 * `apps/api/test/integration/telegram-pairing.test.ts` and `telegram-gate-pass.test.ts`.
 */

const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000026";
const PAIRING_PATH = `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/pairing`;

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const DETAIL = {
  connection: {
    id: CONNECTION_ID,
    source_type: "pushed",
    source_name: "northwind_ops_bot",
    account_label: null,
    via_bastion: false,
    tariff_paused: false,
    state: "active",
    last_read_at: null,
    last_read_failed_at: null,
    file_count: 0,
  },
};

/** Synthetic words a server could serve — deliberately not any plugin's, so nothing here names one. */
const WORDS: SourcePairingWordsWire = {
  prompt: "Prove this bot is yours.",
  linked: "Belongs to {name} (@{username}) since {paired_at}",
  linked_without_username: "Belongs to {name} since {paired_at}",
  create_link: "Make a link",
  link_again: "Make a link for someone else",
  add_to_group: "Put it in a group",
  gate_switch: "Only my own groups",
  gate_off_warning: "Anyone could bring any group in. Groups left out stay out.",
  gate_on_note: "Groups get looked at again next time.",
  linking_optional: "No need to prove anything.",
};

const ADD_TO_GROUP = "https://t.me/northwind_ops_bot?startgroup";
const CODE = "AbCdEfGhIjKlMnOpQrStUvWxYz0123-_";
const LINK = `https://t.me/northwind_ops_bot?start=${CODE}`;
const PAIRED_AT = "2026-09-11T08:30:00.000Z";

function aCatalogSource(over: Partial<CatalogSourceWire> = {}): CatalogSourceWire {
  return {
    source_type: "pushed",
    display_name: "Pushed",
    blurb: "Things pushed to us.",
    auth_kind: "a-kind-the-app-never-reads",
    connect_via: "pasted_token",
    install: null,
    disconnect_note: "Nothing pushed can be fetched again.",
    repair_note: null,
    connect_note: null,
    pairing: WORDS,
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

const unpaired: PairingStateResponseWire = { gate_on: true, paired_account: null, add_to_group_url: ADD_TO_GROUP };
const pairedAs = (username: string | null, pairedAt = PAIRED_AT): PairingStateResponseWire => ({
  ...unpaired,
  paired_account: { name: "Ilse Marchetti", username, paired_at: pairedAt },
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Handlers keyed by `METHOD path`, since the read and *Create link* share one path. */
function serve(handlers: Record<string, () => Response>) {
  const withDefaults: Record<string, () => Response> = {
    [`GET ${AUTH_BASE_PATH}/session`]: () => json(SESSION),
    [`GET ${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json(DETAIL),
    [`GET ${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/config`]: () =>
      json({ error: "not_found", message: "not under test" }, 404),
    [`GET ${DASHBOARD_API_BASE_PATH}/devices`]: () => json({ devices: [], setup_codes: [] }),
    [`GET ${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] }),
    [`GET ${PAIRING_PATH}`]: () => json(unpaired),
    ...handlers,
  };
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const handler = withDefaults[`${(init?.method ?? "GET").toUpperCase()} ${String(input)}`];
    if (!handler) return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    return Promise.resolve(handler());
  });
}

const callsTo = (method: string, path: string): number =>
  vi.mocked(globalThis.fetch).mock.calls.filter(
    ([input, init]) => String(input) === path && (init?.method ?? "GET").toUpperCase() === method,
  ).length;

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

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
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

describe("the pairing panel", () => {
  it("is drawn only for a Source the catalog serves pairing words for", async () => {
    serve({ [`GET ${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource({ pairing: null })] }) });
    renderApp();

    // The page is up — its Remove section waits for the same catalog — and there is no panel.
    await waitFor(() =>
      expect((screen.getByRole("button", { name: copy.sourceDetail.disconnect }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.queryByText(WORDS.prompt)).toBeNull();
    expect(screen.queryByRole("button", { name: WORDS.create_link })).toBeNull();
    expect(callsTo("GET", PAIRING_PATH)).toBe(0);
  });

  it("asks to link before adding a group when the owner gate is already on", async () => {
    serve({});
    renderApp();

    expect(await screen.findByText(WORDS.prompt)).toBeTruthy();
    expect(screen.getByRole("button", { name: WORDS.create_link })).toBeTruthy();
    expect(screen.queryByRole("link", { name: WORDS.add_to_group })).toBeNull();
  });

  it("says who is linked and since when, and offers a link for someone else", async () => {
    serve({ [`GET ${PAIRING_PATH}`]: () => json(pairedAs("imarchetti")) });
    renderApp();

    expect(await screen.findByText(`Belongs to Ilse Marchetti (@imarchetti) since ${calendarDate(PAIRED_AT)}`)).toBeTruthy();
    expect(screen.getByRole("button", { name: WORDS.link_again })).toBeTruthy();
    expect(screen.queryByText(WORDS.prompt)).toBeNull();
  });

  it("leaves out the username an account does not have", async () => {
    serve({ [`GET ${PAIRING_PATH}`]: () => json(pairedAs(null)) });
    renderApp();

    expect(await screen.findByText(`Belongs to Ilse Marchetti since ${calendarDate(PAIRED_AT)}`)).toBeTruthy();
  });

  it("shows the link, its QR code and its countdown, polls until the link is used, then says who is linked", async () => {
    let state = unpaired;
    serve({
      [`GET ${PAIRING_PATH}`]: () => json(state),
      [`POST ${PAIRING_PATH}`]: () => json({ link: LINK, expires_at: new Date(Date.now() + 15 * 60_000).toISOString() }, 201),
    });
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: WORDS.create_link }));

    const link = await screen.findByRole("link", { name: LINK });
    expect(link.getAttribute("href")).toBe(LINK);
    // The QR code: an SVG of square modules, drawn in the page — nothing fetched to draw it.
    const modules = [...document.querySelectorAll("svg path")].map((path) => path.getAttribute("d") ?? "");
    expect(modules.some((d) => /^(M\d+ \d+h1v1h-1z){50,}$/.test(d))).toBe(true);
    expect(screen.getByRole("timer").textContent).toMatch(/^Stops working in 1[45]:\d\d$/);

    // Pressed Start in the provider: the next poll sees a newly linked account.
    const readsBefore = callsTo("GET", PAIRING_PATH);
    state = pairedAs("imarchetti");
    expect(
      await screen.findByText(`Belongs to Ilse Marchetti (@imarchetti) since ${calendarDate(PAIRED_AT)}`, undefined, {
        timeout: 6_000,
      }),
    ).toBeTruthy();
    expect(callsTo("GET", PAIRING_PATH)).toBeGreaterThan(readsBefore);
    // The used link is gone, and so is the poll.
    expect(screen.queryByRole("link", { name: LINK })).toBeNull();
    expect(screen.queryByRole("timer")).toBeNull();
    const settled = callsTo("GET", PAIRING_PATH);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(callsTo("GET", PAIRING_PATH)).toBe(settled);
  }, 20_000);

  it("drops a link that runs out, and stops polling", async () => {
    serve({
      [`POST ${PAIRING_PATH}`]: () => json({ link: LINK, expires_at: new Date(Date.now() + 1_500).toISOString() }, 201),
    });
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: WORDS.create_link }));
    expect(await screen.findByRole("link", { name: LINK })).toBeTruthy();

    await waitFor(() => expect(screen.queryByRole("link", { name: LINK })).toBeNull(), { timeout: 4_000 });
    expect(screen.getByText(WORDS.prompt)).toBeTruthy();
    const settled = callsTo("GET", PAIRING_PATH);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(callsTo("GET", PAIRING_PATH)).toBe(settled);
  }, 15_000);

  it("turns a step-up refusal into the step-up warning, not a failure, and shows no link", async () => {
    serve({
      [`POST ${PAIRING_PATH}`]: () =>
        json(
          {
            error: "step_up_required",
            message: "Recent authentication is required for this operation",
            details: { step_up_path: `${AUTH_BASE_PATH}/google/step-up` },
          },
          403,
        ),
    });
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: WORDS.create_link }));

    expect(await screen.findByText(copy.stepUp.description)).toBeTruthy();
    expect(screen.queryByText(copy.failure.sentence("step_up_required"))).toBeNull();
    expect(screen.queryByRole("timer")).toBeNull();
  });
});

describe("the switch, *collect only groups I'm in*", () => {
  const switchOf = (): HTMLInputElement => screen.getByRole("switch", { name: WORDS.gate_switch }) as HTMLInputElement;
  const putsWith = (): unknown[] =>
    vi
      .mocked(globalThis.fetch)
      .mock.calls.filter(([input, init]) => String(input) === PAIRING_PATH && init?.method === "PUT")
      .map(([, init]) => JSON.parse(String(init?.body)));

  it("is drawn in the served words, on as the read says", async () => {
    serve({ [`GET ${PAIRING_PATH}`]: () => json(pairedAs("imarchetti")) });
    renderApp();

    expect((await screen.findByRole("switch", { name: WORDS.gate_switch }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText(WORDS.linking_optional)).toBeNull();
  });

  it("⚠ turning it off shows the served warning first, and only confirming sends it", async () => {
    let state = pairedAs("imarchetti");
    serve({
      [`GET ${PAIRING_PATH}`]: () => json(state),
      [`PUT ${PAIRING_PATH}`]: () => {
        state = { ...state, gate_on: false };
        return json(state);
      },
    });
    renderApp();

    fireEvent.click(await screen.findByRole("switch", { name: WORDS.gate_switch }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(WORDS.gate_off_warning);
    expect(putsWith()).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.gateSwitch.confirmOff }));
    await waitFor(() => expect(switchOf().checked).toBe(false));
    expect(putsWith()).toEqual([{ gate_on: false }]);
    // Linked already: linking is not what is optional now.
    expect(screen.queryByText(WORDS.linking_optional)).toBeNull();
  });

  it("sends nothing when the warning is cancelled", async () => {
    serve({ [`GET ${PAIRING_PATH}`]: () => json(pairedAs("imarchetti")) });
    renderApp();

    fireEvent.click(await screen.findByRole("switch", { name: WORDS.gate_switch }));
    fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.gateSwitch.cancel }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(putsWith()).toEqual([]);
    expect(switchOf().checked).toBe(true);
  });

  it("asks to link before enabling the owner gate and sends nothing", async () => {
    serve({ [`GET ${PAIRING_PATH}`]: () => json({ ...unpaired, gate_on: false }) });
    renderApp();

    expect(await screen.findByText(WORDS.linking_optional)).toBeTruthy();
    expect(screen.getByRole("link", { name: WORDS.add_to_group }).getAttribute("href")).toBe(ADD_TO_GROUP);
    fireEvent.click(switchOf());
    expect(screen.getByRole("status").textContent).toBe(WORDS.prompt);
    expect(switchOf().getAttribute("aria-invalid")).toBe("true");
    expect(switchOf().checked).toBe(false);
    expect(putsWith()).toEqual([]);
  });

  it("turns on at once for a linked account, and says what that does in the served words", async () => {
    let state: PairingStateResponseWire = { ...pairedAs("imarchetti"), gate_on: false };
    serve({
      [`GET ${PAIRING_PATH}`]: () => json(state),
      [`PUT ${PAIRING_PATH}`]: () => {
        state = { ...state, gate_on: true };
        return json(state);
      },
    });
    renderApp();

    fireEvent.click(await screen.findByRole("switch", { name: WORDS.gate_switch }));
    expect(await screen.findByText(WORDS.gate_on_note)).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(putsWith()).toEqual([{ gate_on: true }]);
    expect(switchOf().checked).toBe(true);
    expect(screen.queryByText(WORDS.linking_optional)).toBeNull();
  });

  it("turns a step-up refusal into the step-up warning, in either direction", async () => {
    serve({
      [`GET ${PAIRING_PATH}`]: () => json({ ...pairedAs("imarchetti"), gate_on: false }),
      [`PUT ${PAIRING_PATH}`]: () =>
        json(
          {
            error: "step_up_required",
            message: "Recent authentication is required for this operation",
            details: { step_up_path: `${AUTH_BASE_PATH}/google/step-up` },
          },
          403,
        ),
    });
    renderApp();

    fireEvent.click(await screen.findByRole("switch", { name: WORDS.gate_switch }));
    expect(await screen.findByText(copy.stepUp.description)).toBeTruthy();
    expect(screen.queryByText(copy.failure.sentence("step_up_required"))).toBeNull();
    // Behind the step-up warning, the switch still says what the server holds.
    expect((screen.getByRole("switch", { name: WORDS.gate_switch, hidden: true }) as HTMLInputElement).checked).toBe(false);
  });
});
