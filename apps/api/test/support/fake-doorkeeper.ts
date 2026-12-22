import { createHash, randomBytes } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { Socket } from "node:net";
import { listenOnEphemeralPort } from "./ephemeral-server.js";
import { clientFrom } from "./oauth-client-auth.js";

/**
 * **A token endpoint that behaves like Doorkeeper**, and one API resource behind it.
 *
 * Fathom's OAuth server is Doorkeeper, and three of its habits are what credential renewal has to
 * survive. This fake has all three, because a kinder fake passes a renewal that races:
 *
 * - **the refresh token rotates and is one-time-use** — every refresh answers a new pair;
 * - **the old access token dies at the moment of refresh** — a read still holding it gets a `401`
 *   on a token nobody revoked;
 * - **a replayed refresh token is `400 invalid_grant`**, the same bytes as a revoked grant, and the
 *   replay does not kill the pair that replaced it.
 *
 * Every `200` carries what Fathom's does *(live)*: the standard four, `token_type`, `created_at`, a
 * fresh `token_id`, and the resource owner's `user_id` — on the refresh grant and on the
 * authorization-code grant, whose one-time code is bound to its client, redirect URI and PKCE S256
 * challenge.
 *
 * The token half is {@link createDoorkeeper}, a state machine with no server, so `fake-fathom.ts`
 * mounts the same one on its own `/external/v1/oauth2/token` rather than growing a second copy.
 * {@link startFakeDoorkeeper} serves it at `/token` beside one bearer-checked `/resource`, which
 * answers `401` with an empty `text/html` body for a dead token, as Fathom does, and an `/authorize`
 * that consents at once (`outlook.test.ts` is the identity platform's consent this way).
 *
 * What it cannot prove: Doorkeeper's real timing, its per-app `429` body (the renewal reads a `429`
 * by status alone), and anything about Fathom's API beyond one bearer-checked resource.
 */

/** What the next `/token` answers instead of judging the request. */
export interface TokenAnswer {
  readonly status: number;
  /** The body, verbatim. Omitted: empty. */
  readonly body?: string;
  readonly contentType?: string;
}

export interface FakeDoorkeeperOptions {
  /** Mutable response overrides for malformed-success/rotation custody regressions. */
  readonly tokenResponseFields?: Record<string, unknown>;
  readonly clientId: string;
  readonly clientSecret: string;
  /** The resource owner every token response names. Fathom's is an integer *(live)*. */
  readonly userId?: unknown;
  /** `expires_in` on every `200`. Fathom's is a day; Atlassian's an hour [fake-atlassian.ts]. */
  readonly expiresInSeconds?: number;
  /** `scope` on every `200`. Fathom's is `public_api`. */
  readonly scope?: string;
}

/** The token half: state and one request handler, and no server of its own. */
export interface Doorkeeper {
  /** Mints a live pair, as a completed consent does. */
  grant(): { readonly accessToken: string; readonly refreshToken: string };
  /** Kills an access token, as its expiry does. Its refresh token stays live. */
  expire(accessToken: string): void;
  /** Whether a bearer token would be let in right now. */
  isLive(accessToken: string | undefined): boolean;
  /** Refresh grants answered `200` — the POSTs that rotated a pair. */
  refreshes(): number;
  /** Every token form, answered or not. */
  readonly tokenRequests: Record<string, string>[];
  /** Answers the next token request with `answer`, whatever it asked. */
  answerNextToken(answer: TokenAnswer): void;
  /**
   * Holds every token request from now until `release()`. `arrived` settles when the first one is
   * being held — the moment a renewal is inside its POST, holding its lock.
   */
  holdToken(): { readonly arrived: Promise<void>; release(): void };
  /** The next access token a refresh mints is dead on arrival: a fresh token the provider refuses. */
  refuseNextMinted: boolean;
  /**
   * The `user_id` every `200` names from now on, as given — `undefined` leaves the field out, and
   * `0` or `"3000000"` are sent as they are, so a connect that must fail closed can be driven.
   */
  userId: unknown;
  /**
   * A completed consent: a one-time code for this client, redirect URI and PKCE S256 challenge, as
   * Doorkeeper's authorize page hands back. The code is exchanged at the token endpoint.
   */
  consent(input: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly codeChallengeMethod: string;
  }): string | undefined;
  /** Answers one `POST` to the token endpoint: reads the form, then answers it. */
  answerTokenRequest(request: IncomingMessage, response: ServerResponse): void;
}

export interface FakeDoorkeeper
  extends Omit<Doorkeeper, "isLive" | "answerTokenRequest" | "userId" | "consent"> {
  readonly resourceRequests: readonly string[];
  readonly url: string;
  readonly host: string;
  close(): Promise<void>;
}

interface Pair {
  readonly accessToken: string;
  readonly refreshToken: string;
}

export function createDoorkeeper(options: FakeDoorkeeperOptions): Doorkeeper {
  const liveAccess = new Set<string>();
  /** Live refresh token → the pair it belongs to. A spent one is removed. */
  const liveRefresh = new Map<string, Pair>();
  const tokenRequests: Record<string, string>[] = [];
  const answers: TokenAnswer[] = [];
  let refreshes = 0;
  let tokenIds = 300_000_000;
  let refuseNextMinted = false;
  let userId: unknown = options.userId;
  /** Unspent authorization codes → what the consent that minted each one bound it to. */
  const codes = new Map<string, { readonly clientId: string; readonly redirectUri: string; readonly codeChallenge: string }>();
  let hold: { readonly released: Promise<void>; arrived: (() => void) | undefined } | undefined;

  const mint = (): Pair => {
    const pair = {
      accessToken: `access-${randomBytes(8).toString("hex")}`,
      refreshToken: `refresh-${randomBytes(8).toString("hex")}`,
    };
    liveAccess.add(pair.accessToken);
    liveRefresh.set(pair.refreshToken, pair);
    return pair;
  };

  const json = (response: ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(body));
  };

  const answerToken = (form: Record<string, string>, authorizationHeader: string | undefined, response: ServerResponse): void => {
    const forced = answers.shift();
    if (forced) {
      response.writeHead(forced.status, { "content-type": forced.contentType ?? "text/html" });
      response.end(forced.body ?? "");
      return;
    }
    // The client, from the form (every Source built so far) or an `Authorization: Basic
    // base64(id:secret)` header  — never both, never neither.
    const client = clientFrom(authorizationHeader, form);
    if (!client || client.clientId !== options.clientId || client.clientSecret !== options.clientSecret) {
      json(response, 401, { error: "invalid_client", error_description: "Client authentication failed." });
      return;
    }
    // A replay, a revoked grant, a spent code: Doorkeeper answers all of them with the same bytes.
    const invalidGrant = (): void =>
      json(response, 400, {
        error: "invalid_grant",
        error_description: "The provided authorization grant is invalid, expired, revoked, ...",
      });

    if (form.grant_type === "authorization_code") {
      const bound = codes.get(form.code ?? "");
      codes.delete(form.code ?? "");
      const verifier = form.code_verifier ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (!bound || bound.clientId !== client.clientId || bound.redirectUri !== form.redirect_uri || bound.codeChallenge !== challenge) {
        invalidGrant();
        return;
      }
      granted(response, mint());
      return;
    }

    if (form.grant_type !== "refresh_token") {
      json(response, 400, { error: "unsupported_grant_type" });
      return;
    }
    const spent = liveRefresh.get(form.refresh_token ?? "");
    if (!spent) {
      invalidGrant();
      return;
    }
    // Rotation, and the old access token dies now — not at its expiry.
    liveRefresh.delete(spent.refreshToken);
    liveAccess.delete(spent.accessToken);
    const next = mint();
    if (refuseNextMinted) {
      refuseNextMinted = false;
      liveAccess.delete(next.accessToken);
    }
    refreshes += 1;
    granted(response, next);
  };

  /** Fathom's `200`, both grant types *(live)*: the standard four, and `user_id` beside them. */
  const granted = (response: ServerResponse, pair: Pair): void => {
    tokenIds += 1;
    json(response, 200, {
      access_token: pair.accessToken,
      token_type: "Bearer",
      expires_in: options.expiresInSeconds ?? 86_400,
      refresh_token: pair.refreshToken,
      scope: options.scope ?? "public_api",
      created_at: Math.floor(Date.now() / 1000),
      token_id: tokenIds,
      ...(userId === undefined ? {} : { user_id: userId }),
      ...options.tokenResponseFields,
    });
  };

  return {
    grant: () => mint(),
    expire: (accessToken) => {
      liveAccess.delete(accessToken);
    },
    isLive: (accessToken) => accessToken !== undefined && liveAccess.has(accessToken),
    refreshes: () => refreshes,
    tokenRequests,
    answerNextToken: (answer) => {
      answers.push(answer);
    },
    holdToken: () => {
      let arrived = (): void => {};
      const arrival = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      let release = (): void => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      hold = { released, arrived };
      return {
        arrived: arrival,
        release: () => {
          hold = undefined;
          release();
        },
      };
    },
    get refuseNextMinted() {
      return refuseNextMinted;
    },
    set refuseNextMinted(value: boolean) {
      refuseNextMinted = value;
    },
    get userId() {
      return userId;
    },
    set userId(value: unknown) {
      userId = value;
    },
    consent: ({ clientId, redirectUri, codeChallenge, codeChallengeMethod }) => {
      // Doorkeeper's app refuses a client it does not know, and PKCE other than S256 is not offered.
      if (clientId !== options.clientId || codeChallengeMethod !== "S256" || codeChallenge === "") return undefined;
      const code = `code-${randomBytes(8).toString("hex")}`;
      codes.set(code, { clientId, redirectUri, codeChallenge });
      return code;
    },
    answerTokenRequest: (request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      request.on("end", () => {
        const form = Object.fromEntries(new URLSearchParams(body));
        tokenRequests.push(form);
        const authorizationHeader = request.headers.authorization;
        const held = hold;
        if (!held) {
          answerToken(form, authorizationHeader, response);
          return;
        }
        held.arrived?.();
        held.arrived = undefined;
        void held.released.then(() => answerToken(form, authorizationHeader, response));
      });
    },
  };
}

export async function startFakeDoorkeeper(options: FakeDoorkeeperOptions): Promise<FakeDoorkeeper> {
  const doorkeeper = createDoorkeeper(options);
  const resourceRequests: string[] = [];

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/resource") resourceRequests.push(request.method ?? "");

    if (request.method === "POST" && url.pathname === "/token") {
      doorkeeper.answerTokenRequest(request, response);
      return;
    }

    // A consent clicked through at once, as `fake-atlassian.ts`'s: a code bound to the client, the redirect URI
    // and the PKCE challenge, sent back to the redirect URI with `state`.
    if (request.method === "GET" && url.pathname === "/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const code =
        url.searchParams.get("response_type") === "code" && redirectUri !== ""
          ? doorkeeper.consent({
              clientId: url.searchParams.get("client_id") ?? "",
              redirectUri,
              codeChallenge: url.searchParams.get("code_challenge") ?? "",
              codeChallengeMethod: url.searchParams.get("code_challenge_method") ?? "",
            })
          : undefined;
      if (code === undefined) {
        response.writeHead(400).end();
        return;
      }
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      const state = url.searchParams.get("state");
      if (state !== null) back.searchParams.set("state", state);
      response.writeHead(302, { location: back.toString() }).end();
      return;
    }

    if (request.method === "GET" && url.pathname === "/resource") {
      const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1];
      if (!doorkeeper.isLive(bearer)) {
        // Fathom's shape: `401`, `text/html`, nothing in it.
        response.writeHead(401, { "content-type": "text/html" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }

    response.writeHead(404).end();
  });

  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  // Through `listenOnEphemeralPort` for the reason `fake-source-provider.ts` gives.
  const listener = await listenOnEphemeralPort(server, "fake-doorkeeper");

  return {
    url: listener.url,
    host: `127.0.0.1:${listener.port}`,
    grant: () => doorkeeper.grant(),
    expire: (accessToken) => doorkeeper.expire(accessToken),
    refreshes: () => doorkeeper.refreshes(),
    tokenRequests: doorkeeper.tokenRequests,
    resourceRequests,
    answerNextToken: (answer) => doorkeeper.answerNextToken(answer),
    holdToken: () => doorkeeper.holdToken(),
    get refuseNextMinted() {
      return doorkeeper.refuseNextMinted;
    },
    set refuseNextMinted(value: boolean) {
      doorkeeper.refuseNextMinted = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
