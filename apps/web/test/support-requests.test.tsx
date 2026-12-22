// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { SupportRequestResponseWire, SupportRequestsResponseWire } from "@moat8/contract";
import { copy } from "../src/copy.js";
import { supportEmail } from "../src/support/api.js";
import { json, renderHelp } from "./help-harness.js";

const BASE = "/assistant/support/requests";
const HISTORY_ROUTE = "GET /assistant/history?session_id=app";

const LIST: SupportRequestsResponseWire = {
  requests: [
    {
      key: "SUP-12",
      type: "problem",
      summary: "Drive files stopped arriving",
      state: "awaiting_you",
      created_at: "2026-09-27T20:15:00.000Z",
      updated_at: "2026-09-28T09:18:00.000Z",
    },
    {
      key: "SUP-9",
      type: "question",
      summary: "How do I add a second computer",
      state: "resolved",
      created_at: "2026-09-20T10:00:00.000Z",
      updated_at: "2026-09-21T10:00:00.000Z",
    },
  ],
};

const THREAD: SupportRequestResponseWire = {
  ...LIST.requests[0]!,
  messages: [
    {
      from: "you",
      at: "2026-09-27T20:15:00.000Z",
      body: [{ type: "paragraph", content: [{ text: "Nothing new since Friday. <img src=x>" }] }],
    },
    {
      from: "support",
      author_name: "Polina Kay",
      at: "2026-09-28T09:18:00.000Z",
      body: [
        {
          type: "paragraph",
          content: [
            { text: "Please follow " },
            { text: "these steps", href: "https://vault.example.test/help/drive" },
            { text: " and not " },
            { text: "this one", href: "javascript:alert(1)" },
            { text: "." },
          ],
        },
        { type: "list", ordered: true, items: [[{ type: "paragraph", content: [{ text: "Reconnect", marks: ["strong"] }] }]] },
      ],
    },
    // `author_name` is optional on the wire: the team speaking as itself.
    { from: "support", at: "2026-09-28T10:00:00.000Z", body: [{ type: "paragraph", content: [{ text: "Any news?" }] }] },
  ],
};

/** Today's assistant conversation: one question, answered — what *Did not help?* follows. */
const HISTORY = {
  messages: [
    { role: "user", content: "Why is Gmail not arriving?" },
    { role: "assistant", content: "Reconnect it on the Sources screen." },
  ],
};

type Handler = (init: RequestInit | undefined) => Response | Promise<Response>;

/** An answer held back until the test lets it go — the server that is slow at the wrong moment. */
function held() {
  let release!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => (release = resolve));
  return { promise, release };
}

function fetchCalls(method: string, path: string) {
  return vi.mocked(globalThis.fetch).mock.calls.filter(([input, init]) => String(input) === path && (init?.method ?? "GET") === method);
}

const calls = (method: string, path: string): number => fetchCalls(method, path).length;

/** Routes by `METHOD path`; anything unrouted is the router's `404`, as it would be in production. */
function serve(handlers: Record<string, Handler>) {
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const handler = handlers[`${init?.method ?? "GET"} ${String(input)}`];
    return Promise.resolve(handler ? handler(init) : new Response("", { status: 404 }));
  });
}

function sentBody(method: string, path: string): unknown {
  const call = fetchCalls(method, path)[0];
  return call ? JSON.parse(String(call[1]?.body)) : undefined;
}

async function openRequestsTab() {
  await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));
  await act(async () => fireEvent.click(screen.getByRole("tab", { name: copy.support.tab })));
}

async function openThread() {
  await openRequestsTab();
  await act(async () => fireEvent.click(await screen.findByRole("button", { name: /Drive files stopped arriving/ })));
}

function fillRequest(subject: string, message: string) {
  fireEvent.change(screen.getByRole("textbox", { name: copy.support.form.subject }), { target: { value: subject } });
  fireEvent.change(screen.getByRole("textbox", { name: copy.support.form.message }), { target: { value: message } });
}

beforeEach(() => {
  document.cookie = "session_csrf=nonce.mac";
  vi.stubGlobal("fetch", vi.fn());
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the requests list", () => {
  it("shows the person's requests with their state", async () => {
    serve({ [`GET ${BASE}`]: () => json(LIST), [HISTORY_ROUTE]: () => json({ messages: [] }) });
    renderHelp();
    await openRequestsTab();

    const drive = await screen.findByRole("button", { name: /Drive files stopped arriving/ });
    expect(drive.textContent).toContain(copy.support.states.awaiting_you);
    expect(screen.getByRole("button", { name: /second computer/ }).textContent).toContain(copy.support.states.resolved);
    // The tab and its panel name each other.
    expect(screen.getByRole("tabpanel", { name: copy.support.tab })).toBeTruthy();
  });

  it("asks again each time the tab is shown, so a new answer is not hidden behind an old list", async () => {
    serve({ [`GET ${BASE}`]: () => json(LIST) });
    renderHelp();
    await openRequestsTab();
    await screen.findByRole("button", { name: /Drive files stopped arriving/ });
    expect(calls("GET", BASE)).toBe(1);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.close })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));
    expect(calls("GET", BASE)).toBe(2);

    await act(async () => fireEvent.click(screen.getByRole("tab", { name: copy.assistant.tab })));
    await act(async () => fireEvent.click(screen.getByRole("tab", { name: copy.support.tab })));
    expect(calls("GET", BASE)).toBe(3);
  });

  it("puts focus on the tab when the launcher reopens the panel on it", async () => {
    serve({ [`GET ${BASE}`]: () => json(LIST) });
    renderHelp();
    await openRequestsTab();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.close })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));

    expect(document.activeElement).toBe(screen.getByRole("tab", { name: copy.support.tab }));
  });

  it("invites a first request when there is none", async () => {
    serve({ [`GET ${BASE}`]: () => json({ requests: [] }) });
    renderHelp();
    await openRequestsTab();

    expect(await screen.findByText(copy.support.empty)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.support.newRequest })).toBeTruthy();
  });

  // `503` is the service saying so; `502` and `504` are the router finding it down.
  it.each([502, 503, 504])("names the address to write to when support cannot be reached (%i)", async (status) => {
    serve({ [`GET ${BASE}`]: () => json({ error: "request_failed", message: "jsm down" }, status) });
    renderHelp();
    await openRequestsTab();

    // A `5xx` is worth asking again, so the sentence has *Try again* beside it.
    expect((await screen.findByRole("alert")).textContent).toContain(copy.support.unavailable(supportEmail()));
  });
});

describe("one request", () => {
  it("shows one status line, names the agent, and links only what is safe to link", async () => {
    serve({ [`GET ${BASE}`]: () => json(LIST), [`GET ${BASE}/SUP-12`]: () => json(THREAD) });
    renderHelp();
    await openThread();

    const thread = await screen.findByRole("article", { name: "Drive files stopped arriving" });
    expect(within(thread).getByRole("heading", { level: 2, name: "Drive files stopped arriving" })).toBeTruthy();
    const status = within(thread).getByText(/SUP-12/);
    expect(status.textContent).toContain(copy.support.states.awaiting_you);
    expect(status.textContent).toContain("SUP-12");
    expect(status.textContent).toContain(copy.support.types.problem);

    expect(within(thread).getByText(`Polina Kay · ${copy.support.team}`)).toBeTruthy();
    expect(within(thread).getByText("PK").getAttribute("aria-hidden")).toBe("true");
    // No name, no badge and no dangling separator: the team alone.
    expect(within(thread).getByText(copy.support.team)).toBeTruthy();
    expect(thread.querySelectorAll("[aria-hidden]").length).toBe(1);

    const link = within(thread).getByRole("link", { name: "these steps" });
    expect(link.getAttribute("href")).toBe("https://vault.example.test/help/drive");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    // A scheme outside the allowlist is text, never a link.
    expect(within(thread).queryByRole("link", { name: "this one" })).toBeNull();
    expect(thread.textContent).toContain("and not this one.");
    // Text is text: the tag arrives as characters.
    expect(thread.querySelector("img")).toBeNull();
    expect(thread.textContent).toContain("<img src=x>");
    expect(thread.querySelector("ol strong")?.textContent).toBe("Reconnect");

    expect(within(thread).getByText(copy.support.replyByEmail)).toBeTruthy();
  });

  it("posts a reply and reloads the conversation", async () => {
    let reads = 0;
    serve({
      [`GET ${BASE}`]: () => json(LIST),
      [`GET ${BASE}/SUP-12`]: () => (reads++, json(THREAD)),
      [`POST ${BASE}/SUP-12/messages`]: () => new Response(null, { status: 204 }),
    });
    renderHelp();
    await openThread();

    const reply = await screen.findByRole("textbox", { name: copy.support.replyLabel });
    fireEvent.change(reply, { target: { value: "Done, still nothing." } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.send })));

    expect(sentBody("POST", `${BASE}/SUP-12/messages`)).toEqual({ body: "Done, still nothing." });
    expect((reply as HTMLTextAreaElement).value).toBe("");
    expect(reads).toBe(2);
  });

  it("keeps words typed while the last reply was still sending", async () => {
    const answer = held();
    serve({
      [`GET ${BASE}`]: () => json(LIST),
      [`GET ${BASE}/SUP-12`]: () => json(THREAD),
      [`POST ${BASE}/SUP-12/messages`]: () => answer.promise,
    });
    renderHelp();
    await openThread();

    const reply = (await screen.findByRole("textbox", { name: copy.support.replyLabel })) as HTMLTextAreaElement;
    fireEvent.change(reply, { target: { value: "Done, still nothing." } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.send })));
    fireEvent.change(reply, { target: { value: "Also: the laptop is on." } });
    await act(async () => answer.release(new Response(null, { status: 204 })));

    expect(reply.value).toBe("Also: the laptop is on.");
  });

  it("says a request cannot be opened when a reply finds it gone, keeps the reply, and drops the error once it changes", async () => {
    serve({
      [`GET ${BASE}`]: () => json(LIST),
      [`GET ${BASE}/SUP-12`]: () => json(THREAD),
      [`POST ${BASE}/SUP-12/messages`]: () => new Response("", { status: 404 }),
    });
    renderHelp();
    await openThread();

    const reply = (await screen.findByRole("textbox", { name: copy.support.replyLabel })) as HTMLTextAreaElement;
    fireEvent.change(reply, { target: { value: "Done, still nothing." } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.send })));

    expect((await screen.findByRole("alert")).textContent).toBe(copy.support.notFound);
    expect(reply.value).toBe("Done, still nothing.");

    fireEvent.change(reply, { target: { value: "Done, still nothing. Anyone?" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the keyboard in the panel as the screens change under it", async () => {
    serve({ [`GET ${BASE}`]: () => json(LIST), [`GET ${BASE}/SUP-12`]: () => json(THREAD) });
    renderHelp();
    await openThread();

    const back = screen.getByRole("button", { name: new RegExp(copy.support.back) });
    expect(document.activeElement).toBe(back);
    await act(async () => fireEvent.click(back));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: copy.support.newRequest }));

    // Focus still inside the panel is what lets Escape reach it.
    await act(async () => fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
    expect(screen.getByRole("button", { name: copy.assistant.launcher })).toBeTruthy();
  });

  it("says a request cannot be opened without claiming support is down", async () => {
    serve({ [`GET ${BASE}`]: () => json(LIST), [`GET ${BASE}/SUP-12`]: () => json({ error: "not_found", message: "no" }, 404) });
    renderHelp();
    await openThread();

    expect((await screen.findByRole("alert")).textContent).toBe(copy.support.notFound);
    expect(screen.queryByText(copy.support.unavailable(supportEmail()))).toBeNull();
  });
});

describe("a new request", () => {
  it("posts exactly what was typed and opens its conversation", async () => {
    serve({
      [`GET ${BASE}`]: () => json({ requests: [] }),
      [`POST ${BASE}`]: () => json({ key: "SUP-13" }),
      [`GET ${BASE}/SUP-13`]: () => json({ ...THREAD, key: "SUP-13", summary: "Slack is empty", messages: [] }),
    });
    renderHelp();
    await openRequestsTab();
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: copy.support.newRequest })));

    fireEvent.change(screen.getByRole("combobox", { name: copy.support.form.type }), { target: { value: "question" } });
    fillRequest("Slack is empty", "No channels.");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.support.form.submit })));

    expect(sentBody("POST", BASE)).toEqual({
      type: "question",
      summary: "Slack is empty",
      message: "No channels.",
      context: { page: window.location.pathname },
      include_chat: false,
    });
    expect(await screen.findByRole("article", { name: "Slack is empty" })).toBeTruthy();
  });

  it("keeps what was typed when support cannot be reached", async () => {
    serve({
      [`GET ${BASE}`]: () => json({ requests: [] }),
      [`POST ${BASE}`]: () => json({ error: "request_failed", message: "jsm down" }, 503),
    });
    renderHelp();
    await openRequestsTab();
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: copy.support.newRequest })));

    fillRequest("Slack is empty", "No channels.");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.support.form.submit })));

    expect(await screen.findByText(copy.support.unavailable(supportEmail()))).toBeTruthy();
    expect((screen.getByRole("textbox", { name: copy.support.form.subject }) as HTMLInputElement).value).toBe("Slack is empty");
    expect((screen.getByRole("textbox", { name: copy.support.form.message }) as HTMLTextAreaElement).value).toBe("No channels.");
  });

  it("stays on the form open now when the answer to a cancelled one arrives late", async () => {
    const answer = held();
    serve({ [`GET ${BASE}`]: () => json({ requests: [] }), [`POST ${BASE}`]: () => answer.promise });
    renderHelp();
    await openRequestsTab();
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: copy.support.newRequest })));
    fillRequest("Slack is empty", "No channels.");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.support.form.submit })));

    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.support.form.cancel })));
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: copy.support.newRequest })));
    fireEvent.change(screen.getByRole("textbox", { name: copy.support.form.subject }), { target: { value: "Another thing" } });
    await act(async () => answer.release(json({ key: "SUP-13" })));

    expect((screen.getByRole("textbox", { name: copy.support.form.subject }) as HTMLInputElement).value).toBe("Another thing");
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("survives switching tabs and closing the panel, and the launcher reopens it where it was", async () => {
    serve({ [`GET ${BASE}`]: () => json({ requests: [] }), [HISTORY_ROUTE]: () => json({ messages: [] }) });
    renderHelp();
    await openRequestsTab();
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: copy.support.newRequest })));
    fireEvent.change(screen.getByRole("textbox", { name: copy.support.form.subject }), { target: { value: "Half written" } });

    await act(async () => fireEvent.click(screen.getByRole("tab", { name: copy.assistant.tab })));
    await act(async () => fireEvent.click(screen.getByRole("tab", { name: copy.support.tab })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.close })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));

    expect(screen.getByRole("tab", { name: copy.support.tab }).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByRole("textbox", { name: copy.support.form.subject }) as HTMLInputElement).value).toBe("Half written");
  });
});

describe("from the assistant to a person", () => {
  it("opens a form that already knows the question and shares the conversation", async () => {
    serve({
      [HISTORY_ROUTE]: () => json(HISTORY),
      [`GET ${BASE}`]: () => json({ requests: [] }),
      [`POST ${BASE}`]: () => json({ key: "SUP-14" }),
      [`GET ${BASE}/SUP-14`]: () => json({ ...THREAD, key: "SUP-14", summary: "Why is Gmail not arriving?", messages: [] }),
    });
    renderHelp();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));

    await act(async () => fireEvent.click(await screen.findByRole("button", { name: copy.support.escalate })));

    expect(screen.getByRole("tab", { name: copy.support.tab }).getAttribute("aria-selected")).toBe("true");
    const subject = screen.getByRole("textbox", { name: copy.support.form.subject }) as HTMLInputElement;
    expect(subject.value).toBe("Why is Gmail not arriving?");
    // The button that was pressed is gone; the keyboard lands where the next words go.
    expect(document.activeElement).toBe(subject);
    const share = screen.getByRole("checkbox", { name: copy.support.form.includeChat }) as HTMLInputElement;
    expect(share.checked).toBe(true);

    fireEvent.change(screen.getByRole("textbox", { name: copy.support.form.message }), { target: { value: "Still nothing." } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.support.form.submit })));
    expect(sentBody("POST", BASE)).toMatchObject({ summary: "Why is Gmail not arriving?", include_chat: true });
  });

  it("puts the question on one line, as a subject has to be", async () => {
    serve({
      [HISTORY_ROUTE]: () =>
        json({ messages: [{ role: "user", content: "Gmail stopped.\n\nNothing since Friday." }, HISTORY.messages[1]] }),
      [`GET ${BASE}`]: () => json({ requests: [] }),
      [`POST ${BASE}`]: () => json({ key: "SUP-14" }),
    });
    renderHelp();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: copy.support.escalate })));

    fireEvent.change(screen.getByRole("textbox", { name: copy.support.form.message }), { target: { value: "Still nothing." } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.support.form.submit })));
    expect(sentBody("POST", BASE)).toMatchObject({ summary: "Gmail stopped. Nothing since Friday." });
  });

  it("brings back a request already half written instead of starting over", async () => {
    serve({
      [HISTORY_ROUTE]: () => json(HISTORY),
      [`GET ${BASE}`]: () => json({ requests: [] }),
    });
    renderHelp();
    await openRequestsTab();
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: copy.support.newRequest })));
    fireEvent.change(screen.getByRole("textbox", { name: copy.support.form.message }), { target: { value: "Half written" } });

    await act(async () => fireEvent.click(screen.getByRole("tab", { name: copy.assistant.tab })));
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: copy.support.escalate })));

    expect(screen.getByRole("tab", { name: copy.support.tab }).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByRole("textbox", { name: copy.support.form.message }) as HTMLTextAreaElement).value).toBe("Half written");
  });
});
