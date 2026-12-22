// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onSessionEnded } from "../src/api/session-ended.js";
import { CSRF_HEADER } from "../src/api/csrf.js";
import { createAssistantChat } from "../src/assistant/chat.js";

/**
 * The help assistant's conversation over a stubbed `fetch`.
 * The server's side of these frames is the help assistant's `POST /chat`.
 */

function sse(...events: unknown[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const fetchMock = () => vi.mocked(globalThis.fetch);

beforeEach(() => {
  document.cookie = "session_csrf=nonce.mac";
  vi.stubGlobal("fetch", vi.fn());
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("asking", () => {
  it("streams the answer into one assistant message, under /assistant, with the CSRF echo", async () => {
    fetchMock().mockResolvedValueOnce(sse({ type: "token", text: "Open " }, { type: "token", text: "**Sources**." }, { type: "done" }));
    const chat = createAssistantChat();

    await chat.send("How do I add Gmail?");

    const [url, init] = fetchMock().mock.calls[0] ?? [];
    expect(url).toBe("/assistant/chat");
    expect((init?.headers as Record<string, string>)[CSRF_HEADER]).toBe("nonce.mac");
    expect(JSON.parse(String(init?.body))).toEqual({ session_id: "app", message: "How do I add Gmail?" });
    expect(chat.getState()).toEqual({
      status: "idle",
      failure: null,
      messages: [
        { id: expect.any(String), role: "user", content: "How do I add Gmail?" },
        { id: expect.any(String), role: "assistant", content: "Open **Sources**." },
      ],
    });
  });

  it("keeps nothing in browser storage", async () => {
    fetchMock().mockResolvedValueOnce(sse({ type: "token", text: "ok" }, { type: "done" }));
    await createAssistantChat().send("hi");
    expect(Object.keys(window.localStorage ?? {})).toEqual([]);
  });

  it("locks once the day's allowance is spent", async () => {
    fetchMock().mockResolvedValueOnce(sse({ type: "token", text: "last one" }, { type: "limit" }, { type: "done" }));
    const chat = createAssistantChat();
    await chat.send("q");
    expect(chat.getState().status).toBe("limited");

    await chat.send("another");
    expect(fetchMock()).toHaveBeenCalledTimes(1);
  });
});

describe("when an answer does not arrive", () => {
  it("drops the empty answer and retries the same question once, not twice on screen", async () => {
    fetchMock()
      .mockResolvedValueOnce(json({ error: "internal_error", message: "x", details: {} }, 502))
      .mockResolvedValueOnce(sse({ type: "token", text: "Now it works." }, { type: "done" }));
    const chat = createAssistantChat();

    await chat.send("Why no files?");
    expect(chat.getState().status).toBe("failed");
    expect(chat.getState().messages.map((m) => m.role)).toEqual(["user"]);

    await chat.retry();
    expect(chat.getState().status).toBe("idle");
    expect(chat.getState().messages.map((m) => m.content)).toEqual(["Why no files?", "Now it works."]);
  });

  it("keeps the partial answer and offers a retry when the stream stops before done", async () => {
    fetchMock()
      .mockResolvedValueOnce(sse({ type: "token", text: "Open Sou" }))
      .mockResolvedValueOnce(sse({ type: "token", text: "Open Sources." }, { type: "done" }));
    const chat = createAssistantChat();

    await chat.send("How?");
    expect(chat.getState().status).toBe("failed");
    expect(chat.getState().messages.map((m) => m.content)).toEqual(["How?", "Open Sou"]);

    await chat.retry();
    expect(chat.getState().status).toBe("idle");
    expect(chat.getState().messages.map((m) => m.content)).toEqual(["How?", "Open Sources."]);
  });

  it("says busy on a 429 and off on the router's 404", async () => {
    fetchMock().mockResolvedValueOnce(json({ type: "rate_limited" }, 429));
    const busy = createAssistantChat();
    await busy.send("q");
    expect(busy.getState().status).toBe("busy");

    fetchMock().mockResolvedValueOnce(new Response(null, { status: 404 }));
    const off = createAssistantChat();
    await off.send("q");
    expect(off.getState().status).toBe("off");
  });

  it("ends the session on a 401 from the router's session check", async () => {
    const ended = vi.fn();
    const stop = onSessionEnded(ended);
    fetchMock().mockResolvedValueOnce(json({ error: "unauthorized", message: "x", details: {} }, 401));
    await createAssistantChat().send("q");
    expect(ended).toHaveBeenCalledTimes(1);
    stop();
  });

  it("fails, and keeps the session, on the assistant's 403 — the router vouched for nobody", async () => {
    const ended = vi.fn();
    const stop = onSessionEnded(ended);
    fetchMock()
      .mockResolvedValueOnce(json({ type: "forbidden" }, 403))
      .mockResolvedValueOnce(json({ type: "forbidden" }, 403));
    const chat = createAssistantChat();

    await chat.send("q");
    expect(chat.getState().status).toBe("failed");
    await chat.loadHistory();
    expect(chat.getState().status).toBe("failed");
    expect(ended).not.toHaveBeenCalled();
    stop();
  });
});

describe("history", () => {
  it("restores today's turns once, and a spent allowance with them", async () => {
    fetchMock().mockResolvedValueOnce(
      json({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }], pendingUI: null, paused: true }),
    );
    const chat = createAssistantChat();

    await chat.loadHistory();
    await chat.loadHistory();

    expect(fetchMock()).toHaveBeenCalledTimes(1);
    expect(String(fetchMock().mock.calls[0]?.[0])).toBe("/assistant/history?session_id=app");
    expect(chat.getState().messages.map((m) => m.content)).toEqual(["hi", "hello"]);
    expect(chat.getState().status).toBe("limited");
  });

  it("treats a failed restore as an empty chat, unless the assistant is off", async () => {
    fetchMock().mockResolvedValueOnce(json({ error: "internal_error", message: "x", details: {} }, 500));
    const chat = createAssistantChat();
    await chat.loadHistory();
    expect(chat.getState()).toEqual({ messages: [], status: "idle", failure: null });

    fetchMock().mockResolvedValueOnce(new Response(null, { status: 404 }));
    const off = createAssistantChat();
    await off.loadHistory();
    expect(off.getState().status).toBe("off");
  });
});
