import type { HTMLAttributes, ReactNode } from "react";
import styles from "./Card.module.css";
import { cx } from "./cx.js";

/**
 * The three containers this app has: a card, a page-level panel, and the grid cards sit in.
 *
 * `interactive` is opt-in rather than automatic. A card that
 * lifts under the cursor while offering nothing to click is a trinket.
 */

export interface CardProps extends Omit<HTMLAttributes<HTMLDivElement>, "className"> {
  readonly interactive?: boolean;
  readonly children: ReactNode;
}

export function Card({ interactive = false, children, ...rest }: CardProps) {
  return (
    <div {...rest} className={cx(styles.card, interactive && styles.interactive)}>
      {children}
    </div>
  );
}

export function Panel({ children, ...rest }: Omit<HTMLAttributes<HTMLDivElement>, "className">) {
  return (
    <div {...rest} className={styles.panel}>
      {children}
    </div>
  );
}

/** `min-width: 0` on children is the caller's job — see `AppShell.module.css`'s note on truncation. */
export function CardGrid({ children }: { readonly children: ReactNode }) {
  return <div className={styles.grid}>{children}</div>;
}
