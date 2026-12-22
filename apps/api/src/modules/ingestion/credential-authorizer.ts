import { isIP } from "node:net";
import { type SourceCredential, revealSourceSecret } from "../connections/source-credential.js";
import { parseOAuthBinding, validateOAuthBinding, type OAuthBinding } from "./oauth-binding.js";
import type { AuthKind } from "./auth-kind.js";
import { openSqlConnection } from "./pg-connection.js";
import type { SqlOpener } from "./sql-adapter.js";
import type { TlsMode } from "./sql-tls.js";
import type { Authorizer, HttpRequest, SqlTarget } from "./transport.js";
import type { HostKeyTrust, SshRoute } from "./tunnel-opener.js";
import { validatedTelegramFilePath } from "./telegram-file-path.js";

/**
 * ⚠ **The one file in this codebase that reads a credential's plaintext.**
 *
 * `test/source-credential.test.ts` asserts exactly that — it greps `src/` for callers of
 * `revealSourceSecret` and fails the build if a second file appears. That is the same enforcement
 * `platform/db/scope/vault-scope.internal.ts` uses for who may construct a `VaultScope`, and for the
 * same reason: "who can see a secret?" should be answerable by looking at one import, not by reading
 * the codebase.
 *
 * ## What it produces, and why a closure rather than a value
 *
 * An `Authorizer` — `(request) => request`. The runtime builds one, hands it to the transport, and
 * the transport applies it. So the secret exists in a closure that only `send` can call, and it
 * appears in **no type an Extractor can name**: `HttpTransport.send` takes a request and returns a
 * response, and neither mentions a credential. An Extractor that wants the header has to read it off
 * a request it does not receive back.
 *
 * The alternative — hand the transport a `SourceCredential` — would have put the credential in the
 * transport's constructor signature, one property access away from anything holding a transport.
 * The session holds a transport.
 *
 * A SQL Source signs no request, so what this file produces is now a {@link SessionAccess}: the
 * signer for HTTP, and for `directConn` an **opener** — the same move, one protocol over. The opener
 * closes over the parsed document and is handed the guard and the tunnel opener at call time; the
 * `pg.Client` it builds is private to the adapter.
 *
 * ## The plaintext shape, and where its parsing belongs
 *
 * A stored secret is JSON whose shape belongs to the `AuthKind` [`credentials.table.ts`]. Parsing it
 * is here rather than in the store, because *what a secret means* is an auth-strategy fact and the
 * store's job is custody. `SourceSecretDocument` below is what the token kinds hold and
 * `DirectConnDocument` what `directConn` holds; both grow with `AuthKind` rather than with the database.
 */

/** What a decrypted secret contains, per `AuthKind`. Never persisted in this shape; see above. */
export interface SourceSecretDocument {
  /** OAuth2 (both kinds), `session`, `telegramPairing`, and `apiKey` — the value that goes on a request. */
  readonly accessToken?: string;
  /** `oauth2-refresh` only. Spent by `credential-renewal.ts`, and rewritten there on rotation. */
  readonly refreshToken?: string;
  /**
   * **A person's own OAuth client**, for a Source declaring `oauthClient: { from: "connection" }`. Sealed here beside the tokens it was issued to, read by the code
   * exchange's successor — renewal — and erased with the Credential. Never handed to a worker.
   */
  readonly clientId?: string;
  readonly clientSecret?: string;
  /**
   * **The instance origin the person supplied**, for an `apiKey` Source declaring
   * `personSuppliedOrigin`. Validated at connect and sealed beside
   * the key, so the key can never reach another host without a new Connection. Absent for every other
   * Source.
   */
  readonly origin?: string;
  readonly binding?: OAuthBinding;
}

/**
 * **The `directConn` document**  — every field of a database
 * Connection lives here, sealed, beside the password; config keeps only what is read. Structured, and
 * never a connection string: the `dsn` it replaced is retired, and a string is never handed to `pg`.
 */
export interface DirectConnDocument {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly tls: { readonly mode: TlsMode; readonly ca?: string | undefined };
  readonly ssh?: SshRoute | undefined;
}

/**
 * **What a session is given to reach its Source with**. The credential rule was always *a closure, never a value*; the closure's shape is the
 * protocol's:
 *
 * - `http` — the request signer, for every `AuthKind` but `directConn`, unchanged;
 * - `sql` — an opener, a closure over the parsed `directConn` document that takes the runtime's
 *   collaborators (the outbound address guard, the tunnel opener, the signal) **at call time**, so
 *   nothing the runtime holds has a `password` on it; and the target, the document's non-secret half,
 *   which the adapter serves as `SqlTransport.target()` before any connection exists.
 */
export type SessionAccess =
  | {
      readonly kind: "http";
      readonly authorize: Authorizer;
/** The sealed person-supplied origin [`SourceSecretDocument.origin`]; absent for a fixed-host Source. */
      readonly origin?: string;
    }
  | { readonly kind: "sql"; readonly open: SqlOpener; readonly target: SqlTarget };

/** Only the captured nonsecret selectors may override config while a bound Credential is active. */
export function boundConfigOf(credential: SourceCredential, config: Record<string, unknown>): Record<string, unknown> {
  if (credential.kind !== "oauth2-refresh" && credential.kind !== "oauth2-access-only") return config;
  const binding = readSecretDocument(credential).binding;
  return binding?.region ? { ...config, region: binding.region, environment: binding.environment } : config;
}

export class UnusableCredential extends Error {
  constructor(kind: string, reason: string) {
    super(`the ${kind} credential cannot authorize a request: ${reason}`);
    this.name = "UnusableCredential";
  }
}

/**
 * A request that already carries the key's query parameter — a defect in how the request was built,
 * not in the token, so it is not {@link UnusableCredential} (which a classifier reads as a dead key).
 */
export class QueryParameterAlreadySet extends Error {
  constructor(parameter: string) {
    super(`the request already carries the ${parameter} parameter`);
    this.name = "QueryParameterAlreadySet";
  }
}

/** Parses a decrypted secret. Throws rather than returning a partial document. */
export function readSecretDocument(credential: SourceCredential): SourceSecretDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(revealSourceSecret(credential));
  } catch {
    throw new UnusableCredential(credential.kind, "its stored secret is not the JSON document an AuthKind writes");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UnusableCredential(credential.kind, "its stored secret is not an object");
  }
  const document = parsed as SourceSecretDocument;
  if (document.binding !== undefined) {
    const binding = parseOAuthBinding(document.binding);
    if (document.origin !== binding.apiOrigin) throw new UnusableCredential(credential.kind, "its binding and origin disagree");
    return { ...document, binding };
  }
  return document;
}

/**
 * **The access token a stored secret carries** — the one value a Vendored Extractor's worker is
 * handed, and the only thing on the far side of that pipe that could be called a credential's
 * plaintext.
 *
 * It is here rather than beside the worker for the reason every other reader of a secret is here:
 * *what a secret means* is an auth-strategy fact, and a second file that pulled `accessToken` out
 * of a `SourceSecretDocument` would be a second place to keep that meaning correct. What the worker
 * gets is the **string** — never the document beside it, which is where a refresh token lives, and
 * never the credential, which is where the encryption key's output lives.
 *
 * ⚠ It is deliberately not a member of anything an Extractor is handed. `VendoredAuthority`
 * [`vendored/vendored-authority.ts`] is what carries the answer across, and the door onto it is a
 * module-private map rather than a property on `SourceSession` — see that file's header.
 */
export function accessTokenOf(credential: SourceCredential): string {
  const document = readSecretDocument(credential);
  const token = document.accessToken;
  if (!token) {
    throw new UnusableCredential(credential.kind, "its stored secret carries no access token");
  }
  return token;
}

/**
 * Builds the session access for one stored credential: the plaintext is read here, and everything
 * about *where* it goes is `tokenAuthorizer`'s or the opener's, so a read and a connect probe cannot
 * use the same secret two ways.
 */
export function authorizerFor(authKind: AuthKind, credential: SourceCredential): SessionAccess {
  if (authKind.kind === "directConn") return sqlAccess(directConnDocumentOf(readSecretDocument(credential)), {});
  const document = readSecretDocument(credential);
  if (authKind.kind === "oauth2-refresh" || authKind.kind === "oauth2-access-only") {
    // Host safety is enforced again by Runtime with its operator allow; no static Source may carry a binding.
    validateOAuthBinding(authKind, document.binding, (address) => isIP(address) !== 0);
  }
  return httpAccess(authKind, document.accessToken ?? "", document.origin);
}

/** The stored secret for a pasted token, with the person-supplied origin beside it when there is one. */
export function pastedSecret(token: string, origin: string | undefined): string {
  return JSON.stringify({ accessToken: token, ...(origin === undefined ? {} : { origin }) } satisfies SourceSecretDocument);
}

/** The complete sealed client-credentials document; no caller may assemble it ad hoc. */
export function sessionSecret(document: { readonly accessToken: string; readonly clientId: string; readonly clientSecret: string; readonly origin: string | undefined }): string {
  return JSON.stringify(document satisfies SourceSecretDocument);
}

/** The client id sealed with a session Credential, never sent back to a route caller. */
export function sealedClientIdOf(credential: SourceCredential): string | undefined {
  return credential.kind === "session" ? readSecretDocument(credential).clientId : undefined;
}

/** The sealed person-supplied origin, or `undefined` — what a repair re-seals with the new key. */
export function sealedOriginOf(credential: SourceCredential): string | undefined {
  return credential.kind === "directConn" ? undefined : readSecretDocument(credential).origin;
}

function httpAccess(authKind: AuthKind, token: string, origin: string | undefined): SessionAccess {
  return { kind: "http", authorize: tokenAuthorizer(authKind, token), ...(origin === undefined ? {} : { origin }) };
}

/**
 * **The probe's sibling of {@link authorizerFor}: the same union from what a person pasted**. A token string for an HTTP Source; the structured document for a
 * `directConn` one, which is also where the probe learns the bastion's host keys to pin
 * (`onHostKeys`, §6.5) and brings the fingerprint the person confirmed (`confirmedHostKey`) — reads,
 * browse and Prepare bring neither. It reads no stored secret, so no third door onto a plaintext
 * credential opens.
 */
export function pastedAccess(
  authKind: AuthKind,
  pasted: string | DirectConnDocument,
  trust: HostKeyTrust = {},
  /** The origin the person supplied beside the token, already validated [`SourceSecretDocument.origin`]. */
  origin?: string,
): SessionAccess {
  if (authKind.kind === "directConn") {
    if (typeof pasted === "string") throw new UnusableCredential(authKind.kind, "a database is connected with its fields, never a string");
    return sqlAccess(directConnDocumentOf(pasted), trust);
  }
  if (typeof pasted !== "string") throw new UnusableCredential(authKind.kind, "a pasted token is a string");
  return httpAccess(authKind, pasted, origin);
}

/**
 * **The stored `directConn` document, for the edit route's merge**  —
 * the third door, beside the read's and the probe's: *decrypt, overlay, validate the merged document,
 * probe, seal*. The edit is a partial body and the sealed document is never served back, so the merge
 * can only happen here, on the server; what comes out goes straight to the probe and back into the
 * seal, as a pasted document does on the create. Shape-checked field by field, like every stored
 * document this file reads.
 */
export function storedDirectConnDocument(credential: SourceCredential): DirectConnDocument {
  if (credential.kind !== "directConn") throw new UnusableCredential(credential.kind, "it is not a database login");
  return directConnDocumentOf(readSecretDocument(credential));
}

/** The opener closes over the document; the target is its non-secret half. */
function sqlAccess(document: DirectConnDocument, trust: HostKeyTrust): SessionAccess {
  const target: SqlTarget = {
    host: document.host,
    port: document.port,
    database: document.database,
    user: document.user,
    ssh: document.ssh === undefined ? null : { host: document.ssh.host, port: document.ssh.port, user: document.ssh.user },
  };
  return { kind: "sql", target, open: (deps) => openSqlConnection(document, deps, trust) };
}

const TLS_MODES: readonly TlsMode[] = ["verify-full", "verify-ca", "encrypt", "off"];

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const isPort = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65_535;

/**
 * Checks a document's **shape** — never its values against a policy, which is the connect route's
 * (§8.1, §5.1) — and copies it field by field, so nothing else a stored JSON carried rides along.
 * A refusal names the field and never a value.
 */
function directConnDocumentOf(parsed: unknown): DirectConnDocument {
  const refuse = (field: string): never => {
    throw new UnusableCredential("directConn", `its document has no usable ${field}`);
  };
  const document = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;
  const tls = (typeof document.tls === "object" && document.tls !== null ? document.tls : {}) as Record<string, unknown>;
  if (!isText(document.host, 253)) refuse("host");
  if (!isPort(document.port)) refuse("port");
  if (!isText(document.database, 63)) refuse("database");
  if (!isText(document.user, 63)) refuse("user");
  if (!isText(document.password, 1_024)) refuse("password");
  if (!TLS_MODES.includes(tls.mode as TlsMode)) refuse("tls mode");
  if (tls.ca !== undefined && typeof tls.ca !== "string") refuse("tls ca");

  let ssh: DirectConnDocument["ssh"];
  if (document.ssh !== undefined) {
    const raw = (typeof document.ssh === "object" && document.ssh !== null ? document.ssh : {}) as Record<string, unknown>;
    if (!isText(raw.host, 253)) refuse("ssh host");
    if (!isPort(raw.port)) refuse("ssh port");
    if (!isText(raw.user, 64)) refuse("ssh user");
    if (!Array.isArray(raw.hostKeys)) refuse("ssh host keys");
    const hostKeys = (raw.hostKeys as unknown[]).map((key) => {
      const one = (typeof key === "object" && key !== null ? key : {}) as Record<string, unknown>;
      if (typeof one.type !== "string" || typeof one.fingerprint !== "string") return refuse("ssh host keys");
      return { type: one.type, fingerprint: one.fingerprint };
    });
    ssh = { host: raw.host as string, port: raw.port as number, user: raw.user as string, hostKeys };
  }

  return {
    host: document.host as string,
    port: document.port as number,
    database: document.database as string,
    user: document.user as string,
    password: document.password as string,
    tls: { mode: tls.mode as TlsMode, ...(tls.ca === undefined ? {} : { ca: tls.ca as string }) },
    ...(ssh === undefined ? {} : { ssh }),
  };
}

/**
 * ⚠ **The safety grammar of a Bot API token** — digits, a colon, then letters, digits, `_` and `-`.
 *
 * It is not a validation of the token, which is the plugin's job and uses a narrower grammar with
 * lengths; it is the property that makes writing the token *into a path*
 * safe. Nothing it admits can add a path segment, a query, a fragment or a percent-escape, so the
 * rewritten URL has exactly the host and the method the caller addressed. Deliberately a superset of
 * the plugin's grammar, so the signer never refuses a token the plugin admitted.
 */
const BOT_API_TOKEN_SHAPE = /^\d+:[A-Za-z0-9_-]+$/;

/**
 * **The only place under `src/` that writes the Bot API's token path prefix.**
 * `test/source-credential.test.ts` fails the build if a second file writes it: a caller that built
 * `…/bot<token>/…` itself would hand that URL to the budget, whose `429` line prints the path.
 */
const BOT_API_TOKEN_PATH_PREFIX = "/bot";

/**
 * **The safety grammar of a key written into a query parameter** — RFC 3986's unreserved characters. Nothing it admits needs escaping, so the key is written verbatim and cannot add a
 * parameter, a fragment or a percent-escape. IBKR's Flex tokens are digits.
 */
const QUERY_KEY_SHAPE = /^[A-Za-z0-9._~-]+$/;

/**
 * **Builds the request-signing closure for a token string and the AuthKind that says where it goes**.
 *
 * - `oauth2-refresh`, `oauth2-access-only` and `session` → `Authorization: Bearer <token>`.
 * - `apiKey` → the header the plugin declared, with its scheme if it declared one — or the query
 *   parameter it declared instead (IBKR's `t`), set through the `URL` API like the Bot API's path.
 * - `telegramPairing` → **no header at all**: the path becomes `/bot<token>` + the path the caller
 *   addressed, as the Bot API requires. The caller keeps addressing the tokenless URL
 *   (`https://api.telegram.org/getMe`), so the budget, its `429` line, `HttpResponseError` and every
 *   classifier only ever see that one; `FetchHttpTransport` refuses a signed request whose protocol
 *   or host moved, and scrubs a `fetch` rejection when signing changed the URL.
 *
 * The header and scheme are provider configuration living in the plugin. The Bot API's path form and token grammar are not configuration but the `telegramPairing`
 * strategy itself, as `Bearer` is the OAuth one's, so they live here with the strategy: a plugin that
 * built the path itself would have to hold the token, which no plugin does.
 *
 * It reads no stored secret — the token arrives as a string, from `authorizerFor` above or from a
 * person's paste at the connect probe — so it opens no door onto a plaintext credential, and
 * `test/source-credential.test.ts`'s *"exactly one file may read a plaintext secret"* is untouched.
 */
export function tokenAuthorizer(authKind: AuthKind, token: string): Authorizer {
  if (authKind.kind === "directConn") {
    throw new UnusableCredential(authKind.kind, "a SQL Source signs no HTTP request");
  }
  if (!token) {
    throw new UnusableCredential(authKind.kind, "it carries no access token");
  }

  if (authKind.kind === "telegramPairing") {
    // Refused when the signer is built, so a token that could reshape the URL never reaches a
    // request. The message names the grammar and never the token.
    if (!BOT_API_TOKEN_SHAPE.test(token)) {
      throw new UnusableCredential(authKind.kind, "the token is not shaped like a Bot API token");
    }
    return (request: HttpRequest): HttpRequest => {
      // Through the `URL` API rather than by concatenation, so the query and fragment the caller
      // addressed stay where they were and only the path moves.
      const url = new URL(request.url);
      const rawPath = /^https?:\/\/[^/?#]+(\/[^?#]*)/.exec(request.url)?.[1];
      if (rawPath?.startsWith("/file/")) {
        if (url.search || url.hash || url.username || url.password || /[?#\\]/.test(request.url)) {
          throw new Error("Telegram file path is not admitted");
        }
        const path = validatedTelegramFilePath(rawPath.slice(6));
        url.pathname = `/file${BOT_API_TOKEN_PATH_PREFIX}${token}/${path}`;
      } else url.pathname = `${BOT_API_TOKEN_PATH_PREFIX}${token}${url.pathname}`;
      return { ...request, url: url.href };
    };
  }

  if (authKind.kind === "apiKey" && authKind.queryParameter !== undefined) {
    const parameter = authKind.queryParameter;
    // Refused when the signer is built, as the Bot API token is: a key that could add a parameter or
    // an escape never reaches a request. The message names the grammar and never the key.
    if (!QUERY_KEY_SHAPE.test(token)) {
      throw new UnusableCredential(authKind.kind, "the key is not shaped like a query-parameter key");
    }
    return (request: HttpRequest): HttpRequest => {
      const url = new URL(request.url);
      if (url.searchParams.has(parameter)) {
        throw new QueryParameterAlreadySet(parameter);
      }
      // Appended, not `searchParams.set`: that would re-serialize the whole query and escape `~` as `%7E`.
      url.search = `${url.search || "?"}${url.search ? "&" : ""}${parameter}=${token}`;
      return { ...request, url: url.href };
    };
  }

  // `session` declares where its minted token goes, as `apiKey` does.
  const declares = authKind.kind === "apiKey" || authKind.kind === "session";
  const header = declares ? authKind.header : "authorization";
  const scheme = declares ? authKind.scheme : authKind.scheme ?? "Bearer";
  const basicKey = authKind.kind === "apiKey" && authKind.encoding?.kind === "basic-key";
  if (basicKey && /[:\x00-\x1f\x7f]/.test(token)) throw new UnusableCredential(authKind.kind, "invalid API key for Basic signing");
  const value = basicKey ? `Basic ${Buffer.from(`${token}:X`, "utf8").toString("base64")}` : scheme ? `${scheme} ${token}` : token;

  return (request: HttpRequest): HttpRequest => ({
    ...request,
    // Header names are case-insensitive; leave exactly one runtime-authored value.
    headers: {
      ...Object.fromEntries(Object.entries(request.headers ?? {}).filter(([name]) => name.toLowerCase() !== header.toLowerCase())),
      [header.toLowerCase()]: value,
    },
  });
}

/**
 * **One read's credential, held in a cell, so a renewal that happens *during* the read reaches the
 * transport that is already signing with it**.
 *
 * Until this ticket a renewal only ever happened *between* attempts: the runtime caught
 * `credentialStale`, renewed, and built a whole new session — a new transport, a new authorizer,
 * a new closure over the new token. Nothing had to be told anything, because nothing outlived the
 * attempt.
 *
 * A Vendored Extractor breaks that shape, and not by accident: the vendor's own Sources handle a
 * `401` **inside** one call — `linear.py`'s `_post` asks its token provider for a new token and
 * retries the same request — so the renewal happens in the middle of an attempt, with the session's
 * transport still alive and still holding the closure it was built with. A fixed closure would keep
 * signing the retry with the token that had just been replaced, and the retry would earn a second
 * `401` from the provider. *The retry carries the new token* would be false in exactly the case the
 * whole mechanism exists for.
 *
 * So the transport is handed {@link authorize}, which is stable for the life of the read and reads
 * the cell on every request. `replace` is called by the one thing that may renew — the Runtime's
 * `CredentialRenewal`, through `vendored/vendored-authority.ts` — and by the ladder's own
 * `credentialStale` reaction, so the two cannot disagree about which credential this read is on.
 *
 * ⚠ It holds a `SourceCredential` and is therefore **not** reachable from a `SourceSession`: the
 * session is given the closure, never the cell [see this file's header, and
 * `test/extractor-cannot-reach-a-secret.test.ts`].
 */
export class CredentialCell {
  readonly #authKind: AuthKind;
  #credential: SourceCredential;
  #access: SessionAccess;

  /**
   * The closure the transport keeps. A **method-shaped field** rather than a method, because the
   * transport stores the function value itself: an ordinary method would arrive unbound at the
   * `authorize` slot and lose `this` on the first request.
   */
  readonly authorize: Authorizer = (request: HttpRequest): HttpRequest => {
    const access = this.#access;
    if (access.kind !== "http") throw new UnusableCredential(this.#authKind.kind, "a SQL Source signs no HTTP request");
    return access.authorize(request);
  };

  constructor(authKind: AuthKind, credential: SourceCredential) {
    this.#authKind = authKind;
    this.#credential = credential;
    this.#access = authorizerFor(authKind, credential);
  }

  /**
   * What the session is opened on. For HTTP it is the stable
   * {@link authorize} above, so a renewal mid-read still reaches the transport; for SQL it is the
   * opener as built — a database login is not renewed (`isRenewable`), so nothing replaces it mid-read.
   */
  get access(): SessionAccess {
    return this.#access.kind === "http" ? { ...this.#access, authorize: this.authorize } : this.#access;
  }

  /** The credential this read is signing with **now**, which is the input to the next renewal. */
  get credential(): SourceCredential {
    return this.#credential;
  }

  /** The strategy the credential was opened under. One home for the fact, so no caller re-states it. */
  get authKind(): AuthKind {
    return this.#authKind;
  }

  /** The access token as a value — what a vendored worker is handed, and never more than that. */
  get accessToken(): string {
    return accessTokenOf(this.#credential);
  }

  /** Takes the renewed credential. Every later request, and every later `accessToken`, is its. */
  replace(credential: SourceCredential): void {
    this.#credential = credential;
    this.#access = authorizerFor(this.#authKind, credential);
  }
}
