import type { NestExpressApplication } from "@nestjs/platform-express";

/**
 * **Response headers, on every response this process writes** [a security scan is what actually
 * looks for them].
 *
 * A security assessment is run by a scanner that walks URLs and grades what comes back. Half its
 * checks are passive: it never attacks the header's absence, it just records that a known control
 * is missing — one `Medium` per response for a missing policy, another for missing framing
 * protection. Neither is answerable with prose, because both are answerable with two lines of
 * configuration.
 *
 * ## Why the policy here is the empty one
 *
 * Nothing this surface returns is a document a browser renders: JSON envelopes, one `302` to
 * Google's consent screen, and file bytes served `attachment` [`vault/content-disposition.ts`].
 * `default-src 'none'` is therefore not a compromise between what the surface needs and what is
 * safe — the surface needs nothing, so it is given nothing, and the day a handler starts returning
 * markup the policy refuses to load its assets rather than quietly permitting them.
 *
 * The one case where it is more than paperwork is the download: a Vault holds files whose bytes
 * came from a provider, and `content-disposition: attachment` plus `nosniff` is what keeps them
 * from being rendered. `default-src 'none'` is the third lock on the same door — a document that
 * did get rendered could still load nothing and reach nothing.
 *
 * ## Why both `frame-ancestors` and `X-Frame-Options`
 *
 * They say the same thing to different readers. Every current browser honours the first and would
 * be protected by it alone; parts of the scanner's rule set still look for the second by name, and
 * a `Medium` argued down in correspondence costs more than a duplicated header.
 *
 * ## Where this is *not* installed
 *
 * `main.worker.ts`, `main.cron.ts` and `main.migrate.ts` serve no HTTP. `main.admin.ts` does, and
 * gets the same headers despite never being reachable from the internet  — a surface that is unreachable by deployment rather than by code is exactly the
 * one that should not also be the surface with weaker defaults.
 *
 * `apps/web`'s half of this is not here and cannot be: the SPA's policy is generated into the
 * router's config from `apps/web/src/routing/security-headers.ts`, because the shell is served by
 * Caddy from disk and never passes through this process.
 */
export const API_SECURITY_HEADERS: ReadonlyMap<string, string> = new Map([
  // `frame-ancestors` and not `X-Frame-Options` alone; `base-uri` and `form-action` because a
  // policy that names `default-src 'none'` still leaves both unconstrained — neither falls back
  // to it.
  ["content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"],
  ["x-frame-options", "DENY"],
  // Was set by the download handler alone and is now set for every response — a JSON envelope
  // sniffed as HTML is the same defect as a file sniffed as HTML.
  ["x-content-type-options", "nosniff"],
  // A request that fails carries its path in the URL, and paths here name a caller's own files.
  // Nothing downstream of this API needs to know where a request came from.
  ["referrer-policy", "no-referrer"],
]);

/** The subset of Express's `Response` this needs — the same structural typing `principal.guard.ts` uses. */
interface HeaderWritableResponse {
  setHeader(name: string, value: string): unknown;
}

/**
 * Installed **before** anything else in `main.api.ts` and `main.admin.ts`, so the headers are on
 * the response object before a guard, a filter or a handler can write a body.
 *
 * That order is the whole of the correctness argument: `WireExceptionFilter` writes the `4xx`/`5xx`
 * envelopes and the download handler writes its own `content-type` and streams, and neither can be
 * relied on to remember. A response that never reaches a handler at all — a `401` from the guard,
 * a `404` from the router — is the case a per-handler solution misses and a scanner does not.
 */
export function installSecurityHeaders(app: NestExpressApplication): void {
  app.use((_request: unknown, response: HeaderWritableResponse, next: () => void) => {
    for (const [name, value] of API_SECURITY_HEADERS) response.setHeader(name, value);
    next();
  });
}
