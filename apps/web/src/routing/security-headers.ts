/**
 * **The response headers the SPA is served with, and they are the only copy** [the same argument
 * `api-prefixes.ts` makes about the routing table: a rule outside the repository is a rule no test
 * can see].
 *
 * One source, two consumers — the production router's config and `vite preview`, both generated
 * from the arrays below by `router-config.ts` and `vite.config.ts`. The second consumer is the
 * point: the browser suite runs against `vite preview` and never touches Caddy
 * [`test/browser/global-setup.ts`], so a policy written into the Caddyfile alone would be a policy
 * the Playwright walk has never once loaded a page under.
 *
 * ## Why the app needs a real policy where `apps/api` needs an empty one
 *
 * This is the one surface in the system where a Content Security Policy does work rather than
 * answer a scanner. The dashboard renders text nobody here wrote — file names out of Drive, subject
 * lines out of Gmail, calendar titles — while holding a session cookie for an API on its own
 * origin, where `SameSite=Lax` and the absence of CORS keep every *other* site out. Script that
 * executes inside this page is already past all of that. React escapes its output and there is no
 * `dangerouslySetInnerHTML` anywhere in `src/`, so the policy is not covering a known hole; it is
 * the second lock for the day somebody adds a preview pane.
 *
 * ## The one concession, and it is `style-src`
 *
 * `'unsafe-inline'` for styles, because Radix injects a `<style>` element into the head when a
 * dialog or a popover opens (`react-remove-scroll`'s scroll lock) and a policy without it breaks
 * every modal in the connect flow — silently, as a layout bug rather than an error. The honest
 * alternative is a nonce, which means templating the shell per request and giving up serving it
 * from disk as a static file. Not worth it: no scan rule grades inline styles, and the attack
 * `style-src` closes is exfiltration through CSS selectors, which needs an injection point that
 * `script-src 'self'` has already made unreachable.
 *
 * Nothing else is conceded, and the app earns that by being unusually self-contained: one hashed
 * bundle, fonts vendored through `@fontsource-variable` into that bundle, icons inline in
 * `ui/icons.tsx`, and not one external URL in `src/` [`test/web-invariants.test.ts` is what keeps
 * that true].
 *
 * ## Why the dev server is not covered
 *
 * `vite dev` inlines a Fast Refresh preamble into the shell and holds a WebSocket for HMR, so it
 * can only run under a policy loosened in exactly the two places production is strictest. A
 * loosened policy that a developer reads as "the app runs under CSP" is worse than none: it is the
 * same file, saying something untrue. `vite preview` serves the built artifact and is covered.
 */

export interface SecurityHeader {
  /** The header name, lower-case. Caddy and Vite both take it as written. */
  readonly name: string;
  readonly value: string;
  /** Why it is here. Rendered as a comment into the generated router config. */
  readonly why: string;
}

/**
 * The policy for `/app` — the shell and its hashed assets.
 *
 * `connect-src 'self'` is enough for every request the SPA makes because the API shares its origin;
 * that is the same arrangement `apps/web/Dockerfile` explains at length, seen from the browser's
 * side. `form-action 'self'` rather than `'none'`: every form here is submitted through
 * `react-hook-form`, which prevents the native navigation, but `'none'` would turn any future
 * ordinary form into a blank page instead of a working one, and it buys nothing a scan reads.
 */
export const SPA_SECURITY_HEADERS: readonly SecurityHeader[] = [
  {
    name: "content-security-policy",
    value: [
      "default-src 'none'",
      "script-src 'self'",
      // The Radix concession — see the docblock above.
      "style-src 'self' 'unsafe-inline'",
      // `data:` because Vite inlines small assets into the CSS it emits; nothing here loads a
      // remote image.
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
    why: "The dashboard renders provider text and holds a session cookie for an API on its own origin [security-headers.ts].",
  },
  {
    name: "x-frame-options",
    value: "DENY",
    why: "The same statement as `frame-ancestors`, for the scan rules that still look for this one by name.",
  },
  {
    name: "x-content-type-options",
    value: "nosniff",
    why: "Serve every asset as the type it was built as.",
  },
  {
    name: "referrer-policy",
    value: "no-referrer",
    why: "A dashboard URL names somebody's Connection; the consent screen we hand off to has no business reading it.",
  },
  {
    name: "permissions-policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    why: "The app asks for none of these, and saying so is what keeps it off the scan's Low list.",
  },
];

/**
 * The policy for the router's own `404` — everything that is neither `/app` nor an API prefix.
 *
 * It carries headers at all because a scanner grades a `404` like any other response, and this is
 * the response it sees most: `/`, `/index.html`, `/robots.txt` and every path it guesses all land
 * here. There is nothing to permit, so nothing is — this block writes a status and no body.
 *
 * Spelled out rather than derived from `SPA_SECURITY_HEADERS` by filtering. The values repeat, the
 * reasons do not, and a generated config whose comments explain the wrong block is worse than one
 * with no comments: the `why` lines are rendered into the Caddyfile and read there by whoever is
 * deciding whether a rule is safe to change.
 */
export const NOTHING_HERE_SECURITY_HEADERS: readonly SecurityHeader[] = [
  {
    name: "content-security-policy",
    value: "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    why: "Nothing is served from this block, so nothing is permitted to it.",
  },
  {
    name: "x-frame-options",
    value: "DENY",
    why: "As above, for the scan rules that look for this header by name.",
  },
  {
    name: "x-content-type-options",
    value: "nosniff",
    why: "There is no body to sniff, and the header costs nothing to state.",
  },
  {
    name: "referrer-policy",
    value: "no-referrer",
    why: "The same rule the app is served under; a miss should not leak more than a hit.",
  },
  {
    name: "permissions-policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    why: "Identical to the app's, so a scan finds one answer on this origin rather than two.",
  },
];

/**
 * The policy for `/cli/install`'s redirect [`api-prefixes.ts`, `CLI_INSTALL_ROUTE`].
 *
 * The values are the catch-all's, for the catch-all's reason: a `302` has no body, so there is
 * nothing to permit, and a scan that reaches this path should find the answer it finds everywhere
 * else on the origin. Spelled out again rather than shared, so the reasons rendered above each line
 * are this block's.
 */
export const REDIRECT_SECURITY_HEADERS: readonly SecurityHeader[] = [
  {
    name: "content-security-policy",
    value: "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    why: "A redirect has no body, so nothing is permitted to it.",
  },
  {
    name: "x-frame-options",
    value: "DENY",
    why: "As above, for the scan rules that look for this header by name.",
  },
  {
    name: "x-content-type-options",
    value: "nosniff",
    why: "There is no body to sniff, and the header costs nothing to state.",
  },
  {
    name: "referrer-policy",
    value: "no-referrer",
    why: "The releases host has no business learning which page sent a browser there.",
  },
  {
    name: "permissions-policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    why: "Identical to the rest of the origin, so a scan finds one answer here rather than two.",
  },
];

/** The same headers as a plain object, which is the shape `vite.config.ts`'s `preview.headers` takes. */
export function securityHeadersForVite(headers: readonly SecurityHeader[] = SPA_SECURITY_HEADERS): Record<string, string> {
  return Object.fromEntries(headers.map((header) => [header.name, header.value]));
}

/** Paddle checkout origins are permitted only on the payment routes. */
export const PAYMENT_SECURITY_HEADERS: readonly SecurityHeader[] = SPA_SECURITY_HEADERS.map((header) =>
  header.name !== "content-security-policy" ? header : {
    ...header,
    value: "default-src 'none'; script-src 'self' https://cdn.paddle.com; style-src 'self' 'unsafe-inline' https://sandbox-cdn.paddle.com https://cdn.paddle.com; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src https://sandbox-buy.paddle.com https://buy.paddle.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    why: "Paddle Sandbox and live checkout styles and frames are permitted only on payment routes.",
  },
);

export const PAYMENT_PATHS = ["/app/start", "/app/billing/pro", "/app/billing", "/app/billing/pay"] as const;

export function isPaymentPath(path: string): boolean {
  return PAYMENT_PATHS.some(candidate => candidate === path.split("?")[0]);
}

export function securityHeadersForPath(path: string): Record<string, string> {
  return securityHeadersForVite(isPaymentPath(path) ? PAYMENT_SECURITY_HEADERS : SPA_SECURITY_HEADERS);
}
