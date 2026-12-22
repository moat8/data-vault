import { describe, expect, it } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { vaultScopeForTest } from "../src/platform/db/scope/vault-scope.testing.js";
import { CredentialCell } from "../src/modules/ingestion/credential-authorizer.js";
import { SingleFlightCredentialRenewal } from "../src/modules/ingestion/credential-renewal.js";
import { FetchHttpTransport, HttpResponseError, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { CredentialVendoredAuthority } from "../src/modules/ingestion/vendored/vendored-authority.js";
import { beginRead, collectEntities, expectGone } from "./support/vendored-worker.js";
import { airweaveBackendDir, beginForkRead, describeWithFork } from "./support/airweave-fork.js";
import { startFakeProvider } from "./support/fake-vendored-provider.js";

const ACCESS = "actual-access-secret-generation-test";
const REFRESH = "actual-refresh-secret-generation-test";
const CLIENT = "actual-client-secret-generation-test";
const authKind = { kind: "oauth2-refresh", authorizationEndpoint: "https://provider.invalid/authorize",
  tokenEndpoint: "https://provider.invalid/token", scopes: ["read"], apiHosts: ["provider.invalid"],
  oauthClient: { from: "connection" } } as const;
const credential = (accessToken = ACCESS) => sourceCredentialForTest({ kind: "oauth2-refresh", connectionId: "connection-1",
  secret: JSON.stringify({ accessToken, refreshToken: REFRESH, clientSecret: CLIENT }), expiresAt: new Date(Date.now() + 3600000) });

function setup(runtimeSigned = true) {
  const cell = new CredentialCell(authKind, credential());
  let rotations = 0;
  const authority = new CredentialVendoredAuthority({ cell, runtimeSigned, probe: async () => undefined,
    renewal: new SingleFlightCredentialRenewal({ renew: async () => { rotations++; await Promise.resolve(); return { credential: credential() }; } }),
    scope: vaultScopeForTest(), connectionId: "connection-1", episode: null });
  return { cell, authority, rotations: () => rotations };
}

describe("Runtime-signed worker generations", () => {
  it("changes marker for a replaced credential even when the provider reissues the same access value", async () => {
    const { cell, authority } = setup();
    const first = await authority.token();
    expect(first).not.toContain(ACCESS);
    expect(first).toMatch(/^moat8-generation:/);
    expect(await authority.token()).toBe(first);
    cell.replace(credential());
    expect(await authority.token()).not.toBe(first);
  });

  it("signs current markers privately and rejects cached or invented generations", async () => {
    const { cell, authority } = setup();
    const first = await authority.token();
    const request = { method: "GET", url: "https://provider.invalid/metadata", headers: { "x-moat8-worker-authority": first } } as const;
    const signed = authority.authorize(request);
    expect(signed.headers?.authorization).toBe(`Bearer ${ACCESS}`);
    expect(signed.headers).not.toHaveProperty("x-moat8-worker-authority");
    cell.replace(credential());
    expect(() => authority.authorize(request)).toThrow(HttpResponseError);
    expect(() => authority.authorize({ ...request, headers: { "x-moat8-worker-authority": "moat8-generation:invented" } })).toThrow(HttpResponseError);
  });

  it("joins current-marker renewals and answers stale markers without another rotation", async () => {
    const { authority, rotations } = setup();
    const first = await authority.token();
    const [one, two] = await Promise.all([authority.renew(first), authority.renew(first)]);
    expect(one).toBe(two);
    expect(one).not.toBe(first);
    expect(await authority.renew(first)).toBe(one);
    expect(rotations()).toBe(1);
  });

  it("puts markers in a real worker's custody report, with no actual secrets", async () => {
    const { authority } = setup();
    const read = beginRead({ source: "fixture.custody", config: {}, cursor: null }, { authority });
    const entities = await collectEntities(read);
    const report = JSON.stringify(entities);
    expect(report).toContain("moat8-generation:");
    for (const secret of [ACCESS, REFRESH, CLIENT]) expect(report).not.toContain(secret);
  });

  it("retains the legacy token contract", async () => {
    expect(await setup(false).authority.token()).toBe(ACCESS);
  });

  it("redacts escaped JSON echoes while preserving provider int64 literals", async () => {
    const { authority, cell } = setup();
    cell.replace(credential("secret\"quoted"));
    await authority.token();
    const response = authority.sanitizeResponse(toHttpResponse(200, { location: "https://signed.invalid/capability" },
      Buffer.from('{"id":9007199254740993,"echo":"secret\\\"quoted"}')));
    expect(response.text()).toBe('{"id":9007199254740993,"echo":"[credential redacted]"}');
    expect(response.headers).not.toHaveProperty("location");
  });

  it("redacts the encoded Freshdesk key:X credential from provider echoes", async () => {
    const cell = new CredentialCell({ kind: "apiKey", header: "authorization", encoding: { kind: "basic-key", password: "X" }, apiHosts: ["provider.invalid"] },
      sourceCredentialForTest({ kind: "apiKey", connectionId: "connection-1", secret: JSON.stringify({ accessToken: ACCESS }) }));
    const authority = new CredentialVendoredAuthority({ cell, runtimeSigned: true, probe: async () => undefined,
      renewal: { renew: async () => { throw new Error("not renewable"); } }, scope: vaultScopeForTest(), connectionId: "connection-1", episode: null });
    const signed = authority.authorize({ method: "GET", url: "https://provider.invalid/metadata",
      headers: { "x-moat8-worker-authority": await authority.token() } });
    const encoded = Buffer.from(`${ACCESS}:X`).toString("base64");
    const safe = authority.sanitizeResponse(toHttpResponse(200, { "x-echo": encoded },
      Buffer.from(JSON.stringify({ echo: signed.headers?.authorization, encoded }))));
    expect(safe.text()).not.toContain(encoded);
    expect(safe.headers["x-echo"]).not.toContain(encoded);
  });

  it("closes a Runtime-signed worker when its read is cancelled", async () => {
    const controller = new AbortController();
    const read = beginRead({ source: "fixture.entities", config: { entities: [{ n: 1 }], hangAfter: 1 }, cursor: null },
      { authority: setup().authority, signal: controller.signal });
    const { pid } = await read.started();
    const entities = read.entities();
    expect((await entities.next()).value).toEqual({ n: 1 });
    controller.abort(new Error("cancelled generation read"));
    await expect(entities.next()).rejects.toThrow("cancelled generation read");
    await expectGone(pid);
  });
});

describeWithFork("the real worker's cached generation header", () => {
  it("refuses the old header locally, retries with today's marker, and redacts provider echoes", async () => {
    const { authority, rotations } = setup();
    let requests = 0;
    const provider = await startFakeProvider(() => ({ status: ++requests === 1 ? 401 : 200,
      headers: { "content-type": "application/json", location: "https://private-capability.invalid/secret" },
      body: JSON.stringify({ echoed: ACCESS }) }));
    try {
      const http = new FetchHttpTransport({ allowedHosts: [provider.host], authorize: authority.authorize });
      const read = beginForkRead(airweaveBackendDir()!, { source: "vendored.token-probe", cursor: null,
        config: { baseUrl: provider.origin, runtimeSigned: true, cachedHeaderRetry: true } }, { authority, http });
      const [report] = await collectEntities(read) as unknown as [{ firstStatus: number; cachedStatus: number; secondStatus: number }];
      expect(report).toMatchObject({ firstStatus: 401, cachedStatus: 401, secondStatus: 200 });
      expect(rotations()).toBe(1);
      expect(provider.requests).toHaveLength(2);
      for (const request of provider.requests) {
        expect(request.headers.authorization).toBe(`Bearer ${ACCESS}`);
        expect(request.headers).not.toHaveProperty("x-moat8-worker-authority");
      }
      const serialized = JSON.stringify(report);
      expect(serialized).toContain("credential redacted");
      for (const secret of [ACCESS, REFRESH, CLIENT, "private-capability.invalid"]) expect(serialized).not.toContain(secret);
    } finally { await provider.close(); }
  });
});
