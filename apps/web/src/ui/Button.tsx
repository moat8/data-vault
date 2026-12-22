import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import styles from "./Button.module.css";
import { cx } from "./cx.js";

/**
 * The button, and there is one.
 *
 * `tone` is a role, not a colour — the same reason `tokens.css` names status colours by role. A
 * screen asks for `danger` because the action destroys something, and what that looks like is
 * decided in one stylesheet.
 *
 * It is a `<button>` and nothing else. A navigation is a `<Link>`; the two are not interchangeable,
 * and the v2 mockups' habit of styling both identically is exactly why `global.css` refuses the bare
 * `a {}` rule.
 */

export type ButtonTone = "primary" | "secondary" | "danger" | "ghost";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> {
  readonly ref?: Ref<HTMLButtonElement>;
  readonly tone?: ButtonTone;
  readonly size?: "md" | "sm";
  readonly children: ReactNode;
}

const TONE_CLASS: Record<ButtonTone, string | undefined> = {
  primary: styles.primary,
  secondary: styles.secondary,
  danger: styles.danger,
  ghost: styles.ghost,
};

export function Button({ tone = "secondary", size = "md", type = "button", children, ...rest }: ButtonProps) {
  return (
    // `type="button"` by default: an unset `type` inside a form is `submit`, which is how a Cancel
    // button comes to submit the form it is cancelling.
    <button
      {...rest}
      type={type}
      className={cx(styles.button, size === "sm" ? styles.sizeSm : styles.sizeMd, TONE_CLASS[tone])}
    >
      {children}
    </button>
  );
}
