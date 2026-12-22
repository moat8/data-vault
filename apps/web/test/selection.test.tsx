// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  type BrowseResponseWire,
  type ConnectionWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **Choosing what to collect**.
 *
 * Four rules live here and none of them is visible by reading one function:
 *
 * 1. **It is offered after connecting and never before.** `ConnectService.browse` demands `active`
 *    and a live Credential, so a tree on any other state is a screen full of `409`s.
 * 2. **`selected_via_ancestor` is ticked and locked.** A folder means its subtree, now and later; a
 *    child of a picked folder is included and cannot be individually unpicked, and rendering it as
 *    an ordinary unticked box would be a control that silently does nothing.
 * 3. **Save sends the whole configuration document.** `PUT` and not `PATCH` — the server never
 *    merges into a `jsonb` bag whose shape it does not know — so a key this screen has never heard
 *    of has to survive the round trip.
 * 4. **A selected id the provider no longer answers for is kept and reported, never dropped.**
 *    Dropping it would mean a folder restored from the trash never comes back.
 */

const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000003";

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

function aCard(state: "active" | "needs_reconnect" = "active") {
  return {
    id: CONNECTION_ID,
    source_type: "google_drive",
    source_name: "Google Drive",
    account_label: "person@example.test",
    via_bastion: false,
    tariff_paused: false,
    state,
    last_read_at: null,
    last_read_failed_at: null,
    file_count: 0,
  };
}

/**
 * ⚠ **`shelf` is a key this screen has never heard of**, and it is here on purpose: a `PUT` that
 * dropped it would be the silent half-merge the contract refuses.
 */
function aConfigView(over: Partial<ConnectionWire> = {}): ConnectionWire {
  return {
    id: CONNECTION_ID,
    source_type: "google_drive",
    state: "active",
    provider_account_id: "person@example.test",
    tariff_paused: false,
    connected_at: new Date().toISOString(),
    config: { selection: ["work", "ghost"], shelf: "left" },
    granted_scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    sync_mode: "incremental",
    sync_mode_reason: null,
    last_full_read_at: null,
    cursor_reset: null,
    supports_browse: true,
    notices: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...over,
  };
}

const ROOTS: BrowseResponseWire = {
  nodes: [{ id: "root", name: "My Drive", kind: "root", has_children: true, selected: false, selected_via_ancestor: false, settings: [] }],
  next_page_token: null,
  // The id in `config.selection` that the provider no longer answers for.
  unresolvable: ["ghost"],
};

const UNDER_ROOT: BrowseResponseWire = {
  nodes: [
    { id: "work", name: "Work", kind: "folder", has_children: true, selected: true, selected_via_ancestor: false, settings: [] },
    { id: "photos", name: "Photos", kind: "folder", has_children: false, selected: false, selected_via_ancestor: false, settings: [] },
  ],
  next_page_token: null,
  unresolvable: [],
};

const UNDER_WORK: BrowseResponseWire = {
  nodes: [
    { id: "report", name: "Report", kind: "file", has_children: false, selected: false, selected_via_ancestor: true, settings: [] },
  ],
  next_page_token: null,
  unresolvable: [],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const DEVICES = `${DASHBOARD_API_BASE_PATH}/devices`;
const BROWSE = `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/browse`;
const CONFIG = `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}/config`;

/** Every request this screen makes, with the writes collected so the body can be read off. */
function serve(
  options: {
    view?: ConnectionWire;
    card?: ReturnType<typeof aCard>;
    saved?: ConnectionWire;
    roots?: BrowseResponseWire;
    underRoot?: BrowseResponseWire;
    underWork?: BrowseResponseWire;
  } = {},
) {
  const view = options.view ?? aConfigView();
  const written: unknown[] = [];

  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
    // `SetupNotice` reads this on `/sources/:id`. Answered rather than left to the 404
    // below, which the notice renders as nothing — a case would pass on its failure path.
    if (path === DEVICES) return Promise.resolve(json({ devices: [], setup_codes: [] }));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`)
      return Promise.resolve(json({ connection: options.card ?? aCard() }));
    if (path === CONFIG && init?.method === "PUT") {
      written.push(JSON.parse(String(init.body)));
      return Promise.resolve(json({ connection: options.saved ?? { ...view, sync_mode_reason: "selection_changed" } }));
    }
    if (path === CONFIG) return Promise.resolve(json(view));
    if (path === BROWSE) return Promise.resolve(json(options.roots ?? ROOTS));
    if (path === `${BROWSE}?node=root`) return Promise.resolve(json(options.underRoot ?? UNDER_ROOT));
    if (path === `${BROWSE}?node=work`) return Promise.resolve(json(options.underWork ?? UNDER_WORK));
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

describe("the tree is offered only where it can work", () => {
  it("is absent while the Source needs reconnecting", async () => {
    serve({ card: aCard("needs_reconnect") });
    renderApp();

    await screen.findByText(copy.sourceDetail.removeTitle);
    expect(screen.queryByText(copy.sourceDetail.chooseTitle)).toBeNull();
  });

  it("is absent for a Source that declares no tree of its own", async () => {
    serve({ view: aConfigView({ supports_browse: false }) });
    renderApp();

    await screen.findByText(copy.sourceDetail.removeTitle);
    expect(screen.queryByText(copy.sourceDetail.chooseTitle)).toBeNull();
  });
});

describe("what a person sees, and what they cannot untick", () => {
  it("says inheritance once, lists the roots, and opens a folder on demand", async () => {
    serve();
    renderApp();

    expect(await screen.findByText(copy.sourceDetail.chooseLede)).toBeTruthy();
    // Lazy: one node's children per call, so nothing under My Drive has been asked for yet.
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));

    expect(await screen.findByRole("checkbox", { name: "Work" })).toBeTruthy();
    expect((await screen.findByRole("checkbox", { name: "Work" })) as HTMLInputElement).toHaveProperty("checked", true);
    expect((screen.getByRole("checkbox", { name: "Photos" }) as HTMLInputElement).checked).toBe(false);
  });

  it("renders an inherited node ticked and locked, and says why", async () => {
    serve();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    fireEvent.click(await screen.findByRole("button", { name: "Work" }));

    const inherited = (await screen.findByRole("checkbox", { name: /Report/ })) as HTMLInputElement;
    expect(inherited.checked).toBe(true);
    // Locked rather than merely ticked: an ancestor is picked, so this cannot be unpicked on its own.
    expect(inherited.disabled).toBe(true);
    expect(screen.getByText(copy.sourceDetail.chooseIncluded)).toBeTruthy();
  });

  it("reports a selected thing the provider no longer answers for", async () => {
    serve();
    renderApp();

    expect(await screen.findByText(copy.sourceDetail.chooseUnresolvable(1))).toBeTruthy();
  });

  it("says what an empty selection means, rather than looking broken", async () => {
    serve({ view: aConfigView({ config: { selection: [] } }) });
    renderApp();

    expect(await screen.findByText(copy.sourceDetail.chooseEverything)).toBeTruthy();
    expect(screen.getByText(copy.sourceDetail.chooseEverythingHint)).toBeTruthy();
  });
});

/**
 * **The row shows it can open, and the tree shows it is working** [dashboard-ui-redesign]. A name
 * that only underlines on hover hid the disclosure, and a node that went quiet while it loaded read
 * as empty.
 */
describe("partial folder selection", () => {
  it("shows a mixed parent when only some children are selected, without selecting it", async () => {
    const written = serve();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    await screen.findByRole("checkbox", { name: "Work" });
    const parent = screen.getByRole("checkbox", { name: "My Drive" }) as HTMLInputElement;
    await waitFor(() => expect(parent.indeterminate).toBe(true));
    expect(parent.checked).toBe(false);
    expect(parent.getAttribute("aria-checked")).toBe("mixed");
    expect((screen.getByRole("checkbox", { name: "Photos" }) as HTMLInputElement).indeterminate).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.chooseSave }));
    await waitFor(() => expect(written).toHaveLength(1));
    expect((written[0] as { config: { selection: string[] } }).config.selection).toEqual(["work", "ghost"]);
  });

  it("keeps the mixed parent on collapse and clears it when the last selected child is unticked", async () => {
    serve();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    await screen.findByRole("checkbox", { name: "Work" });
    const parent = screen.getByRole("checkbox", { name: "My Drive" }) as HTMLInputElement;
    await waitFor(() => expect(parent.indeterminate).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "My Drive" }));
    expect(parent.indeterminate).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "My Drive" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Work" }));
    await waitFor(() => expect(parent.indeterminate).toBe(false));
    expect(parent.checked).toBe(false);
  });

  it("propagates a selected grandchild to both ancestors, even after collapsing the branch", async () => {
    serve({
      view: aConfigView({ config: { selection: ["report"] } }),
      underWork: { ...UNDER_WORK, nodes: UNDER_WORK.nodes.map((node) => ({ ...node, selected: true, selected_via_ancestor: false })) },
    });
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    fireEvent.click(await screen.findByRole("button", { name: "Work" }));
    await screen.findByRole("checkbox", { name: "Report" });
    const root = screen.getByRole("checkbox", { name: "My Drive" }) as HTMLInputElement;
    const work = screen.getByRole("checkbox", { name: "Work" }) as HTMLInputElement;
    await waitFor(() => expect(root.indeterminate && work.indeterminate).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: "Work" }));
    expect(root.indeterminate && work.indeterminate).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Work" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Report" }));
    await waitFor(() => expect(root.indeterminate || work.indeterminate).toBe(false));
  });

  it("clicks a mixed parent into an explicit whole-subtree pick and updates inherited descendants before saving", async () => {
    const written = serve();
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    await screen.findByRole("checkbox", { name: "Work" });
    const parent = screen.getByRole("checkbox", { name: "My Drive" }) as HTMLInputElement;
    await waitFor(() => expect(parent.indeterminate).toBe(true));
    fireEvent.click(parent);
    expect(parent.checked).toBe(true);
    expect(parent.indeterminate).toBe(false);
    const photos = screen.getByRole("checkbox", { name: /^Photos/ }) as HTMLInputElement;
    expect(photos.checked && photos.disabled).toBe(true);

    fireEvent.click(parent);
    expect(parent.checked).toBe(false);
    expect(parent.indeterminate).toBe(false);
    expect(photos.checked || photos.disabled).toBe(false);
    expect((screen.getByRole("checkbox", { name: "Work" }) as HTMLInputElement).checked).toBe(false);
    // Clearing the subtree preserves an unknown id rather than guessing its parent.
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.chooseSave }));
    await waitFor(() => expect(written).toHaveLength(1));
    expect((written[0] as { config: { selection: string[] } }).config.selection).toEqual(["ghost"]);
  });

  it("clears explicit grandchildren in a collapsed subtree while preserving sibling and unknown picks", async () => {
    const written = serve({ view: aConfigView({ config: { selection: ["report", "photos", "ghost"] } }) });
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    fireEvent.click(await screen.findByRole("button", { name: "Work" }));
    await screen.findByRole("checkbox", { name: "Report" });
    const parent = screen.getByRole("checkbox", { name: "Work" }) as HTMLInputElement;
    await waitFor(() => expect(parent.indeterminate).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Work" }));

    const calls = vi.mocked(globalThis.fetch).mock.calls.length;
    fireEvent.click(parent);
    expect(parent.checked).toBe(true);
    fireEvent.click(parent);
    expect(parent.checked || parent.indeterminate).toBe(false);
    expect((screen.getByRole("checkbox", { name: "Photos" }) as HTMLInputElement).checked).toBe(true);
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(calls);

    fireEvent.click(screen.getByRole("button", { name: "Work" }));
    const child = await screen.findByRole("checkbox", { name: "Report" }) as HTMLInputElement;
    expect(child.checked || child.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.chooseSave }));
    await waitFor(() => expect(written).toHaveLength(1));
    expect((written[0] as { config: { selection: string[] } }).config.selection).toEqual(["photos", "ghost"]);
  });

  it("does not save an empty subtree selection as Everything", async () => {
    const written = serve({ view: aConfigView({ config: { selection: ["work"] } }) });
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    await screen.findByRole("checkbox", { name: "Work" });
    const parent = screen.getByRole("checkbox", { name: "My Drive" }) as HTMLInputElement;
    await waitFor(() => expect(parent.indeterminate).toBe(true));
    fireEvent.click(parent);
    fireEvent.click(parent);
    expect(parent.checked || parent.indeterminate).toBe(false);
    expect((screen.getByRole("button", { name: copy.sourceDetail.chooseSave }) as HTMLButtonElement).disabled).toBe(true);
    expect(written).toEqual([]);
  });

  it("does not keep a descendant locked by the saved overlay after its ancestor is unticked", async () => {
    serve();
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    fireEvent.click(await screen.findByRole("button", { name: "Work" }));
    const report = await screen.findByRole("checkbox", { name: /^Report/ }) as HTMLInputElement;
    expect(report.checked && report.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Work" }));
    expect(report.checked || report.disabled).toBe(false);
    fireEvent.click(report);
    await waitFor(() => expect((screen.getByRole("checkbox", { name: "Work" }) as HTMLInputElement).indeterminate).toBe(true));
  });

  it("remembers partial selection across Everything and Only what I pick without eagerly browsing children", async () => {
    serve();
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    await screen.findByRole("checkbox", { name: "Work" });
    await waitFor(() => expect((screen.getByRole("checkbox", { name: "My Drive" }) as HTMLInputElement).indeterminate).toBe(true));
    fireEvent.click(screen.getByRole("radio", { name: copy.sourceDetail.chooseEverything }));
    const childCalls = () => vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input).startsWith(`${BROWSE}?`)).length;
    const calls = childCalls();
    fireEvent.click(screen.getByRole("radio", { name: copy.sourceDetail.choosePicked }));
    const parent = await screen.findByRole("checkbox", { name: "My Drive" }) as HTMLInputElement;
    expect(parent.indeterminate).toBe(true);
    expect(childCalls()).toBe(calls);
  });

  it("includes selected children from later browse pages without confusing an unseen id with a child", async () => {
    const written = serve({
      view: aConfigView({ config: { selection: ["later", "ghost"] } }),
      underRoot: { ...UNDER_ROOT, next_page_token: "next" },
    });
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation((input, init) =>
      String(input) === `${BROWSE}?node=root&page_token=next`
        ? Promise.resolve(json({
            nodes: [{ id: "later", name: "Later", kind: "folder", has_children: false, selected: true, selected_via_ancestor: false, settings: [] }],
            next_page_token: null, unresolvable: [],
          }))
        : base(input, init),
    );
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    await screen.findByRole("checkbox", { name: "Work" });
    const parent = screen.getByRole("checkbox", { name: "My Drive" }) as HTMLInputElement;
    expect(parent.indeterminate).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.chooseMore }));
    await screen.findByRole("checkbox", { name: "Later" });
    await waitFor(() => expect(parent.indeterminate).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "My Drive" }));
    expect(parent.indeterminate).toBe(true);
    fireEvent.click(parent);
    fireEvent.click(parent);
    expect(parent.checked || parent.indeterminate).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.chooseSave }));
    await waitFor(() => expect(written).toHaveLength(1));
    expect((written[0] as { config: { selection: string[] } }).config.selection).toEqual(["ghost"]);
  });
});

describe("the tree's affordances", () => {
  /** Holds one browse path until released; everything else answers as `serve` does. */
  function hold(path: string) {
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(globalThis.fetch).mockImplementation((input, init) =>
      String(input) === path ? gate.then(() => base(input, init)) : base(input, init),
    );
    return release;
  }

  it("gives a folder a chevron that opens and closes it, and a leaf none", async () => {
    serve();
    renderApp();

    const chevron = await screen.findByRole("button", { name: copy.sourceDetail.chooseOpen("My Drive") });
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(chevron);

    expect(await screen.findByRole("checkbox", { name: "Photos" })).toBeTruthy();
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    expect(chevron.getAttribute("aria-label")).toBe(copy.sourceDetail.chooseClose("My Drive"));
    expect(screen.queryByRole("button", { name: copy.sourceDetail.chooseOpen("Photos") })).toBeNull();

    fireEvent.click(chevron);
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Photos" })).toBeNull());
  });

  it("shows a loading row while a node's children are on their way", async () => {
    serve();
    const release = hold(`${BROWSE}?node=root`);
    renderApp();

    const chevron = await screen.findByRole("button", { name: copy.sourceDetail.chooseOpen("My Drive") });
    fireEvent.click(chevron);
    // Scoped to My Drive's own item: other panels on this page may be loading too.
    const myDrive = within(chevron.closest("li")!);
    expect(await myDrive.findByText(copy.loading)).toBeTruthy();

    release();
    expect(await myDrive.findByRole("checkbox", { name: "Photos" })).toBeTruthy();
    expect(myDrive.queryByText(copy.loading)).toBeNull();
  });

  it("counts explicit picks in the tree's header", async () => {
    serve();
    renderApp();

    // `work` and `ghost` are stored; the unresolvable one is still a pick.
    expect(await screen.findByText(copy.sourceDetail.chooseSelectedCount(2))).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Photos" }));
    expect(screen.getByText(copy.sourceDetail.chooseSelectedCount(3))).toBeTruthy();
  });
});

/**
 * **Two explicit modes, not a sentence read off an empty tree** [feat/ui-improvements]. Which one is
 * checked is derived from what is stored, once; the tree only ever shows under *Only what I pick*,
 * and switching modes must not throw away a working set that has not been saved yet.
 */
describe("Everything vs Only what I pick", () => {
  it("opens on Everything for a stored empty selection, with no tree shown", async () => {
    serve({ view: aConfigView({ config: { selection: [] } }) });
    renderApp();

    const everything = (await screen.findByRole("radio", { name: copy.sourceDetail.chooseEverything })) as HTMLInputElement;
    const picked = screen.getByRole("radio", { name: copy.sourceDetail.choosePicked }) as HTMLInputElement;
    expect(everything.checked).toBe(true);
    expect(picked.checked).toBe(false);
    expect(screen.queryByRole("button", { name: "My Drive" })).toBeNull();
  });

  it("opens on Only what I pick for a stored non-empty selection, with the tree shown", async () => {
    serve();
    renderApp();

    const picked = (await screen.findByRole("radio", { name: copy.sourceDetail.choosePicked })) as HTMLInputElement;
    const everything = screen.getByRole("radio", { name: copy.sourceDetail.chooseEverything }) as HTMLInputElement;
    expect(picked.checked).toBe(true);
    expect(everything.checked).toBe(false);
    expect(await screen.findByRole("button", { name: "My Drive" })).toBeTruthy();
  });

  it("keeps the working set across a mode switch — the same ticks come back", async () => {
    serve();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    expect((await screen.findByRole("checkbox", { name: "Work" })) as HTMLInputElement).toHaveProperty("checked", true);

    // Switch away: the tree is gone, nothing was saved.
    fireEvent.click(screen.getByRole("radio", { name: copy.sourceDetail.chooseEverything }));
    expect(screen.queryByRole("button", { name: "My Drive" })).toBeNull();

    // Switch back: the tree redraws collapsed, but the same node is still ticked.
    fireEvent.click(screen.getByRole("radio", { name: copy.sourceDetail.choosePicked }));
    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    expect((await screen.findByRole("checkbox", { name: "Work" })) as HTMLInputElement).toHaveProperty("checked", true);
  });

  it("saves selection: [] from Everything mode, even with a working set still ticked underneath", async () => {
    const written = serve();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    await screen.findByRole("checkbox", { name: "Work" });
    fireEvent.click(screen.getByRole("radio", { name: copy.sourceDetail.chooseEverything }));
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.chooseSave }));

    await waitFor(() => expect(written).toHaveLength(1));
    const body = written[0] as { config: { selection: string[] } };
    expect(body.config.selection).toEqual([]);
  });

  it("disables Save in Only what I pick with nothing ticked, and says why", async () => {
    serve({ view: aConfigView({ config: { selection: [] } }) });
    renderApp();

    fireEvent.click(await screen.findByRole("radio", { name: copy.sourceDetail.choosePicked }));

    const saveButton = screen.getByRole("button", { name: copy.sourceDetail.chooseSave }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    expect(screen.getByText(copy.sourceDetail.choosePickRequired)).toBeTruthy();
  });
});

/**
 * **The line under the picker, served data rather than authored English**. `selection_note` is `undefined` for every Source but Notion, so Drive's screen — this file's
 * default fixture — renders nothing for it.
 */
describe("the note under the picker", () => {
  const NOTE = "Only what you shared when connecting. Need more? Reconnect Notion.";

  it("renders the server's line when one is served", async () => {
    serve({ view: aConfigView({ selection_note: NOTE }) });
    renderApp();

    expect(await screen.findByText(NOTE)).toBeTruthy();
  });

  it("renders nothing for a Source that serves none, Drive included", async () => {
    serve();
    renderApp();

    await screen.findByText(copy.sourceDetail.chooseLede);
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});

/**
 * **Per-node settings ride the tree**. A node's settings
 * are enum selects beside its checkbox; the choices go back in `config.node_settings`, a list of
 * `{ node, key, value }`, in the same whole-document `PUT` as `selection`.
 */
describe("a node's settings, beside its checkbox [postgres-connector spec §9.4]", () => {
  const ORDER_BY = {
    key: "order_by",
    label: "Order by",
    options: [
      { value: "key", label: "Primary key" },
      { value: "created_at", label: "created_at" },
    ],
    value: "created_at",
  };
  const DIRECTION = {
    key: "direction",
    label: "Direction",
    options: [
      { value: "asc", label: "Ascending" },
      { value: "desc", label: "Descending" },
    ],
    value: "asc",
  };

  const relations = (orderBy: string): BrowseResponseWire => ({
    nodes: [
      {
        id: "public.orders",
        name: "orders",
        kind: "file",
        has_children: false,
        selected: true,
        selected_via_ancestor: false,
        settings: [{ ...ORDER_BY, value: orderBy }, DIRECTION],
      },
    ],
    next_page_token: null,
    unresolvable: [],
  });

  const withStored = (nodeSettings: unknown[]) =>
    aConfigView({ config: { selection: ["public.orders"], node_settings: nodeSettings, shelf: "left" } });

  it("shows a select per setting, holding the served value", async () => {
    serve({ view: withStored([{ node: "public.orders", key: "order_by", value: "created_at" }]), roots: relations("created_at") });
    renderApp();

    const orderBy = (await screen.findByRole("combobox", { name: "orders — Order by" })) as HTMLSelectElement;
    const direction = screen.getByRole("combobox", { name: "orders — Direction" }) as HTMLSelectElement;

    expect(orderBy.value).toBe("created_at");
    expect([...orderBy.options].map((option) => option.text)).toEqual(["Primary key", "created_at"]);
    expect(direction.value).toBe("asc");
    expect(screen.queryByText(copy.sourceDetail.chooseSettingGone("created_at"))).toBeNull();
  });

  it("⚠ shows a stored value that is no longer among the options as gone, and keeps it [§17 C38]", async () => {
    // A sort column dropped since it was picked. The server serves the stored value as it is; the
    // screen must neither pretend it is still there nor quietly swap it for the first option.
    serve({ view: withStored([{ node: "public.orders", key: "order_by", value: "dropped" }]), roots: relations("dropped") });
    renderApp();

    const orderBy = (await screen.findByRole("combobox", { name: "orders — Order by" })) as HTMLSelectElement;

    expect(orderBy.value).toBe("dropped");
    expect(orderBy.selectedOptions[0]?.text).toBe(copy.sourceDetail.chooseSettingGone("dropped"));
  });

  it("sends the choices in the same whole-document PUT, keeping entries it never showed, with no duplicates", async () => {
    const written = serve({
      view: withStored([
        { node: "public.orders", key: "order_by", value: "key" },
        // Two entries for one pair: the last wins, and a save writes one.
        { node: "public.orders", key: "order_by", value: "created_at" },
        // A relation this screen never browsed to: kept, like an unresolvable selection id.
        { node: "sales.invoices", key: "direction", value: "desc" },
      ]),
      roots: relations("created_at"),
    });
    renderApp();

    fireEvent.change(await screen.findByRole("combobox", { name: "orders — Direction" }), { target: { value: "desc" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.chooseSave }));

    await waitFor(() => expect(written).toHaveLength(1));
    const body = written[0] as { config: { selection: string[]; node_settings: unknown[]; shelf: string } };
    expect(body.config.shelf).toBe("left");
    expect(body.config.selection).toEqual(["public.orders"]);
    expect(body.config.node_settings).toEqual([
      { node: "public.orders", key: "order_by", value: "created_at" },
      { node: "sales.invoices", key: "direction", value: "desc" },
      { node: "public.orders", key: "direction", value: "desc" },
    ]);
  });

  it("adds no node_settings to the document of a Source that serves none", async () => {
    const written = serve();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.chooseSave }));

    await waitFor(() => expect(written).toHaveLength(1));
    expect(Object.keys((written[0] as { config: Record<string, unknown> }).config).sort()).toEqual(["selection", "shelf"]);
  });
});

describe("Save sends the whole document, and nothing is quietly dropped", () => {
  it("keeps a foreign key, keeps an unresolvable id, and adds what was ticked", async () => {
    const written = serve();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "My Drive" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Photos" }));
    fireEvent.click(screen.getByRole("button", { name: copy.sourceDetail.chooseSave }));

    await waitFor(() => expect(written).toHaveLength(1));
    const body = written[0] as { config: { selection: string[]; shelf: string } };

    // `shelf` is a key this screen never rendered. A `PATCH`-shaped write would have lost it.
    expect(body.config.shelf).toBe("left");
    // `ghost` is the unresolvable id: kept, in case the folder comes back out of the trash.
    expect([...body.config.selection].sort()).toEqual(["ghost", "photos", "work"]);
  });

  it("says the files go on the next sync, never that they are already gone", async () => {
    serve();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.chooseSave }));

    // The write deletes nothing: it sets a flag, and the next *read* reconciles. So the sentence
    // says *will go* — the files are still on the person's disk while they are reading it.
    expect(await screen.findByText(copy.sourceDetail.chooseSaved)).toBeTruthy();
  });

  it("says nothing of the kind when the server did not report a changed selection", async () => {
    serve({ saved: aConfigView({ sync_mode_reason: null }) });
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.chooseSave }));

    await waitFor(() => expect(screen.getByRole("button", { name: copy.sourceDetail.chooseSave })).toBeTruthy());
    expect(screen.queryByText(copy.sourceDetail.chooseSaved)).toBeNull();
  });

  it("stays put and says one sentence when the write fails [spec §11.1, §11.6]", async () => {
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const path = String(input);
      if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
      if (path === DEVICES) return Promise.resolve(json({ devices: [], setup_codes: [] }));
      if (path === `${DASHBOARD_API_BASE_PATH}/connections/${CONNECTION_ID}`) return Promise.resolve(json({ connection: aCard() }));
      if (path === CONFIG && init?.method === "PUT")
        return Promise.resolve(json({ error: "validation_failed", message: "no" }, 400));
      if (path === CONFIG) return Promise.resolve(json(aConfigView()));
      if (path === BROWSE) return Promise.resolve(json(ROOTS));
      return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    });

    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: copy.sourceDetail.chooseSave }));

    expect(await screen.findByText(copy.failure.sentence("validation_failed"))).toBeTruthy();
    expect(screen.queryByText(copy.sourceDetail.chooseSaved)).toBeNull();
  });
});
