import { createHash, randomBytes } from "node:crypto";
import { type Server, type ServerResponse, createServer } from "node:http";
import type { Socket } from "node:net";
import { listenOnEphemeralPort } from "./ephemeral-server.js";
import { clientFrom } from "./oauth-client-auth.js";

/**
 * **A third-party provider, for the Source OAuth flow** — the sibling of `fake-google.ts`, and it
 * exists for the same reason and with the same honesty about its limits.
 *
 * ⚠ **Read this before trusting a green run.** A real Google Source authorization cannot be
 * performed offline, and nothing here proves that `accounts.google.com` behaves the way this file
 * does. And this is how the
 * connect path keeps it. What it **is** proof of, because the server under test does the real work
 * against it:
 *
 * - **PKCE S256 is genuinely enforced**. `/token` recomputes the challenge from the presented
 *   `code_verifier` and refuses a mismatch, exactly as Google does. so a flow that sealed, stored
 *   and reopened the wrong verifier fails here rather than silently working;
 * - **the Source OAuth client is authenticated** at `/token` (id and secret both checked), which is
 *   what proves `oauthClient` resolved to the right pair rather than to the sign-in client's;
 * - **`access_type=offline&prompt=consent` really is what produces a refresh token**. Since the flow sends
 *   them only when a plugin declares them, this is also what fails a
 *   Google-shaped plugin that forgot the declaration;
 * - **granular consent is real**.
 *
 * What remains unproven: Google's real claim set and error bodies, its consent screen's behaviour,
 * its key rotation, and the browser's own handling of the redirect chain.
 */

/**
 * **What `/whoami` answers for one pasted credential**.
 *
 * The second creation path hands the provider a string the *person* holds rather than one this
 * issuer minted, so the endpoint below is deliberately outside the `accessTokens` gate: a token this
 * server never issued is exactly the shape being tested. A test registers the answers it wants and
 * the plugin's own classifier turns each status into an outcome.
 */
export interface PastedTokenAnswer {
  readonly scopes?: readonly string[];
  readonly status: number;
  /** `200` only: the provider's identity for the account — a workspace id, in the shape Slack's is. */
  readonly account?: string;
  /** `200` only: the principal *inside* that account, which is what makes the second guard input real. */
  readonly owner?: string | null;
  /** `200` only: the account's readable name, in the shape Slack's workspace name is. */
  readonly name?: string | null;
  /** `403` only: what the install failed to grant, so the refusal's detail can list it. */
  readonly missing?: readonly string[];
}

export interface FakeSourceProviderOptions {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface FakeSourceProvider {
  readonly effects: () => number;
  whoamiBodyNext: string | undefined;
  readonly url: string;
  readonly host: string;
  /** Every form the token endpoint was asked, so a test can assert what the server actually sent. */
  readonly tokenRequests: Record<string, string>[];
  /** What the next `/authorize` grants, when it should differ from what was requested [§8]. */
  grantScopes: readonly string[] | undefined;
  /** Makes the next `/authorize` refuse, as a user clicking *Cancel* does. */
  denyNext: boolean;
  /** The email `/me` answers with. */
  account: string;
  /** Forces the next `/token` to answer `invalid_grant`. */
  invalidGrantNext: boolean;
  /** Forces the next `/token` to answer `503`, which must not break a Connection. */
  unavailableNext: boolean;
  /**
   * Makes the next `/token` grant **without a refresh token**, which is what a real issuer does on a
   * repeat grant that was not asked with `prompt=consent`. An `oauth2-refresh` credential with none
   * dies at its first expiry, so the connect path must refuse it.
   */
  withholdRefreshTokenNext: boolean;
  /**
   * Makes the next code exchange answer **without a `scope` field**. Distinct from `grantScopes = []`, which sends `scope: ""`.
   */
  omitScopeNext: boolean;
  /**
   * **Fields every token response carries beside the standard ones**, until a test sets it back —
   * the shape of Fathom's Doorkeeper, whose token response is the only place it names the caller
   * (`user_id`). `{}` by default, like Google's. Spread *under* the
   * standard fields, so a test cannot replace `access_token` through it by accident.
   */
  tokenResponseFields: Readonly<Record<string, unknown>>;
  /** Makes the next `/children` answer `404` — a selected node that no longer resolves. */
  goneNext: boolean;
  /** Makes the next `/children` never answer at all, which is what a deadline exists for. */
  hangNext: boolean;
  /**
   * The credentials `/whoami` recognises, keyed by the string a person would paste. Unregistered is
   * a `401`, which is the ordinary shape of a mistyped paste.
   */
  readonly pastedTokens: Map<string, PastedTokenAnswer>;
  /** How many refresh-token exchanges the provider has served. */
  readonly refreshCount: () => number;
  close(): Promise<void>;
}

interface PendingAuthorization {
  readonly codeChallenge: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly offline: boolean;
}

export async function startFakeSourceProvider(options: FakeSourceProviderOptions): Promise<FakeSourceProvider> {
  const codes = new Map<string, PendingAuthorization>();
  const pastedTokens = new Map<string, PastedTokenAnswer>();
  const tokenRequests: Record<string, string>[] = [];
  const accessTokens = new Map<string, { readonly scopes: readonly string[] }>();
  const refreshTokenValue = `refresh-${randomBytes(8).toString("hex")}`;
  let refreshCount = 0;
  let effects = 0;

  const state = {
    whoamiBodyNext: undefined as string | undefined,
    grantScopes: undefined as readonly string[] | undefined,
    denyNext: false,
    account: "person@example.test",
    invalidGrantNext: false,
    unavailableNext: false,
    withholdRefreshTokenNext: false,
    omitScopeNext: false,
    tokenResponseFields: {} as Readonly<Record<string, unknown>>,
    goneNext: false,
    hangNext: false,
  };

  const json = (response: ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (request.method === "GET" && url.pathname === "/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const returned = new URL(redirectUri);
      returned.searchParams.set("state", url.searchParams.get("state") ?? "");

      if (state.denyNext) {
        state.denyNext = false;
        // Exactly what Google sends when the person clicks *Cancel*: an `error`, and no code.
        returned.searchParams.set("error", "access_denied");
        response.writeHead(302, { location: returned.toString() }).end();
        return;
      }
      if (url.searchParams.get("code_challenge_method") !== "S256") {
        response.writeHead(400).end("fake-source-provider: a non-S256 challenge");
        return;
      }

      const requested = (url.searchParams.get("scope") ?? "").split(/\s+/).filter((one) => one !== "");
      const code = `code-${randomBytes(12).toString("hex")}`;
      codes.set(code, {
        codeChallenge: url.searchParams.get("code_challenge") ?? "",
        redirectUri,
        // Granular consent: the *grant* is not the request, and this is the knob that says so.
        scopes: state.grantScopes ?? requested,
        offline:
          url.searchParams.get("access_type") === "offline" &&
          // Google's own `prompt` is a space-separated list, and any occurrence of `consent` is what forces the fresh grant — not
          // an exact match on the whole parameter.
          (url.searchParams.get("prompt") ?? "").split(/\s+/).includes("consent"),
      });
      state.grantScopes = undefined;
      returned.searchParams.set("code", code);
      response.writeHead(302, { location: returned.toString() }).end();
      return;
    }

    if (request.method === "POST" && url.pathname === "/token") {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      request.on("end", () => {
        const form = Object.fromEntries(new URLSearchParams(body));
        tokenRequests.push(form);

        if (state.unavailableNext) {
          state.unavailableNext = false;
          json(response, 503, { error: "backend_error" });
          return;
        }
        if (state.invalidGrantNext) {
          state.invalidGrantNext = false;
          json(response, 400, { error: "invalid_grant" });
          return;
        }
        const client = clientFrom(request.headers.authorization, form);
        if (!client || client.clientId !== options.clientId || client.clientSecret !== options.clientSecret) {
          json(response, 401, { error: "invalid_client" });
          return;
        }

        if (form.grant_type === "refresh_token") {
          if (form.refresh_token !== refreshTokenValue) {
            json(response, 400, { error: "invalid_grant" });
            return;
          }
          refreshCount += 1;
          const access = `access-${randomBytes(8).toString("hex")}`;
          accessTokens.set(access, { scopes: [] });
          // Google does not rotate; this issuer does not either, so the renewal's carry-forward of
          // the stored refresh token is what is being exercised rather than its rotation branch.
          json(response, 200, { ...state.tokenResponseFields, access_token: access, token_type: "Bearer", expires_in: 3600 });
          return;
        }

        const authorization = form.code ? codes.get(form.code) : undefined;
        codes.delete(form.code ?? "");
        if (!authorization) {
          json(response, 400, { error: "invalid_grant" });
          return;
        }
        const challenge = createHash("sha256")
          .update(form.code_verifier ?? "")
          .digest("base64url");
        if (challenge !== authorization.codeChallenge) {
          json(response, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          return;
        }
        if (form.redirect_uri !== authorization.redirectUri) {
          json(response, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
          return;
        }

        const access = `access-${randomBytes(8).toString("hex")}`;
        accessTokens.set(access, { scopes: authorization.scopes });
        const withheld = state.withholdRefreshTokenNext;
        state.withholdRefreshTokenNext = false;
        const omitScope = state.omitScopeNext;
        state.omitScopeNext = false;
        json(response, 200, {
          ...state.tokenResponseFields,
          access_token: access,
          token_type: "Bearer",
          expires_in: 3600,
          ...(omitScope ? {} : { scope: authorization.scopes.join(" ") }),
          // ⚠ Withheld without `access_type=offline&prompt=consent` — see the header. `withheld` is
          // the same omission reached deliberately, so a test can prove the refusal rather than the
          // request.
          ...(authorization.offline && !withheld ? { refresh_token: refreshTokenValue } : {}),
        });
      });
      return;
    }

    const presented = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1];

    /**
     * ⚠ **Above the `accessTokens` gate on purpose** — the pasted-token path's whole premise is a
     * credential this issuer never minted. It is the only endpoint here that judges
     * the bearer itself rather than looking it up.
     */
    if (request.method === "GET" && url.pathname === "/whoami") {
      if (state.whoamiBodyNext !== undefined) {
        const body = state.whoamiBodyNext; state.whoamiBodyNext = undefined;
        response.writeHead(200, {"content-type": "application/json"}).end(body);
        return;
      }
      const answer = pastedTokens.get(presented ?? "");
      if (!answer) {
        json(response, 401, { error: "invalid_auth" });
        return;
      }
      if (answer.status !== 200) {
        json(response, answer.status, { error: "refused", missing: answer.missing ?? [] });
        return;
      }
      json(response, 200, { account: answer.account, owner: answer.owner ?? null, name: answer.name ?? null, ...(answer.scopes ? {scopes: answer.scopes} : {}) });
      return;
    }

    const bearer = presented;
    if (!bearer || !accessTokens.has(bearer)) {
      json(response, 401, { error: "unauthorized" });
      return;
    }

    // And the shape Drive's `about.get` has.
    if (request.method === "POST" && url.pathname === "/operation-effect") {
      effects++;
      json(response, 200, {id: `fake-effect-${effects}`});
      return;
    }
    if (request.method === "GET" && url.pathname === "/me") {
      json(response, 200, { user: { emailAddress: state.account } });
      return;
    }

    // Invented stable Salesforce identity, still requiring this provider's current access token.
    if (request.method === "GET" && url.pathname === "/services/oauth2/userinfo") {
      json(response, 200, { organization_id: "00D000000000001", user_id: "005000000000001" });
      return;
    }

    // One node's children per call.
    if (request.method === "GET" && url.pathname === "/children") {
      const node = url.searchParams.get("node");
      if (state.hangNext) {
        state.hangNext = false;
        // Never answers, and never ends the response: the shape of a provider pagination that stops
        // returning. The route's deadline is the only thing that can end this request.
        return;
      }
      if (state.goneNext) {
        state.goneNext = false;
        // Deleted or un-shared — Drive cannot tell the two apart and neither does this.
        json(response, 404, { error: "notFound" });
        return;
      }
      json(response, 200, {
        nodes:
          node === null
            ? [{ id: "root", name: "My Drive", kind: "root", hasChildren: true }]
            : [
                { id: `${node}-work`, name: "Work", kind: "folder", hasChildren: true },
                { id: `${node}-note`, name: "Note", kind: "file", hasChildren: false },
              ],
      });
      return;
    }

    response.writeHead(404).end();
  });

  /**
   * ⚠ Every live socket, so `close()` can end them.
   *
   * `hangNext` deliberately never answers, which is the shape of a provider pagination that stops
   * returning — and an unanswered request holds its socket open, so `server.close()` waits for a
   * client that will never go away. Node's own `closeAllConnections` does the same job; this is
   * spelled out because the *reason* is the knob above rather than tidiness.
   */
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  // Through `listenOnEphemeralPort`, and not `listen(0, "127.0.0.1")` — a loopback-specific bind
  // can be handed a port the api under test already holds in another worker, and this provider
  // would then answer that file's requests with its own 404. Read that file before changing this.
  const listener = await listenOnEphemeralPort(server, "fake-source-provider");
  const host = `127.0.0.1:${listener.port}`;

  return {
    url: listener.url,
    host,
    tokenRequests,
    effects: () => effects,
    get whoamiBodyNext() {return state.whoamiBodyNext;},
    set whoamiBodyNext(value: string | undefined) {state.whoamiBodyNext = value;},
    get grantScopes() {
      return state.grantScopes;
    },
    set grantScopes(value: readonly string[] | undefined) {
      state.grantScopes = value;
    },
    get denyNext() {
      return state.denyNext;
    },
    set denyNext(value: boolean) {
      state.denyNext = value;
    },
    get account() {
      return state.account;
    },
    set account(value: string) {
      state.account = value;
    },
    get invalidGrantNext() {
      return state.invalidGrantNext;
    },
    set invalidGrantNext(value: boolean) {
      state.invalidGrantNext = value;
    },
    get unavailableNext() {
      return state.unavailableNext;
    },
    set unavailableNext(value: boolean) {
      state.unavailableNext = value;
    },
    get withholdRefreshTokenNext() {
      return state.withholdRefreshTokenNext;
    },
    set withholdRefreshTokenNext(value: boolean) {
      state.withholdRefreshTokenNext = value;
    },
    get omitScopeNext() {
      return state.omitScopeNext;
    },
    set omitScopeNext(value: boolean) {
      state.omitScopeNext = value;
    },
    get tokenResponseFields() {
      return state.tokenResponseFields;
    },
    set tokenResponseFields(value: Readonly<Record<string, unknown>>) {
      state.tokenResponseFields = value;
    },
    get goneNext() {
      return state.goneNext;
    },
    set goneNext(value: boolean) {
      state.goneNext = value;
    },
    get hangNext() {
      return state.hangNext;
    },
    set hangNext(value: boolean) {
      state.hangNext = value;
    },
    pastedTokens,
    refreshCount: () => refreshCount,
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
