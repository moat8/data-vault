// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  ALL_CONNECTIONS,
  APP_BASE_PATH,
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type DashboardConnectionsResponseWire,
  type DashboardDevicesResponseWire,
  type DashboardVaultLineWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { DESKTOP_DOWNLOAD_URL } from "../src/download.js";
import { createAppRouter } from "../src/router.js";
import { waitingForFiles } from "../src/screens/start.js";
import { STEP_UP_RETURN_PATH, writeStepUpResume } from "../src/session/step-up-resume.js";

/**
 * **`/start`, on the one claim a pure function cannot make**.
 *
 * `setup.test.ts` proves which step is current from the two reads. What needs a DOM is that the
 * screen renders *that* step and no other — and, in the middle case, that the second step leads with
 * a download and then asks for a code rather than the other way round, which is the owner's ordering
 * and the whole reason this screen exists.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

/** The second one names no account — the case step one's list has to survive. */
const CONNECTIONS = [
  {
    id: "b2f1e1a4-0000-4000-8000-000000000003",
    source_type: "fixture",
    source_name: "Ledger exports",
    account_label: "books@acme.test",
    via_bastion: false,
    tariff_paused: false,
    state: "active",
    last_read_at: null,
    last_read_failed_at: null,
    file_count: 0,
    reading: false,
    read_progress: null,
    coverage: null,
  },
  {
    id: "b2f1e1a4-0000-4000-8000-000000000006",
    source_type: "fixture",
    source_name: "Board minutes",
    account_label: null,
    via_bastion: false,
    tariff_paused: false,
    state: "needs_reconnect",
    last_read_at: null,
    last_read_failed_at: null,
    file_count: 0,
    reading: false,
    read_progress: null,
    coverage: null,
  },
] as const satisfies DashboardConnectionsResponseWire["connections"];

function connections(
  count: 0 | 1 | 2,
  options: { readonly line?: DashboardVaultLineWire; readonly readAt?: string } = {},
): DashboardConnectionsResponseWire {
  return {
    plan: {plan: "free", connection_limit: 3, connection_usage: count, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"},
    // Cold unless a test says otherwise. The two steps never read the line; the finish reads only
    // whether it is `cold`, as *nobody is collecting right now*.
    vault: { line: options.line ?? { kind: "cold" }, poll_interval_seconds: 45 },
    connections: CONNECTIONS.slice(0, count).map((connection) => ({
      ...connection,
      last_read_at: options.readAt ?? connection.last_read_at,
    })),
  };
}

/** A Device pulsing right now puts the Sources screen's line on this, not on `cold`. */
const RUNNING: DashboardVaultLineWire = { kind: "all_connected", connection_count: 1 };

function devices(
  options: {
    readonly live?: boolean;
    readonly code?: boolean;
    /** `last_pulse_at` on the live Device. */
    readonly pulsedAt?: string;
    /** `files_confirmed_at` on the live Device. */
    readonly filesAt?: string;
  } = {},
): DashboardDevicesResponseWire {
  return {
    devices: options.live
      ? [
          {
            kind: "standard",
            application: null,
            id: "b2f1e1a4-0000-4000-8000-000000000004",
            name: "Studio laptop",
            sources: ALL_CONNECTIONS,
            last_seen_at: null,
            revoked_at: null,
            file_filters: null,
            created_at: "2026-08-01T00:00:00.000Z",
            last_pulse_at: options.pulsedAt ?? null,
            files_confirmed_at: options.filesAt ?? null,
            client_name: null,
            client_version: null,
            client_kind: null,
            scope_edit_supported: false,
            platform: null,
            ip: null,
          },
        ]
      : [],
    setup_codes: options.code
      ? [
          {
            kind: "standard",
            application: null,
            id: "b2f1e1a4-0000-4000-8000-000000000005",
            sources: ALL_CONNECTIONS,
            expires_in_seconds: 3_600,
            file_filters: null,
            device_name: null,
          },
        ]
      : [],
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function serve(handlers: Record<string, () => Response>) {
  vi.mocked(globalThis.fetch).mockImplementation((input) => {
    const path = String(input);
    const handler = handlers[path];
    if (!handler) return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    return Promise.resolve(handler());
  });
}

function renderStart(payload: {
  readonly connections: DashboardConnectionsResponseWire;
  readonly devices: DashboardDevicesResponseWire;
  /** `?step=computer` — the one bit the two reads cannot supply. */
  readonly step?: "computer";
  /** Where the browser lands, when it is not `/start` — the step-up return leg lands on `/`. */
  readonly entry?: string;
  readonly incomplete?: boolean;
}) {
  serve({
    [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
    [`${DASHBOARD_API_BASE_PATH}/account`]: () => json({email:"owner@example.com",connected_since:"2026-08-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:payload.incomplete ? null : "2026-08-01T00:00:00.000Z"}),
    [`${DASHBOARD_API_BASE_PATH}/billing`]: () => json({enforcement_enabled:false,plan:payload.connections.plan,subscriptions:[],checkout:{state:"none",attempt_id:null,reference:null,interval:null,transaction_id:null},transactions:[],permitted_intervals:[]}),
    [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(payload.connections),
    [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(payload.devices),
  });

  const queryClient = createQueryClient();
  const entry = payload.entry ?? (payload.step === undefined ? "/start" : `/start?step=${payload.step}`);
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [entry] }) });

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/start opens on the step that is actually next", () => {
  it("asks for a source first on an untouched Vault, and asks for nothing else", async () => {
    renderStart({ connections: connections(0), devices: devices() });

    expect(await screen.findByText(copy.start.source.lede)).toBeTruthy();
    const choose = screen.getByRole("link", { name: copy.start.source.action });
    expect(choose.getAttribute("href")).toBe(`${APP_BASE_PATH}/sources/new`);

    // ⚠ **The download is not on this step.** The owner's ordering is the whole point: nothing has
    // been shown to work yet, so the product does not open by asking for an install.
    expect(screen.queryByRole("link", { name: copy.install.download })).toBeNull();
    // No way to skip: `/` would send a never-set-up Vault straight back here.
    expect(screen.queryByRole("link", { name: copy.start.skip })).toBeNull();
    // **No `Next` with nothing connected**. Offering it here would put somebody on step
    // two under a rail drawing step one as done, while `SetupNotice` everywhere else says a source
    // is still missing — two screens lying in different directions.
    expect(screen.queryByRole("link", { name: copy.start.source.next })).toBeNull();
  });

  /**
   * **The owner's flow: connect N sources without leaving the wizard**. A connected
   * source no longer ends step one — `?step=computer` does, and it is a click rather than a fact.
   */
  it("stays on step one with sources on it, listing each and offering another", async () => {
    renderStart({ connections: connections(2), devices: devices() });

    expect(await screen.findByRole("heading", { name: copy.start.source.listTitle })).toBeTruthy();
    for (const connection of CONNECTIONS) expect(screen.getByText(connection.source_name)).toBeTruthy();
    // The account of the one that names it, and nothing in place of the one that does not.
    expect(screen.getByText("books@acme.test")).toBeTruthy();
    expect(screen.getByText(copy.sources.stateWord("needs_reconnect"))).toBeTruthy();

    // What the wizard's card deliberately does **not** carry: the Sources screen's read line, and a
    // way off the step into `/sources/:id`.
    expect(screen.queryByText(copy.sources.neverRead)).toBeNull();
    expect(screen.queryByRole("link", { name: CONNECTIONS[0].source_name })).toBeNull();

    const add = screen.getByRole("link", { name: copy.start.source.addAnother });
    expect(add.getAttribute("href")).toBe(`${APP_BASE_PATH}/sources/new`);
    // The step is still step one, so the download is still not on it.
    expect(screen.queryByRole("link", { name: copy.install.download })).toBeNull();
  });

  /**
   * **The whole point of the flow**: a connect leaves the app, the callback lands on
   * `/sources/:id`, and a Vault with no computer at all is brought back to the step it was working
   * in — with what happened at the provider carried along.
   */
  it("brings a connect return back to step one while the Vault has no computer", async () => {
    serve({
      [`${AUTH_BASE_PATH}/session`]: () => json(SESSION),
    [`${DASHBOARD_API_BASE_PATH}/account`]: () => json({email:"owner@example.com",connected_since:"2026-08-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:"2026-08-01T00:00:00.000Z"}),
      [`${DASHBOARD_API_BASE_PATH}/connections`]: () => json(connections(1)),
      [`${DASHBOARD_API_BASE_PATH}/devices`]: () => json(devices()),
      [`${DASHBOARD_API_BASE_PATH}/connections/${CONNECTIONS[0].id}`]: () => json({ connection: CONNECTIONS[0] }),
    });

    const queryClient = createQueryClient();
    const router = createAppRouter(queryClient, {
      history: createMemoryHistory({ initialEntries: [`/sources/${CONNECTIONS[0].id}?connect=ok`] }),
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(copy.connectReturn.ok)).toBeTruthy();
    expect(router.state.location.pathname).toBe("/start");
    // Step one, not step two — the person was adding sources, and the list is where they left off.
    expect(screen.getByRole("heading", { name: copy.start.source.listTitle })).toBeTruthy();
  });

  it("advances to the computer through the address, and the rail goes back the same way", async () => {
    renderStart({ connections: connections(1), devices: devices() });

    const next = await screen.findByRole("link", { name: copy.start.source.next });
    expect(next.getAttribute("href")).toBe(`${APP_BASE_PATH}/start?step=computer`);

    cleanup();
    renderStart({ connections: connections(1), devices: devices(), step: "computer" });

    // Back is the rail, and it is a bare `/start` — the param drops and the derivation returns step one.
    const back = await screen.findByRole("link", { name: copy.start.stepSource });
    expect(back.getAttribute("href")).toBe(`${APP_BASE_PATH}/start`);
  });

  /**
   * The resume path is a bare `/start` — a stored path may not carry a query — and the wizard used to
   * put a person who had just confirmed who they are, in the middle of creating a code, back on step
   * one. The intent says where they were, and the second step's form still claims it.
   */
  it("comes back from a step-up taken while creating a code on the computer step, not on step one", async () => {
    writeStepUpResume({ path: "/start", intent: "mint-setup-code" });
    renderStart({ connections: connections(1), devices: devices(), entry: STEP_UP_RETURN_PATH });

    expect(await screen.findByText(copy.stepUp.resumed)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.deviceNew.create })).toBeTruthy();
    expect(screen.queryByRole("link", { name: copy.start.source.next })).toBeNull();
  });

  it("asks for the computer once a source is connected, download first and then the code", async () => {
    renderStart({ connections: connections(1), devices: devices(), step: "computer" });

    const download = await screen.findByRole("link", { name: copy.install.download });
    expect(download.getAttribute("href")).toBe(DESKTOP_DOWNLOAD_URL);

    // Show-once is stated above the choice, not
    // captioned under the code.
    expect(screen.getByText(copy.deviceNew.showOnce)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.deviceNew.create })).toBeTruthy();
    expect(screen.getByRole("link", { name: copy.start.skip })).toBeTruthy();
  });

  /**
   * A live code is a live secret somebody is already holding. Minting a second is not destructive —
   * the first stays valid — but offering it is a screen that has stopped paying attention.
   */
  it("does not offer a second code when one is already waiting", async () => {
    renderStart({ connections: connections(1), devices: devices({ code: true }), step: "computer" });

    expect(await screen.findByText(copy.start.computer.waitingElsewhere)).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.deviceNew.create })).toBeNull();
    expect(screen.getByRole("link", { name: copy.start.computer.seeCodes })).toBeTruthy();
  });

});

/**
 * **The finish says *set up* only once files are on a computer**.
 *
 * It used to say *You are set up* the moment a Device was linked — before it had run, before a single
 * source had been read, before a file existed anywhere. Each case below is one of the facts in
 * between, and each asserts the lie is gone as well as the new line being there.
 */
describe("the finish waits for the files", () => {
  it("says a linked computer is not running yet, and how to start it", async () => {
    renderStart({ connections: connections(1), devices: devices({ live: true }) });

    expect(await screen.findByRole("heading", { name: copy.start.done.waitingTitle })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: copy.start.done.title })).toBeNull();
    expect(screen.getByText(copy.start.done.sourceCheck)).toBeTruthy();
    expect(screen.getByText(copy.start.done.computerCheck)).toBeTruthy();
    expect(screen.getByText(copy.start.done.notRunning)).toBeTruthy();
    expect(screen.getByText(copy.start.done.startIt)).toBeTruthy();
    // This server's own command name, as the code panel prints it [`cliCommandFor`].
    expect(screen.getByText("moat8 install")).toBeTruthy();
    // Nothing about steps that have not started.
    expect(screen.queryByText(copy.start.done.reading)).toBeNull();
    expect(screen.queryByText(copy.start.done.filesComing)).toBeNull();
    // Both halves are there, so there is still nothing to skip to.
    expect(screen.queryByRole("link", { name: copy.start.skip })).toBeNull();
  });

  it("says the sources were read even before the computer runs", async () => {
    // A new source's first read goes at connect, pulse or not — so this is true with nothing running.
    renderStart({ connections: connections(1, { readAt: "2026-09-28T10:01:00.000Z" }), devices: devices({ live: true }) });

    expect(await screen.findByText(copy.start.done.notRunning)).toBeTruthy();
    expect(screen.getByText(copy.start.done.readCheck)).toBeTruthy();
    expect(screen.getByText(copy.start.done.startIt)).toBeTruthy();
    // Files still reach only a running computer, so nothing says they are coming.
    expect(screen.queryByText(copy.start.done.filesComing)).toBeNull();
    expect(screen.queryByText(copy.start.done.reading)).toBeNull();
  });

  it("counts a computer that checked in once and went quiet as not running", async () => {
    // `moat8 enroll` checks in once and exits; the Vault goes cold a few intervals later.
    renderStart({ connections: connections(1), devices: devices({ live: true, pulsedAt: "2026-09-28T10:00:00.000Z" }) });

    expect(await screen.findByText(copy.start.done.notRunning)).toBeTruthy();
    expect(screen.queryByText(copy.start.done.runningCheck)).toBeNull();
  });

  it("says the sources are being read once the computer is running", async () => {
    renderStart({
      connections: connections(1, { line: RUNNING }),
      devices: devices({ live: true, pulsedAt: "2026-09-28T10:00:00.000Z" }),
    });

    expect(await screen.findByText(copy.start.done.reading)).toBeTruthy();
    expect(screen.getByText(copy.start.done.runningCheck)).toBeTruthy();
    expect(screen.queryByText(copy.start.done.startIt)).toBeNull();
    expect(screen.queryByText(copy.start.done.filesComing)).toBeNull();
    expect(screen.getByRole("heading", { name: copy.start.done.waitingTitle })).toBeTruthy();
  });

  it("waits for the first files once a source has been read", async () => {
    renderStart({
      connections: connections(1, { line: RUNNING, readAt: "2026-09-28T10:01:00.000Z" }),
      devices: devices({ live: true, pulsedAt: "2026-09-28T10:00:00.000Z" }),
    });

    expect(await screen.findByText(copy.start.done.filesComing)).toBeTruthy();
    expect(screen.getByText(copy.start.done.readCheck)).toBeTruthy();
    expect(screen.queryByText(copy.start.done.reading)).toBeNull();
    expect(screen.queryByRole("heading", { name: copy.start.done.title })).toBeNull();
  });

  it("is set up once a computer said files are on its disk, even with that computer off now", async () => {
    renderStart({
      // Cold on purpose: a laptop closed after its files arrived is still set up.
      connections: connections(1, { readAt: "2026-09-28T10:01:00.000Z" }),
      devices: devices({ live: true, pulsedAt: "2026-09-28T10:00:00.000Z", filesAt: "2026-09-28T10:02:00.000Z" }),
    });

    expect(await screen.findByRole("heading", { name: copy.start.done.title })).toBeTruthy();
    expect(screen.getByText(copy.start.done.lede)).toBeTruthy();
    expect(screen.getByText(copy.start.done.sourceCheck)).toBeTruthy();
    expect(screen.getByText(copy.start.done.computerCheck)).toBeTruthy();
    expect(screen.getByText(copy.start.done.filesCheck)).toBeTruthy();
    expect(screen.queryByText(copy.start.done.notRunning)).toBeNull();
    expect(screen.queryByText(copy.start.done.startIt)).toBeNull();
    expect(screen.queryByRole("link", { name: copy.start.skip })).toBeNull();
    // A second computer has a way in from here — the desktop app sends a person to this step for a code.
    const another = screen.getByRole("link", { name: copy.start.done.anotherComputer });
    expect(another.getAttribute("href")).toBe(`${APP_BASE_PATH}/devices/new`);
  });

  /**
   * **The finish polls only while it waits, and only for the files**. At the served pace
   * (the interval itself is `pollIntervalMs`'s, tested in `poll.test.ts`), and it stops on the fact.
   */
  it("keeps looking while the files are on their way, and stops when they arrive", () => {
    expect(waitingForFiles(undefined, devices({ live: true }))).toBe(false);
    expect(waitingForFiles(connections(1), undefined)).toBe(false);
    // Not on the finish at all: step one and step two have their own reasons to wait, or none.
    expect(waitingForFiles(connections(0), devices({ live: true }))).toBe(false);
    expect(waitingForFiles(connections(1), devices({ code: true }))).toBe(false);

    expect(waitingForFiles(connections(1), devices({ live: true }))).toBe(true);
    expect(waitingForFiles(connections(1, { line: RUNNING }), devices({ live: true, pulsedAt: "2026-09-28T10:00:00.000Z" }))).toBe(true);
    expect(
      waitingForFiles(
        connections(1, { line: RUNNING }),
        devices({ live: true, pulsedAt: "2026-09-28T10:00:00.000Z", filesAt: "2026-09-28T10:02:00.000Z" }),
      ),
    ).toBe(false);
  });
});

it("puts remembered plan choice before Connections on normal first run", async () => {
 renderStart({connections: connections(0), devices: devices(), incomplete:true});
 expect(await screen.findByRole("heading",{name:"Free"})).toBeTruthy();
 expect(screen.getByRole("button",{name:"Stay on Free"})).toBeTruthy();

});
