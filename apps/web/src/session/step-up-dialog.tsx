import { AlertDialog } from "radix-ui";
import { copy } from "../copy.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import styles from "../ui/Dialog.module.css";
import { type StepUpDoors, useStepUpDoors } from "./step-up-doors.js";

/**
 * **"Confirm it is you" without leaving the page**.
 *
 * The refused screen stays mounted behind this dialog, so whatever the person typed is still in it
 * when they are done — which the full-page redirect could never promise, because it *is* a page
 * load.
 *
 * ## One door first, the way this session came in
 *
 * The dialog offers **one** primary action, and it is the door this session was signed in through:
 * somebody who signed in by email gets *Email me a link*, somebody who signed in with Google gets
 * *Continue with Google*. The other door is a plain text link underneath — and only when it exists:
 * Google is not offered at all to an Account with no Google identity. A session from before the
 * server kept the method falls back to whether the Account has one [`chooseDoors`].
 *
 * The doors themselves — the window, the link, the re-read on return — are [`step-up-doors.ts`],
 * shared with the panel a gated screen shows before its form [`screens/step-up-first.tsx`]. Since that panel, this
 * dialog is the **safety net** there: it opens on a refusal, which a screen that asked first sees only
 * when the window closed while the person was typing.
 *
 * **Nothing is replayed**: *Confirmed* hands the click back. The person
 * presses the same button again, on the same form, and this time it goes through.
 */
export function StepUpDialog(props: {
  readonly open: boolean;
  readonly doors: StepUpDoors | null;
  /** The full-page fallback: write the resume key and leave. Supplied by the provider, which owns it. */
  readonly leaveForGoogle: () => void;
  readonly onClose: () => void;
}) {
  const { open, doors } = props;
  const state = useStepUpDoors(open, doors);
  const { current, other } = state;

  const title = state.phase === "confirmed" ? copy.stepUp.confirmedTitle : copy.stepUp.title;
  const description =
    state.phase === "confirmed" ? copy.stepUp.confirmed : current !== null ? copy.stepUp.doorsDescription : copy.stepUp.description;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
      title={title}
      description={description}
    >
      {state.phase === "confirmed" ? (
        <div className={styles.actions}>
          <AlertDialog.Cancel asChild>
            <Button tone="primary">{copy.stepUp.close}</Button>
          </AlertDialog.Cancel>
        </div>
      ) : current !== null ? (
        <>
          {state.googleWaiting || state.googleBlocked || state.emailSentTo !== undefined || state.emailFailed ? (
            <div className={styles.body} role="status">
              {state.googleWaiting ? <p>{copy.stepUp.googleWaiting}</p> : null}
              {state.googleBlocked ? (
                <p>
                  {copy.stepUp.googleBlocked}{" "}
                  <button type="button" className="link" onClick={props.leaveForGoogle}>
                    {copy.stepUp.inThisTab}
                  </button>{" "}
                  {copy.stepUp.inThisTabCost}
                </p>
              ) : null}
              {state.emailSentTo !== undefined ? <p>{copy.stepUp.emailSent(state.emailSentTo)}</p> : null}
              {state.emailFailed ? <p role="alert">{state.emailFailure}</p> : null}
            </div>
          ) : null}
          <div className={styles.doorActions}>
            <AlertDialog.Cancel asChild>
              <Button tone="secondary">{copy.stepUp.cancel}</Button>
            </AlertDialog.Cancel>
            <Button tone="primary" onClick={() => state.act(current)} disabled={state.primaryDisabled}>
              {state.primaryLabel}
            </Button>
          </div>
          {other !== null ? (
            <p className={styles.otherDoor}>
              <button type="button" className="link" onClick={() => state.act(other)}>
                {other === "google" ? copy.stepUp.orGoogle : copy.stepUp.orEmail}
              </button>
            </p>
          ) : null}
        </>
      ) : (
        // A server from before the two doors: the full-page warning, word for word as it was.
        <>
          <div className={styles.body}>
            <p>{copy.stepUp.footnote}</p>
          </div>
          <div className={styles.actions}>
            <AlertDialog.Cancel asChild>
              <Button tone="secondary">{copy.stepUp.cancel}</Button>
            </AlertDialog.Cancel>
            <Button tone="primary" onClick={props.leaveForGoogle}>
              {copy.stepUp.confirm}
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
