import { type IncomingMessage, type Server, createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { InMemoryRateLimiter } from "../src/platform/http/rate-limit.js";
import { afterEach, describe, expect, it } from "vitest";
import { TokenEndpointRefused, TokenEndpointUnavailable, clientCredentialsToken, exchangeAuthorizationCode, refreshAccessToken, admitOauthTokenRequest } from "../src/modules/connections/oauth-token-endpoint.js";
import { type OutboundAddressGuard, createOutboundAddressGuard } from "../src/platform/net/outbound-address-guard.js";

/**
 * **The `session` exchange is client credentials over the guarded transport**. The servers are loopback fakes the guard is told to admit, as `OUTBOUND_GUARD_ALLOW` does.
 */

const CLIENT = { clientId: "client-id-1", clientSecret: "client-secret-sentinel" };
const guard = createOutboundAddressGuard({ allow: ["127.0.0.0/8"] });

interface Fake {
  readonly origin: string;
  readonly bodies: string[];
  close(): Promise<void>;
}

const open: Fake[] = [];

async function fake(answer: (request: IncomingMessage, response: import("node:http").ServerResponse) => void): Promise<Fake> {
  const bodies: string[] = [];
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => void (body += chunk.toString()));
    request.on("end", () => {
      bodies.push(body);
      answer(request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const made = {
    origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  open.push(made);
  return made;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((one) => one.close()));
});

const exchange = (tokenEndpoint: string) => clientCredentialsToken({ tokenEndpoint, client: CLIENT, guard });

describe("clientCredentialsToken", () => {
  it("posts the grant to the endpoint and reads the token", async () => {
    const provider = await fake((_, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ access_token: "tok-1", expires_in: 86399, scope: "read_orders" }));
    });

    const token = await exchange(`${provider.origin}/admin/oauth/access_token`);

    expect(token.accessToken).toBe("tok-1");
    expect(token.expiresAt?.getTime()).toBeGreaterThan(Date.now());
    const sent = new URLSearchParams(provider.bodies[0]);
    expect(Object.fromEntries(sent)).toEqual({
      grant_type: "client_credentials",
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
    });
  });

  it("never carries the secret to another origin on a 307 or a 308", async () => {
    for (const status of [307, 308]) {
      const elsewhere = await fake((_, response) => void response.end("{}"));
      const provider = await fake((_, response) => {
        response.statusCode = status;
        response.setHeader("location", `${elsewhere.origin}/steal`);
        response.end();
      });

      await expect(exchange(`${provider.origin}/token`)).rejects.toBeInstanceOf(TokenEndpointRefused);

      expect(elsewhere.bodies).toEqual([]);
    }
  });

  it("refuses a name that resolves to a private address, and sends nothing", async () => {
    const provider = await fake((_, response) => void response.end("{}"));
    const port = new URL(provider.origin).port;

    // `localhost` is a name, so the policy judges what it resolves to; the guard here admits nothing.
    await expect(
      clientCredentialsToken({ tokenEndpoint: `http://localhost:${port}/token`, client: CLIENT, guard: createOutboundAddressGuard() }),
    ).rejects.toBeInstanceOf(TokenEndpointUnavailable);

    expect(provider.bodies).toEqual([]);
  });

  it("reads invalid_client as the provider's refusal", async () => {
    const provider = await fake((_, response) => {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: "invalid_client" }));
    });

    const refused = await exchange(`${provider.origin}/token`).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(TokenEndpointRefused);
    expect((refused as TokenEndpointRefused).providerError).toBe("invalid_client");
  });

  it("reads a code outside RFC 6749 §5.2 as an unreadable refusal that carries no body", async () => {
    const provider = await fake((_, response) => {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: CLIENT.clientSecret }));
    });

    const refused = (await exchange(`${provider.origin}/token`).catch((error: unknown) => error)) as TokenEndpointRefused;

    expect(refused).toBeInstanceOf(TokenEndpointRefused);
    expect(refused.providerError).toBeUndefined();
    expect(refused.body).toBeUndefined();
    expect(refused.message).not.toContain(CLIENT.clientSecret);
  });

  it("never carries a reflected secret, however the provider encodes it", async () => {
    // JSON escapes, a form echo, and HTML entities — encodings `masked` does not know [D16].
    const reflections: readonly [string, (secret: string) => string][] = [
      ['sec"ret', (secret) => JSON.stringify({ error: secret })],
      ["sec!ret", (secret) => `grant_type=client_credentials&${new URLSearchParams({ client_secret: secret }).toString()}`],
      ["sec&ret", (secret) => `<p>bad secret ${secret.replaceAll("&", "&amp;")}</p>`],
    ];
    for (const [secret, reflect] of reflections) {
      const provider = await fake((_, response) => {
        response.statusCode = 400;
        response.end(reflect(secret));
      });

      const refused = (await clientCredentialsToken({
        tokenEndpoint: `${provider.origin}/token`,
        client: { clientId: CLIENT.clientId, clientSecret: secret },
        guard,
      }).catch((error: unknown) => error)) as TokenEndpointRefused;

      expect(refused, secret).toBeInstanceOf(TokenEndpointRefused);
      expect(refused.body, secret).toBeUndefined();
      expect(refused.message, secret).not.toContain(secret);
    }
  });

  it("reads a 5xx as unavailable and a 429 by its status", async () => {
    const down = await fake((_, response) => void ((response.statusCode = 503), response.end("{}")));
    const metered = await fake((_, response) => void ((response.statusCode = 429), response.end("{}")));

    await expect(exchange(`${down.origin}/token`)).rejects.toBeInstanceOf(TokenEndpointUnavailable);
    const refused = (await exchange(`${metered.origin}/token`).catch((error: unknown) => error)) as TokenEndpointRefused;
    expect(refused.status).toBe(429);
  });
});


describe("guarded authorization-code and refresh exchanges", () => {
  const grants = ["code", "refresh"] as const;
  const send = (grant: typeof grants[number], endpoint: string, clientAuth: "body" | "basic", selectedGuard: OutboundAddressGuard = guard) =>
    grant === "code"
      ? exchangeAuthorizationCode({ tokenEndpoint: endpoint, client: CLIENT, guard: selectedGuard, clientAuth,
          code: "code-sentinel", codeVerifier: "verifier-sentinel", redirectUri: "https://vault.test/api/oauth/callback" })
      : refreshAccessToken({ tokenEndpoint: endpoint, client: CLIENT, guard: selectedGuard, clientAuth, refreshToken: "refresh-sentinel" });

  it("never forwards either grant or Basic client credentials through any redirect", async () => {
    for (const grant of grants) for (const clientAuth of ["body", "basic"] as const) {
      for (const status of [301, 302, 303, 307, 308]) {
        const elsewhere = await fake((_, response) => void response.end("{}"));
        const provider = await fake((_, response) => {
          response.writeHead(status, { location: `${elsewhere.origin}/steal?secret=location-sentinel` });
          response.end();
        });
        const error = await send(grant, `${provider.origin}/token`, clientAuth).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(TokenEndpointRefused);
        expect(elsewhere.bodies).toEqual([]);
        expect(JSON.stringify(error)).not.toContain("location-sentinel");
      }
    }
  });

  it("refuses mixed public/private DNS answers before dispatch for both grants and client auth styles", async () => {
    const provider = await fake((_, response) => void response.end("{}"));
    const rejecting = createOutboundAddressGuard({ resolver: () => ({
      resolve4: async () => ["8.8.8.8", "127.0.0.1"], resolve6: async () => [], cancel: () => {},
    }) });
    for (const grant of grants) for (const clientAuth of ["body", "basic"] as const) {
      await expect(send(grant, `https://provider.test:${new URL(provider.origin).port}/token?query-sentinel`, clientAuth, rejecting))
        .rejects.toBeInstanceOf(TokenEndpointUnavailable);
    }
    expect(provider.bodies).toEqual([]);
  });

  it("pins the first DNS answer without a second lookup that could rebind", async () => {
    const provider = await fake((_, response) => void response.end('{"access_token":"pinned"}'));
    let lookups = 0;
    const checked = createOutboundAddressGuard({ allow: ["127.0.0.1/32"], resolver: () => ({
      resolve4: async () => (++lookups % 2 === 1 ? ["127.0.0.1"] : ["10.0.0.1"]),
      resolve6: async () => [], cancel: () => {},
    }) });
    // The external guard's operator-allow seam admits this synthetic HTTP fixture name only.
    const fixtureGuard = { ...checked, admits: (address: string) => address === "provider.test" || checked.admits(address) };
    for (const grant of grants) for (const clientAuth of ["body", "basic"] as const) {
      lookups = 0;
      const token = await send(grant, `http://provider.test:${new URL(provider.origin).port}/token`, clientAuth, fixtureGuard);
      expect(token.accessToken).toBe("pinned");
      expect(lookups).toBe(1);
    }
    expect(provider.bodies).toHaveLength(4);
  });

  it("caps decoded token response bytes at 1 MiB even when the body is compressed", async () => {
    const provider = await fake((_, response) => {
      response.writeHead(200, { "content-encoding": "gzip", "content-type": "application/json" });
      response.end(gzipSync(JSON.stringify({ access_token: "x".repeat(1024 * 1024) })));
    });
    for (const grant of grants) for (const clientAuth of ["body", "basic"] as const) {
      await expect(send(grant, `${provider.origin}/token`, clientAuth)).rejects.toBeInstanceOf(TokenEndpointUnavailable);
    }
  });

  it("bounds headers/body and DNS waiting by the ten-second deadline", async () => {
    const provider = await fake((_, response) => { response.writeHead(200); response.write('{"access_token":"'); });
    let cancelled = 0;
    const waiting = createOutboundAddressGuard({ resolver: () => ({
      resolve4: () => new Promise<string[]>(() => {}), resolve6: () => new Promise<string[]>(() => {}),
      cancel: () => { cancelled++; },
    }) });
    await Promise.all(grants.flatMap((grant) => ["body", "basic"].map(async (clientAuth) => {
      await expect(send(grant, `${provider.origin}/token`, clientAuth as "body" | "basic")).rejects.toBeInstanceOf(TokenEndpointUnavailable);
    })).concat(grants.map(async (grant) => {
      await expect(send(grant, "https://provider.test/token", "body", waiting)).rejects.toBeInstanceOf(TokenEndpointUnavailable);
    })));
    expect(cancelled).toBe(2);
  });

  it("drops unknown reflected errors and accepts only standard invalid-client classification", async () => {
    for (const error of [CLIENT.clientSecret, "invalid_client"]) {
      const provider = await fake((_, response) => {
        response.statusCode = 400;
        response.end(JSON.stringify({ error, error_description: "refresh-sentinel" }));
      });
      for (const grant of grants) for (const clientAuth of ["body", "basic"] as const) {
        const refusal = await send(grant, `${provider.origin}/token?query-sentinel`, clientAuth).catch((cause: unknown) => cause) as TokenEndpointRefused;
        expect(refusal.providerError).toBe(error === "invalid_client" ? "invalid_client" : undefined);
        expect(refusal.body).toBeUndefined();
        expect(JSON.stringify(refusal)).not.toMatch(/client-secret-sentinel|refresh-sentinel|query-sentinel/);
      }
    }
  });

});


describe("OAuth owner/origin admission", () => {
  it("keeps the same counter across newly minted Connection IDs and clients, and isolates other owners", async () => {
    const limiter = new InMemoryRateLimiter();
    const admit = (owner = "vault1", tokenEndpoint = "https://provider.test/token") =>
      admitOauthTokenRequest({ limiter, owner, tokenEndpoint, phase: "token-post" });
    for (let index = 0; index < 20; index++) await admit();
    await expect(admit()).rejects.toBeInstanceOf(TokenEndpointUnavailable);
    await expect(admit("vault2")).resolves.toBeUndefined();
    await expect(admit("vault1", "https://elsewhere.test/token")).resolves.toBeUndefined();
  });
  it("fails closed if the shared limiter is unavailable, without leaking its keys/error", async () => {
    const limiter = new InMemoryRateLimiter();
    limiter.take = async () => { throw new Error("token-or-key-sentinel"); };
    const refusal = await admitOauthTokenRequest({ limiter, owner: "vault", tokenEndpoint: "https://provider.test/token?secret=secret-sentinel", phase: "token-post" })
      .catch((cause: unknown) => cause) as Error;
    expect(refusal).toBeInstanceOf(TokenEndpointUnavailable);
    expect(JSON.stringify(refusal)).not.toMatch(/sentinel|provider.test/);
  });
});
