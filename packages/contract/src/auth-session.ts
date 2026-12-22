import { z } from "zod";
import { isoTimestamp } from "./dashboard-primitives.js";

/**
 * **The browser's session routes — `GET /api/auth/session`, `POST /api/auth/logout`, `POST
 * /api/auth/sessions/terminate-all`**.
 *
 * A third surface beside the Device API and the Dashboard API, and it is here for the same reason
 * they are. The file is named after what they are rather than after a prefix they do not
 * have.
 *
 * They are **strict** like the `dashboard-*` schemas and unlike `primitives.ts` — both halves ship
 * from one commit, so an unexpected shape means the two genuinely disagree (see
 * [`dashboard-primitives.ts`](./dashboard-primitives.js) for the whole argument).
 *
 * `snake_case`, verbatim, no adapter: a handler returns `{ accountId, vaultId, expiresAt }` and the
 * global `CamelCaseToSnakeCaseInterceptor` renames it on the way out
 * (`apps/api/src/platform/http/wire-case.interceptor.ts`), so what a browser sees is what is
 * declared below. **A handler must therefore never be typed as one of these** — the
 * agreement is asserted by parsing a real HTTP body, in
 * `apps/api/test/integration/session-controls.test.ts`.
 */

/**
 * **The same Account id, as a response header of `GET /api/auth/session`**. The web router's `forward_auth` for `ASSISTANT_PATH` can read an auth answer's
 * headers but never its body, so this is how it tells the assistant whose session it checked. The
 * router strips any copy the browser sent before it asks.
 */
export const ACCOUNT_ID_HEADER = "x-moat8-account";

/**
 * **The help assistant's read grant, as a response header of `GET /api/auth/session`**. Present only when the deployment sets `ASSISTANT_GRANT_KEY`. The web
 * router copies it to the assistant after `forward_auth`, strips any copy the browser sent, and
 * strips it from every `/api/*` answer the browser receives: the browser never holds one.
 */
export const ASSISTANT_GRANT_HEADER = "x-moat8-assistant-grant";

/** `GET /api/auth/session` — "who am I", the smallest possible consumer of a session. */
export const authSessionResponseSchema = z.object({
  /**
   * Carried because the session *is* an Account,
   * never rendered. The Account screen shows the email,
   * which comes from `GET /api/dashboard/account`.
   */
  account_id: z.uuid(),
  vault_id: z.uuid(),
  /**
   * When this session stops being one. **No sliding renewal** — `apps/api` does not extend it on
   * use, so this value is fixed for the life of the row and a countdown built on it
   * would be honest. Nothing in pass 1 builds one; it is here because the response carries it and
   * dropping a field on the way in is how a schema stops being the type.
   */
  expires_at: isoTimestamp,
  /**
   * Until when this session counts as recently authenticated: the last
   * sign-in or confirmation plus the window. What the step-up dialog polls while it waits for the
   * other door, and what lets a gated screen say *confirm first* before anything is typed. Optional
   * only so a server from before it still parses.
   */
  reauthenticated_until: isoTimestamp.optional(),
  /**
   * How this session was signed in  — the door *confirm it is you*
   * offers first. `null` for a session from before the server kept it; optional so an older server
   * still parses.
   */
  sign_in_method: z.enum(["google", "email"]).nullable().optional(),
  /** Whether the Account has a Google identity — whether Google is offered as a door at all. */
  google_linked: z.boolean().optional(),
  /** Server-owned runtime switch; older servers retain their existing billing behavior. */
  billing_enabled: z.boolean().optional(),
  /** Whether the help assistant & support panel is configured on this deployment. */
  assistant_enabled: z.boolean().optional(),
  /** Whether this deployment publishes desktop client download redirects (`DESKTOP_RELEASES_REPO`). */
  desktop_downloads_enabled: z.boolean().optional(),
  /** Public source code URL for AGPL §13 notice; `null` hides the link. */
  source_code_url: z.string().nullable().optional(),
});

export type AuthSessionWire = z.infer<typeof authSessionResponseSchema>;

/**
 * `POST /api/auth/logout` answers `204` with no body. `z.undefined()` rather than
 * `z.void()` so the parse is a real assertion: a server that starts answering `200 {...}` here
 * fails at the edge instead of being ignored.
 */
export const logoutResponseSchema = z.undefined();

/**
 * `POST /api/auth/sessions/terminate-all` — *sign out everywhere*, including this session. The count is what makes the action's effect visible; nothing else about the other sessions
 * is on this wire, and nothing should be.
 */
export const terminateAllSessionsResponseSchema = z.object({
  terminated_sessions: z.int().nonnegative(),
});

export type TerminateAllSessionsWire = z.infer<typeof terminateAllSessionsResponseSchema>;

/**
 * **Why a browser is on the sign-in screen**, as `?reason=` says it — a closed set, because the API
 * writes it into a redirect on an unauthenticated response and the SPA turns it into a sentence.
 *
 * - `signed_out` — the SPA's own: a session ended under a person who was using it.
 * - `google_cancelled` — Google came back with `access_denied`: the person pressed *Cancel*.
 * - `google_failed` — any other refusal of the callback: another error from Google, a missing or
 *   mismatched `state`, a code that did not verify. One word for all of them, deliberately — which
 *   one it was is not the person's to act on, and naming them apart would describe our checks.
 * - `rate_limited` — too many new Accounts from one network within the hour.
 */
export const signInReasonSchema = z.enum(["signed_out", "google_cancelled", "google_failed", "rate_limited"]);
export type SignInReason = z.infer<typeof signInReasonSchema>;
