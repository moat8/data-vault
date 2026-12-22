import { useEffect, useRef, useState } from "react";
import { createRoute } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { STEP_UP_EMAIL_CONFIRM_PATH, stepUpEmailConfirmResponseSchema, type StepUpEmailConfirmWire } from "@moat8/contract";
import { z } from "zod";
import { isApiFailure } from "../api/api-failure.js";
import { readCsrfToken } from "../api/csrf.js";
import { mutate } from "../api/request.js";
import { copy } from "../copy.js";
import { ensureShownVault } from "../session/session.js";
import { Wordmark } from "../ui/Wordmark.js";
import { rootRoute } from "./root.js";
import styles from "./screens.module.css";

/**
 * **`/confirm/email?token=…` — the page the step-up link opens, and it confirms as it opens**.
 *
 * ## Why this page has no button when the sign-in link's page does
 *
 * `/sign-in/email` keeps a button because a sign-in link is spent by whoever presses it: a mail
 * scanner that fetched and *ran* the page would sign itself in, or burn the link on its way to the
 * person. This link cannot be spent that way. `confirm` is an **authenticated** write that works
 * only from **the session that asked for the link**: a scanner holds no session, so its request is a
 * `401` before the token is even opened; a different browser's session gets `403
 * step_up_other_session` before anything is burned. So opening the page in the right browser is
 * already the proof the button would have asked for, and the page asks for nothing more. The token
 * still leaves only in the `POST` body — the `GET` that opened this page sends it nowhere.
 *
 * It confirms **once**: a ref guards against a second run of the effect (React's development
 * double-mount), because a second `POST` would answer `409 link_used` over the success line.
 *
 * ## One line, and nothing to press
 *
 * A browser does not let a page close a tab it did not open, so the line says where to go instead:
 * back to the Moat8 tab, which has already carried on by itself — its dialog was polling the session.
 * Every refusal is one line too, and says the one thing that is true of it: another browser (the link
 * is **not** spent and still works where it was asked), signed out here, expired, used, not valid.
 *
 * A browser with no session here is said without sending anything (no double-submit cookie means no
 * session). A session that ended between the ask and the click answers `401`, and `mutate` does with
 * it what it does everywhere: the sign-in screen, which says *you were signed out*.
 */

const confirmEmailSearchSchema = z.object({
  token: z.string().min(1).max(4096).optional().catch(undefined),
});

type Outcome = "confirming" | "done" | "other-browser" | "signed-out" | "expired" | "used" | "invalid";

export const confirmEmailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/confirm/email",
  validateSearch: confirmEmailSearchSchema,
  component: ConfirmEmailScreen,
});

/** The refusals, by code, each to its one line. Anything unrecognised reads as *not valid*. */
function outcomeOf(error: string): Outcome {
  if (error === "step_up_other_session") return "other-browser";
  if (error === "link_expired") return "expired";
  if (error === "link_used") return "used";
  return "invalid";
}

const LINE: Record<Outcome, string> = {
  confirming: copy.stepUp.linkConfirming,
  done: copy.stepUp.linkDone,
  "other-browser": copy.stepUp.linkOtherBrowser,
  "signed-out": copy.stepUp.linkSignedOut,
  expired: copy.stepUp.linkExpired,
  used: copy.stepUp.linkUsed,
  invalid: copy.stepUp.linkInvalid,
};

function ConfirmEmailScreen() {
  const queryClient = useQueryClient();
  const { token } = confirmEmailRoute.useSearch();
  const [outcome, setOutcome] = useState<Outcome>(token === undefined ? "invalid" : "confirming");
  const sent = useRef(false);

  useEffect(() => {
    if (token === undefined || sent.current) return;
    sent.current = true;

    // No double-submit cookie means no session in this browser: nothing to confirm, and a request
    // would only be refused. Said without sending anything.
    if (readCsrfToken() === null) {
      setOutcome("signed-out");
      return;
    }

    void (async () => {
      try {
        await ensureShownVault(queryClient);
        await mutate({
          method: "POST",
          path: STEP_UP_EMAIL_CONFIRM_PATH,
          schema: stepUpEmailConfirmResponseSchema,
          body: { token } satisfies StepUpEmailConfirmWire,
        });
        setOutcome("done");
      } catch (failure) {
        setOutcome(isApiFailure(failure) ? outcomeOf(failure.error) : "invalid");
      }
    })();
  }, [token, queryClient]);

  const refused = outcome !== "confirming" && outcome !== "done";

  return (
    <main className={styles.centered}>
      <div className={styles.signInCard}>
        <div className={styles.wordmark}>
          <Wordmark />
        </div>
        <h1 className={styles.signInTitle}>{copy.stepUp.linkTitle}</h1>
        <p className={styles.signInLede} role={refused ? "alert" : "status"}>
          {LINE[outcome]}
        </p>
      </div>
    </main>
  );
}
