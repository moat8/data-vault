import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { type JWK, SignJWT, exportJWK, generateKeyPair } from "jose";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * A local OIDC issuer, with a locally generated key pair.
 *
 * ⚠ **Read this before trusting a green run.** A real Google sign-in cannot be performed offline,
 * and nothing here proves that `accounts.google.com` behaves the way this file does. What it *is*
 * proof of, because the server under test does the real work against it:
 *
 * - the `id_token` signature is genuinely verified — `jose` fetches this server's JWKS over HTTP,
 *   selects a key by `kid` and checks an RS256 signature. `signWithRogueKey` below publishes one
 *   key and signs with another **under the same `kid`**, so the rejection is a signature failure
 *   and not a "no applicable key" lookup miss;
 * - PKCE S256 is genuinely enforced: `/token` recomputes the challenge from the presented
 *   `code_verifier` and refuses a mismatch, exactly as Google does;
 * - the sign-in OAuth client is authenticated at `/token` (id and secret both checked).
 *
 * What remains unproven: Google's real claim set and its edge cases, its error responses, its key
 * rotation cadence, and the browser's own handling of the redirect chain and cookie attributes
 * (`__Host-` and `Secure` cannot be exercised over plain HTTP on 127.0.0.1).
 *
 * The server under test reaches this issuer only because `GOOGLE_OIDC_ISSUER_URL` is set and
 * `NODE_ENV=development`; `parseConfig` refuses that variable anywhere else.
 */

export interface FakeGoogleIdentity {
  readonly sub: string;
  readonly email: string;
  readonly emailVerified?: boolean;
  /** Signs with a key that is *not* in the published JWKS, under the published `kid`. */
  readonly signWithRogueKey?: boolean;
  /** Defaults to now. */
  readonly authTimeSeconds?: number;
}

interface PendingAuthorization {
  readonly identity: FakeGoogleIdentity;
  readonly codeChallenge: string;
  readonly redirectUri: string;
}

export interface FakeGoogle {
  readonly url: string;
  /**
   * Queues the identity the next `/authorize` will hand back. One at a time, because a sign-in is
   * one person: the test drives start → authorize → callback in order.
   */
  next(identity: FakeGoogleIdentity): void;
  /** Everything the token endpoint was asked, so a test can assert on what the server sent. */
  readonly tokenRequests: Record<string, string>[];
  close(): Promise<void>;
}

const KID = "fake-google-key-1";

export async function startFakeGoogle(clientId: string, clientSecret: string): Promise<FakeGoogle> {
  const signing = await generateKeyPair("RS256", { extractable: true });
  const rogue = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = (await exportJWK(signing.publicKey)) as JWK;
  const jwks = { keys: [{ ...publicJwk, kid: KID, alg: "RS256", use: "sig" }] };

  const pending: FakeGoogleIdentity[] = [];
  const codes = new Map<string, PendingAuthorization>();
  const tokenRequests: Record<string, string>[] = [];

  let issuer = "";

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", issuer);

    if (request.method === "GET" && url.pathname === "/jwks") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(jwks));
      return;
    }

    if (request.method === "GET" && url.pathname === "/authorize") {
      const identity = pending.shift();
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      if (!identity || url.searchParams.get("code_challenge_method") !== "S256") {
        response.writeHead(400).end("fake-google: no queued identity, or a non-S256 challenge");
        return;
      }
      const code = `fake-code-${randomBytes(12).toString("hex")}`;
      codes.set(code, { identity, codeChallenge, redirectUri });
      const location = new URL(redirectUri);
      location.searchParams.set("code", code);
      location.searchParams.set("state", state);
      response.writeHead(302, { location: location.toString() }).end();
      return;
    }

    if (request.method === "POST" && url.pathname === "/token") {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      request.on("end", () => {
        void (async () => {
          const form = Object.fromEntries(new URLSearchParams(body));
          tokenRequests.push(form);

          const authorization = form.code ? codes.get(form.code) : undefined;
          codes.delete(form.code ?? "");
          if (!authorization) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          if (form.client_id !== clientId || form.client_secret !== clientSecret) {
            response.writeHead(401, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "invalid_client" }));
            return;
          }
          const challenge = createHash("sha256")
            .update(form.code_verifier ?? "")
            .digest("base64url");
          if (challenge !== authorization.codeChallenge) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "invalid_grant", error_description: "PKCE verification failed" }));
            return;
          }

          const { identity } = authorization;
          const key = identity.signWithRogueKey === true ? rogue.privateKey : signing.privateKey;
          const idToken = await new SignJWT({
            email: identity.email,
            email_verified: identity.emailVerified ?? true,
            auth_time: identity.authTimeSeconds ?? Math.floor(Date.now() / 1000),
          })
            .setProtectedHeader({ alg: "RS256", kid: KID })
            .setIssuer(issuer)
            .setSubject(identity.sub)
            .setAudience(clientId)
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(key);

          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ access_token: "fake-access-token", token_type: "Bearer", id_token: idToken }));
        })();
      });
      return;
    }

    response.writeHead(404).end();
  });

  // Through `listenOnEphemeralPort`, and not `listen(0, "127.0.0.1")` — a loopback-specific bind
  // can be handed a port the api under test already holds in another worker, and this issuer would
  // then answer that file's requests with its own 404. Read that file before changing this line.
  issuer = (await listenOnEphemeralPort(server, "fake-google")).url;

  return {
    url: issuer,
    next: (identity) => pending.push(identity),
    tokenRequests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
