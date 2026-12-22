// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { copy } from "../src/copy.js";
import { json, renderHelp } from "./help-harness.js";

function sse(...events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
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

describe("the help assistant panel", () => {
  it("asks the server nothing until it is opened", () => {
    renderHelp();
    expect(screen.getByRole("button", { name: copy.assistant.launcher })).toBeTruthy();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("opens on today's history, answers a suggestion, and renders only bold and code", async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(json({ messages: [], pendingUI: null, paused: false }))
      .mockResolvedValueOnce(
        sse({ type: "token", text: "Open **Sources** and run `moat8 status`. <img src=x>" }, { type: "done" }),
      );
    renderHelp();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));
    expect(screen.getByText(copy.assistant.lede)).toBeTruthy();

    const suggestion = copy.assistant.suggestions[0];
    await act(async () => fireEvent.click(screen.getByRole("button", { name: suggestion })));

    expect(String(vi.mocked(globalThis.fetch).mock.calls[1]?.[0])).toBe("/assistant/chat");
    const log = screen.getByRole("log");
    expect(log.querySelector("strong")?.textContent).toBe("Sources");
    expect(log.querySelector("code")?.textContent).toBe("moat8 status");
    // Model text is text: the tag arrives as characters, never as an element.
    expect(log.querySelector("img")).toBeNull();
    expect(log.textContent).toContain("<img src=x>");
  });

  it("keeps the draft when a question is sent while the last answer is still streaming", async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(json({ messages: [], pendingUI: null, paused: false }))
      .mockReturnValueOnce(new Promise<Response>(() => {}));
    renderHelp();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.suggestions[0] })));

    const input = screen.getByRole("textbox", { name: copy.assistant.placeholder }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "And Slack?" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));

    expect(input.value).toBe("And Slack?");
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(2);
  });

  it("closes on Escape and gives focus back to the launcher", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(json({ messages: [], pendingUI: null, paused: false }));
    renderHelp();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));

    fireEvent.keyDown(screen.getByRole("region", { name: copy.assistant.title }), { key: "Escape" });

    expect(screen.queryByRole("region", { name: copy.assistant.title })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: copy.assistant.launcher }));
  });
});

describe("a refused question", () => {
  it("offers no retry where the server has already said no, and one where it broke", async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(json({ messages: [], pendingUI: null, paused: false }))
      .mockResolvedValueOnce(json({ type: "forbidden" }, 403))
      .mockResolvedValueOnce(json({ error: "internal_error", message: "x", details: {} }, 502));
    renderHelp();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: copy.assistant.launcher })));

    const suggestion = copy.assistant.suggestions[0];
    await act(async () => fireEvent.click(screen.getByRole("button", { name: suggestion })));
    expect(screen.queryByRole("button", { name: copy.assistant.retry })).toBeNull();

    const input = screen.getByRole("textbox", { name: copy.assistant.placeholder });
    fireEvent.change(input, { target: { value: "again" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(screen.getByRole("button", { name: copy.assistant.retry })).toBeTruthy();
  });
});
