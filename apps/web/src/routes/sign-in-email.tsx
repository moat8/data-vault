import { useState } from "react";
import { Link, createRoute, useNavigate } from "@tanstack/react-router";
import { EMAIL_SIGN_IN_CONFIRM_PATH, emailSignInConfirmResponseSchema, type EmailSignInConfirmWire } from "@moat8/contract";
import { z } from "zod";
import { ApiFailure, isApiFailure } from "../api/api-failure.js";
import { publicPost } from "../api/public-post.js";
import { copy } from "../copy.js";
import { presentFailure } from "../errors/failure.js";
import { Button } from "../ui/Button.js";
import { Wordmark } from "../ui/Wordmark.js";
import { rootRoute } from "./root.js";
import styles from "./screens.module.css";

/**
 * **`/sign-in/email?token=…` — the page the emailed link opens**.
 *
 * ⚠ **Arriving here spends nothing.** The `GET` renders a button and makes no request at all, and
 * that is the whole reason this screen exists instead of the link pointing straight at an API route:
 * mail providers prefetch links to scan them (Outlook's SafeLinks, every antivirus with a mail
 * plugin), and a one-shot token consumed by a scanner is a link that is already used by the time the
 * person clicks it. The button is what turns the link into a session.
 *
 * **It is a `<button>`, not an `<a>`** — the opposite of `/sign-in`'s Google control, and for the
 * opposite reason: `confirm` answers `200` with `Set-Cookie` rather than a redirect, so there is no
 * chain for the browser to own and the SPA navigates itself once the cookie is set.
 *
 * **Nothing is read out of the token.** It is a sealed payload the server minted; this screen
 * carries it from the address bar to `confirm` as an opaque string, and it is never parsed, never
 * stored and never logged.
 *
 * On `200` the session cookie exists, so `/` is enough: the dashboard's own `beforeLoad` loads the
 * session the same way it does after Google [`routes/authenticated.tsx`].
 */

/**
 * Typed search, as `sign-in.tsx` does it. `token` is **optional here and required by
 * the contract**: an address without one is not a wire failure to be caught, it is a person who
 * edited the URL or a mail client that truncated it, and it renders as the same refusal a token the
 * server rejects does — *this link is not valid*, with nothing sent.
 *
 * ⚠ **`.catch(undefined)` is the whole of that promise, and without it the screen breaks.** A
 * *failing* search schema is not an empty search: TanStack Router stores the validation error on the
 * match and renders `defaultErrorComponent` in place of the route, and this app sets none — so
 * `?token=` with nothing after it, the single most likely damaged address in the whole flow (a mail
 * client wrapping a long URL, a scanner rewriting it, somebody deleting the tail), would land on the
 * library's built-in *Something went wrong* box with a **Show Error** button on it.
 *
 * The same line covers the other edge of the same schema: search values are parsed before they get
 * here, so `?token=true` arrives as a boolean and `?token=123` as a number. Neither can be a sealed
 * payload, and both are now *no usable token* rather than a crash.
 *
 * **`max(4096)` matches `emailSignInConfirmSchema`**  — without it. a
 * token past the wire's own ceiling reached `confirm` and came back `400 validation_failed`. "That was not
 * accepted") would have rendered. The ceiling belongs to the contract; this is the same number,
 * caught here so a token too long to be real is *no usable token* before a request is made at all.
 */
const signInEmailSearchSchema = z.object({
  token: z.string().min(1).max(4096).optional().catch(undefined),
});

/**
 * **What an address with no usable token is: the refusal the server would have given it.**
 *
 * Written as an `ApiFailure` rather than as a sentence read out of `copy.ts` so that this screen
 * keeps `ui/Failure.tsx`'s rule — *no component decides what a failure says* — with one path through
 * `presentFailure()` and not two. Nothing is sent to produce it: `400 invalid_token` is what
 * `confirm` answers for a token it cannot open, and an address carrying none is the same fact
 * established one step earlier.
 */
const NO_USABLE_TOKEN = new ApiFailure({ status: 400, error: "invalid_token" });

export const signInEmailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in/email",
  validateSearch: signInEmailSearchSchema,
  component: SignInEmailScreen,
});

function SignInEmailScreen() {
  const { token } = signInEmailRoute.useSearch();
  const navigate = useNavigate();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  async function signIn() {
    if (token === undefined) return;
    setFailure(null);
    setPending(true);
    try {
      await publicPost({
        path: EMAIL_SIGN_IN_CONFIRM_PATH,
        schema: emailSignInConfirmResponseSchema,
        body: { token } satisfies EmailSignInConfirmWire,
      });
      // Deliberately still `pending`: the screen is leaving, and a control that returns to rest
      // invites a second click on a link that is now spent — which would answer `409`.
      await navigate({ to: "/" });
    } catch (error) {
      setFailure(error);
      setPending(false);
    }
  }

  return (
    <main className={styles.centered}>
      <div className={styles.signInCard}>
        <div className={styles.wordmark}>
          <Wordmark />
        </div>

        <h1 className={styles.signInTitle}>{copy.signInEmail.confirmTitle}</h1>

        {token === undefined ? (
          <ConfirmFailure failure={NO_USABLE_TOKEN} />
        ) : (
          <>
            <p className={styles.signInLede}>{copy.signInEmail.confirmLede}</p>
            <div className={styles.emailActions}>
              <Button tone="primary" onClick={() => void signIn()} disabled={pending}>
                {pending ? copy.signInEmail.confirming : copy.signInEmail.confirm}
              </Button>
            </div>
            {failure === null ? null : <ConfirmFailure failure={failure} />}
          </>
        )}
      </div>
    </main>
  );
}

/**
 * **The sentence comes from the code, and the action comes from what the person can still do.**
 *
 * `presentFailure()` writes the sentence for every case — the three D5 codes, an unreachable server,
 * a body that does not match its schema — so no branch here decides what a failure *says*. What the
 * branches decide is the one thing to offer beside it, and these are the
 * cases where somewhere to go is better advice than trying again:
 *
 * - **`410`** — the link timed out. A new one costs nothing, and `/sign-in` is where it is asked for.
 * - **`429`** — not the link's fault: the address is new and the per-IP account-creation limit
 *   refused to create the Account for it. The link is
 *   released rather than spent and works again once the window passes, but this screen has no clock
 *   to count that down with — `/sign-in` is where trying again, later, actually starts from.
 * - **`409`** — the link already worked. Pressing anything here will not sign anybody in again; the
 *   session it created is very likely sitting in another window, so the honest offer is the Vault.
 *
 * `400` gets no control on purpose. Its sentence already says where to go, and a *Request a new link*
 * button beside *this link is not valid* reads as an offer to repair something that cannot be
 * repaired.
 */
function ConfirmFailure({ failure }: { readonly failure: unknown }) {
  const code = isApiFailure(failure) ? failure.error : null;

  return (
    <div className={styles.emailFailure} role="alert">
      <p className={styles.emailFailureLine}>{presentFailure(failure).sentence}</p>
      {code === "link_expired" || code === "rate_limited" ? (
        <Link to="/sign-in" className="link">
          {copy.signInEmail.requestNew}
        </Link>
      ) : null}
      {code === "link_used" ? (
        <Link to="/" className="link">
          {copy.signInEmail.goToVault}
        </Link>
      ) : null}
    </div>
  );
}
