import { useEffect, useState, type FormEvent } from "react";
import { createRoute, useNavigate } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  EMAIL_SIGN_IN_REQUEST_PATH,
  emailSignInRequestResponseSchema,
  emailSignInRequestSchema,
  type EmailSignInRequestWire,
  signInReasonSchema,
} from "@moat8/contract";
import { z } from "zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { publicPost } from "../api/public-post.js";
import { setupCodeDisplay } from "../dashboard/setup-code-format.js";
import { desktopLinkFor } from "../screens/client-install.js";
import { sessionQueryOptions, signInMethodsQueryOptions } from "../session/session.js";
import { hasConnectAppReturn } from "../session/step-up-resume.js";
import { copy } from "../copy.js";
import { connectAppCopy } from "../screens/connect-app-copy.js";
import { InlineFailure } from "../ui/Failure.js";
import { Button } from "../ui/Button.js";
import { Wordmark } from "../ui/Wordmark.js";
import { rootRoute } from "./root.js";
import { LegalFooter } from "../legal/LegalLinks.js";
import styles from "./screens.module.css";

/**
 * **`/sign-in`: two ways in, and still no sign-up**.
 *
 * Registration is open — a stranger who signs in becomes an Account — so there is no
 * second flow and no second button *for signing up*. What arrived with D1 is a second **identity**:
 * a link in an email, beside Google rather than instead of it.
 *
 * **This screen still calls nothing authenticated, and that is a property rather than an accident.**
 * It is what makes the `401` handler's redirect here unable to loop: there is no request on this
 * screen that can be refused. `POST /api/auth/email/request` does not change that — it answers `200`
 * whether or not the address has an account, deliberately, so it has no refusal to loop on.
 * `GET /api/auth/methods` [on-prem package] does not either: it is public, and only says whether to draw
 * Google's button.
 *
 * Google's control is an **`<a href>`**, not a `fetch`. `/api/auth/google/start` answers `302` to
 * Google with a sealed state cookie; a redirect chain is the browser's to own. The `href` is built
 * from `AUTH_BASE_PATH`, so it is an **absolute** address rather than a route: it leaves the SPA, and
 * the router's `basepath` has nothing to do with it. The email form is the opposite shape and for the
 * opposite reason: nothing navigates, so it is a `fetch` through `api/public-post.ts`.
 *
 * **The tips opt-out is offered here, before the Account exists**: the address is collected
 * on this screen, so this is where refusing tips and offers has to be possible. One unchecked box
 * under both ways in, and its value lives in this component's state and nowhere else — it reaches the
 * server as `?tips=off` on Google's link or `tips_opt_out` in the email request's body, never through
 * browser storage (`test/browser-storage.test.ts`).
 */

/** The landing's page, not the SPA's: an absolute path out of the app, like Google's link. */
const PRIVACY_POLICY_PATH = "/privacy";

/**
 * Typed search params.
 *
 * `?reason=signed_out` is how the session-ended path tells this screen to explain itself. Typed
 * rather than read off `location.search`: a misspelling is a compile error here, where in the
 * untyped version it is a branch that silently never runs.
 */
const signInSearchSchema = z.object({
  // The closed set the API redirects here with, plus the SPA's own `signed_out`. Anything else in
  // the address is dropped rather than refused: a hand-typed reason is no reason to hide the form.
  reason: signInReasonSchema.optional().catch(undefined),
});

export const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  validateSearch: signInSearchSchema,
  component: SignInScreen,
});

function SignInScreen() {
  const { reason } = signInRoute.useSearch();
  // On the way to the desktop app's `/connect`: say so, and take a code the
  // person already holds straight to the app. Read once — the key is the only witness to it.
  const [forTheApp] = useState(hasConnectAppReturn);
  const [tipsOptOut, setTipsOptOut] = useState(false);
  // Once a link is sent, its token holds the box as it was at send: the box shows that value and
  // takes no more ticks, so a refusal made after the send cannot look kept when it is not.
  const [linkSent, setLinkSent] = useState(false);
  // [on-prem package] A customer's server may sign in by email only, or by Google with no relay. Each
  // door stays until the server says `false`.
  const methods = useQuery(signInMethodsQueryOptions());

  return (
    <main className={styles.centered}>
      <div className={styles.signInCard}>
        <div className={styles.wordmark}>
          <Wordmark />
        </div>

        {reason === undefined ? null : <p className={styles.signedOutNotice}>{copy.signIn.reason[reason]}</p>}

        <h1 className={styles.signInTitle}>{forTheApp ? connectAppCopy().signInTitle : copy.signIn.title}</h1>
        <p className={styles.signInLede}>{forTheApp ? copy.connectApp.signInLede : copy.signIn.lede}</p>

        {methods.data?.google === false ? null : (
          <a className={styles.googleButton} href={`${AUTH_BASE_PATH}/google/start${tipsOptOut ? "?tips=off" : ""}`}>
            <GoogleMark />
            {copy.signIn.google}
          </a>
        )}

        {methods.data?.email === false ? null : (
          <EmailSignInForm
            tipsOptOut={tipsOptOut}
            onSent={(sentTipsOptOut) => {
              // The value the link carries, not whatever the box says now: a tick made while the request
              // was in flight did not go with it.
              setTipsOptOut(sentTipsOptOut);
              setLinkSent(true);
            }}
          />
        )}

        <p className={styles.signInFootnote}>
          {copy.signIn.tipsLine}{" "}
          {/* A new tab, so reading the policy does not reload this screen and lose the box's tick. */}
          <a className="link" href={PRIVACY_POLICY_PATH} target="_blank" rel="noopener">
            {copy.signIn.privacyPolicy}
          </a>
        </p>
        <label className={styles.tipsOptOut}>
          <input
            type="checkbox"
            checked={tipsOptOut}
            disabled={linkSent}
            aria-describedby={linkSent ? "tips-sent-with-link" : undefined}
            // `disabled` is the browser's half; this is ours, so no event of any kind moves a
            // controlled box off the value the link carries.
            onChange={(event) => {
              if (!linkSent) setTipsOptOut(event.target.checked);
            }}
          />
          {copy.signIn.tipsOptOut}
        </label>
        {linkSent ? (
          <p id="tips-sent-with-link" className={styles.tipsSentNote}>
            {copy.signIn.tipsSentWithLink}
          </p>
        ) : null}

        {forTheApp ? <HaveCodeForm /> : null}

        <p className={styles.signInFootnote}>{copy.signIn.footnote}</p>
      </div>
      <LegalFooter />
    </main>
  );
}

/**
 * **A code already in hand goes straight to the app**, without signing in: the person the desktop app
 * sent here who was given a code by somebody else (a corporate account) or made one earlier. The code
 * is checked for shape here, so a typo is said at once rather than as a refusal in the app, and then
 * handed over by the app's own link — a click, so the browser lets it launch the app.
 */
function HaveCodeForm() {
  const [typed, setTyped] = useState("");
  const [invalid, setInvalid] = useState(false);

  function open(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const display = setupCodeDisplay(typed);
    setInvalid(display === null);
    if (display !== null) globalThis.location.assign(desktopLinkFor(display));
  }

  return (
    <form className={styles.haveCode} onSubmit={open}>
      <h2 className={styles.haveCodeTitle}>{copy.connectApp.haveCodeTitle}</h2>
      <label className={styles.emailLabel} htmlFor="have-setup-code">
        {copy.connectApp.haveCodeLabel}
      </label>
      <input
        id="have-setup-code"
        className={styles.emailInput}
        placeholder="M8-XXXX-XXXX-XXXX"
        autoComplete="off"
        spellCheck={false}
        value={typed}
        onChange={(event) => {
          setTyped(event.target.value);
          setInvalid(false);
        }}
        aria-invalid={invalid}
        aria-describedby={invalid ? "have-setup-code-error" : undefined}
      />
      {invalid ? (
        <p id="have-setup-code-error" className={styles.emailFailureLine} role="alert">
          {copy.connectApp.haveCodeInvalid}
        </p>
      ) : null}
      <Button tone="secondary" type="submit">
        {copy.connectApp.haveCodeOpen}
      </Button>
    </form>
  );
}

/**
 * **An address, a button, and one sentence afterwards**.
 *
 * The form is replaced by *check your inbox* rather than joined by it: the person's next move is in
 * their mail client, and leaving the field on screen invites a second send that produces a second
 * link and invalidates nothing.
 *
 * **The `200` says nothing about whether a message left.** `request` answers the same for an address
 * with an account, an address without one, and an address over its own per-minute limit — so
 * this screen says *we sent a link* and never *your account exists*. The two refusals it can be told
 * about are `429` and `503`, and both reach the sentence through `presentFailure()` like every other
 * failure in the app; there is no per-status branch here.
 *
 * **`emailSignInRequestSchema.safeParse` runs before the request does**. `type="email"` lets a browser through addresses the wire refuses (`a@b`), and without this
 * check that shape reached the server only to come back `400 validation_failed` — a worse answer
 * than the field-level sentence a form is supposed to give, and on the schema that is the one true
 * copy of the rule rather than a second one hand-written here.
 *
 * `tips_opt_out` is the screen's box, sent only when checked — the server seals it into the
 * link, so the box as it was at *send* is the one that counts. `onSent` hands the screen that value,
 * and the screen then holds the box at it.
 */
/** How often the *link sent* screen looks for the session the emailed link creates in another tab. */
const SIGNED_IN_ELSEWHERE_POLL_MS = 3_000;

function EmailSignInForm({
  tipsOptOut,
  onSent,
}: {
  readonly tipsOptOut: boolean;
  readonly onSent: (sentTipsOptOut: boolean) => void;
}) {
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);

  /**
   * The emailed link opens in a new tab and signs in there; the cookie is the browser's, so this tab
   * only has to notice and carry on into the Vault — and, through the one-shot key that lives in
   * *this* tab, on to the desktop app's `/connect` if that is where it was going. Each *not yet* is a `401`, which the session-ended handler leaves alone on this
   * screen [`session/session-ended-handler.ts`].
   */
  const queryClient = useQueryClient();
  useEffect(() => {
    if (sentTo === null) return;
    // The first look waits a beat: nobody has opened the email yet.
    const timer = setInterval(() => {
      queryClient.fetchQuery({ ...sessionQueryOptions(), staleTime: 0 }).then(
        () => {
          clearInterval(timer);
          void navigate({ to: "/" });
        },
        () => {},
      );
    }, SIGNED_IN_ELSEWHERE_POLL_MS);
    return () => clearInterval(timer);
  }, [sentTo, queryClient, navigate]);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [invalid, setInvalid] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFailure(null);

    const parsed = emailSignInRequestSchema.safeParse({
      email,
      ...(tipsOptOut ? { tips_opt_out: true } : {}),
    } satisfies EmailSignInRequestWire);
    if (!parsed.success) {
      // At the field, not above it  — and nothing is sent.
      setInvalid(true);
      return;
    }
    setInvalid(false);

    setPending(true);
    try {
      await publicPost({
        path: EMAIL_SIGN_IN_REQUEST_PATH,
        schema: emailSignInRequestResponseSchema,
        body: parsed.data,
      });
      setSentTo(email);
      onSent(parsed.data.tips_opt_out === true);
    } catch (error) {
      setFailure(error);
    } finally {
      setPending(false);
    }
  }

  if (sentTo !== null) {
    return (
      // `role="status"` and not `role="alert"`: nothing went wrong, and the form this replaced is
      // gone from the screen, so the sentence is the only thing left to read.
      <div className={styles.emailSent} role="status">
        <p className={styles.emailSentLine}>{copy.signInEmail.sent(sentTo)}</p>
        <p className={styles.signInFootnote}>{copy.signInEmail.sentHint}</p>
      </div>
    );
  }

  return (
    <form className={styles.emailForm} onSubmit={(event) => void submit(event)}>
      <label className={styles.emailLabel} htmlFor="sign-in-email">
        {copy.signInEmail.emailLabel}
      </label>
      {/* `type="email"` and `required` rather than a hand-written check: the browser's own
          validation is the same rule `emailSignInRequestSchema` states, said where a person can act
          on it, and the server normalises and re-validates whatever arrives regardless [D2]. */}
      <input
        id="sign-in-email"
        className={styles.emailInput}
        type="email"
        name="email"
        autoComplete="email"
        required
        value={email}
        onChange={(event) => {
          setEmail(event.target.value);
          setInvalid(false);
        }}
      />
      {/* Client-side, and deliberately not `InlineFailure`: nothing was sent, so there is no
          `ApiFailure` for `presentFailure()` to read — this is react-hook-form's sibling pattern
          from `screens/source-connect.tsx`'s `fieldRequired`, said at the field it belongs to. */}
      {invalid ? (
        <p className={styles.emailFailureLine} role="alert">
          {copy.signInEmail.invalidEmail}
        </p>
      ) : null}
      <Button tone="secondary" type="submit" disabled={pending}>
        {pending ? copy.signInEmail.submitting : copy.signInEmail.submit}
      </Button>
      {/* At the control that failed, and the control is back at rest. */}
      {failure === null ? null : <InlineFailure error={failure} />}
    </form>
  );
}

/**
 * Google's mark, in `currentColor` — a monochrome glyph rather than the four-colour logo.
 *
 * Deliberate: the four-colour mark is Google's trademark with its own placement rules.
 */
function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M21.6 12.23c0-.7-.06-1.37-.18-2.02H12v3.82h5.38a4.6 4.6 0 0 1-2 3.02v2.5h3.24c1.89-1.74 2.98-4.3 2.98-7.32Z"
        fill="currentColor"
        opacity="0.9"
      />
      <path
        d="M12 22c2.7 0 4.96-.9 6.62-2.43l-3.24-2.51c-.9.6-2.05.96-3.38.96-2.6 0-4.8-1.76-5.59-4.12H3.06v2.59A10 10 0 0 0 12 22Z"
        fill="currentColor"
        opacity="0.75"
      />
      <path
        d="M6.41 13.9a6 6 0 0 1 0-3.8V7.51H3.06a10 10 0 0 0 0 8.98l3.35-2.6Z"
        fill="currentColor"
        opacity="0.6"
      />
      <path
        d="M12 5.98c1.47 0 2.79.5 3.83 1.5l2.87-2.87C16.95 2.99 14.7 2 12 2a10 10 0 0 0-8.94 5.51l3.35 2.6C7.2 7.74 9.4 5.98 12 5.98Z"
        fill="currentColor"
        opacity="0.85"
      />
    </svg>
  );
}
