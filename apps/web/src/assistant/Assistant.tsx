import { memo, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from "react";
import { MAX_SUPPORT_SUMMARY_LENGTH } from "@moat8/contract";
import { copy } from "../copy.js";
import { presentFailure } from "../errors/failure.js";
import { Button } from "../ui/Button.js";
import { cx } from "../ui/cx.js";
import { AssistantIcon, CloseIcon } from "../ui/icons.js";
import { Requests, type RequestsView } from "../support/Requests.js";
import { AnswerText } from "./AnswerText.js";
import { canSend, createAssistantChat, type AssistantMessage, type AssistantState } from "./chat.js";
import styles from "./Assistant.module.css";

export type HelpTab = "ask" | "requests";

/** Where a person goes when the answer is not enough: a call with the team, or a recipe to follow. */
const EXPERT_URL = import.meta.env.VITE_EXPERT_URL;
const WORKFLOWS_URL = import.meta.env.VITE_WORKFLOWS_URL;

const TABS = [
  ["ask", copy.assistant.tab],
  ["requests", copy.support.tab],
] as const;

export interface HelpState {
  readonly open: boolean;
  readonly tab: HelpTab;
}

interface AssistantProps {
  readonly help: HelpState;
  readonly onHelp: (help: HelpState) => void;
}

/**
 * **The help assistant: a launcher in the corner and a panel that is not a dialog**.
 *
 * Not modal on purpose — the point is to read an answer while clicking through the screen it
 * describes. Nothing is fetched until the panel first opens, so a page view costs the assistant
 * nothing; the conversation lives in memory for the tab and in today's thread on the server.
 *
 * **Two tabs, one panel**: *Ask AI* and *Your
 * requests* — help from the assistant and from a person are the two sides of one question. Whether
 * it is open, and on which tab, is `AppShell`'s, so the sidebar's *Help & support* can open it too.
 * The panel is hidden rather than unmounted when closed, and so is the tab not showing, so a
 * half-written request survives both.
 */
export function Assistant({ help, onHelp }: AssistantProps) {
  const [chat] = useState(createAssistantChat);
  const state = useSyncExternalStore(chat.subscribe, chat.getState);
  const { open, tab } = help;
  const [draft, setDraft] = useState("");
  const [view, setView] = useState<RequestsView>({ name: "list" });
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const requestsTab = useRef<HTMLButtonElement>(null);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    void chat.loadHistory();
    // The launcher or the sidebar button that opened it is hidden or behind it now: focus comes in.
    (tab === "ask" ? input : requestsTab).current?.focus();
    // Runs after the close has committed, so the launcher is back in the DOM to take focus.
    return () => launcher.current?.focus();
    // `tab` is read for the first focus only; switching tabs is not reopening.
  }, [open, chat]);

  useEffect(() => {
    // A hidden log has no height to scroll to; showing the tab again scrolls it.
    if (!open || tab !== "ask") return;
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [state.messages, open, tab]);

  const close = () => onHelp({ open: false, tab });
  const show = (next: HelpTab) => onHelp({ open: true, tab: next });

  const canEscalate = state.status === "idle" && state.messages.at(-1)?.role === "assistant";
  const escalate = () => {
    // A form already open is the person's draft and stays theirs: the button only brings it back. A
    // subject is one line — a question typed with Shift+Enter is not, and Jira refuses the newline.
    if (view.name !== "new") {
      const lastQuestion = state.messages.findLast((message) => message.role === "user")?.content ?? "";
      const summary = lastQuestion.replace(/\s+/g, " ").trim().slice(0, MAX_SUPPORT_SUMMARY_LENGTH);
      setView({ name: "new", id: Date.now(), prefill: { summary } });
    }
    show("requests");
    // This button is about to hide. A fresh form takes focus on its subject; a kept one leaves it here.
    requestsTab.current?.focus();
  };

  const locked = !canSend(state.status);

  const ask = (text: string) => {
    const question = text.trim();
    // The chat declines a question while locked; the draft stays so it can be sent after.
    if (question === "" || locked) return;
    setDraft("");
    void chat.send(question);
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    ask(draft);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      ask(draft);
    }
  };

  return (
    <>
      <button
        ref={launcher}
        type="button"
        className={styles.launcher}
        hidden={open}
        onClick={() => show(tab)}
      >
        <AssistantIcon className={styles.launcherIcon} />
        {copy.assistant.launcher}
      </button>

      <section
        className={styles.panel}
        hidden={!open}
        aria-label={copy.assistant.title}
        onKeyDown={(event) => event.key === "Escape" && close()}
      >
        <header className={styles.header}>
          <div className={styles.tabs} role="tablist" aria-label={copy.assistant.title}>
            {TABS.map(([name, label]) => (
              <button
                key={name}
                ref={name === "requests" ? requestsTab : undefined}
                type="button"
                role="tab"
                id={`${id}-tab-${name}`}
                aria-controls={`${id}-panel-${name}`}
                aria-selected={name === tab}
                className={styles.tab}
                onClick={() => show(name)}
              >
                {label}
              </button>
            ))}
          </div>
          <button type="button" className={styles.close} onClick={close} aria-label={copy.assistant.close}>
            <CloseIcon className={styles.closeIcon} />
          </button>
        </header>

        <div
          id={`${id}-panel-ask`}
          role="tabpanel"
          aria-labelledby={`${id}-tab-ask`}
          className={styles.tabPanel}
          hidden={tab !== "ask"}
        >
          <div ref={log} className={styles.log} role="log" aria-live="polite">
            {state.messages.length === 0 && state.status !== "off" ? (
              <div className={styles.intro}>
                <p className={styles.lede}>{copy.assistant.lede}</p>
                <div className={styles.suggestions}>
                  {copy.assistant.suggestions.map((suggestion) => (
                    <button key={suggestion} type="button" className={styles.suggestion} onClick={() => ask(suggestion)}>
                      {suggestion}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {state.messages.map((message) => (
              <Message key={message.id} message={message} />
            ))}

            <StatusLine state={state} onRetry={() => void chat.retry()} />

            {canEscalate ? (
              <div className={styles.more}>
                <button type="button" className={cx(styles.retry, styles.escalate)} onClick={escalate}>
                  {copy.support.escalate}
                </button>
                {EXPERT_URL && (<a className={cx(styles.retry, styles.escalate)} href={EXPERT_URL} target="_blank" rel="noreferrer noopener">
                      {copy.assistant.expert}
                  </a>)}
                {WORKFLOWS_URL && (<a className={cx(styles.retry, styles.escalate)} href={WORKFLOWS_URL} target="_blank" rel="noreferrer noopener">
                      {copy.assistant.workflows}
                  </a>)}
              </div>
            ) : null}
          </div>

          <form className={styles.composer} onSubmit={onSubmit}>
            <textarea
              ref={input}
              className={styles.input}
              rows={1}
              value={draft}
              placeholder={copy.assistant.placeholder}
              aria-label={copy.assistant.placeholder}
              disabled={state.status === "limited" || state.status === "off"}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
            />
            <Button type="submit" tone="primary" size="sm" disabled={locked || draft.trim() === ""}>
              {copy.assistant.send}
            </Button>
          </form>
        </div>

        <div
          id={`${id}-panel-requests`}
          role="tabpanel"
          aria-labelledby={`${id}-tab-requests`}
          className={styles.requests}
          hidden={tab !== "requests"}
        >
          <Requests view={view} onView={setView} active={open && tab === "requests"} />
        </div>
      </section>
    </>
  );
}

/**
 * One turn. Memoised because the chat keeps every untouched message's object as it is, so a streamed
 * token re-renders only the answer it lands in rather than the whole day's thread.
 */
const Message = memo(function Message({ message }: { readonly message: AssistantMessage }) {
  return (
    <div className={message.role === "user" ? styles.question : styles.answer}>
      <span className={styles.who}>{message.role === "user" ? copy.assistant.you : copy.assistant.answer}</span>
      <div className={styles.text}>
        {message.role === "user" ? message.content : <AnswerText text={message.content} />}
      </div>
    </div>
  );
});

function StatusLine({ state, onRetry }: { readonly state: AssistantState; readonly onRetry: () => void }) {
  switch (state.status) {
    case "streaming":
      return <p className={styles.status}>{copy.assistant.thinking}</p>;
    case "failed": {
      // A refusal is said the way every other screen says it, with a retry only where one can help;
      // a broken stream has no refusal to present and is always worth asking again.
      const presented =
        state.failure === null ? { sentence: copy.assistant.failed, canRetry: true } : presentFailure(state.failure);
      return (
        <p className={styles.status}>
          {presented.sentence}
          {presented.canRetry ? (
            <>
              {" "}
              <button type="button" className={styles.retry} onClick={onRetry}>
                {copy.assistant.retry}
              </button>
            </>
          ) : null}
        </p>
      );
    }
    case "busy":
      return <p className={styles.status}>{copy.assistant.busy}</p>;
    case "limited":
      return <p className={styles.status}>{copy.assistant.limited}</p>;
    case "off":
      return <p className={styles.status}>{copy.assistant.off}</p>;
    default:
      return null;
  }
}
