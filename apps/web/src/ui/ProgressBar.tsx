import styles from "./ProgressBar.module.css";
import { cx } from "./cx.js";

/**
 * **One bar that never changes shape**.
 *
 * Indeterminate while `fraction` is `null`, determinate the moment it is a number — and the same
 * track, the same height and the same colour either way. Apple's HIG permits a bar switching from
 * indeterminate to determinate and forbids switching *style*; Carbon and Material 3 agree. **A
 * spinner was refused for exactly that reason: a spinner cannot become a bar**, so a screen that
 * starts with one has to swap components the moment a denominator arrives, which is a flicker at the
 * one moment a person is watching.
 *
 * **It renders no percentage and no text at all.** The sentence beside it carries the two numbers;
 * `done / of` on screen would be a promise about an end time this system cannot make. The fraction
 * reaches the DOM twice — as a width and as `aria-valuenow` — and never as characters.
 *
 * `label` is what a screen reader announces, because the bar itself says nothing: this component
 * does not know what is being read, and a screen that does supplies the sentence it already renders.
 */
export function ProgressBar({ fraction, label }: { readonly fraction: number | null; readonly label: string }) {
  const determinate = fraction !== null;
  const percent = determinate ? Math.round(fraction * 100) : undefined;

  return (
    <div
      className={styles.track}
      role="progressbar"
      aria-label={label}
      // The three ARIA attributes are absent together while indeterminate, which is exactly how the
      // role says an unknown position is expressed — a `0` here would be the screen-reader spelling
      // of the bar reading zero, which the visual half is careful never to do.
      {...(determinate ? { "aria-valuenow": percent, "aria-valuemin": 0, "aria-valuemax": 100 } : {})}
    >
      <div
        className={cx(styles.fill, determinate ? undefined : styles.indeterminate)}
        {...(determinate ? { style: { width: `${percent}%` } } : {})}
      />
    </div>
  );
}
