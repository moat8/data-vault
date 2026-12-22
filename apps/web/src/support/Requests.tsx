import { memo, useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  MAX_SUPPORT_MESSAGE_LENGTH,
  MAX_SUPPORT_SUMMARY_LENGTH,
  supportRequestTypeSchema,
  type SupportMessageWire,
  type SupportRequestType,
} from "@moat8/contract";
import { isApiFailure } from "../api/api-failure.js";
import { copy } from "../copy.js";
import { presentFailure } from "../errors/failure.js";
import { calendarDate, relativeTime } from "../format/intl.js";
import { Button } from "../ui/Button.js";
import { cx } from "../ui/cx.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { Skeleton } from "../ui/Skeleton.js";
import {
  supportEmail,
  listSupportRequests,
  openSupportRequest,
  readSupportRequest,
  replyToSupportRequest,
  supportKeys,
} from "./api.js";
import { MessageBody } from "./MessageBody.js";
import styles from "./Support.module.css";

/**
 * Which screen of the tab is showing. Held by the panel, not here, so the assistant's *Did not
 * help?* can open a prefilled form; `id` gives each opened form its own fresh draft.
 */
export type RequestsView =
  | { readonly name: "list" }
  | { readonly name: "thread"; readonly key: string }
  | { readonly name: "new"; readonly id: number; readonly prefill?: { readonly summary: string } };

interface RequestsProps {
  readonly view: RequestsView;
  readonly onView: (view: RequestsView) => void;
  /** Showing now. The reads wait while it is not, and ask again when it is, so a reopen is never stale. */
  readonly active: boolean;
}

/**
 * **The help panel's second tab: the person's requests to the Moat8 team**. The panel keeps this mounted while it is hidden, so a
 * half-written request survives a tab switch and a close.
 *
 * Each screen it changes to takes focus on its first button or text box: the button that changed it
 * has just unmounted, and focus left on `<body>` is also out of reach of the panel's Escape. Not the
 * first screen, where the tab itself has focus; and not a `<select>`, so a new request starts on its
 * subject. Memoised because the panel re-renders on every streamed token of the tab beside it.
 */
export const Requests = memo(function Requests({ view, onView, active }: RequestsProps) {
  const root = useRef<HTMLDivElement>(null);
  const focused = useRef(view);
  useEffect(() => {
    if (focused.current === view) return;
    focused.current = view;
    root.current?.querySelector<HTMLElement>("button, input, textarea")?.focus();
  }, [view]);

  return (
    <div ref={root}>
      {view.name === "thread" ? (
        <Thread key={view.key} requestKey={view.key} active={active} onView={onView} />
      ) : view.name === "new" ? (
        <NewRequest key={view.id} prefill={view.prefill} onView={onView} />
      ) : (
        <List active={active} onView={onView} />
      )}
    </div>
  );
});

/**
 * What a failed support call says. The desk is down or not deployed: a `503` from the service (Jira
 * unreachable, or not configured), the router's `502`/`504` when the service itself is down, or the
 * router's `404` on the collection. A `404` on one request is that request, not the desk — whichever
 * call found it gone, reading it or replying to it.
 */
function supportFailure(error: unknown, { collection }: { readonly collection: boolean }): string {
  const status = isApiFailure(error) ? error.status : undefined;
  if (status === 404 && !collection) return copy.support.notFound;
  if (status === 404 || status === 502 || status === 503 || status === 504) return copy.support.unavailable(supportEmail());
  return presentFailure(error).sentence;
}

function List({ active, onView }: { readonly active: boolean; readonly onView: RequestsProps["onView"] }) {
  const list = useQuery({
    queryKey: supportKeys.list,
    queryFn: ({ signal }) => listSupportRequests(signal),
    enabled: active,
  });

  return (
    <div className={styles.pane}>
      <div className={styles.bar}>
        <Button size="sm" tone="primary" onClick={() => onView({ name: "new", id: Date.now() })}>
          {copy.support.newRequest}
        </Button>
      </div>
      {list.isLoading ? <Skeleton rows={3} /> : null}
      {list.isError ? (
        <ScreenFailure
          error={list.error}
          sentence={supportFailure(list.error, { collection: true })}
          onRetry={() => void list.refetch()}
        />
      ) : null}
      {list.data?.requests.length === 0 ? <p className={styles.note}>{copy.support.empty}</p> : null}
      <ul className={styles.list}>
        {list.data?.requests.map((request) => (
          <li key={request.key}>
            <button type="button" className={styles.row} onClick={() => onView({ name: "thread", key: request.key })}>
              <span className={styles.rowTitle}>{request.summary}</span>
              <span className={styles.meta}>
                {copy.support.states[request.state]} · {relativeTime(request.updated_at)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Thread({
  requestKey,
  active,
  onView,
}: {
  readonly requestKey: string;
  readonly active: boolean;
  readonly onView: RequestsProps["onView"];
}) {
  const thread = useQuery({
    queryKey: supportKeys.request(requestKey),
    queryFn: ({ signal }) => readSupportRequest(requestKey, signal),
    enabled: active,
  });
  const request = thread.data;

  return (
    <div className={styles.pane}>
      <div className={styles.bar}>
        <button type="button" className={cx("link", styles.back)} onClick={() => onView({ name: "list" })}>
          ← {copy.support.back}
        </button>
      </div>
      {thread.isLoading ? <Skeleton rows={3} /> : null}
      {thread.isError ? (
        <ScreenFailure
          error={thread.error}
          sentence={supportFailure(thread.error, { collection: false })}
          onRetry={() => void thread.refetch()}
        />
      ) : null}
      {request ? (
        <article className={styles.pane} aria-label={request.summary}>
          <h2 className={styles.title}>{request.summary}</h2>
          <p className={styles.meta}>
            {[
              copy.support.states[request.state],
              request.key,
              copy.support.types[request.type],
              copy.support.opened(calendarDate(request.created_at)),
              copy.support.lastActivity(relativeTime(request.updated_at)),
            ].join(" · ")}
          </p>
          {request.messages.map((message, index) => (
            <Message key={index} message={message} />
          ))}
          <Reply requestKey={request.key} resolved={request.state === "resolved"} />
        </article>
      ) : null}
    </div>
  );
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

function Message({ message }: { readonly message: SupportMessageWire }) {
  const theirs = message.from === "support";
  // `author_name` is optional on the wire: without one the team speaks as itself, with no badge.
  const agent = theirs ? message.author_name?.trim() || null : null;
  const who = !theirs ? copy.support.you : agent === null ? copy.support.team : `${agent} · ${copy.support.team}`;
  return (
    <div className={theirs ? styles.theirs : styles.mine}>
      <div className={styles.who}>
        {agent === null ? null : (
          <span className={styles.initials} aria-hidden="true">
            {initials(agent)}
          </span>
        )}
        <span>{who}</span>
        <span className={styles.when}>{relativeTime(message.at)}</span>
      </div>
      <div className={styles.body}>
        <MessageBody blocks={message.body} />
      </div>
    </div>
  );
}

function Reply({ requestKey, resolved }: { readonly requestKey: string; readonly resolved: boolean }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const reply = useMutation({
    mutationFn: (body: string) => replyToSupportRequest(requestKey, body),
    onSuccess: async (_, sent) => {
      // Only what was sent is cleared: the box stays open while it sends, and words typed meanwhile are new.
      setDraft((current) => (current.trim() === sent ? "" : current));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: supportKeys.request(requestKey) }),
        queryClient.invalidateQueries({ queryKey: supportKeys.list }),
      ]);
    },
  });

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (draft.trim() !== "" && !reply.isPending) reply.mutate(draft.trim());
  };

  return (
    <form className={styles.form} onSubmit={onSubmit}>
      <textarea
        className={styles.control}
        rows={3}
        maxLength={MAX_SUPPORT_MESSAGE_LENGTH}
        value={draft}
        aria-label={copy.support.replyLabel}
        placeholder={copy.support.replyLabel}
        onChange={(event) => {
          setDraft(event.target.value);
          // The error was about the reply as it was; not while one is sending, or *Send* would unlock.
          if (reply.isError) reply.reset();
        }}
      />
      {reply.isError ? (
        <InlineFailure error={reply.error} sentence={supportFailure(reply.error, { collection: false })} />
      ) : null}
      <div className={styles.bar}>
        <span className={styles.hint}>{resolved ? copy.support.reopens : copy.support.replyByEmail}</span>
        <Button type="submit" size="sm" tone="primary" disabled={draft.trim() === "" || reply.isPending}>
          {copy.assistant.send}
        </Button>
      </div>
    </form>
  );
}

function NewRequest({
  prefill,
  onView,
}: {
  readonly prefill: { readonly summary: string } | undefined;
  readonly onView: RequestsProps["onView"];
}) {
  const queryClient = useQueryClient();
  const [type, setType] = useState<SupportRequestType>("problem");
  const [summary, setSummary] = useState(prefill?.summary ?? "");
  const [message, setMessage] = useState("");
  const [includeChat, setIncludeChat] = useState(prefill !== undefined);

  const open = useMutation({
    mutationFn: openSupportRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: supportKeys.list }),
  });

  const ready = summary.trim() !== "" && message.trim() !== "" && !open.isPending;

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    open.mutate(
      {
        type,
        summary: summary.trim(),
        message: message.trim(),
        context: { page: window.location.pathname },
        include_chat: includeChat,
      },
      // Given to `mutate`, not to the hook: this callback dies with the form, so an answer that lands
      // after *Cancel* cannot pull the person away from the form they are writing now.
      { onSuccess: ({ key }) => onView({ name: "thread", key }) },
    );
  };

  return (
    <form className={styles.pane} onSubmit={onSubmit}>
      <label className={styles.field}>
        <span className={styles.label}>{copy.support.form.type}</span>
        <select
          className={styles.control}
          value={type}
          onChange={(event) => setType(supportRequestTypeSchema.parse(event.target.value))}
        >
          {supportRequestTypeSchema.options.map((option) => (
            <option key={option} value={option}>
              {copy.support.types[option]}
            </option>
          ))}
        </select>
      </label>
      <label className={styles.field}>
        <span className={styles.label}>{copy.support.form.subject}</span>
        <input
          className={styles.control}
          maxLength={MAX_SUPPORT_SUMMARY_LENGTH}
          value={summary}
          onChange={(event) => setSummary(event.target.value)}
        />
      </label>
      <label className={styles.field}>
        <span className={styles.label}>{copy.support.form.message}</span>
        <textarea
          className={styles.control}
          rows={5}
          maxLength={MAX_SUPPORT_MESSAGE_LENGTH}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
        />
      </label>
      {prefill === undefined ? null : (
        <label className={styles.check}>
          <input type="checkbox" checked={includeChat} onChange={(event) => setIncludeChat(event.target.checked)} />
          <span>{copy.support.form.includeChat}</span>
        </label>
      )}
      {open.isError ? (
        <InlineFailure error={open.error} sentence={supportFailure(open.error, { collection: true })} />
      ) : null}
      <div className={styles.bar}>
        <Button size="sm" onClick={() => onView({ name: "list" })}>
          {copy.support.form.cancel}
        </Button>
        <Button type="submit" size="sm" tone="primary" disabled={!ready}>
          {copy.support.form.submit}
        </Button>
      </div>
    </form>
  );
}
