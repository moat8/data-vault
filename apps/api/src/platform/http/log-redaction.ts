import { ConsoleLogger } from "@nestjs/common";
import { API_BASE_PATH, AUTH_BASE_PATH } from "@moat8/contract";

/**
 * **Whole-URL redaction for logs**.
 *
 * The concrete finding this exists for: `GET /api/auth/google/callback?code=4/0A…` carries a live
 * authorization code as a query parameter, and the prototype wrote those URLs verbatim into an
 * unrotated log. An authorization code in a log is a sign-in anyone with log access can complete.
 *
 * Two rules, applied to every line this process logs:
 *
 * 1. **A URL on a sensitive path is replaced whole** — not "the `code` parameter is masked".
 *    Masking a named parameter is a list you have to keep correct forever; Google can add a
 *    parameter, a redirect can carry one we did not name, and the redaction silently stops
 *    covering it. Replacing the whole URL fails safe: the log says a callback happened and nothing
 *    about its contents. That the log then cannot tell you which `state` failed is the trade, and
 *    it is deliberate.
 * 2. **A `secret=value` assignment is masked wherever it appears**, URL or not — a query string
 *    logged on its own, an error message quoting a form body. Defence in depth behind rule 1.
 * 3. **The same names in *JSON* form**, `"client_secret":"…"`. Rule 2 only ever saw `=`, so a token
 *    response or a request body serialised into an error message — which is how a `fetch` failure
 *    usually reaches a log — went through untouched. Same list of names, second syntax.
 * 4. **A bare `Bearer …` or `Basic …`**, wherever it appears. An `Authorization` header carries no
 *    `=` and no quotes, so neither of the rules above could see one, and a header dump is the single
 *    most likely way a live access or client credential reaches a log line. `Basic` joined `Bearer`
 *    here: the token endpoint's client authentication
 *    (`oauth-token-endpoint.ts`) can now be `Authorization: Basic base64(id:secret)` instead of form
 *    fields, and that base64 pair is exactly as live as a bearer token.
 *
 * 5. **The userinfo of any `scheme://user:pass@`**, whatever the scheme — a connection string or a
 *    bastion URL quoted into an error. The whole userinfo goes, up to the last `@` before the host, so
 *    a raw `@` or `:` inside a password cannot leave a tail behind.
 * 6. **A sensitive key in a structured log object**, masked by its name whatever its value holds:
 *    `logger.warn({ password: "x" })` has nothing in `x` for the content rules to find (§12.4, §17 C12).
 *
 * Rules 3 and 4 were added 2026-08-06 with the connect path, which put a second kind of live
 * credential in flight: the Source access and refresh tokens `oauth-token-endpoint.ts` handles. That
 * file logs neither, deliberately — this is the net under the code that does not know it should.
 *
 * This is not a substitute for not logging the URL: nothing in `modules/identity` logs a request
 * URL. It is the net under the code we did not write — Nest's own logging, a framework stack
 * trace, a future handler — because "nobody will log it" is the assumption the audit disproved.
 */

/**
 * Paths whose URLs are redacted whole, matched as prefixes against the URL's path. Both are the
 * subtrees an authorization code travels through: sign-in's callback, and the Sources' one.
 */
const SENSITIVE_PATH_PREFIXES = [`${AUTH_BASE_PATH}/`, `${API_BASE_PATH}/oauth/`, "/app/billing/pay"] as const;

/** Query parameter names that make *any* URL sensitive, wherever it points. */
const SENSITIVE_PARAMETERS = [
  "code",
  "code_verifier",
  "id_token",
  "access_token",
  "refresh_token",
  "client_secret",
  "session",
  "token",
  "state",
  // A push Source's webhook secret, as Telegram's `setWebhook` names it.
  // `\btoken` does not match after `_`, so the name is listed on its own; nothing logs that request
  // body today, and this is the net under the code that one day might.
  "secret_token",
  // A database login's password. It is the one field of the
  // database routes' body that is a secret; `database`, `host` and `user` are not names to redact.
  "password",
  // IBKR's Flex token, which its Flex Web Service takes only as the query parameter `t` (`ibkr.ts`'s AuthKind).
  // The transport keeps the signed URL out of its errors (`query-key-signing.test.ts`); this is the net
  // under the code that one day might quote one. A name, not a token grammar.
  "t",
  "_ptxn",
  "paddle_api_key",
  "paddle_webhook_secret",
  "api_key",
  "webhook_secret",
  "portal_url",
  "checkout_url",
] as const;

export const REDACTED_URL = "[redacted-url]";
export const REDACTED_VALUE = "[redacted]";

/**
 * `scheme://userinfo@` — the userinfo running to the last `@` before whitespace, a double quote or
 * an angle bracket, so `postgres://u:p@s/s?#@db…` loses all of `u:p@s/s?#`: a raw `@: / ? #` is
 * what a real password holds. The cost, accepted: a URL with an `@`
 * in its path also loses what sits before that `@`. The scheme is kept: *a connection string was
 * here* is useful and reveals nothing.
 */
const URL_USERINFO = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s"<>]*@/g;

/** The sensitive names, as keys of a structured log object (rule 6). */
const SENSITIVE_KEYS: ReadonlySet<string> = new Set(SENSITIVE_PARAMETERS);

/** Absolute URLs, and bare `/path?query` — express and Nest log the latter far more often. */
const URL_LIKE = /https?:\/\/[^\s"'<>\\]+|\/[A-Za-z0-9._~/-]*\?[^\s"'<>\\]*/g;

const SENSITIVE_ASSIGNMENT = new RegExp(String.raw`\b(${SENSITIVE_PARAMETERS.join("|")})=[^\s&"'<>\\]+`, "gi");

/**
 * The same names, spelled as a JSON member: `"client_secret": "…"`. The quoting is what a token
 * endpoint's response and a `fetch` error's serialised body look like, and rule 2's `=` never
 * matched either.
 */
const SENSITIVE_JSON_MEMBER = new RegExp(
  String.raw`"(${SENSITIVE_PARAMETERS.join("|")})"\s*:\s*"(?:[^"\\]|\\.)*"`,
  "gi",
);

/**
 * A bearer or HTTP Basic credential, with no `=` and no quotes anywhere in it.
 *
 * The token grammar is RFC 6750's `b64token` plus `.`, which covers a Google access token
 * (`ya29.…`), a JWT and an opaque random string — and the same alphabet is RFC 7617's base64 pair
 * for `Basic`. The scheme word itself is kept: *"a `Bearer`/`Basic`
 * header was present"* is useful to an operator and reveals nothing.
 */
const BEARER_OR_BASIC_CREDENTIAL = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/g;

function pathAndQueryOf(candidate: string): { path: string; query: string } {
  if (candidate.startsWith("/")) {
    const separator = candidate.indexOf("?");
    return separator === -1
      ? { path: candidate, query: "" }
      : { path: candidate.slice(0, separator), query: candidate.slice(separator + 1) };
  }
  try {
    const url = new URL(candidate);
    return { path: url.pathname, query: url.search.replace(/^\?/, "") };
  } catch {
    // Not parseable as a URL — rule 2 still applies to it as ordinary text.
    return { path: "", query: candidate };
  }
}

function isSensitiveUrl(candidate: string): boolean {
  if (candidate.startsWith("https://")) {
    try {
      const url = new URL(candidate);
      if (["customer-portal.paddle.com", "sandbox-customer-portal.paddle.com"].includes(url.hostname)
        || (url.hostname.endsWith(".amazonaws.com") && url.pathname.includes("/invoices/"))) return true;
    } catch { /* The assignment redactor below still covers malformed URLs. */ }
  }
  const { path, query } = pathAndQueryOf(candidate);
  if (SENSITIVE_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  return SENSITIVE_PARAMETERS.some((parameter) => new RegExp(String.raw`(^|&)${parameter}=`, "i").test(query));
}

/** The redactor itself — a pure function, so the invariant is testable without a logger. */
export function redactForLog(text: string): string {
  return (
    text
      // First, so no URL rule below ever sees a password inside a userinfo.
      .replace(URL_USERINFO, (_match, scheme: string) => `${scheme}${REDACTED_VALUE}@`)
      .replace(URL_LIKE, (candidate) => (isSensitiveUrl(candidate) ? REDACTED_URL : candidate))
      .replace(SENSITIVE_ASSIGNMENT, (_match, name: string) => `${name}=${REDACTED_VALUE}`)
      .replace(SENSITIVE_JSON_MEMBER, (_match, name: string) => `"${name}":"${REDACTED_VALUE}"`)
      // Last, so that a `Bearer`/`Basic` inside a URL has already been dealt with by rule 1.
      .replace(BEARER_OR_BASIC_CREDENTIAL, (_match, scheme: string) => `${scheme} ${REDACTED_VALUE}`)
  );
}

/**
 * Walks whatever a caller handed the logger: strings, `Error`s, arrays and plain objects, whose
 * sensitive keys are masked by name (rule 6).
 */
function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactForLog(value);
  if (value instanceof Error) {
    const redacted = new Error(redactForLog(value.message));
    redacted.name = value.name;
    redacted.stack = value.stack === undefined ? undefined : redactForLog(value.stack);
    return redacted;
  }
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, SENSITIVE_KEYS.has(key.toLowerCase()) ? REDACTED_VALUE : redactValue(entry)]),
    );
  }
  return value;
}

/**
 * The application logger, installed once per entrypoint. Everything Nest, a filter or a handler
 * logs goes through `redactForLog` first — one place, rather than a rule each caller has to
 * remember at the moment they are debugging something.
 */
export class RedactingConsoleLogger extends ConsoleLogger {
  override log(message: unknown, ...rest: unknown[]): void {
    super.log(redactValue(message), ...rest.map(redactValue));
  }

  override error(message: unknown, ...rest: unknown[]): void {
    super.error(redactValue(message), ...rest.map(redactValue));
  }

  override warn(message: unknown, ...rest: unknown[]): void {
    super.warn(redactValue(message), ...rest.map(redactValue));
  }

  override debug(message: unknown, ...rest: unknown[]): void {
    super.debug(redactValue(message), ...rest.map(redactValue));
  }

  override verbose(message: unknown, ...rest: unknown[]): void {
    super.verbose(redactValue(message), ...rest.map(redactValue));
  }

  override fatal(message: unknown, ...rest: unknown[]): void {
    super.fatal(redactValue(message), ...rest.map(redactValue));
  }
}
