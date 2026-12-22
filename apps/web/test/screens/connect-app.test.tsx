// @vitest-environment jsdom
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  ALL_CONNECTIONS,
  APP_BASE_PATH,
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  EMAIL_SIGN_IN_REQUEST_PATH,
  type DashboardConnectionsResponseWire,
  type DashboardDeviceWire,
  type DashboardDevicesResponseWire,
} from "@moat8/contract";
import { createQueryClient } from "../../src/api/query-client.js";
import { copy } from "../../src/copy.js";
import { FAST_POLL_MS, resetPollRegime } from "../../src/dashboard/poll.js";
import { createAppRouter } from "../../src/router.js";
import { onSessionEnded } from "../../src/api/session-ended.js";
import { handleSessionEnded } from "../../src/session/session-ended-handler.js";
import { STEP_UP_RESUME_KEY } from "../../src/session/step-up-resume.js";

/**
 * **`/connect` — the desktop app's page**: one choice, *Connect*, straight back to the app, and a way to open it again.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};
const CODE = "M8-HFSS-HKQE-SXD4";
const ARRIVED = "b2f1e1a4-0000-4000-8000-00000000000c";
const EXISTING = "b2f1e1a4-0000-4000-8000-00000000000d";

const ONE_SOURCE: DashboardConnectionsResponseWire["connections"][number] = {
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
};

function device(id: string): DashboardDeviceWire {
  return {
    kind: "standard",
    application: null,
    id,
    name: "Studio Mac",
    sources: ALL_CONNECTIONS,
    last_seen_at: null,
    revoked_at: null,
    file_filters: null,
    created_at: "2026-10-07T00:00:00.000Z",
    last_pulse_at: null,
    files_confirmed_at: null,
    client_name: null,
    client_version: null,
    client_kind: null,
    scope_edit_supported: false,
    platform: null,
    ip: null,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function serve(
  options: {
    signedOut?: boolean;
    /** Flipped by a test to say the emailed link was used in another tab. */
    auth?: { signedIn: boolean };
    /** The sources the account has; one by default, because `[]` is the Vault `/start` is for. */
    sources?: DashboardConnectionsResponseWire["connections"];
    /** The computers there already are. */
    devices?: DashboardDeviceWire[];
    /** The devices read does not answer until this settles. */
    devicesGate?: Promise<void>;
  } = {},
) {
  const state: DashboardDevicesResponseWire = { devices: options.devices ?? [], setup_codes: [] };
  const mints: unknown[] = [];
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === `${AUTH_BASE_PATH}/session`) {
      const signedOut = options.auth ? !options.auth.signedIn : options.signedOut;
      return Promise.resolve(signedOut ? json({ error: "unauthenticated", message: "No session" }, 401) : json(SESSION));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/account`) {
      return Promise.resolve(
        json({ email: "mikhail@example.com", connected_since: "2026-08-01T00:00:00.000Z", analytics_objected_at: null, plan_choice_completed_at: "2026-08-01T00:00:00.000Z" }),
      );
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/connections`) {
      return Promise.resolve(json({ plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: options.sources ?? [ONE_SOURCE] }),
      );
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/devices` && method === "GET") {
      return (options.devicesGate ?? Promise.resolve()).then(() => json(state));
    }
    if (path === EMAIL_SIGN_IN_REQUEST_PATH && method === "POST") return Promise.resolve(json({ sent: true }));
    if (path === `${DASHBOARD_API_BASE_PATH}/setup-codes` && method === "POST") {
      mints.push(JSON.parse(String(init?.body)));
      return Promise.resolve(json({ code: CODE, expires_at: "2099-01-01T00:00:00.000Z", sources: ALL_CONNECTIONS }));
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  });
  return { state, mints };
}

function open(entry: string, options: { strict?: boolean } = {}) {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [entry] }) });
  // The handler `main.tsx` installs. Without it a test sees a `401` the real app never lets through:
  // there, the handler clears the cache first and the layout's session read is cancelled instead.
  stopListening = onSessionEnded(() => handleSessionEnded(queryClient, router));
  const app = (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  render(options.strict ? <StrictMode>{app}</StrictMode> : app);
  return router;
}

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, String(value)),
  };
}

const assign = vi.fn();
let stopListening: () => void = () => {};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubEnv("VITE_MOAT8_CLIENT_FLAVOR", "dev");
  vi.stubGlobal("location", { ...globalThis.location, origin: "https://vault.example.test", assign });
  assign.mockClear();
  document.cookie = "session_csrf=a-token-for-the-double-submit";
});

afterEach(() => {
  stopListening();
  stopListening = () => {};
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the desktop app's page", () => {
  it("retains the Mac title on the sign-in screen when the query has been dropped", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    serve({ signedOut: true });
    open("/app/connect?platform=darwin");
    expect(await screen.findByText("Sign in to connect this Mac")).toBeTruthy();
  });
  it("says who is signed in, takes the name the app sent, and offers one Connect", async () => {
    serve();
    open("/connect?name=Studio%20Mac");

    expect(await screen.findByText(/Signed in as mikhail@example\.com/)).toBeTruthy();
    expect((screen.getByLabelText(copy.deviceNew.nameLabel) as HTMLInputElement).value).toBe("Studio Mac");
    expect(screen.getByRole("button", { name: copy.connectApp.connect })).toBeTruthy();
    // None of `/devices/new`'s dashboard furniture.
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("falls back to a name when the app sent none", async () => {
    serve();
    open("/connect");

    await screen.findByRole("button", { name: copy.connectApp.connect });
    expect((screen.getByLabelText(copy.deviceNew.nameLabel) as HTMLInputElement).value).toBe(copy.connectApp.defaultName("computer"));
  });

  it("Connect mints, hands the code to dev's app, and offers to open it again", async () => {
    const { mints } = serve();
    open("/connect?name=Studio%20Mac");

    fireEvent.click(await screen.findByRole("button", { name: copy.connectApp.connect }));

    const link = `moat8vault-dev://enroll?code=${CODE}`;
    await waitFor(() => expect(assign).toHaveBeenCalledWith(link));
    expect(mints).toEqual([{ device_name: "Studio Mac", sources: ALL_CONNECTIONS }]);
    expect(screen.getByText(copy.connectApp.openingTitle)).toBeTruthy();
    expect(screen.getByRole("link", { name: copy.connectApp.openAgain }).getAttribute("href")).toBe(link);
    // The last resort stays: the code, to paste by hand.
    expect(screen.getByText(CODE)).toBeTruthy();
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("says Connected once the computer shows up in the Vault", async () => {
    const { state } = serve();
    open("/connect?name=Studio%20Mac");

    fireEvent.click(await screen.findByRole("button", { name: copy.connectApp.connect }));
    await screen.findByText(copy.connectApp.openingTitle);
    state.devices = [device(ARRIVED)];

    expect(await screen.findByText(copy.connectApp.connectedTitle, {}, { timeout: 8_000 })).toBeTruthy();
    expect(screen.queryByText(CODE)).toBeNull();
    // A Vault with a source has nothing left to do here.
    expect(screen.getByText(copy.connectApp.connectedLine("computer"))).toBeTruthy();
    expect(screen.getByRole("link", { name: copy.connectApp.toSources })).toBeTruthy();
  }, 10_000);

  it("with no source yet, Connected points to connecting one", async () => {
    const { state } = serve({ sources: [] });
    open("/connect?name=Studio%20Mac");

    fireEvent.click(await screen.findByRole("button", { name: copy.connectApp.connect }));
    await screen.findByText(copy.connectApp.openingTitle);
    state.devices = [device(ARRIVED)];

    await screen.findByText(copy.connectApp.connectedTitle, {}, { timeout: 8_000 });
    expect(screen.getByRole("link", { name: copy.connectApp.toNewSource }).getAttribute("href")).toBe(
      `${APP_BASE_PATH}/sources/new`,
    );
    expect(screen.getByText(copy.connectApp.connectedNoSourceLine("computer"))).toBeTruthy();
    expect(screen.queryByText(copy.connectApp.connectedLine("computer"))).toBeNull();
    expect(screen.queryByText(/close this tab/i)).toBeNull();
  }, 10_000);

  it("an account that already has computers is not told Connected by an old one", async () => {
    // The devices read is slow: the page cannot yet know which computers were there before Connect.
    let answer = () => {};
    const gate = new Promise<void>((resolve) => (answer = resolve));
    serve({ devices: [device(EXISTING)], devicesGate: gate });
    open("/connect?name=Studio%20Mac");

    await screen.findByText(/Signed in as mikhail@example\.com/);
    // Until it answers there is nothing to compare an arrival with, so Connect is not on offer.
    const early = screen.queryByRole("button", { name: copy.connectApp.connect }) as HTMLButtonElement | null;
    expect(early === null || early.disabled).toBe(true);

    answer();
    const connect = await screen.findByRole("button", { name: copy.connectApp.connect });
    await waitFor(() => expect((connect as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(connect);
    await screen.findByText(copy.connectApp.openingTitle);

    // One poll later it is still just the old computer.
    await new Promise((resolve) => setTimeout(resolve, FAST_POLL_MS + 1_000));
    expect(screen.getByText(copy.connectApp.openingTitle)).toBeTruthy();
    expect(screen.queryByText(copy.connectApp.connectedTitle)).toBeNull();
    expect(screen.getByText(CODE)).toBeTruthy();
  }, 15_000);

  it("hands the code to the app once, also where React runs effects twice", async () => {
    serve();
    open("/connect?name=Studio%20Mac", { strict: true });

    fireEvent.click(await screen.findByRole("button", { name: copy.connectApp.connect }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(`moat8vault-dev://enroll?code=${CODE}`));
    await screen.findByText(copy.connectApp.openingTitle);
    expect(assign).toHaveBeenCalledTimes(1);
  });
});

describe("signing in on the way to the app's page", () => {
  it("comes back to /connect after the sign-in, and only to /connect", async () => {
    serve({ signedOut: true });
    const router = open("/app/connect?name=Studio%20Mac");
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(JSON.parse(sessionStorage.getItem(STEP_UP_RESUME_KEY) ?? "null")).toEqual({ path: "/connect", intent: "connect-app" });
    cleanup();

    // Back from Google: the server lands every sign-in on `/`, and the key puts the person back.
    serve();
    open("/");
    expect(await screen.findByRole("button", { name: copy.connectApp.connect })).toBeTruthy();
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).toBeNull();
  });

  it("a validated step-up return keeps a brand-new Account on its intended screen", async () => {
    // Every validated one-shot step-up intent now precedes generic first-run onboarding.
    sessionStorage.setItem(STEP_UP_RESUME_KEY, JSON.stringify({ path: "/devices/new", intent: "mint-setup-code" }));
    serve({ sources: [] });
    const router = open("/");

    await waitFor(() => expect(router.state.location.pathname).toBe("/devices/new"));
  });

  it("an email sign-in finished in another tab carries this one on to /connect", async () => {
    const auth = { signedIn: false };
    serve({ auth });
    const router = open("/app/connect?name=Studio%20Mac");
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));

    fireEvent.change(screen.getByLabelText(copy.signInEmail.emailLabel), { target: { value: "mikhail@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: copy.signInEmail.submit }));
    await screen.findByRole("status");

    // At least one look comes back *not yet* (a `401`) before the link is used: that answer must not
    // reset this screen or drop the key.
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(screen.getByRole("status")).toBeTruthy();

    // The link is opened and used in another tab: the cookie is shared, this tab only has to notice.
    auth.signedIn = true;
    expect(await screen.findByRole("button", { name: copy.connectApp.connect }, { timeout: 8_000 })).toBeTruthy();
  }, 20_000);

  it("asks to sign in, or takes a code already in hand straight to the app", async () => {
    serve({ signedOut: true });
    open("/app/connect?name=Studio%20Mac");

    expect(await screen.findByText(copy.connectApp.signInTitle("computer"))).toBeTruthy();
    // Not "you were signed out": somebody coming from the app may never have been signed in here.
    expect(screen.queryByText(copy.signIn.reason.signed_out)).toBeNull();

    const field = screen.getByLabelText(copy.connectApp.haveCodeLabel);
    fireEvent.change(field, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: copy.connectApp.haveCodeOpen }));
    expect(screen.getByText(copy.connectApp.haveCodeInvalid)).toBeTruthy();
    expect(field.getAttribute("aria-describedby")).toBe("have-setup-code-error");
    expect(assign).not.toHaveBeenCalled();

    // Typing again takes the complaint away until the next press.
    fireEvent.change(field, { target: { value: "hello!" } });
    expect(screen.queryByText(copy.connectApp.haveCodeInvalid)).toBeNull();
    expect(field.getAttribute("aria-describedby")).toBeNull();

    fireEvent.change(field, { target: { value: " m8 hfss hkqe sxd4 " } });
    fireEvent.click(screen.getByRole("button", { name: copy.connectApp.haveCodeOpen }));
    expect(assign).toHaveBeenCalledWith(`moat8vault-dev://enroll?code=${CODE}`);
  });

  it("the plain sign-in screen offers no code field", async () => {
    serve({ signedOut: true });
    open("/devices");

    expect(await screen.findByText(copy.signIn.title)).toBeTruthy();
    expect(screen.queryByLabelText(copy.connectApp.haveCodeLabel)).toBeNull();
  });

  it("writes nothing for any other page", async () => {
    serve({ signedOut: true });
    const router = open("/devices");
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).toBeNull();
  });
});
