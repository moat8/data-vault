import { ASSISTANT_PATH } from "@moat8/contract";
import { z } from "zod";
import { isApiFailure } from "../api/api-failure.js";
import { postAssistantMessage } from "../api/assistant-stream.js";
import { get } from "../api/request.js";

/**
 * The help assistant’s conversation state is independent of the DOM.
 * keys the thread on the Account the router vouched for and on the day, so there is no id to keep:
 * the one sent is a placeholder the server overwrites.
 */

export interface AssistantMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: string;
}

/**
 * - `failed` — the last answer did not arrive; `retry` sends the question again.
 * - `limited` — today's allowance is spent; the composer locks until tomorrow's thread.
 * - `busy` — asked too fast; the same question can be sent again in a moment.
 * - `off` — this deployment runs no assistant (`ASSISTANT_UPSTREAM` unset, the router's `404`).
 */
export type AssistantStatus = "idle" | "streaming" | "failed" | "busy" | "limited" | "off";

export interface AssistantState {
  readonly messages: readonly AssistantMessage[];
  readonly status: AssistantStatus;
  /**
   * What refused the last question, when something did — handed to `presentFailure`, so the panel
   * says what every other screen says about it and offers a retry only where one can help. `null`
   * with `failed` means the stream itself broke, which is always worth asking again.
   */
  readonly failure: unknown;
}

/** Whether a question can go out now — the one copy of the rule the composer and `send` share. */
export function canSend(status: AssistantStatus): boolean {
  return status !== "streaming" && status !== "limited" && status !== "off";
}

export interface AssistantChat {
  getState(): AssistantState;
  subscribe(listener: () => void): () => void;
  /** Today's earlier turns, once. Best-effort: a failure leaves an empty chat, not an error. */
  loadHistory(): Promise<void>;
  send(text: string): Promise<void>;
  retry(): Promise<void>;
}

const PLACEHOLDER_SESSION = "app";

const historySchema = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.string() })).default([]),
  paused: z.boolean().default(false),
});

/** `token` carries `text`; `limit`, `error` and `done` carry nothing; anything else is ignored. */
interface ServerEvent {
  readonly type: string;
  readonly text?: string;
}

export async function* readServerEvents(response: Response): AsyncGenerator<ServerEvent> {
  const body = response.body;
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const frames = (buffer + decoder.decode(value, { stream: true })).split("\n\n");
      buffer = frames.pop() ?? "";
      for (const line of frames.flatMap((frame) => frame.split("\n"))) {
        const json = line.startsWith("data:") ? line.slice(5).trim() : "";
        if (!json) continue;
        try {
          yield JSON.parse(json) as ServerEvent;
        } catch {
          // A malformed frame is skipped; the stream goes on.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function statusFor(cause: unknown): AssistantStatus {
  if (!isApiFailure(cause)) return "failed";
  if (cause.status === 404) return "off";
  if (cause.status === 429) return "busy";
  return "failed";
}

export function createAssistantChat(): AssistantChat {
  let state: AssistantState = { messages: [], status: "idle", failure: null };
  const listeners = new Set<() => void>();
  let historyAsked = false;
  let counter = 0;

  const set = (next: Partial<AssistantState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const appendTo = (id: string, text: string) =>
    set({ messages: state.messages.map((m) => (m.id === id ? { ...m, content: m.content + text } : m)) });

  async function ask(text: string): Promise<void> {
    const answerId = `a-${counter++}`;
    set({
      status: "streaming",
      failure: null,
      messages: [
        ...state.messages,
        { id: `u-${counter++}`, role: "user", content: text },
        { id: answerId, role: "assistant", content: "" },
      ],
    });

    let status: AssistantStatus = "idle";
    let failure: unknown = null;
    try {
      const response = await postAssistantMessage({ session_id: PLACEHOLDER_SESSION, message: text });
      let finished = false;
      for await (const event of readServerEvents(response)) {
        if (event.type === "token" && event.text) appendTo(answerId, event.text);
        else if (event.type === "limit") status = "limited";
        else if (event.type === "error") status = "failed";
        else if (event.type === "done") finished = true;
      }
      // A stream cut before `done` is a lost answer: what arrived stays on screen, and retry asks again.
      if (!finished) status = "failed";
    } catch (cause) {
      status = statusFor(cause);
      failure = cause;
    }
    // An answer that never started is not shown as an empty bubble.
    const answered = state.messages.find((m) => m.id === answerId)?.content !== "";
    set({ status, failure, messages: answered ? state.messages : state.messages.filter((m) => m.id !== answerId) });
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async loadHistory() {
      if (historyAsked) return;
      historyAsked = true;
      try {
        const history = await get({
          path: `${ASSISTANT_PATH}/history?session_id=${PLACEHOLDER_SESSION}`,
          schema: historySchema,
        });
        if (state.messages.length > 0) return; // a question went out while this was in flight
        set({
          messages: history.messages
            .filter((m) => m.content !== "" && (m.role === "user" || m.role === "assistant"))
            .map((m, i) => ({ id: `h-${i}`, role: m.role as AssistantMessage["role"], content: m.content })),
          status: history.paused ? "limited" : state.status,
        });
      } catch (cause) {
        if (statusFor(cause) === "off") set({ status: "off" });
      }
    },
    send: (text) => (canSend(state.status) ? ask(text) : Promise.resolve()),
    async retry() {
      // The failed question is asked again, not shown twice.
      const lastUser = state.messages.findLastIndex((m) => m.role === "user");
      const question = state.messages[lastUser]?.content;
      if (question === undefined) return;
      set({ messages: state.messages.slice(0, lastUser) });
      await ask(question);
    },
  };
}
