// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  type AdmissionsResponseWire,
  type CatalogSourceWire,
  DASHBOARD_API_BASE_PATH,
  type SourceAdmissionWordsWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { calendarDate, relativeTime } from "../src/format/intl.js";
import { createAppRouter } from "../src/router.js";

/**
 * **The group list on a Source's page**.
 *
 * What needs a DOM: the list is drawn only for a Source whose catalog row serves `admissions` words; it
 * draws each group the server sends, in the server's order, with the state in the page's own generic
 * word and every sentence as served — the reason, the action, the discarded line from the served
 * template — and the served footnote under it; and *Leave*, confirmed first, where the server offers it. The server's half (the sentences, the order, the row id alone, the leave itself) is
 * `apps/api/test/integration/telegram-admissions-view.test.ts`.
 */

const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000028";
const ADMISSIONS_PATH = `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/admissions`;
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
const WORDS: SourceAdmissionWordsWire = {
  footnote: "Only rooms we have heard from are here.",
  discarded: "Anything from before {date} was thrown away unread.",
  migrated: "Moved house on {date}, still one room.",
};

const MIGRATED_AT = "2026-03-05T10:00:00.000Z";

const DISCARDED_BEFORE = "2026-03-06T10:00:00.000Z";
const SINCE = "2026-03-04T10:12:00.000Z";
const LAST_MESSAGE = "2026-03-04T10:20:00.000Z";

const LIST: AdmissionsResponseWire = {
  admissions: [
    {
      id: "019fcd00-0000-7000-8000-0000000000d1",
      title: "Dunlin Flats",
      state: "pending",
      reason: "Waiting on you.",
      action: null,
      since: SINCE,
      last_message_at: LAST_MESSAGE,
      discarded_before: DISCARDED_BEFORE,
      migrated_at: null,
      can_leave: true,
    },
    {
      id: "019fcd00-0000-7000-8000-0000000000d2",
      title: "Osprey Point",
      state: "refused",
      reason: "Turned away.",
      action: "Take it out by hand.",
      since: SINCE,
      last_message_at: null,
      discarded_before: null,
      migrated_at: null,
      can_leave: true,
    },
    {
      id: "019fcd00-0000-7000-8000-0000000000d3",
      title: "Quay Logistics",
      state: "collecting",
      reason: "You are in it.",
      action: null,
      since: SINCE,
      last_message_at: LAST_MESSAGE,
      discarded_before: null,
      migrated_at: MIGRATED_AT,
      can_leave: true,
    },
    {
      id: "019fcd00-0000-7000-8000-0000000000d4",
      title: "Tern Hall",
      state: "stopped",
      reason: "You left.",
      action: null,
      since: SINCE,
      last_message_at: null,
      discarded_before: null,
      migrated_at: null,
      can_leave: true,
    },
    {
      id: "019fcd00-0000-7000-8000-0000000000d5",
      title: "Kestrel Yard",
      state: "removed",
      reason: "Gone.",
      action: null,
      since: SINCE,
      last_message_at: null,
      discarded_before: null,
      migrated_at: null,
      can_leave: false,
    },
  ],
};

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
    pairing: null,
    admissions: WORDS,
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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function serve(handlers: Record<string, () => Response>) {
  const withDefaults: Record<string, () => Response> = {
    [`GET ${AUTH_BASE_PATH}/session`]: () => json(SESSION),
    [`GET ${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`]: () => json(DETAIL),
    [`GET ${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/config`]: () =>
      json({ error: "not_found", message: "not under test" }, 404),
    [`GET ${DASHBOARD_API_BASE_PATH}/devices`]: () => json({ devices: [], setup_codes: [] }),
    [`GET ${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource()] }),
    [`GET ${ADMISSIONS_PATH}`]: () => json(LIST),
    ...handlers,
  };
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const handler = withDefaults[`${(init?.method ?? "GET").toUpperCase()} ${String(input)}`];
    if (!handler) return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    return Promise.resolve(handler());
  });
}

/** The list's panel, found by the served footnote it always ends with. */
async function panelOfTheList(): Promise<HTMLElement> {
  const footnote = await screen.findByText(WORDS.footnote);
  if (footnote.parentElement === null) throw new Error("the footnote is drawn outside any panel");
  return footnote.parentElement;
}

const callsTo = (path: string): number => vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input) === path).length;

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

describe("the group list", () => {
  it("is drawn only for a Source the catalog serves group-list words for", async () => {
    serve({ [`GET ${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource({ admissions: null })] }) });
    renderApp();

    // The page is up — its Remove section waits for the same catalog — and there is no list.
    await waitFor(() =>
      expect((screen.getByRole("button", { name: copy.sourceDetail.disconnect }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.queryByText(WORDS.footnote)).toBeNull();
    expect(callsTo(ADMISSIONS_PATH)).toBe(0);
  });

  it("draws every group in the server's order: title, the page's word for its state, and the served sentences", async () => {
    serve({});
    renderApp();

    const rows = within(await panelOfTheList()).getAllByRole("listitem");
    // Each row starts with its group's title, in the order the server sent them.
    const titles = LIST.admissions.map((group) => group.title);
    expect(rows.map((row) => titles.find((title) => row.textContent?.startsWith(title)))).toEqual([
      "Dunlin Flats",
      "Osprey Point",
      "Quay Logistics",
      "Tern Hall",
      "Kestrel Yard",
    ]);

    const [waiting, refused, collecting, stopped, removed] = rows as [HTMLElement, HTMLElement, HTMLElement, HTMLElement, HTMLElement];
    expect(within(waiting).getByText(copy.sourceDetail.groupState.pending)).toBeTruthy();
    expect(within(waiting).getByText("Waiting on you.")).toBeTruthy();
    expect(within(waiting).getByText(copy.sourceDetail.groupFacts(calendarDate(SINCE), relativeTime(LAST_MESSAGE)))).toBeTruthy();
    expect(within(waiting).getByText(`Anything from before ${calendarDate(DISCARDED_BEFORE)} was thrown away unread.`)).toBeTruthy();

    expect(within(refused).getByText(copy.sourceDetail.groupState.refused)).toBeTruthy();
    expect(within(refused).getByText("Turned away.")).toBeTruthy();
    expect(within(refused).getByText("Take it out by hand.")).toBeTruthy();
    // No message stored: since when, and nothing about a last message.
    expect(within(refused).getByText(copy.sourceDetail.groupFacts(calendarDate(SINCE), null))).toBeTruthy();

    expect(within(collecting).getByText(copy.sourceDetail.groupState.collecting)).toBeTruthy();
    expect(within(stopped).getByText(copy.sourceDetail.groupState.stopped)).toBeTruthy();
    expect(within(removed).getByText(copy.sourceDetail.groupState.removed)).toBeTruthy();
    expect(within(removed).getByText("Gone.")).toBeTruthy();
    // Only the one group with discarded messages says so.
    expect(screen.getAllByText(/thrown away unread/)).toHaveLength(1);
    // Only the one group that became a supergroup says when.
    expect(within(collecting).getByText(`Moved house on ${calendarDate(MIGRATED_AT)}, still one room.`)).toBeTruthy();
    expect(screen.getAllByText(/Moved house/)).toHaveLength(1);

    expect(screen.getByText(WORDS.footnote)).toBeTruthy();
  });

  it("offers Leave where the server says so, confirms it, and reads the list again once the bot has left", async () => {
    const [waiting] = LIST.admissions;
    const leavePath = `${ADMISSIONS_PATH}/${waiting?.id}/leave`;
    serve({ [`POST ${leavePath}`]: () => new Response(null, { status: 204 }) });
    renderApp();

    const rows = within(await panelOfTheList()).getAllByRole("listitem");
    // Every group but the one the bot is already out of.
    expect(rows.map((row) => within(row).queryByRole("button", { name: copy.sourceDetail.groupLeave.button }) !== null)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);

    within(rows[0] as HTMLElement).getByRole("button", { name: copy.sourceDetail.groupLeave.button }).click();
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(copy.sourceDetail.groupLeave.title("Dunlin Flats"))).toBeTruthy();
    expect(callsTo(leavePath)).toBe(0);
    const readsBefore = callsTo(ADMISSIONS_PATH);
    within(dialog).getByRole("button", { name: copy.sourceDetail.groupLeave.confirm }).click();

    await waitFor(() => expect(callsTo(leavePath)).toBe(1));
    await waitFor(() => expect(callsTo(ADMISSIONS_PATH)).toBeGreaterThan(readsBefore));
    expect(within(await panelOfTheList()).queryByRole("alert")).toBeNull();
  });

  it("says a failed leave at its group's row", async () => {
    const [, refused] = LIST.admissions;
    serve({
      [`POST ${ADMISSIONS_PATH}/${refused?.id}/leave`]: () => json({ error: "request_failed", message: "not under test" }, 503),
    });
    renderApp();

    const rows = within(await panelOfTheList()).getAllByRole("listitem");
    within(rows[1] as HTMLElement).getByRole("button", { name: copy.sourceDetail.groupLeave.button }).click();
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: copy.sourceDetail.groupLeave.confirm }).click();

    expect(await within(rows[1] as HTMLElement).findByRole("alert")).toBeTruthy();
    expect(within(rows[0] as HTMLElement).queryByRole("alert")).toBeNull();
  });

  it("with no group heard from yet, says only the footnote", async () => {
    serve({ [`GET ${ADMISSIONS_PATH}`]: () => json({ admissions: [] }) });
    renderApp();

    expect(within(await panelOfTheList()).queryByRole("list")).toBeNull();
  });

  it("reads the list again when an account is linked, so a group stops saying it waits for the link", async () => {
    // The pairing panel's words too: linking is what moves waiting groups, and the list must follow.
    const pairing = {
      prompt: "Prove this bot is yours.",
      linked: "Belongs to {name} (@{username}) since {paired_at}",
      linked_without_username: "Belongs to {name} since {paired_at}",
      create_link: "Make a link",
      link_again: "Make a link for someone else",
      add_to_group: "Put it in a group",
      gate_switch: "Only my own groups",
      gate_off_warning: "Anyone could bring any group in.",
      gate_on_note: "Groups get looked at again next time.",
      linking_optional: "No need to prove anything.",
    };
    let paired: unknown = null;
    serve({
      [`GET ${DASHBOARD_API_BASE_PATH}/catalog`]: () => json({ sources: [aCatalogSource({ pairing })] }),
      [`GET ${PAIRING_PATH}`]: () =>
        json({ gate_on: true, paired_account: paired, add_to_group_url: "https://t.me/northwind_ops_bot?startgroup" }),
      [`POST ${PAIRING_PATH}`]: () =>
        json({ link: "https://t.me/northwind_ops_bot?start=AbCdEfGhIjKlMnOpQrStUvWxYz0123-_", expires_at: new Date(Date.now() + 900_000).toISOString() }, 201),
    });
    renderApp();

    (await screen.findByRole("button", { name: pairing.create_link })).click();
    await screen.findByRole("timer");
    const readsBefore = callsTo(ADMISSIONS_PATH);
    paired = { name: "Ilse Marchetti", username: "imarchetti", paired_at: "2026-09-11T08:30:00.000Z" };
    await screen.findByText(/^Belongs to Ilse Marchetti/, undefined, { timeout: 6_000 });
    await waitFor(() => expect(callsTo(ADMISSIONS_PATH)).toBeGreaterThan(readsBefore));
  }, 15_000);
});
