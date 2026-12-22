import type { ButtonHTMLAttributes, ReactNode } from "react";
import { AlertDialog, Dialog as RadixDialog } from "radix-ui";
import { copy } from "../copy.js";
import { Button, type ButtonTone } from "./Button.js";
import { CloseIcon } from "./icons.js";
import styles from "./Dialog.module.css";

/**
 * **The confirmation dialog** — Radix `AlertDialog`, wrapped once.
 *
 * Radix earns its place here and in three other components only (dialog, menu, tooltip, select),
 * because accessibility is genuinely hard for them: a focus trap that returns focus to the trigger,
 * `aria-labelledby`/`aria-describedby` wiring, Escape and outside-click semantics, and inert
 * background content. Hand-rolling those is where "slapped together" shows up in a screen reader
 * and nowhere else.
 *
 * **`AlertDialog`, not `Dialog`**: every modal here but a phone's menu asks a person to confirm something
 * that then happens. Radix's
 * alert variant does not close on an outside click and moves focus to the *cancelling* action,
 * which are the two behaviours a confirmation needs and a dismissible sheet must not have.
 *
 * **Nothing that can step up is a modal**. This is not a contradiction: a dialog that
 * *warns before* a step-up is fine, because the address bar is what resumes afterwards and the
 * dialog is gone by then. A dialog that *contains* a gated action would be the mistake.
 */
export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string;
  /** Extra explanation. Anything a person must read *before* deciding goes here, not in a tooltip. */
  readonly children?: ReactNode;
  /** Omitted: the confirm control is the only action — an acknowledgement, not a choice. */
  readonly cancelLabel?: string;
  readonly confirmLabel: string;
  readonly onConfirm: () => void;
  /** The dialog stays open after confirming — the caller swaps it to what comes next. */
  readonly keepOpenOnConfirm?: boolean;
  /** Rendered as the confirm control, so the caller decides `primary` versus `danger`. */
  readonly confirmTone?: "primary" | "danger";
  /** For a dialog that carries a field: the confirm control waits until it holds something. */
  readonly confirmDisabled?: boolean;
  /** While the confirmed write is in flight, so a stray click does not walk away from it. */
  readonly cancelDisabled?: boolean;
}

export function ConfirmDialog(props: ConfirmDialogProps) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={props.title}
      description={props.description}
      closeDisabled={props.cancelDisabled}
    >
      {props.children ? <div className={styles.body}>{props.children}</div> : null}
      <div className={styles.actions}>
        {/* `asChild` so Radix's behaviour lands on our own `<Button>` rather than on a second,
            differently styled element. The cancel action is first in the DOM because that is
            where Radix moves initial focus. */}
        {props.cancelLabel === undefined ? null : (
          <AlertDialog.Cancel asChild>
            <ConfirmDialogButton tone="secondary" disabled={props.cancelDisabled}>
              {props.cancelLabel}
            </ConfirmDialogButton>
          </AlertDialog.Cancel>
        )}
        {/* A lone action is keyed apart and takes focus itself: the dialog may have switched to
            it while open, and Radix only places focus on opening. */}
        <AlertDialog.Action asChild key={props.cancelLabel === undefined ? "alone" : "confirm"}>
          <ConfirmDialogButton
            tone={props.confirmTone ?? "primary"}
            autoFocus={props.cancelLabel === undefined}
            onClick={(event) => {
              props.onConfirm();
              // Radix's Action skips its close when the click's default is prevented.
              if (props.keepOpenOnConfirm) event.preventDefault();
            }}
            disabled={props.confirmDisabled}
          >
            {props.confirmLabel}
          </ConfirmDialogButton>
        </AlertDialog.Action>
      </div>
    </Dialog>
  );
}

/**
 * **The one modal every dialog here is** — centred on a computer, a sheet from the bottom edge on a
 * phone [Dialog.module.css]: the overlay, the title with the sheet's close button beside it, the
 * description. What comes under them — the body and the actions, laid out with this module's
 * classes — is the caller's: `ConfirmDialog` above, and the step-up dialog with its two doors.
 *
 * The close button is a plain button, not Radix's `Cancel`: the dialog's own Cancel keeps the initial
 * focus Radix gives it. Hidden beside a centred dialog, which has its Cancel.
 *
 * **`dismissible`** is Radix's plain `Dialog` for the sheets that ask nothing — a phone's menu and
 * its list of Vaults, only places to go — so a tap beside it closes it, as it must not close a confirmation.
 */
export function Dialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description?: string;
  readonly dismissible?: boolean;
  /** While a write is in flight: the close button waits with the Cancel. */
  readonly closeDisabled?: boolean;
  readonly children: ReactNode;
}) {
  const Primitive = props.dismissible ? RadixDialog : AlertDialog;
  return (
    <Primitive.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Primitive.Portal>
        <Primitive.Overlay className={styles.overlay} />
        <Primitive.Content
          className={styles.content}
          // Radix wires `aria-describedby` to its Description; with none, it is told so rather than warning.
          {...(props.description === undefined ? { "aria-describedby": undefined } : {})}
          // An open suggestion list inside takes the first Escape: Radix listens on the document's
          // capture phase, before the field's own handler could stop it.
          onEscapeKeyDown={(event) => {
            if (event.target instanceof Element && event.target.getAttribute("aria-expanded") === "true") event.preventDefault();
          }}
        >
          <div className={styles.header}>
            <Primitive.Title className={styles.title}>{props.title}</Primitive.Title>
            <button
              type="button"
              className={styles.close}
              aria-label={copy.shell.closeDialog}
              disabled={props.closeDisabled}
              onClick={() => props.onOpenChange(false)}
            >
              <CloseIcon width={20} height={20} />
            </button>
          </div>
          {props.description === undefined ? null : (
            <Primitive.Description className={styles.description}>{props.description}</Primitive.Description>
          )}
          {props.children}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

/**
 * Radix's `asChild` clones its child with extra props (`ref`, handlers, `data-*`). Our `Button`
 * accepts them because it spreads `...rest` onto the real `<button>`; this alias exists only to
 * keep that requirement visible where it matters.
 */
function ConfirmDialogButton({
  tone,
  children,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> & {
  readonly tone: ButtonTone;
  readonly children: ReactNode;
}) {
  return (
    <Button {...rest} tone={tone}>
      {children}
    </Button>
  );
}
