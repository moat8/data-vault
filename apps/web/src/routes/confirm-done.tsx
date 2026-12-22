import { useEffect } from "react";
import { createRoute } from "@tanstack/react-router";
import { stepUpWindowReasonSchema } from "@moat8/contract";
import { z } from "zod";
import { copy } from "../copy.js";
import { Wordmark } from "../ui/Wordmark.js";
import { rootRoute } from "./root.js";
import styles from "./screens.module.css";

/**
 * **`/confirm/done` — where the Google step-up window lands**.
 *
 * The server sends the window here and nowhere else, with a `reason` from the closed set when
 * nothing changed. The page never tells the tab that opened it anything — the opener link was cut
 * as the window opened — because that tab is already asking the session read, which is the fact.
 *
 * On success it tries to close itself, and does not check first whether it is the window the SPA
 * opened: `window.name` does not survive the trip — Firefox and Safari clear it on a cross-site
 * navigation, and this window has just been to Google and back. It does not need to. A browser lets a
 * script close only a window a script opened; anywhere else (a bookmark, a pasted address) `close()`
 * is ignored and the page stays. Whenever it stays, it says one line — *go back to your Moat8 tab* —
 * and offers nothing to press, like the email link's page: that tab has already carried on.
 *
 * Outside the signed-in layout: a window whose `reason` is `signed_out` has no session to load.
 */

const confirmDoneSearchSchema = z.object({
  reason: stepUpWindowReasonSchema.optional().catch(undefined),
});

/** Long enough for the page to paint, short enough that nobody starts reading it. */
const CLOSE_AFTER_MS = 300;

export const confirmDoneRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/confirm/done",
  validateSearch: confirmDoneSearchSchema,
  component: ConfirmDoneScreen,
});

function ConfirmDoneScreen() {
  const { reason } = confirmDoneRoute.useSearch();
  useEffect(() => {
    if (reason !== undefined) return;
    const timer = setTimeout(() => globalThis.close(), CLOSE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [reason]);

  return (
    <main className={styles.centered}>
      <div className={styles.signInCard}>
        <div className={styles.wordmark}>
          <Wordmark />
        </div>
        <h1 className={styles.signInTitle}>{copy.stepUp.linkTitle}</h1>
        <p className={styles.signInLede} role={reason === undefined ? "status" : "alert"}>
          {reason === undefined ? copy.stepUp.windowDone : copy.stepUp.windowReason[reason]}
        </p>
      </div>
    </main>
  );
}
