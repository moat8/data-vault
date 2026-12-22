import type { ReactNode } from "react";
import styles from "./PageHeader.module.css";

/**
 * Every screen's top: an optional eyebrow, one `<h1>`, one line of explanation, and at most one
 * action.
 *
 * One `<h1>` per screen is why this is a component rather than a convention.
 *
 * The strings are the caller's. So this
 * component takes them and never contains one.
 */
export interface PageHeaderProps {
  readonly eyebrow?: string;
  readonly title: string;
  readonly lede?: string;
  readonly action?: ReactNode;
}

export function PageHeader({ eyebrow, title, lede, action }: PageHeaderProps) {
  return (
    <header className={styles.header}>
      <div className={styles.headings}>
        {eyebrow ? <p className={styles.eyebrow}>{eyebrow}</p> : null}
        <h1 className={styles.title}>{title}</h1>
        {lede ? <p className={styles.lede}>{lede}</p> : null}
      </div>
      {action ? <div className={styles.actions}>{action}</div> : null}
    </header>
  );
}
