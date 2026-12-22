import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { isApiFailure } from "../api/api-failure.js";
import { presentFailure } from "../errors/failure.js";
import { STEP_UP_WINDOW_NAME, stepUpEmailRequestResponseSchema } from "@moat8/contract";
import { mutate } from "../api/request.js";
import { copy } from "../copy.js";
import { sessionQueryOptions, signInMethodsQueryOptions } from "./session.js";

/**
 * **The two doors that do not leave the page, as one hook**.
 *
 * Two places open them: the dialog a refusal raises over a form [`step-up-dialog.tsx`], and the panel
 * a gated screen shows *in place of* its form when the window has already run out
 * [`screens/step-up-first.tsx`]. Both need the same rules — which door is the button, what a send
 * says, how long *Send another link* rests, and how the page learns the outcome — so the rules live
 * here and each caller only lays them out.
 *
 * - **Google, in a window of its own.** `window.open` to the served `window_path`; the server lands
 *   that window on a page that closes itself. The opener link is cut the moment the window exists, so
 *   nothing Google serves can reach back into this page.
 * - **A link by email**, to the Account's own address, that confirms as soon as it is opened in this
 *   browser. *Send another link* rests for a while after each send: the server limits links per
 *   address, and a button that invites a refusal is a worse sentence than a short wait.
 *
 * **How it knows** is the same for both, and it is the session read, asked again when the person
 * comes back: both doors confirm in another tab or window, so the moment worth asking is this tab
 * becoming visible or this window regaining focus (a closing Google window hands focus back here) —
 * not a timer. `GET /api/auth/session` says until when this session counts as recently authenticated,
 * and the moment that moves past what the server said **when the doors opened** — a fresh read, never
 * the cached one, which can be older than a confirmation made elsewhere — the doors say so. The
 * server moving it, not this machine's clock, is the fact; and the server checks the window again on
 * the action itself. No `BroadcastChannel`, no `postMessage`, no storage: the server is the one place both
 * doors write to, and `test/browser-storage.test.ts` still sees exactly one key in this app.
 */

/** Everything the doors need from a refusal's `details`, or from the constants for an up-front ask. */
export interface StepUpDoors {
  /** The full-page flow: the fallback, and the only door on a server from before the other two. */
  readonly stepUpPath: string;
  readonly windowPath: string | undefined;
  readonly emailPath: string | undefined;
  /** From the refusal when there is one; otherwise the session read supplies both. */
  readonly googleLinked: boolean | undefined;
  readonly signInMethod: "google" | "email" | null | undefined;
}

export type Door = "google" | "email";

/**
 * **Which door is the button and which is the link** — a pure function, so the rule is one table:
 *
 * | signed in by | Google identity | primary | link |
 * | --- | --- | --- | --- |
 * | email | yes | email | Google |
 * | email | no | email | — |
 * | Google | — | Google | email |
 * | unknown (older session) | yes | Google | email |
 * | unknown (older session) | no | email | — |
 *
 * A door the server did not name is never offered, whatever the table says.
 */
export function chooseDoors(facts: {
  readonly signInMethod: "google" | "email" | null | undefined;
  readonly googleLinked: boolean | undefined;
  readonly hasWindow: boolean;
  readonly hasEmail: boolean;
}): { readonly primary: Door | null; readonly other: Door | null } {
  const signedInWithGoogle = facts.signInMethod === "google";
  // A Google sign-in *is* a Google identity, whatever an older answer said about the Account.
  const google = facts.hasWindow && (signedInWithGoogle || facts.googleLinked === true);
  const email = facts.hasEmail;
  const preferred: Door =
    facts.signInMethod === "email" ? "email" : signedInWithGoogle ? "google" : facts.googleLinked ? "google" : "email";
  const primary: Door | null =
    preferred === "google" ? (google ? "google" : email ? "email" : null) : email ? "email" : google ? "google" : null;
  const other: Door | null =
    primary === "google" ? (email ? "email" : null) : primary === "email" ? (google ? "google" : null) : null;
  return { primary, other };
}

/** How long *Send another link* rests after a send — the server allows five a minute per address. */
export const RESEND_AFTER_MS = 20_000;

type Phase = "choose" | "google" | "email" | "confirmed";

interface EmailState {
  readonly status: "idle" | "sending" | "sent" | "failed";
  readonly to?: string;
  readonly failure?: unknown;
}

export interface StepUpDoorState {
  /** `confirmed` once the session read says the window moved past what it said when the doors opened. */
  readonly phase: Phase;
  /** The door on the button — the one pressed last, or the one this session signed in through. */
  readonly current: Door | null;
  /** The door on the line of text under it, when the Account has a second one. */
  readonly other: Door | null;
  readonly primaryLabel: string;
  readonly primaryDisabled: boolean;
  readonly googleWaiting: boolean;
  readonly googleBlocked: boolean;
  readonly emailSentTo: string | undefined;
  readonly emailFailed: boolean;
  /** The sentence for a failed send, when there is one. */
  readonly emailFailure: string | undefined;
  readonly act: (which: Door) => void;
}

/**
 * The doors' state, fresh each time `active` turns on: a door opened last time is not open now.
 * Re-reads the session on focus only while a door is open and `active` holds.
 */
export function useStepUpDoors(active: boolean, doors: StepUpDoors | null): StepUpDoorState {
  const [phase, setPhase] = useState<Phase>("choose");
  const [door, setDoor] = useState<Door | null>(null);
  const [googleBlocked, setGoogleBlocked] = useState(false);
  const [email, setEmail] = useState<EmailState>({ status: "idle" });
  const [resting, setResting] = useState(false);
  /** When the doors opened: a session answer fetched after this is a fresh read, not the cache's. */
  const openedAt = useRef(0);
  /**
   * What the server said on the first fresh read after the doors opened; only a later value is the
   * server moving the clock. `null` until that read lands, and nothing is confirmed before it — no
   * loss, since a door has to be pressed and finished elsewhere first.
   */
  const [untilAtOpen, setUntilAtOpen] = useState<string | undefined | null>(null);

  const waiting = active && (phase === "google" || (phase === "email" && email.status === "sent"));

  const session = useQuery(sessionQueryOptions());
  const { refetch, data, dataUpdatedAt } = session;
  // [on-prem package] A server without Google, or without a relay, still names both routes; a door it
  // says it does not have is not offered — an Account linked to Google before the switch included.
  const methods = useQuery(signInMethodsQueryOptions()).data;

  const doorsNow = chooseDoors({
    signInMethod: doors?.signInMethod !== undefined ? doors.signInMethod : data?.sign_in_method,
    googleLinked: doors?.googleLinked ?? data?.google_linked,
    hasWindow: doors?.windowPath !== undefined && methods?.google !== false,
    hasEmail: doors?.emailPath !== undefined && methods?.email !== false,
  });

  useEffect(() => {
    if (!active) return;
    setPhase("choose");
    setDoor(null);
    setGoogleBlocked(false);
    setEmail({ status: "idle" });
    setResting(false);
    setUntilAtOpen(null);
    openedAt.current = Date.now();
    void refetch({ cancelRefetch: false });
  }, [active]);

  // The baseline: the first answer that landed after the doors opened, whoever asked for it.
  useEffect(() => {
    if (active && untilAtOpen === null && data !== undefined && dataUpdatedAt >= openedAt.current) {
      setUntilAtOpen(data.reauthenticated_until);
    }
  }, [active, untilAtOpen, data, dataUpdatedAt]);

  // Coming back to this tab or window is the moment to ask again — and only while a door is open.
  useEffect(() => {
    if (!waiting) return;
    const ask = () => {
      if (document.visibilityState === "visible") void refetch({ cancelRefetch: false });
    };
    globalThis.addEventListener("focus", ask);
    document.addEventListener("visibilitychange", ask);
    return () => {
      globalThis.removeEventListener("focus", ask);
      document.removeEventListener("visibilitychange", ask);
    };
  }, [waiting, refetch]);

  const until = data?.reauthenticated_until;
  useEffect(() => {
    if (!waiting || untilAtOpen === null || until === undefined) return;
    const before = untilAtOpen === undefined ? 0 : Date.parse(untilAtOpen);
    if (Date.parse(until) > before) setPhase("confirmed");
  }, [waiting, untilAtOpen, until]);

  useEffect(() => {
    if (!resting) return;
    const timer = setTimeout(() => setResting(false), RESEND_AFTER_MS);
    return () => clearTimeout(timer);
  }, [resting]);

  function openGoogle() {
    if (!doors?.windowPath) return;
    setDoor("google");
    const opened = globalThis.open(doors.windowPath, STEP_UP_WINDOW_NAME, "popup,width=520,height=680");
    if (!opened) {
      setGoogleBlocked(true);
      return;
    }
    // Cut the link back to this page before the window leaves our origin for Google's.
    try {
      opened.opener = null;
    } catch {
      // A browser that refuses the assignment has not given the window a way back either.
    }
    setGoogleBlocked(false);
    setPhase("google");
  }

  async function sendEmail() {
    if (!doors?.emailPath) return;
    setDoor("email");
    setGoogleBlocked(false);
    setPhase("email");
    setEmail({ status: "sending" });
    try {
      const sent = await mutate({ method: "POST", path: doors.emailPath, schema: stepUpEmailRequestResponseSchema });
      setEmail({ status: "sent", to: sent.to });
      setResting(true);
    } catch (failure) {
      setEmail({ status: "failed", failure });
    }
  }

  const current = door ?? doorsNow.primary;
  const other = current === null ? null : current === doorsNow.primary ? doorsNow.other : doorsNow.primary;

  return {
    phase,
    current,
    other,
    primaryLabel:
      current === "google"
        ? copy.stepUp.google
        : email.status === "sending"
          ? copy.stepUp.emailSending
          : email.status === "sent"
            ? copy.stepUp.emailAgain
            : copy.stepUp.email,
    primaryDisabled: current === "email" && (email.status === "sending" || resting),
    googleWaiting: phase === "google",
    googleBlocked,
    emailSentTo: email.status === "sent" ? email.to : undefined,
    emailFailed: email.status === "failed",
    emailFailure: email.status === "failed" ? emailFailureSentence(email.failure) : undefined,
    act: (which: Door) => (which === "google" ? openGoogle() : void sendEmail()),
  };
}

/**
 * The server answers a step-up link it cannot send with the sign-in page's `email_sign_in_unavailable`,
 * whose sentence points to Google — wrong advice here, where the Account may have no Google at all.
 */
function emailFailureSentence(failure: unknown): string {
  if (isApiFailure(failure) && failure.error === "email_sign_in_unavailable") return copy.stepUp.emailUnavailable;
  return presentFailure(failure).sentence;
}
