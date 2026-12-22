import { copy } from "../copy.js";
import logo from "../assets/logo-vault.png";
import styles from "./Wordmark.module.css";
import { cx } from "./cx.js";

/**
 * The landing's header lockup — the `moat8` logo, a hairline, and `VAULT` in mono — so the
 * dashboard reads as the same product the person just came from.
 *
 * The logo is raster because the landing has no SVG of it. The accessible name is on the wrapper —
 * one `img` named the whole product — and everything inside is decoration hidden from it. Not the
 * logo's `alt`: the lockup is `display: none` once collapsed, and the brand would lose its name with
 * it; nor both, or a screen reader would say it twice.
 *
 * `collapsible` is the sidebar's: under its icon-strip breakpoint the lockup is too wide, so it
 * swaps for the square `M8` mark — the landing's favicon, in CSS.
 */
export function Wordmark({ collapsible = false }: { readonly collapsible?: boolean }) {
  return (
    <div className={cx(styles.wordmark, collapsible && styles.collapsible)} role="img" aria-label={copy.shell.wordmark}>
      <span className={styles.mark} aria-hidden="true">
        M8
      </span>
      <span className={styles.lockup} aria-hidden="true">
        <img className={styles.logo} src={logo} width={326} height={78} alt="" />
        <span className={styles.divider} />
        <span className={styles.product}>{copy.shell.wordmarkProduct}</span>
      </span>
    </div>
  );
}
