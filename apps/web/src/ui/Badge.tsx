import type { ReactNode } from "react";
import styles from "./Badge.module.css";
import { cx } from "./cx.js";

/**
 * A small labelled pill with a dot.
 *
 * **Three tones, and the two missing ones are a decision**. This build's entire
 * vocabulary for a Connection is `Connecting…` / `Connected` / `Reconnect needed`; `disconnected`
 * has no card at all. The v2 mockup's neutral-grey badge (`Paused`, `Waiting`) and its red `Error`
 * badge therefore have no state to describe. Adding
 * a tone here means a state exists; that is an amendment, not a style.
 *
 * The tone is **not** derived from the domain in this file. A screen maps `state → tone`, because
 * this component does not know what a Connection is.
 */

export type BadgeTone = "success" | "info" | "warning";

const TONE_CLASS: Record<BadgeTone, string | undefined> = {
  success: styles.success,
  info: styles.info,
  warning: styles.warning,
};

export function Badge({ tone, children }: { readonly tone: BadgeTone; readonly children: ReactNode }) {
  return (
    <span className={cx(styles.badge, TONE_CLASS[tone])}>
      <span className={styles.dot} aria-hidden="true" />
      {children}
    </span>
  );
}
