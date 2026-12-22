import { copy } from "../copy.js";
import styles from "./Skeleton.module.css";
import { cx } from "./cx.js";

/**
 * **What a pending query draws instead of nothing**.
 *
 * A screen used to return `null` while its `useQuery` was pending, which reads as a screen that
 * forgot to render — and on a slow connection, as a screen that is broken. This is the generic
 * replacement: a stack of gray bars, square-cornered like everything else here, that pulse quietly
 * and never claim to know how long the wait is (no progress, no percentage — the same restraint
 * `ProgressBar`'s indeterminate state keeps).
 *
 * **It fades in after a delay, on purpose.** `BootShell`'s own note says why: most reads answer in
 * tens of milliseconds, and a loading state that appears and vanishes inside that window reads as a
 * glitch, not as helpfulness. `animation-delay` in the stylesheet is that wait — the skeleton is
 * `opacity: 0` until it, so a fast answer swaps it for real content before it was ever seen.
 *
 * Pass `rows` for a stack of list-row-shaped bars (a group, a session, a device), or `height` for one
 * block sized to whatever it stands in for (a form, a card, a page body). Not both — `height` wins.
 *
 * `aria-busy="true"` on the wrapper and a visually-hidden `role="status"` carry the one thing a
 * screen reader needs that the bars do not: that something is on its way.
 */
export function Skeleton({
  rows = 1,
  height,
  label = copy.loading,
  className,
}: {
  readonly rows?: number;
  readonly height?: string;
  readonly label?: string;
  readonly className?: string;
}) {
  return (
    <div className={cx(styles.skeleton, className)} aria-busy="true">
      <span className={styles.status} role="status">
        {label}
      </span>
      {height !== undefined ? (
        <span className={styles.bar} style={{ height }} aria-hidden="true" />
      ) : (
        Array.from({ length: rows }, (_, index) => <span key={index} className={styles.bar} aria-hidden="true" />)
      )}
    </div>
  );
}

/**
 * A pulse with nothing under it, for a status sentence that is already on screen and just needs to
 * say *this is still moving* — the SSH key line's "Making Moat8's key…", not a whole panel.
 */
export function SkeletonDot({ className }: { readonly className?: string }) {
  return <span className={cx(styles.dot, className)} aria-hidden="true" />;
}
