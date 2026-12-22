import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "@tanstack/react-router";
import { APP_BASE_PATH, STEP_UP_EMAIL_REQUEST_PATH, STEP_UP_PATH, STEP_UP_WINDOW_PATH } from "@moat8/contract";
import { isApiFailure } from "../api/api-failure.js";
import { isPaymentPath } from "../routing/security-headers.js";
import { makeKnownPathPredicate } from "../routing/known-path.js";
import { StepUpDialog } from "./step-up-dialog.js";
import type { StepUpDoors } from "./step-up-doors.js";
import {
  STEP_UP_RETURN_PATH,
  takeStepUpResume,
  readStepUpResume,
  writeStepUpResume,
  type StepUpIntent,
} from "./step-up-resume.js";

/**
 * **Step-up, end to end**.
 *
 * Four moves, and each one is a rule rather than a convenience:
 *
 * 1. **Branch on the code.** `step_up_required` is a member of the error union, so this
 *    never sniffs `details` for a key. A client branching on the *presence* of an optional field is
 *    a contract nobody wrote down.
 * 2. A dialog saying Google will ask again, and why. Never
 *    an unannounced redirect — a page that vanishes to a Google sign-in screen without warning is
 *    indistinguishable from a phishing hop.
 * 3. **Leave**, to the `step_up_path` the refusal named. Served rather than hardcoded, so the one
 *    route that performs a step-up is named in one place (`step-up.operations.ts`'s `STEP_UP_PATH`).
 * 4. **Come back and resume.** The server redirects to a fixed `/`. so where the person was is read from the one-shot key, deleted,
 *    validated against the router's own route table, and only then navigated to.
 *
 * **Nothing is replayed.** The intent tells the screen what the person was in the middle of; the
 * write is still their click. Re-running it after re-authentication is how one click becomes two
 * disconnects.
 *
 * The session is re-read on the way back with no code at all: a step-up is a full-page navigation,
 * so the app boots again and `beforeLoad` asks `GET /api/auth/session` afresh. That is worth saying out
 * loud, because "re-read after any step-up" otherwise looks unimplemented.
 *
 * ## Since the fifth amendment, moves 3 and 4 are the fallback
 *
 * A refusal from a current server also names two doors that **do not leave the page** — Google in a
 * window of its own, and a link by email — and the dialog offers those first
 * [`step-up-dialog.tsx`]. The screen behind it stays mounted, so a form keeps what was typed; the
 * dialog learns the outcome by polling the session read, then hands the click back. Leaving for
 * Google in this tab, with the resume key, is what is left for a blocked pop-up and for a server
 * that names no doors — and it still loses the form, which is why it now says so before the click.
 *
 * A gated screen whose window has already run out does not wait for the refusal: it shows the same
 * doors **in place of its form** [`screens/step-up-first.tsx`], and the dialog is then the safety net
 * for a window that closes while the person is typing.
 */

interface StepUpContextValue {
  /** Ask before navigation when the session's recent-authentication window has already expired. */
  readonly ask: (intent: StepUpIntent) => void;
  /**
   * Hands a caught error to the step-up flow. Returns `true` when it was a step-up refusal and the
   * warning is now on screen — in which case the caller shows no error of its own, because nothing
   * has failed. Returns `false` for every other failure, which the caller then presents.
   */
  readonly offer: (error: unknown, intent: StepUpIntent) => boolean;
  /**
   * Was this screen reached by resuming *this* intent? Consumed on the first `true`, so a re-render
   * does not re-open whatever it re-opened.
   */
  readonly claimResumed: (intent: StepUpIntent) => boolean;
  /**
   * The same question **without consuming the answer**, for a screen that has to put the person back
   * where the intent lives *before* the component that claims it has mounted. The wizard is the one
   * such screen: its second step is a query parameter (`?step=computer`), and a resume path may not
   * carry a query [`step-up-resume.ts`, check 3] — so without this a person who confirmed who they
   * are in the middle of creating a code came back to step one and had to find step two again.
   */
  readonly isResuming: (intent: StepUpIntent) => boolean;
  /**
   * The full-page fallback, for a screen that asked **before** a refusal and whose Google window was
   * blocked [`screens/step-up-first.tsx`]: writes the resume key for this screen and this intent, and
   * leaves for `STEP_UP_PATH` — the same leg the dialog's fallback takes.
   */
  readonly leaveForGoogle: (intent: StepUpIntent) => void;
}

const StepUpContext = createContext<StepUpContextValue | null>(null);

export function useStepUp(): StepUpContextValue {
  const value = useContext(StepUpContext);
  if (!value) throw new Error("useStepUp must be used inside <StepUpProvider>");
  return value;
}

interface PendingStepUp {
  readonly doors: StepUpDoors;
  readonly intent: StepUpIntent;
  readonly returnTo: string;
}

/**
 * Mounted inside the authenticated layout, not above it. `/sign-in` cannot step up — it calls
 * nothing authenticated — and a provider mounted over the whole app would run its resume
 * effect while the session request is still in flight, consuming the one-shot key on the way to a
 * redirect.
 */
export function StepUpProvider({ children }: { readonly children: ReactNode }) {
  const router = useRouter();
  const [pending, setPending] = useState<PendingStepUp | null>(null);
  const knowsPath = useMemo(() => makeKnownPathPredicate(router), [router]);
  const initialResume = readStepUpResume(knowsPath);
  // Child setup forms capture this on their first render, before the provider effect consumes it.
  const resumedIntent = useRef<StepUpIntent | null>(initialResume?.path === router.state.location.pathname ? initialResume.intent : null);

  useEffect(() => {
    const path = router.state.location.pathname;
    if (path !== STEP_UP_RETURN_PATH) {
      const resume = readStepUpResume(knowsPath);
      if (!resume || resume.path === path) takeStepUpResume(knowsPath);
      return;
    }
    const resume = readStepUpResume(knowsPath);
    if (!resume) { takeStepUpResume(knowsPath); return; }
    if (router.options.context.paymentDocument !== undefined && isPaymentPath(`${APP_BASE_PATH}${path}`) !== isPaymentPath(`${APP_BASE_PATH}${resume.path}`)) {
      // Root routing reloads the document; keep the one validated key until that document mounts.
      void router.navigate({href:resume.path, replace:true});
      return;
    }
    takeStepUpResume(knowsPath);
    resumedIntent.current = resume.intent;
    void router.navigate({href:resume.path, replace:true});
  }, []);

  const offer = useCallback(
    (error: unknown, intent: StepUpIntent): boolean => {
      if (!isApiFailure(error) || error.error !== "step_up_required") return false;

      const details = error.stepUpDetails();
      // A `step_up_required` whose `details` do not parse is a server that changed shape. There is
      // no honest recovery. so it falls through to the caller as an ordinary failure.
      if (!details) return false;

      setPending({
        doors: {
          stepUpPath: details.step_up_path,
          windowPath: details.window_path,
          emailPath: details.email_path,
          googleLinked: details.google_linked,
          signInMethod: details.sign_in_method,
        },
        intent,
        returnTo: router.state.location.pathname,
      });
      return true;
    },
    [router],
  );

  const ask = useCallback((intent: StepUpIntent): void => {
    setPending({
      doors: {
        stepUpPath: STEP_UP_PATH,
        windowPath: STEP_UP_WINDOW_PATH,
        emailPath: STEP_UP_EMAIL_REQUEST_PATH,
        googleLinked: undefined,
        signInMethod: undefined,
      },
      intent,
      returnTo: router.state.location.pathname,
    });
  }, [router]);

  const leaveForGoogle = useCallback(
    (intent: StepUpIntent): void => leave(STEP_UP_PATH, router.state.location.pathname, intent),
    [router],
  );

  const claimResumed = useCallback((intent: StepUpIntent): boolean => {
    if (resumedIntent.current !== intent) return false;
    resumedIntent.current = null;
    return true;
  }, []);

  const isResuming = useCallback((intent: StepUpIntent): boolean => resumedIntent.current === intent, []);

  const value = useMemo<StepUpContextValue>(
    () => ({ ask, offer, claimResumed, isResuming, leaveForGoogle }),
    [ask, offer, claimResumed, isResuming, leaveForGoogle],
  );

  return (
    <StepUpContext.Provider value={value}>
      {children}
      <StepUpDialog
        open={pending !== null}
        doors={pending?.doors ?? null}
        onClose={() => setPending(null)}
        leaveForGoogle={() => {
          if (!pending) return;
          leave(pending.doors.stepUpPath, pending.returnTo, pending.intent);
        }}
      />
    </StepUpContext.Provider>
  );
}

function leave(stepUpPath: string, returnTo: string, intent: StepUpIntent): void {
  // Written immediately before leaving, so a browser that never gets to Google leaves nothing
  // behind that a later visit would resume from.
  writeStepUpResume({ path: returnTo, intent });
  // A full-page navigation on purpose: this is a redirect chain through Google and the browser
  // must own it, exactly as the sign-in button does.
  globalThis.location.assign(stepUpPath);
}
