/**
 * **One `401` becomes one app-level event**.
 *
 * The session row can be deleted from under a live tab — a logout in another tab, or *sign out
 * everywhere*. Every route in the app would otherwise learn about that separately and handle it
 * differently. Instead the client publishes once and the app root subscribes once: drop the query
 * cache, go to `/sign-in`, say *you were signed out*.
 *
 * A module-level listener rather than React context because the publisher is `request.ts`, which is
 * not a component and must not become one.
 *
 * **The loop this cannot enter** is closed elsewhere and on purpose: `/sign-in` calls nothing
 * authenticated, so a failure there cannot re-trigger this handler.
 */

export type SessionEndedListener = () => void;

let listener: SessionEndedListener | null = null;

/**
 * Registers the one handler. Returns the unsubscribe, which exists for tests and for React 18+
 * strict-mode double-mounting; a second registration replaces the first rather than accumulating,
 * because two handlers would mean two navigations for one `401`.
 */
export function onSessionEnded(next: SessionEndedListener): () => void {
  listener = next;
  return () => {
    if (listener === next) listener = null;
  };
}

/** Called by `request.ts` and by nothing else. Silent when nothing is listening (tests, teardown). */
export function publishSessionEnded(): void {
  listener?.();
}
