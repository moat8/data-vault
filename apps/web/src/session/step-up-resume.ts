import { z } from "zod";
import { isApiPath } from "../routing/api-prefixes.js";

/**
 * **The one thing this app ever writes to browser storage**.
 *
 * And in the same breath refuses `return_to` as attacker-influenceable input in the one
 * flow that carries an authorization code. The server therefore redirects to a **fixed** path
 * (`auth.controller.ts` — `Location: ${PUBLIC_ORIGIN}${APP_BASE_PATH}/`), and where the person
 * actually was is the SPA's to hold.
 *
 * A step-up is a full-page navigation to Google and back, so memory is gone by definition and some
 * storage is unavoidable. What makes this not the thing §8 forbids: a same-origin **pathname**,
 * written and read by us, validated against a closed set before it is used, and gone after logout.
 * It authenticates nothing and grants nothing.
 *
 * **If the resume fails, the person lands on the Sources screen signed in and nothing has
 * happened.** No half-applied action, no retry — the write is re-initiated by the person or not at
 * all. Losing an intent is the accepted cost; the alternative, replaying a write
 * after re-authentication, is worse.
 *
 * ## Every path in this module is basepath-relative
 *
 * The SPA is served under `APP_BASE_PATH` and the router is given it as `basepath`, so
 * `router.state.location.pathname` is `/devices/new` while the address bar reads
 * `/app/devices/new`. That relative form is what is stored, what `matchRoutes` needs, and what
 * `navigate({ href })` resolves back under `/app`. Nothing here converts between the two, because
 * every producer and every consumer of this value is on the same side of the seam [`router.tsx`].
 */

/** The key. There is exactly one, and prefixing it means a stray second one is obvious in a test. */
export const STEP_UP_RESUME_KEY = "moat8.step-up-resume";

/**
 * Where `apps/api` sends the browser after a step-up, **as the router sees it**.
 *
 * The server writes `Location: ${PUBLIC_ORIGIN}${APP_BASE_PATH}/`; the router strips `basepath`
 * when it parses that, so the pathname this is compared against (`step-up.tsx`) is `/`. Two
 * spellings of one address, and this file lives on the relative side of the seam.
 */
export const STEP_UP_RETURN_PATH = "/";

/**
 * **The closed set of intents a step-up can be resumed into** — the gated operations a screen can
 * be put back in front of, and nothing else. A closed union rather than a free string because the
 * value survives a round trip through storage, and "whatever was there" is not a thing to switch on.
 *
 * None is *replayed*. The intent tells the screen what the person was in the middle of so it can
 * put them back in front of it; performing it is still their click.
 */
export const STEP_UP_INTENTS = [
  "mint-setup-code",
  "edit-device-scope",
  "disconnect-connection",
  "create-pairing-link",
  "switch-owner-gate",
  "connect-app",
  "billing-portal",
  "oauth-consent",
  "delete-vault",
] as const;

export type StepUpIntent = (typeof STEP_UP_INTENTS)[number];

/**
 * The stored value. Consent additionally requires a ten-minute expiry. `path` is a route inside
 * the SPA — basepath-relative, no origin, no query, no hash. A query string would be the beginning
 * of carrying state across the redirect, and everything
 * worth carrying is either in the path or is the intent.
 */
const stepUpResumeSchema = z.object({
  path: z.string().min(1),
  intent: z.enum(STEP_UP_INTENTS),
  expiresAt: z.number().finite().optional(),
});

export type StepUpResume = z.infer<typeof stepUpResumeSchema>;

/** Does the router recognise this pathname? Supplied by `router.tsx`; see `parseStepUpResume`. */
export type KnownPathPredicate = (pathname: string) => boolean;

/**
 * **The validator, and it is a pure function on purpose**.
 *
 * Everything that could make the stored value dangerous is checked here, in order:
 *
 * 1. It parses as JSON and matches the schema. Anything else — a value another tab wrote, a value
 *    from an older build, a value somebody typed into devtools — is `null`.
 * 2. The path is a **same-origin pathname**: one leading slash, and not two. `//evil.example` is a
 *    protocol-relative URL that `navigate()` would honour as an origin, and it is the single most
 *    common way a resume mechanism becomes an open redirect. A path containing `:` or `\` is
 *    refused for the same family of reasons rather than because a specific parser is known to fall
 *    for it.
 * 3. The path does not name `apps/api`'s space (`routing/api-prefixes.ts`). This is no longer the
 *    fence it once was — the router's `basepath` means `navigate()` cannot produce an address
 *    outside `/app` however hard the stored value tries — but it is where the rule is written, and
 *    it refuses the *value* rather than the destination: a stored `path` reading `/api/auth/logout`
 *    did not come from this build, and nothing good follows from resuming to a value that did not.
 * 4. The router recognises it. An unknown
 *    value navigates nowhere.
 */
export function parseStepUpResume(raw: string | null, isKnownPath: KnownPathPredicate): StepUpResume | null {
  if (raw === null) return null;

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }

  const parsed = stepUpResumeSchema.safeParse(decoded);
  if (!parsed.success) return null;

  const { path } = parsed.data;
  if (parsed.data.intent === "oauth-consent") {
    const expiresAt = parsed.data.expiresAt;
    if (!isConsentPath(path) || expiresAt === undefined || expiresAt <= Date.now() || expiresAt > Date.now() + 10 * 60_000) return null;
  } else if (path.startsWith("/authorize/")) return null;
  if (parsed.data.intent === "billing-portal" && path !== "/billing" && path !== "/billing/portal") return null;
  if (!path.startsWith("/")) return null;
  if (path.startsWith("//")) return null;
  if (path.includes("\\") || path.includes(":")) return null;
  if (path.includes("?") || path.includes("#")) return null;
  if (isApiPath(path)) return null;
  if (!isKnownPath(path)) return null;

  return parsed.data;
}

/**
 * `sessionStorage`, or `null` where there is none.
 *
 * A browser can refuse storage entirely (some privacy modes throw on *access*, not on use), and a
 * step-up that cannot be resumed is a person landing on `/` — degraded, never broken. Nothing here
 * treats storage as reliable.
 */
function storage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** Written immediately before leaving for `/api/auth/google/step-up`, and never anywhere else. */
export function writeStepUpResume(value: StepUpResume): void {
  try {
    storage()?.setItem(STEP_UP_RESUME_KEY, JSON.stringify(value.intent === "oauth-consent" ? {...value, expiresAt: Date.now() + 10 * 60_000} : value));
  } catch {
    // Quota, or a browser that refuses. The step-up still happens; the return lands on `/`.
  }
}

/** Peek without consuming: policy-boundary navigation must carry this same key into its target document. */
export function readStepUpResume(isKnownPath: KnownPathPredicate): StepUpResume | null {
  try { return parseStepUpResume(storage()?.getItem(STEP_UP_RESUME_KEY) ?? null, isKnownPath); }
  catch { return null; }
}

/**
 * **Read once, delete, then validate** — in that order, and the order is the point.
 *
 * Deleting before validating means a value that fails validation cannot be retried, cannot be
 * re-read by a later navigation, and cannot outlive the one return it was written for. A one-shot
 * key that survives its own rejection is not one-shot.
 */
export function takeStepUpResume(isKnownPath: KnownPathPredicate): StepUpResume | null {
  const store = storage();
  if (!store) return null;

  let raw: string | null;
  try {
    raw = store.getItem(STEP_UP_RESUME_KEY);
    store.removeItem(STEP_UP_RESUME_KEY);
  } catch {
    return null;
  }

  return parseStepUpResume(raw, isKnownPath);
}

/**
 * **The one screen a sign-in returns to: the desktop app's own page**.
 *
 * The desktop app opens `/connect` in the browser. A person who is not signed in there is sent to
 * `/sign-in`, and the server's callback lands on the same fixed `/` a step-up does, so without this
 * they would end on Sources with the app still waiting. Before that redirect the authenticated layout
 * writes this key — the same one key, the same closed set of intents, the same validation on the way
 * back — so `StepUpProvider`'s return leg puts them back on `/connect`. Nothing is replayed: the page
 * waits for their click like any other. Pending consent uses the same key with a bounded expiry.
 * Other paths write nothing, and the query (`?name=`) does
 * not survive, by the rule above; the page falls back to a default name.
 */
export const CONNECT_APP_PATH = "/connect";

/** Remembers only `/connect` or a bounded pending consent reference. */
export function rememberSignInReturn(pathname: string): boolean {
  if (isConsentPath(pathname)) {
    writeStepUpResume({path: pathname, intent: "oauth-consent"});
    return true;
  }
  if (pathname !== CONNECT_APP_PATH) return false;
  writeStepUpResume({ path: CONNECT_APP_PATH, intent: "connect-app" });
  return true;
}

function isConsentPath(pathname: string): boolean {
  return /^\/authorize\/[A-Za-z0-9_-]{1,128}$/.test(pathname);
}

/** Sign-in copy names the pending desktop flow; navigation still validates against the live router. */
export function hasConnectAppReturn(): boolean {
  return readStepUpResume(path => path === CONNECT_APP_PATH)?.intent === "connect-app";
}

/**
 * Removes the key without reading it. Called on logout and on the `401` path.
 */
export function clearStepUpResume(): void {
  try {
    storage()?.removeItem(STEP_UP_RESUME_KEY);
  } catch {
    // Nothing to do, and nothing to say: the value grants nothing.
  }
}
