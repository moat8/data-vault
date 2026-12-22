import { readCookie, serializeCookie } from "../../platform/http/cookies.js";
import { constantTimeEquals, seal, unseal } from "../../platform/http/sealed-cookie.js";

/**
 * ⚠ **The per-flow cookie that binds a connect to the browser that started it**.
 *
 * §0.a asked whether a session cookie helps against a **stolen or guessed** `state`, and answered —
 * correctly — that it does not: `SameSite=Lax` attaches a session cookie to a top-level redirect by
 * design, so requiring one on the callback adds no CSRF protection whatsoever, and *whose* flow this
 * is, is a property of the `oauth_states` row. The user ruled on that and the ruling stands: the
 * callback is `@Public()`, ownership comes from the record, `userRequired` is struck.
 *
 * The direction it did not examine is a **planted** `state`. Registration is open, so an attacker
 * can obtain a Connection of their own and, with it, an `authorize_url` carrying **their** `state`
 * and **their** `code_challenge`. Sent to a victim as *"reconnect your Drive"*, that URL is a
 * genuine consent screen for the genuine application. The victim grants; the callback burns the
 * attacker's record; the scope minted is the **attacker's** Vault; PKCE passes, because the flow
 * really is the attacker's; and the victim's refresh token is attached to the attacker's Connection.
 * Both of the flow's existing defences are satisfied by construction, and the product then syncs the
 * victim's whole Drive into the attacker's Vault and out to the attacker's Device.
 *
 * Against **that** direction the cookie is decisive, and for a reason that has nothing to do with
 * CSRF: an attacker cannot set a cookie on this application's origin in the victim's browser. The
 * record says which flow; the cookie says which browser; neither alone is enough.
 *
 * ## Why this is not the `userRequired` the ruling struck
 *
 * A session is a long-lived ambient credential, and §0.a's objections to depending on one — a second
 * browser profile, a private window, ITP — are objections to *ambience*. This is **minted by the
 * request that starts the flow**, ten minutes before it is read, on the same origin, in the same
 * browser, and it authenticates nothing: a request carrying it is still anonymous, and the Vault
 * still comes from the record. Sign-in already pays this exact cost with the same mechanism
 * (`AuthController.start` seals `state` into a `__Host-` cookie and `callback` compares it with
 * `constantTimeEquals`), and the objection that kills it there — *"the cookie can be missing"* —
 * cannot arise for a value written by a request the same browser made moments earlier.
 *
 * ## What it holds, and why it is a list
 *
 * The `state` values of the flows this browser has in the air, each with its own expiry, sealed with
 * `SESSION_SECRET`. Not a hash: the callback compares it against the `state` the provider echoed
 * back, and a comparison needs the value. Sealed rather than signed for the reason `sealed-cookie.ts`
 * gives — GCM authenticates as well as a signature would, and the plaintext is then not readable by
 * anything that can read the jar.
 *
 * **A list rather than one value**, because a single slot would make starting a second flow break the
 * first, and two tabs connecting two Sources is an ordinary thing a person does. Capped at
 * {@link CONNECT_FLOW_COOKIE_MAX_FLOWS}, oldest evicted.
 *
 * ## Lifetime
 *
 * `Max-Age` is the flow's own {@link OAUTH_FLOW_TTL_MS} — ten minutes — refreshed whenever a flow is
 * added, and **each entry additionally carries its own `expiresAt` inside the seal**, so a browser
 * that ignores `Max-Age` gains nothing. That is the same belt-and-braces `SignInCookiePayload` uses,
 * and it is why the cookie can never outlive the record it is evidence for: both windows are the
 * same constant.
 *
 * ## Absent and present-and-wrong are one refusal, and it is decided before the database
 *
 * `holdsFlow` answers `false` for a cookie that is missing, unsealable, expired, or sealed with a
 * different key, and for one whose list simply does not contain this `state`. All of them are
 * `wrong_browser` [`packages/contract`], for the same reason unknown/expired/replayed are all
 * `link_expired`: a public route that distinguished them would answer questions about values it was
 * handed. Because the check runs **before** the `state` record is looked up, it also says nothing
 * about whether that record exists — which is what lets `wrong_browser` be a separate code at all
 * without becoming an existence oracle.
 *
 * Refusing before the lookup also means a planted link **spends nothing**: the attacker's record is
 * not burned, and the victim's authorization code is never exchanged, so no live refresh token is
 * ever issued to us for a grant we are about to refuse. A legitimate user who lands in the wrong
 * browser can therefore open the right one and finish the same flow, inside the same ten minutes.
 *
 * ## What is deliberately *not* here: a second binding on the row
 *
 * An `oauth_states.account_id` was considered as defence in depth and refused. And two columns that can
 * disagree are worse than one that cannot. What such a column would *buy* is a comparison against
 * the principal who came back, and at a `@Public()` callback there is no principal to compare it
 * to. That hole is exactly the one this cookie fills, and filling it twice with a column nothing can
 * read would be bookkeeping dressed as a control.
 */

/**
 * Ten. Above any plausible number of consent screens one person has open, and low enough that the
 * cookie stays a few hundred bytes on every request to this origin. Oldest out first.
 */
export const CONNECT_FLOW_COOKIE_MAX_FLOWS = 10;

interface ConnectFlowCookiePayload {
  /** Newest first. Each `state` is the plaintext the authorize URL carried. */
  readonly flows: readonly { readonly state: string; readonly expiresAt: number }[];
}

/**
 * Reads the flows out of a raw `Cookie:` header.
 *
 * It takes the **header** rather than a value because that is what the two callers hold, and because
 * pulling the value out here is the only place the cookie's *name* is used to find it —
 * `readCookie` also answers `undefined` for a cookie present with an empty value, which is a cookie
 * a browser is in the middle of expiring and not a credential.
 */
function openFlows(
  header: string | undefined,
  name: string,
  secret: string | undefined,
  now: Date,
): ConnectFlowCookiePayload["flows"] {
  const sealed = readCookie(header, name);
  if (!sealed) return [];
  let payload: ConnectFlowCookiePayload;
  try {
    payload = unseal<ConnectFlowCookiePayload>(sealed, secret);
  } catch {
    // Wrong key, tampered tag, truncated, a stale format — one answer for all of them, as
    // `unseal` itself gives one answer for all of them. The flow is refused and started again.
    return [];
  }
  if (!Array.isArray(payload.flows)) return [];
  return payload.flows.filter(
    (one) => typeof one?.state === "string" && typeof one?.expiresAt === "number" && one.expiresAt > now.getTime(),
  );
}

/**
 * The `Set-Cookie` that adds a flow to whatever this browser was already carrying.
 *
 * Pruning happens on the way in as well as on the way out: an entry whose window has closed is not
 * carried forward, so the cookie shrinks by itself and never accumulates the flows of a person who
 * clicks *Connect* and changes their mind.
 */
export function connectFlowCookieHeader(input: {
  readonly name: string;
  readonly secure: boolean;
  readonly secret: string | undefined;
  /** The raw `Cookie:` header of the request starting the flow, or `undefined`. */
  readonly presented: string | undefined;
  readonly state: string;
  readonly expiresAt: Date;
  readonly now: Date;
}): string {
  const kept = openFlows(input.presented, input.name, input.secret, input.now).slice(
    0,
    CONNECT_FLOW_COOKIE_MAX_FLOWS - 1,
  );
  const payload: ConnectFlowCookiePayload = {
    flows: [{ state: input.state, expiresAt: input.expiresAt.getTime() }, ...kept],
  };
  return serializeCookie({
    name: input.name,
    value: seal(payload, input.secret),
    path: "/",
    httpOnly: true,
    secure: input.secure,
    // `Lax` and never `Strict`, by the same sentence the sign-in cookie is written
    // under: the provider's redirect back to `/api/oauth/callback` is a cross-site top-level
    // navigation, and a `Strict` cookie would simply not arrive — which would refuse every flow.
    sameSite: "Lax",
    maxAge: Math.max(0, Math.floor((input.expiresAt.getTime() - input.now.getTime()) / 1000)),
  });
}

/**
 * **Did this browser start this flow?** Constant-time, and one answer for every way of saying no.
 *
 * The comparison is `constantTimeEquals` rather than `===` for the reason `AuthController.callback`
 * uses it on the sign-in `state`: the value being compared is one we minted and the caller
 * presented, which is the shape a timing oracle is built from. Length is allowed to leak; it is
 * fixed by construction on our side.
 */
export function holdsConnectFlow(input: {
  /** The raw `Cookie:` header, exactly as the request carried it. */
  readonly presented: string | undefined;
  readonly name: string;
  readonly secret: string | undefined;
  readonly state: string;
  readonly now: Date;
}): boolean {
  const flows = openFlows(input.presented, input.name, input.secret, input.now);
  // `some` short-circuits, which leaks the *position* of a match among at most ten entries and
  // nothing about the value. Bailing out early on the value itself is what `constantTimeEquals`
  // prevents, and that is the leak that matters.
  return flows.some((one) => constantTimeEquals(one.state, input.state));
}
