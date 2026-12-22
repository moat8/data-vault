import { useBillingEnabled } from "../billing/enabled.js";
import { Link } from "@tanstack/react-router";
import { isApiFailure } from "../api/api-failure.js";
import { copy } from "../copy.js";
import { presentFailure } from "../errors/failure.js";
import { Button } from "./Button.js";
import styles from "./Failure.module.css";

/**
 * As two components and one absence.**.
 *
 * | What failed | What renders |
 * |---|---|
 * | a write the person triggered | `<InlineFailure>` at the control, and the control returns to rest |
 * | a screen's data | `<ScreenFailure>` in place of the content, with one retry |
 * | the background poll | **nothing** — and there is no component for it, which is the point |
 *
 * The third row has no component because it has no output. The last good data stays on screen; after
 * several consecutive failures the Sources screen adds one quiet line (`<QuietNotice>`), and no more
 * than that. Nothing here is red, nothing here is modal, and neither of these is a toast: a toast
 * for an action a person took can be missed by the one person who must not miss it.
 *
 * Both take the caught error and hand it to `presentFailure()`, so **no component decides what a
 * failure says**.  A
 * caller with a sentence of its own for a status (the support desk's address to write to) passes it
 * as `sentence`; the retry is still `presentFailure`'s call.
 */

/**
 * A write failed. One sentence beside the control that failed, and no action of its own — the retry
 * *is* the control, which has returned to rest and can be pressed again. So adding a *Try again* here would be two.
 */
export function InlineFailure({ error, sentence }: { readonly error: unknown; readonly sentence?: string }) {
  const billingEnabled = useBillingEnabled();
  const presentation = presentFailure(error);

  return (
    // `role="alert"` because this appeared in response to something the person just did, and a
    // screen reader user pressing a button deserves the same immediacy a sighted one gets.
    <p className={styles.inline} role="alert">
      {sentence ?? presentation.sentence}
      {isApiFailure(error) && error.error === "platform_access_required" ? <> <Link to="/account">{copy.billing.settings}</Link></> : null}
      {isApiFailure(error) && error.connectionLimitDetails() !== null ? <>
        {" "}<Link to="/">{copy.failure.manageSources}</Link>
        {billingEnabled ? <>{" · "}<Link to="/billing">{copy.shell.accountMenu.billing}</Link></> : null}
      </> : null}
    </p>
  );
}

/**
 * A screen's data failed. The screen renders this instead of content — a blank screen is a lie, and
 * a toast over an empty page explains nothing.
 *
 * `onRetry` is offered to the caller and used only when `presentFailure` says retrying differs from
 * repeating: `5xx` and offline. On a `4xx` the button is absent rather than disabled, because a
 * disabled control claims the ability exists and is temporarily unavailable.
 */
export function ScreenFailure({
  error,
  onRetry,
  sentence,
}: {
  readonly error: unknown;
  readonly onRetry: () => void;
  readonly sentence?: string;
}) {
  const presentation = presentFailure(error);

  return (
    <div className={styles.screen} role="alert">
      <p className={styles.sentence}>{sentence ?? presentation.sentence}</p>
      {presentation.canRetry ? (
        <Button tone="secondary" size="sm" onClick={onRetry}>
          {copy.failure.retry}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The data on screen is real and was true a
 * moment ago. `aria-live="polite"` rather than `role="alert"` for exactly that reason — it is worth
 * knowing, and it is not worth interrupting for.
 */
export function QuietNotice({ children }: { readonly children: string }) {
  return (
    <p className={styles.quiet} aria-live="polite">
      {children}
    </p>
  );
}
