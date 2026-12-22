/**
 * **The transport adapter seam**.
 *
 * Two adapters, and the second one is not speculative decoration. The SQL adapter is the falsification
 * test of that claim. which is why it is pulled forward even though PostgreSQL ships late. If budget, retry, classification and the credential rule only made sense over
 * HTTP, this ADR would be describing an HTTP client with opinions.
 *
 * A `pushOnly` Source's session has a third adapter, onto what its provider pushed and our own store
 * kept — part of the same seam, declared beside that store in `connections/received-store.ts`, and
 * unbudgeted because it is our database rather than a provider's quota.
 *
 * ## Why the credential is not here
 *
 * An adapter takes a request and returns a response. It does not take a credential: the runtime
 * hands the *constructed* transport an `Authorizer` closure
 * [`credential-authorizer.ts`], so the secret is in a closure rather than in a field, and neither
 * the Extractor that calls `send` nor the adapter's own type mentions it. There is nowhere to forget the checks,
 * because there is nothing to forget them *in*.
 *
 * ## What the HTTP adapter enforces
 *
 * Enforced here, because the check belongs *inside* the client and nowhere else can see it:
 *
 * - **The destination host is on the plugin's declared list.** A request to a host the plugin never
 *   named is refused before a socket opens.
 * - **The address that host *resolves to* is one the policy allows** [`address-policy.ts`], and
 *   **the connection is made to that address**. See below: this is the paragraph that used to say
 *   *not enforced yet*.
 * - **A signer may change the path, never the host.** The signed request's protocol and host must
 *   equal the unsigned one's, so an authorizer cannot move a request off the declared list. And when signing changed the URL — `telegramPairing` puts its
 *   token in the path — a `fetch` rejection is rethrown without a word of what `fetch` said
 *   [`TransportFailure`].
 * - **Redirects are refused, not followed.** `redirect: "manual"`, and a `3xx` is an error. The
 *   requirement is to re-validate the address after *every* redirect; refusing them outright meets
 *   it exactly and needs no per-hop machinery. A provider that redirects is a plugin that declares
 *   the destination, which is a better place for that knowledge anyway.
 * - **A response body size limit**, enforced while reading rather than after.
 *
 * Resolved-address validation is on by default; fixed trusted services such as Paddle may opt out
 * while retaining host/origin checks, DNS pinning, TLS, redirect refusal and response limits.
 *
 * This file used to name the rebinding window as *not enforced yet* — *"needs a custom
 * `dispatcher`/`lookup` per Node major and is worth writing against a provider whose hostnames we
 * actually know"*. The first vendored Source is that provider, and the check is **not** per Node
 * major: one `undici` `Agent` whose `connect.lookup` answers with addresses this transport has
 * already validated, handed to the same `fetch` every other request goes through.
 *
 * Two things happen, and neither alone would be worth much:
 *
 * 1. **The name is resolved here and every answer is checked** — loopback, private, carrier-grade
 *    NAT, link-local (the metadata service), unique-local, unspecified, multicast, and the IPv4
 *    forms of each wearing an IPv6 address's clothes. One refused answer refuses the request; a
 *    resolver that answers nothing refuses it too. A destination that *is* an address is pinned but
 *    not put to the policy, because the allowlist above is a plugin's declaration and an address on
 *    it was declared — `#validatedAddressesFor` says where that stops being true.
 * 2. **The connection is pinned to what was checked.** Validating an answer and then letting the
 *    client resolve the name again is the same race with an extra step in it — the *second* answer
 *    is the one the socket uses. The dispatcher's `lookup` returns the validated addresses and
 *    nothing else, so a second DNS answer has nowhere to arrive. The request keeps the *name*
 *    throughout, which is what a TLS certificate and a virtual host both depend on.
 *
 * ⚠⚠ **What this changes about a deployment, stated because it is new and it is a refusal.** An
 * environment whose resolver answers a **private** address for an API host now fails every read of
 * that Source `fatal` rather than reading it: a service mesh or sidecar that resolves the provider
 * to `127.0.0.1`, a split-horizon DNS that answers an internal `10.x`, a Docker embedded resolver
 * answering a container address. That is the policy working — those are the answers an SSRF check
 * exists to refuse, and there is no way to tell a helpful mesh from a hostile answer at this layer —
 * but the failure will read as *the provider is unreachable* to whoever meets it first. The refusal
 * names the address and the range it fell in, which is the fastest route from the symptom to the
 * cause; if a deployment ever genuinely needs one of those answers, that is a decision to take then
 * and a declaration to add, never a check to soften.
 *
 * ⚠ **The Agent comes from the `undici` package while `fetch` is Node's own**, which is a version
 * skew worth knowing about: measured on Node 22.20, an `undici@6` or `undici@7` `Agent` is accepted
 * by the built-in `fetch` and an `undici@8` one is not (its `Client` requires the newer handler
 * interface Node's internal copy does not implement). The dependency is therefore pinned to `^7`,
 * and the suite is the guard — every fake-provider test in this repository goes through this
 * dispatcher, so a skew is a red run rather than a silent fallback.
 *
 * ⚠ **This is one of two address checks.** `platform/net/outbound-address-guard.ts` was built for
 * the SQL and SSH dials  while this one was built here, and each keeps
 * its own table. Making the two one policy is not done.
 */

import type { SqlText } from "./sql-text.js";
import { isIP } from "node:net";
import { Agent, type Dispatcher } from "undici";
import {
  type AddressResolver,
  DestinationAddressRefused,
  type LookupPreference,
  type ResolvedAddress,
  answersForLookup,
  refusedAddressReason,
  systemAddressResolver,
} from "./address-policy.js";

/** The addresses a host's dispatcher will connect to — a box, because its `lookup` closes over it. */
interface PinnedAnswers {
  current: readonly ResolvedAddress[];
}

/** One host name's dispatcher, and the addresses the most recent `send` to it validated. */
interface PinnedHost {
  readonly agent: Dispatcher;
  readonly answers: PinnedAnswers;
}

/** What `net.connect` hands its `lookup`, of which this transport reads three fields. */
type LookupPreferenceOptions = LookupPreference & { readonly all?: boolean };

/** What `net.connect`'s `lookup` answers with, in its two shapes. */
type LookupCallback = (
  error: Error | null,
  address?: string | readonly { address: string; family: number }[],
  family?: number,
) => void;

export interface HttpRequest {
  /**
   * ⚠ `HEAD` and `OPTIONS` are here for the **Vendored Extractor** and for nothing else. The vendor's client surface is twelve members, seven of them verbs, and a Source
   * that calls `head()` has to behave — so the two arms the native Sources never reach are arms the
   * runtime's transport has rather than something the shim answers with an invented failure. They
   * cost nothing: `fetch` performs both, and a `HEAD` simply reads an empty body.
   */
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  /** Absolute URL. The adapter checks its host against the plugin's declared list. */
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  /** Overrides the transport's default for one call. Still bounded by the transport's own maximum. */
  readonly timeoutMs?: number;
  /** A Source may tighten the decoded streaming cap for one exchange, never raise it. */
  readonly maxResponseBytes?: number;
  /**
   * ⚠ **Cancellation, and it is the *runtime's* to set rather than a plugin's.**
   *
   * `BudgetedHttpTransport` puts the read's `AbortSignal` — the same one `SourceSession.signal`
   * carries — on every request it forwards, and it does so **unconditionally**: a plugin that set
   * one here has it replaced. How long a read may run is a fact about the read, which is the
   * runtime's, and a plugin that could narrow *or widen* it would be deciding the lifetime of
   * something it does not own.
   *
   * It exists on the request rather than in `FetchHttpTransportOptions` because the transport is
   * built once per session by `SourceRuntime` and decorated by the budgeted transport, and it is the
   * decorator that already holds the read's signal — so threading it through the one call both
   * layers see is the only place the two cannot get out of step.
   *
   * `test/runtime-policies.test.ts`'s *"a read's signal interrupts a request already in flight"* is
   * what fails without it.
   */
  readonly signal?: AbortSignal;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  /** Convenience for the common case; throws the same way `JSON.parse` does on a non-JSON body. */
  json<T = unknown>(): T;
  text(): string;
}

/**
 * What an Extractor is given for an HTTP Source. **One method, and no credential anywhere in its
 * type** — see `source-session.ts` for why that is the load-bearing sentence.
 */
export interface HttpTransport {
  send(request: HttpRequest, hooks?: HttpExchangeHooks): Promise<HttpResponse>;
}

/** Platform-only dispatch fencing and header evidence, before bounded body consumption. */
export interface HttpExchangeHooks {
  beforeDispatch(): Promise<void>;
  onResponse(evidence: {readonly status: number; readonly headers: Readonly<Record<string, string>>}): Promise<void>;
}

/** One row as the server printed it: every value is the server's text, or `null`. */
export type SqlRow = Readonly<Record<string, string | null>>;

/**
 * **The route as typed — the credential document's non-secret half**. Served before any connection exists: `providerAccount` builds the route from it and the
 * README prints the login from it, because neither slot sees the document.
 */
export interface SqlTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly ssh: { readonly host: string; readonly port: number; readonly user: string } | null;
}

/**
 * **The one thing about a `direct_connection` route that is read outside the Source that builds it**.
 *
 * A route is `<host>:<port>/<database>`, and through a bastion the bastion goes in front as
 * `ssh://<ssh-host>:<ssh-port>/…` — no direct route can start that way, since a host holds no `/`
 * (§17 C20). `routeOf` in the Source builds it; this is the prefix's only other reader, and it lives
 * here beside {@link SqlTarget} rather than in the Source, because the dashboard has to answer
 * *does this Connection go through a bastion* for a Connection of **any** `direct_connection`
 * Source, and a dashboard that imported one Source's module would be learning that Source's
 * vocabulary to do it.
 */
export const SSH_ROUTE_PREFIX = "ssh://";

/**
 * Whether a stored `provider_account_id` is a tunnelled route. The caller is expected to have
 * established that the Connection's Source connects by `direct_connection` — on any other Source
 * the stored account is a mailbox, a team id or a fingerprint, and this question is not asked of it.
 */
export function isBastionRoute(account: string | null): boolean {
  return account !== null && account.startsWith(SSH_ROUTE_PREFIX);
}

/**
 * The server's `COPY … TO STDOUT (FORMAT csv, HEADER)` bytes. Nothing is yielded
 * until the COPY's transaction has settled — so a failure mid-stream leaves nothing half-delivered —
 * and the bytes are whole records only.
 */
export interface CopyStream extends AsyncIterable<Uint8Array> {
  /** Set when the stream stopped at the byte ceiling and kept the longest prefix of whole records. */
  readonly truncated: boolean;
  /** Records delivered, the header not counted. Valid once the stream has settled; throws before. */
  rowCount(): number;
}

/**
 * What an Extractor is given for a SQL Source (PostgreSQL, today's only one).
 *
 * **No method takes a string.** A statement is `SqlText`, which only the `sql` tag in `sql-text.ts`
 * builds, so "a Source built a query by concatenation" is not expressible rather than discouraged —
 * now that identifiers exist too. One connection per session, calls taken one at a time, each in its
 * own read-only transaction under the pinned settings (`sql-adapter.ts`).
 */
export interface SqlTransport {
  /** Rows as server text. More than `rowCeiling` rows (default 10 000) or 32 MiB is `ResponseTooLarge`. */
  query(statement: SqlText, options?: { readonly rowCeiling?: number }): Promise<readonly SqlRow[]>;
  /** `COPY (<statement>) TO STDOUT (FORMAT csv, HEADER)`, cut at `MAX_RESPONSE_BYTES` on a record boundary. */
  copyOut(statement: SqlText): CopyStream;
  /** The route as typed; no secret on it. */
  target(): SqlTarget;
}

/**
 * ⚠ **What a thrown transport error may say about the request — a method and a URL, and no
 * headers at all.**
 *
 * `source-session.ts` claims that nothing an Extractor can reach carries a secret, and
 * `test/extractor-cannot-reach-a-secret.test.ts` proves it by walking the graph of *returned*
 * types. **A thrown value is not in that graph.** `HttpResponseError` is handed to plugin code
 * twice — through `SourcePlugin.errorClassifier`, and inside Drive's own `selection.ts` — so for as
 * long as it carried the *signed* request it carried `headers.authorization: "Bearer ya29.…"` on a
 * public field, one property access from a classifier whose `reason` string was then persisted to
 * `vaults.last_refresh_error` (no longer written) and whose `log-redaction.ts` does not mask a bare `Bearer`.
 *
 * The fix is structural rather than careful: this type has no headers, and the constructor below
 * **copies the two fields** instead of storing what it was handed, so passing the signed request
 * would still carry nothing. There is no argument a caller can supply that puts a credential on a
 * thrown error, which is the difference between *unconstructable* and *nobody has done it yet*.
 *
 * Two fields and not one: `#pauseThrottled` reads `.url` to find the host whose quota said no, and
 * `errors.ts` reads `.url` to tell a change-log poll from any other `400`. `.method` costs nothing
 * and is what makes the `Error.message` readable.
 *
 * `test/extractor-cannot-reach-a-secret.test.ts`'s *"the value a classifier is handed"* is the test
 * that fails without this.
 */
export interface AttributedRequest {
  readonly method: HttpRequest["method"];
  readonly url: string;
}

/**
 * The **origin** of a provider URL, for the one place a URL becomes a log line: `message`.
 *
 * A Google path is user data in its own right — `/drive/v3/files/<fileId>`, `/messages/<messageId>`,
 * and `/calendars/<address>`, where the address is the person's own email. Every classifier that
 * cannot find a reason in the body falls back to this `message`, and from there it reaches the log
 * verbatim. The whole URL stays on `request.url` beside it, because the classifiers read
 * it and none of them print it.
 */
function originOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    // A URL the adapter itself built, so this is unreachable rather than tolerated — but a throw
    // from an error constructor would replace the failure being reported with a second one.
    return "(unparseable url)";
  }
}

/** Thrown by the HTTP adapter for anything the classifier should see. Carries the response. */
export class HttpResponseError extends Error {
  readonly response: HttpResponse;
  /** The request as far as a classifier may know it — see `AttributedRequest`. Never the signed one. */
  readonly request: AttributedRequest;

  constructor(request: AttributedRequest, response: HttpResponse) {
    super(`${request.method} ${originOf(request.url)} answered ${response.status}`);
    this.name = "HttpResponseError";
    // Copied field by field rather than stored: an `HttpRequest` passed here is structurally an
    // `AttributedRequest`, so the type alone would narrow what a *reader* sees and leave the headers
    // on the object. This is what makes the narrowing real at runtime.
    this.request = { method: request.method, url: request.url };
    this.response = response;
  }
}

/** Thrown before a socket opens, when a request names a host the plugin never declared. */
export class DestinationNotAllowed extends Error {
  constructor(host: string, allowed: readonly string[]) {
    super(
      `refusing to open a connection to ${host}: the Source declares ${allowed.join(", ") || "(no hosts)"} — ` +
        "a destination a plugin did not name is not a destination the runtime will reach",
    );
    this.name = "DestinationNotAllowed";
  }
}

/**
 * ⚠ **A network failure on a request whose signing changed the URL, with everything it said
 * dropped**.
 *
 * A path-signer (`telegramPairing`) puts the credential in the URL `fetch` is handed, and `fetch`
 * is free to quote that URL back: Node's own rejects an unparseable one with `Failed to parse URL
 * from <the whole URL>`, and a `cause` is printed by every inspector that formats the error. So when
 * signing changed the URL, `FetchHttpTransport` rethrows a rejection from `fetch` or from the body
 * stream as this, built from what the transport itself knows: the method, the **origin** of the URL
 * the caller addressed, and the rejection's `name`. It carries **no `cause`**, and undici's
 * `cause.code` (`UND_ERR_SOCKET`, `ECONNREFUSED`) as a bare token, because that is what a person
 * debugging an outage wants and it cannot hold a URL.
 *
 * A header-signed request is never rewrapped: Drive, Gmail, Calendar and Slack fail exactly as they
 * did, because the hazard exists only where the URL holds a secret.
 */
export class TransportFailure extends Error {
  /** The rejection's own `name` — `TypeError`, `AbortError` — or `Error` when it had no tidy one. */
  readonly failedWith: string;
  /** undici's `cause.code`, when there was one shaped like a code. */
  readonly code: string | undefined;

  constructor(request: AttributedRequest, rejection: unknown) {
    const failedWith = bareIdentifier(rejection instanceof Error ? rejection.name : undefined) ?? "Error";
    super(`${request.method} ${originOf(request.url)} failed: ${failedWith}`);
    this.name = "TransportFailure";
    this.failedWith = failedWith;
    const cause = rejection instanceof Error ? rejection.cause : undefined;
    this.code = bareIdentifier(typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined);
  }
}

/**
 * An error name or code, or `undefined` unless it is a short bare identifier. Both are meant to be one
 * (`TypeError`, `UND_ERR_SOCKET`), and neither is ours: a value that is anything else is dropped
 * rather than trusted to hold no URL.
 */
function bareIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : undefined;
}

/**
 * **This transport's own per-request timeout fired, and the read's signal did not**.
 * Until it existed both arrived as the same `AbortError`, so a classifier could not tell
 * *one slow request* from *the whole read was cancelled*, and the Google Sources answered both
 * `fatal`: a first Drive read of 5 339 files died on its third body.
 *
 * `name` is `TimeoutError`, the platform's word for it, which the Fathom and tl;dv classifiers
 * already read as a network failure. Method and origin only, never the URL — a path-signer put
 * a secret there (`TransportFailure`).
 */
export class RequestTimedOut extends Error {
  constructor(request: AttributedRequest, timeoutMs: number) {
    super(`${request.method} ${originOf(request.url)} timed out after ${timeoutMs} ms`);
    this.name = "TimeoutError";
  }
}

/**
 * **A request that got no answer and is worth asking again**: this transport's own timeout, or
 * `fetch`'s `TypeError("fetch failed")` (a reset, a refused connection). Nothing a provider *said*,
 * so a classifier answers `retry` rather than `fatal`. The read's own cancellation is an
 * `AbortError` and never matches.
 */
export function isTransientTransportFailure(error: unknown): error is Error {
  return error instanceof RequestTimedOut || (error instanceof TypeError && error.message === "fetch failed");
}

/** Thrown when a response body exceeds the transport's limit, while it is being read. */
export class ResponseTooLarge extends Error {
  constructor(limitBytes: number) {
    super(`a Source response exceeded ${limitBytes} bytes and was abandoned mid-stream`);
    this.name = "ResponseTooLarge";
  }
}

/** What signs a request. Produced by the runtime from a credential; see `credential-authorizer.ts`. */
export type Authorizer = (request: HttpRequest) => HttpRequest;

export interface FetchHttpTransportOptions {
  /** Direct demand rechecks live authority after DNS and immediately before signing/dispatch. */
  readonly admit?: () => Promise<void>;
  /** Host names the plugin declared. Compared case-insensitively against the URL's host. */
  readonly allowedHosts: readonly string[];
  /** When present, the request must also keep this exact scheme and authority. */
  readonly allowedOrigin?: string;
  /** User-supplied literals are not trusted merely because they became an allowed host. */
  readonly validateLiteralAddress?: boolean;
  /** Defaults to true. Fixed trusted service origins may disable IP-range checks for VPN/mesh DNS. */
  readonly validateResolvedAddresses?: boolean;
  /** `OUTBOUND_GUARD_ALLOW`'s membership test: an address it lists is dialled, literal or resolved, whatever the policy says. */
  readonly admitsAddress?: (address: string) => boolean;
  readonly authorize: Authorizer;
  readonly defaultTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  /** Injected so a test can drive the adapter without a network. */
  readonly fetchImpl?: typeof fetch;
  /**
   * Injected for the same reason `fetchImpl` is: a stubbed `fetch` is not a network, so a test that
   * supplies one supplies the resolver too rather than making a real DNS query for a name nobody
   * registered. Defaults to the machine's own resolver, which is the production path.
   */
  readonly resolveImpl?: AddressResolver;
  /**
   * ⚠⚠ **Resolver answers this transport may reach although the policy refuses them — one test's,
   * and nothing else's.**
   *
   * A *name* that answers `127.0.0.1` is the rebinding shape and is refused; but the pin itself —
   * that the connection is made to the address we validated and not to a second answer — can only
   * be demonstrated against a server this machine is listening on, which is loopback and nowhere
   * else. So exactly one test names that exception, and it is an option rather than an environment
   * sniff so that it appears at the call site rather than hiding in the policy.
   *
   * ⚠ It does **not** cover the ordinary fake provider, which is a declared literal
   * `127.0.0.1:<port>` and is not put to the policy at all — see `#validatedAddressesFor`.
   *
   * **Nothing under `src/` passes it**, and `test/transport-address-policy.test.ts` reads the tree
   * to say so rather than trusting that nobody will.
   */
  readonly permittedAddresses?: readonly string[];
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * **The largest response body this transport will assemble** — 32 MiB, enforced while streaming.
 *
 * Exported because a Source that knows an object's size *before* it fetches it can refuse the fetch
 * instead of discovering the ceiling as a `ResponseTooLarge` mid-stream — which, before
 * google-integrations' defect sweep, was a plain `Error`, classified `fatal`, and therefore one
 * oversized file permanently ending a Connection's sync [`sources/google-drive/extractor.ts`,
 * `MAX_FETCHABLE_BYTES`]. One constant, so the pre-check and the enforcement cannot drift.
 *
 * ⚠ **It is half of a pair, and the other half is `MAX_DOWNLOADABLE_BYTES`** (100 MiB,
 * `modules/vault/file-delivery.service.ts`). The invariant between them is **fetch ≤ deliver**: an
 * object this transport will carry but the Delivery Buffer will not hold is a Manifest row that
 * answers `file_too_large` forever, on content a provider's quota already paid for. Raising this
 * number past 100 MiB stops the api and the worker booting rather than producing that row — the
 * assertion is at the other end, and the comment there says why it points that way.
 */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** What one `fetch` produced before it is judged: the status, the headers and the bounded body. */
interface Exchanged {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

/**
 * The HTTP adapter over `fetch`.
 *
 * Non-2xx becomes `HttpResponseError`, which is what reaches the plugin's classifier.
 */
export class FetchHttpTransport implements HttpTransport {
  readonly #allowedHosts: readonly string[];
  readonly #allowedOrigin: string | undefined;
  readonly #validateLiteralAddress: boolean;
  readonly #validateResolvedAddresses: boolean;
  readonly #admitsAddress: (address: string) => boolean;
  readonly #authorize: Authorizer;
  readonly #timeoutMs: number;
  readonly #admit: (() => Promise<void>) | undefined;
  readonly #maxResponseBytes: number;
  readonly #fetch: typeof fetch;
  readonly #resolve: AddressResolver;
  readonly #permittedAddresses: readonly string[];
  /** One dispatcher per host name, holding the addresses the last `send` to it validated. */
  readonly #pinned = new Map<string, PinnedHost>();
  /** Whether a read's signal has already been asked to end this transport's connections. */
  #adoptedReadSignal = false;

  constructor(options: FetchHttpTransportOptions) {
    this.#allowedHosts = options.allowedHosts.map((host) => host.toLowerCase());
    this.#allowedOrigin = options.allowedOrigin;
    this.#validateLiteralAddress = options.validateLiteralAddress ?? false;
    this.#validateResolvedAddresses = options.validateResolvedAddresses ?? true;
    this.#admitsAddress = options.admitsAddress ?? (() => false);
    this.#authorize = options.authorize;
    this.#admit = options.admit;
    this.#timeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#resolve = options.resolveImpl ?? systemAddressResolver;
    this.#permittedAddresses = options.permittedAddresses ?? [];
  }

  async send(request: HttpRequest, hooks?: HttpExchangeHooks): Promise<HttpResponse> {
    const url = new URL(request.url);
    if (!this.#allowedHosts.includes(url.host.toLowerCase())) {
      throw new DestinationNotAllowed(url.host, this.#allowedHosts);
    }
    if (this.#allowedOrigin !== undefined && url.origin !== this.#allowedOrigin) {
      throw new DestinationNotAllowed(url.origin, [this.#allowedOrigin]);
    }

    // ⚠ **The deadline is armed before the resolution, not after it.** Resolving a name is a wait
    // like any other and `dns.lookup` takes no signal, so a transport that started its timer at
    // `fetch` would have a request whose *first* step was unbounded — and a read that hangs is worse
    // than a read that fails [`request-budget.ts`, `BudgetBackendUnreachable`, on the same point].
    // The timeout is read off the unsigned request, which is the same number: an authorizer adds a
    // header or rewrites the path, and none touches `timeoutMs` [`credential-authorizer.ts`].
    const controller = new AbortController();
    const timeoutMs = request.timeoutMs ?? this.#timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // ⚠ **Two independent reasons to abort, composed rather than merged** [google-integrations
      // defect sweep]. This transport's own controller is the *per-request timeout*; the caller's
      // is the *read's* lifetime, and until the composite reached `fetch` aborting a read bounded a
      // budget wait and a signal-aware plugin loop and could not interrupt a request already on the
      // wire. `connect.service.ts`'s browse deadline had to be a `Promise.race` for exactly that reason.
      //
      // `AbortSignal.any` and not a listener that forwards one onto the other: forwarding means
      // registering an abort listener on a signal that outlives this call and removing it in a
      // `finally`, which is a leak the moment somebody forgets. `any` owns the wiring and is
      // garbage when the composite is, and neither signal learns about the other.
      //
      // One composite for the resolution and the `fetch` both, so one request has one deadline rather
      // than two that could drift.
      const deadline = signalFor(controller.signal, request.signal);
      // The session ends these connections; see the method for why it is this signal and not the
      // composite above.
      this.#endConnectionsWithTheSession(request.signal);
      // ⚠ **Before the request is signed, not after.** A destination the policy refuses never has a
      // credential written onto it, which costs nothing and means one fewer place a token exists.
      const dispatcher = await this.#pinnedDispatcherFor(url, deadline);

      await this.#admit?.();
      deadline.throwIfAborted();
      const signed = this.#authorize(request);
      this.#refuseAMovedDestination(url, signed.url);
      await hooks?.beforeDispatch();
      deadline.throwIfAborted();

      let exchanged: Exchanged;
      try {
        exchanged = await this.#exchange(signed, dispatcher, deadline, hooks);
      } catch (error) {
        // ⚠ Only when signing changed the URL: then `fetch` was handed a secret it may quote back
        // [`TransportFailure`]. `ResponseTooLarge` passes through, because the registry's boot tooth
        // and every classifier need it, and it holds no URL.
        if (signed.url === request.url || error instanceof ResponseTooLarge) throw error;
        throw new TransportFailure(request, error);
      }

      const wrapped = toHttpResponse(exchanged.status, exchanged.headers, exchanged.body);
      // ⚠ The **unsigned** request, not `signed`, and now for two reasons. `AttributedRequest` strips
      // the headers, where a header-signer put the credential; and a signer may change the **path**
      // (never the host — `#refuseAMovedDestination`), which is where `telegramPairing` puts it. So
      // `signed.url` can hold a token and `request.url` never does, and this error is what the budget's
      // `429` line and every classifier read.
      if (exchanged.status >= 300) throw new HttpResponseError(request, wrapped);
      return wrapped;
    } catch (error) {
      // Whichever step the timer interrupted — resolution, headers, body — and whatever it threw.
      if (controller.signal.aborted && !request.signal?.aborted) throw new RequestTimedOut(request, timeoutMs);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** One `fetch` and its bounded body, over the pinned dispatcher and under `send`'s deadline. */
  async #exchange(signed: HttpRequest, dispatcher: Dispatcher, deadline: AbortSignal, hooks?: HttpExchangeHooks): Promise<Exchanged> {
    const response = await this.#fetch(signed.url, {
      method: signed.method,
      headers: signed.headers as Record<string, string> | undefined,
      // A `BodyInit` from a `Uint8Array` needs a fresh view; `undefined` for a bodyless method.
      body: signed.body === undefined ? undefined : typeof signed.body === "string" ? signed.body : new Uint8Array(signed.body),
      redirect: "manual",
      // What makes the address check a *connection* fact rather than an opinion — see the header.
      //
      // ⚠ **Two copies of undici's types live in this tree** and the cast is where they are told
      // they agree: `@types/node` carries `undici-types` for the built-in `fetch`'s `dispatcher`
      // field, the `undici` package carries its own, and they differ in one interceptor overload.
      // At runtime it is one object handed to one `fetch`, which is the arrangement the header
      // measures; there is nothing here for a type to protect.
      dispatcher: dispatcher as unknown as RequestInit["dispatcher"],
      signal: deadline,
    });

    await hooks?.onResponse({status: response.status, headers: Object.fromEntries(response.headers.entries())});
    const limit = signed.maxResponseBytes === undefined ? this.#maxResponseBytes : Math.min(this.#maxResponseBytes, signed.maxResponseBytes);
    if (!Number.isSafeInteger(limit) || limit < 0) {await response.body?.cancel(); throw new ResponseTooLarge(this.#maxResponseBytes);}
    return { status: response.status, headers: response.headers, body: await this.#readBounded(response, limit) };
  }

  /**
   * ⚠ **A signer may change the path, never the host**.
   *
   * The allowlist above is checked on the URL the caller addressed, because that is the URL a plugin
   * chose; this re-checks the URL the signer produced, because that is the one `fetch` opens. A
   * path-signer (`telegramPairing`) rewrites the path and must leave the protocol and the host —
   * port included — exactly as they were, so the destination a plugin declared is the destination
   * reached, whatever an authorizer does. One comparison here makes that a property of the transport
   * rather than a promise every authorizer has to keep.
   *
   * The refusal names the host and never the path, which is where a path-signer put the secret. The
   * host named is the signed one, because that is the destination refused; it is safe to print only
   * because no signer in `credential-authorizer.ts` writes anything outside the path. A
   * signed URL that does not parse is refused the same way without being quoted: Node's `URL` error
   * carries the whole input on its `input` field.
   */
  #refuseAMovedDestination(unsigned: URL, signedUrl: string): void {
    let signed: URL;
    try {
      signed = new URL(signedUrl);
    } catch {
      throw new DestinationNotAllowed("(an unparseable signed URL)", this.#allowedHosts);
    }
    if (signed.protocol !== unsigned.protocol || signed.host.toLowerCase() !== unsigned.host.toLowerCase()) {
      throw new DestinationNotAllowed(signed.host, this.#allowedHosts);
    }
  }

  /**
   * Resolve the destination, refuse every answer the policy refuses, and answer a dispatcher that
   * will connect to those answers and to nothing else.
   *
   * **One dispatcher per host name, and its addresses are replaced on every send.** A dispatcher per
   * request would give up connection reuse — a read makes hundreds of calls to one host, and paying
   * a TLS handshake for each of them is a real cost for no property; a dispatcher that cached its
   * addresses would be a pin that outlived the answer it was made from. So the agent is kept and
   * the addresses are not: every `send` re-resolves, re-validates, and any *new* connection is made
   * to an answer this transport checked.
   *
   * ⚠ **"An answer this transport checked" and not "this call's answer", and the difference is
   * only visible under concurrency**: two `send`s to one host overlap, the second replaces the
   * addresses the first wrote, and a socket the first opens may be made to the second's answer.
   * That is not a hole — both went through the same policy moments apart — but the stronger sentence
   * would be false, and a pin that promised it would have to be a dispatcher per request.
   *
   * **The agents belong to the session and end with it.** `SourceRuntime` builds one transport per
   * session and aborts the session's signal in a `finally` [`source-runtime.ts`, `openSession`], so
   * the first request that carries one is where this class learns when its connections are no longer
   * wanted. Without it a read's keep-alive pool would be left to undici's idle timeout on every
   * read — harmless and untidy, and untidy at a rate of one pool per read.
   *
   * The price of re-resolving is one `getaddrinfo` per request rather than per connection, which is
   * small beside the request it precedes and is served from the resolver's own cache in the ordinary
   * case. The alternative — remembering an answer for a while — is a validated address with a window
   * in it, which is the thing this method exists to close.
   */
  async #pinnedDispatcherFor(url: URL, deadline: AbortSignal): Promise<Dispatcher> {
    // `URL.hostname` keeps the brackets on an IPv6 literal; `isIP` and every resolver want it bare.
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await this.#validatedAddressesFor(hostname, deadline);

    const existing = this.#pinned.get(hostname);
    if (existing !== undefined) {
      existing.answers.current = addresses;
      return existing.agent;
    }

    // The box, and not the entry, is what the closure below holds: an `Agent` needs its `lookup` at
    // construction, so the addresses it will answer with have to exist before it does.
    const answers: PinnedAnswers = { current: addresses };
    const agent = new Agent({
      connect: {
        // ⚠ **Cast, and it is the same skew the `dispatcher` field below carries**: `connect.lookup`
        // is typed by whichever copy of undici's types is resolved here, and the callback's shape
        // follows `options.all` — an array of answers, or one address and its family — which no
        // single signature in either copy expresses. Both arms are implemented because the option is
        // undici's to set and not ours.
        //
        // ⚠ `options` is **read** rather than ignored: a connect states the `family` it wants, and a
        // lookup that answered a v6 address to an IPv4-only connect would turn a fallback into a
        // failure [`address-policy.ts`, `answersForLookup`; `ADDRCONFIG` is honoured at resolution].
        lookup: ((_hostname: string, options: LookupPreferenceOptions, callback: LookupCallback): void => {
          const chosen = answersForLookup(answers.current, options);
          const [first] = chosen;
          if (first === undefined) {
            // The empty-resolver case is refused in `#validatedAddressesFor`; what reaches here is a
            // connect asking for a family none of the validated answers has. Either way the answer
            // is an error, because a `lookup` that returned nothing would be a connection to
            // whatever DNS said next.
            callback(
              new DestinationAddressRefused(
                hostname,
                undefined,
                `no validated address of the family this connection asked for (${options.family ?? 0})`,
              ),
            );
            return;
          }
          if (options.all === true) {
            callback(null, chosen.map((answer) => ({ address: answer.address, family: answer.family })));
            return;
          }
          callback(null, first.address, first.family);
        }) as never,
      },
    });
    this.#pinned.set(hostname, { agent, answers });
    return agent;
  }

  /**
   * Close every pooled connection when the read that opened them ends — once, on the first read
   * signal this transport is shown. See `#pinnedDispatcherFor` for whose signal that is and why.
   *
   * ⚠ The **read's** signal and not the composite the request waits on: the composite carries this
   * request's own timeout as well, and a per-request timeout is not the end of a session. A caller
   * that supplies no signal keeps the old behaviour — undici's idle timeout closes the sockets —
   * which is every caller outside `SourceRuntime` and none of them is a read.
   */
  #endConnectionsWithTheSession(readSignal: AbortSignal | undefined): void {
    if (readSignal === undefined || this.#adoptedReadSignal) return;
    this.#adoptedReadSignal = true;
    readSignal.addEventListener(
      "abort",
      () => {
        for (const { agent } of this.#pinned.values()) void agent.close().catch(() => undefined);
        this.#pinned.clear();
      },
      { once: true },
    );
  }

  /**
   * Every address this host answers with, once each of them has been allowed.
   *
   * ⚠ **One refused answer refuses the request, rather than the refused answers being filtered out
   * and the rest used.** A name that answers a public address *and* `127.0.0.1` is not a name half
   * of whose answers are fine: it is the shape of the attack, and a transport that quietly took the
   * good half would make a hostile resolver's job a matter of ordering.
   *
   * ⚠⚠ **A literal destination is its own answer and is not put to the policy** — it is *pinned*,
   * because the pin is what stops a resolver being consulted at all, but the address itself is
   * allowed. The check on a literal is the host allowlist one line up: an address is a destination a
   * plugin **declared**, and this policy is about the answer a *name* gave, which is the half a
   * declaration cannot cover. Every fake provider in this repository is a literal `127.0.0.1:<port>`
   * on a plugin's own list, and refusing those would be refusing the declaration rather than
   * defending it.
   *
   * A host list built from a **user-supplied** origin  is not a declaration, and there the literal is an attack. That transport is built with
   * `validateLiteralAddress`, so a literal is judged here too — on top of `connectionHttpOrigin`,
   * which judged the user's string where it became a host. A catalog-declared literal stays trusted.
   */
  async #validatedAddressesFor(hostname: string, deadline: AbortSignal): Promise<readonly ResolvedAddress[]> {
    const literal = isIP(hostname);
    if (literal !== 0) {
      const reason = this.#validateLiteralAddress && !this.#admitsAddress(hostname) ? refusedAddressReason(hostname) : undefined;
      if (reason !== undefined) throw new DestinationAddressRefused(hostname, hostname, reason);
      return [{ address: hostname, family: literal === 6 ? (6 as const) : (4 as const) }];
    }

    // `dns.lookup` takes no signal, so the deadline is applied by racing it — see `send`, where the
    // timer is armed before this is called and for this reason.
    const answers = await abandonWhenAborted(this.#resolve(hostname), deadline, hostname);
    if (answers.length === 0) {
      throw new DestinationAddressRefused(hostname, undefined, "no resolver answered, so there is nothing to connect to");
    }
    if (!this.#validateResolvedAddresses) return answers;
    for (const answer of answers) {
      if (this.#permittedAddresses.includes(answer.address) || this.#admitsAddress(answer.address)) continue;
      const reason = refusedAddressReason(answer.address);
      if (reason !== undefined) throw new DestinationAddressRefused(hostname, answer.address, reason);
    }
    return answers;
  }

  /** Reads the body with the limit applied **while streaming**, so the bytes never all land. */
  async #readBounded(response: Response, limit: number): Promise<Uint8Array> {
    const declared = response.headers.get("content-length");
    if (declared && /^\d+$/.test(declared) && Number(declared) > limit) {
      await response.body?.cancel();
      throw new ResponseTooLarge(limit);
    }
    const reader = response.body?.getReader();
    if (!reader) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new ResponseTooLarge(limit);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }
}

/**
 * The timeout's signal alone when there is nothing to compose it with, and both otherwise.
 *
 * Split out so the composition is one expression at the call site and so the `undefined` case costs
 * no allocation: every request a plugin makes goes through here, and the overwhelming majority of
 * them are the budgeted transport's, which always supplies one.
 */
function signalFor(timeout: AbortSignal, caller: AbortSignal | undefined): AbortSignal {
  return caller === undefined ? timeout : AbortSignal.any([timeout, caller]);
}

/**
 * `work`, unless the deadline fires first — the shape a wait that takes no signal has to be given
 * one in.
 *
 * ⚠ The message says **aborted** because that is what every other cancelled step of a request says,
 * and a classifier reading a reason should not have to know which of them was interrupted. The
 * resolution itself is not cancelled — nothing can cancel `getaddrinfo` — it is *abandoned*, which
 * is the same bargain `RedisRequestBudget` strikes with a command it stops waiting for.
 *
 * ⚠ The listener is safe to leave attached because `deadline` is **this request's** signal — either
 * the timeout's own controller or an `AbortSignal.any` composed for this call — and is garbage as
 * soon as the call is. Attaching it to the read's signal instead would be one listener per request
 * on an object that outlives hundreds of them, which is the leak `signalFor` exists to avoid.
 */
function abandonWhenAborted<T>(work: Promise<T>, deadline: AbortSignal, what: string): Promise<T> {
  const aborted = (): Error => new Error(`the request was aborted while resolving ${what}`);
  if (deadline.aborted) return Promise.reject(aborted());
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(aborted()), { once: true });
    }),
  ]);
}

/** Builds the `HttpResponse` shape from the three things every adapter has. Exported for tests. */
export function toHttpResponse(status: number, headers: Headers | Record<string, string>, body: Uint8Array): HttpResponse {
  const flat: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      flat[key.toLowerCase()] = value;
    });
  } else {
    for (const [key, value] of Object.entries(headers)) flat[key.toLowerCase()] = value;
  }
  const text = (): string => Buffer.from(body).toString("utf8");
  return {
    status,
    headers: flat,
    body,
    text,
    json: <T,>(): T => JSON.parse(text()) as T,
  };
}
