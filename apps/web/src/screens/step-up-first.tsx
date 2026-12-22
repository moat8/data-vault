import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { STEP_UP_EMAIL_REQUEST_PATH, STEP_UP_PATH, STEP_UP_WINDOW_PATH } from "@moat8/contract";
import { copy } from "../copy.js";
import { SESSION_QUERY_KEY, useSession } from "../session/session.js";
import { useStepUp } from "../session/step-up.js";
import { type StepUpDoors, useStepUpDoors } from "../session/step-up-doors.js";
import type { StepUpIntent } from "../session/step-up-resume.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import styles from "./screens.module.css";

/**
 * **Confirm first, then the form**.
 *
 * A screen whose one action is step-up gated — making a Setup code — used to show its form and learn
 * about the window only from the refusal, after everything was typed. The dialog keeps what was typed
 * since the fifth amendment, but the order was still backwards: fill in, press, *confirm it is you*,
 * press again.  When
 * the session read says the window has already run out, the screen shows this panel **in place of
 * its form**, with the same doors in the same order as the dialog; the form appears once the session
 * read says the window is open again.
 *
 * **A form once shown is never taken away.** The window closes on its own while a page is open; a
 * screen that swapped its form back for this panel on the next keystroke would drop what was typed —
 * the very thing this exists to prevent. So the answer latches: once the form is on screen it stays,
 * and a window that closes while the person is typing is caught by the refusal's dialog, which keeps
 * the form as it is. That dialog is the safety net, not the first ask.
 *
 * The session read is asked again on arrival: its answer is cached for the whole visit, and a person
 * who confirmed in another tab should get the form here, not a second confirmation.
 */
export function useStepUpFirst(): { readonly needed: boolean; readonly justConfirmed: boolean } {
  const session = useSession();
  const queryClient = useQueryClient();
  const until = session.reauthenticated_until;
  const staleNow = until !== undefined && Date.parse(until) <= Date.now();
  const [formShown, setFormShown] = useState(!staleNow);
  const [justConfirmed, setJustConfirmed] = useState(false);

  useEffect(() => {
    void queryClient.refetchQueries({ queryKey: SESSION_QUERY_KEY, exact: true });
  }, [queryClient]);

  useEffect(() => {
    if (formShown || staleNow) return;
    setFormShown(true);
    setJustConfirmed(true);
  }, [formShown, staleNow]);

  return { needed: !formShown && staleNow, justConfirmed };
}

/** The doors a gated screen asks with before any refusal: the contract's constants, the same routes a refusal names. */
const DOORS: StepUpDoors = {
  stepUpPath: STEP_UP_PATH,
  windowPath: STEP_UP_WINDOW_PATH,
  emailPath: STEP_UP_EMAIL_REQUEST_PATH,
  // Read off the session instead, as the dialog does when a refusal did not say.
  googleLinked: undefined,
  signInMethod: undefined,
};

/**
 * The panel itself: one primary door — the way this session signed in — and the other as a line of
 * text under it, exactly as in the dialog. No *Not now*: this is a page, and leaving it is the way
 * out. A blocked Google window falls back to the full page, and here that costs nothing — nothing
 * has been typed yet — so the sentence about losing the form is not said.
 */
export function StepUpFirst({ intent, line = copy.stepUp.firstLine }: { readonly intent: StepUpIntent; readonly line?: string }) {
  const stepUp = useStepUp();
  const state = useStepUpDoors(true, DOORS);
  const { current, other } = state;

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.stepUp.firstTitle}</h2>
      <p className={styles.sectionLine}>{line}</p>
      {state.googleWaiting || state.googleBlocked || state.emailSentTo !== undefined || state.emailFailed ? (
        <div className={styles.doorStatus} role="status">
          {state.googleWaiting ? <p>{copy.stepUp.googleWaiting}</p> : null}
          {state.googleBlocked ? (
            <p>
              {copy.stepUp.googleBlocked}{" "}
              <button type="button" className="link" onClick={() => stepUp.leaveForGoogle(intent)}>
                {copy.stepUp.inThisTab}
              </button>
            </p>
          ) : null}
          {state.emailSentTo !== undefined ? <p>{copy.stepUp.emailSent(state.emailSentTo)}</p> : null}
          {state.emailFailed ? <p role="alert">{state.emailFailure}</p> : null}
        </div>
      ) : null}
      {current !== null ? (
        <div className={styles.sectionActions}>
          <Button tone="primary" onClick={() => state.act(current)} disabled={state.primaryDisabled}>
            {state.primaryLabel}
          </Button>
        </div>
      ) : null}
      {other !== null ? (
        <p className={styles.otherDoor}>
          <button type="button" className="link" onClick={() => state.act(other)}>
            {other === "google" ? copy.stepUp.orGoogle : copy.stepUp.orEmail}
          </button>
        </p>
      ) : null}
    </Panel>
  );
}
