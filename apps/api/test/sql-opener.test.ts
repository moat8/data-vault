import { afterEach, describe, expect, it, vi } from "vitest";
import { type OutboundAddressGuard, createOutboundAddressGuard } from "../src/platform/net/outbound-address-guard.js";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { type DirectConnDocument, pastedAccess } from "../src/modules/ingestion/credential-authorizer.js";
import { type SqlLimits, SessionSqlTransport } from "../src/modules/ingestion/sql-adapter.js";
import { SqlFailure } from "../src/modules/ingestion/sql-failure.js";
import { sql } from "../src/modules/ingestion/sql-text.js";
import { SshTunnelOpeners } from "../src/modules/ingestion/ssh-tunnel.js";
import { type TunnelOpener, refusingTunnelOpeners } from "../src/modules/ingestion/tunnel-opener.js";
import { vaultScopeForTest } from "../src/platform/db/scope/vault-scope.testing.js";
import { customerResolver } from "./support/customer-database.js";
import { type FakeBastion, keyFacts, startFakeBastion, testKeyPair } from "./support/fake-bastion.js";
import { mintCertificateAuthority } from "./support/mint-certificate.js";
import {
  type Stub,
  hangingUpServer,
  silentServer,
  sslRefusingServer,
  startupCapturingServer,
  unansweredEndpoint,
} from "./support/postgres-stubs.js";

/**
 * **The opener's moments that no real server produces on demand**: no SYN answered, a socket up and silent, `N` to SSLRequest, the startup packet itself, and TLS
 * against certificates no one real server presents together — an IP SAN and a trusted `localhost` one,
 * SNI read on the server's side of the handshake.
 * Loopback stubs (`support/postgres-stubs.ts`) stand in for the server, so these run without the
 * customer PostgreSQL; everything against a real one is `test/integration/sql-adapter.test.ts`.
 */

const DIRECT_CONN: AuthKind = { kind: "directConn", driver: "postgres" };
/** A synthetic name the test resolver answers with loopback — the guard's one test seam. */
const STUB_NAME = "db.stub.test";
// Synthetic. The route is loopback, admitted by the allowlist only.
const DOCUMENT: DirectConnDocument = {
  host: "127.0.0.1",
  port: 1,
  database: "stub_warehouse",
  user: "stub_reader",
  password: "stub password",
  tls: { mode: "verify-full" },
};

describe("the SQL opener, against loopback stubs", () => {
  const sessions: AbortController[] = [];
  const stubs: Stub[] = [];
  const guard = createOutboundAddressGuard({ allow: ["127.0.0.0/8"] });

  afterEach(async () => {
    for (const session of sessions.splice(0)) session.abort();
    for (const stub of stubs.splice(0)) await stub.close();
  });

  function transport(
    overrides: Partial<DirectConnDocument>,
    limits: Partial<SqlLimits> = {},
    withGuard = guard,
    tunnel: TunnelOpener = refusingTunnelOpeners.forSession(vaultScopeForTest()),
  ): SessionSqlTransport {
    const session = new AbortController();
    sessions.push(session);
    const access = pastedAccess(DIRECT_CONN, { ...DOCUMENT, ...overrides });
    if (access.kind !== "sql") throw new Error("directConn answered an HTTP access");
    return new SessionSqlTransport({ access, guard: withGuard, tunnel, signal: session.signal, limits });
  }

  async function failureOf(work: Promise<unknown>): Promise<SqlFailure> {
    const thrown = await work.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(SqlFailure);
    return thrown as SqlFailure;
  }

  it("sends user, database, application_name and client_encoding in the startup packet, and nothing else", async () => {
    // A TLS-terminating stub reads the packet; the environment tries to add to it, and must not.
    const authority = mintCertificateAuthority("Stub Test CA");
    const stub = await startupCapturingServer(authority.issue({ commonName: "stub", subjectAltNames: ["IP:127.0.0.1"] }));
    stubs.push(stub);
    const saved = { PGOPTIONS: process.env.PGOPTIONS, PGREPLICATION: process.env.PGREPLICATION, PGAPPNAME: process.env.PGAPPNAME };
    Object.assign(process.env, { PGOPTIONS: "-c statement_timeout=1", PGREPLICATION: "database", PGAPPNAME: "not-us" });
    try {
      const reader = transport({ port: stub.port, tls: { mode: "verify-full", ca: authority.certificate } });
      const attempt = reader.query(sql`SELECT 1`).catch(() => undefined);
      const startup = await stub.startup;
      await attempt;
      expect(Object.keys(startup)).toEqual(["user", "database", "application_name", "client_encoding"]);
      expect(startup).toEqual({
        user: "stub_reader",
        database: "stub_warehouse",
        application_name: "moat8-data-vault",
        client_encoding: "UTF8",
      });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("fails at connect/connect_timeout when no SYN is answered", async () => {
    const endpoint = await unansweredEndpoint();
    stubs.push(endpoint);
    const failure = await failureOf(transport({ port: endpoint.port }, { connectDeadlineMs: 500 }).query(sql`SELECT 1`));
    expect(failure).toMatchObject({ stage: "connect", code: "connect_timeout", connectionLost: true });
  });

  it("fails at auth/connect_timeout when the socket is up and nothing answers", async () => {
    const stub = await silentServer();
    stubs.push(stub);
    const failure = await failureOf(transport({ port: stub.port }, { connectDeadlineMs: 500 }).query(sql`SELECT 1`));
    expect(failure).toMatchObject({ stage: "auth", code: "connect_timeout", connectionLost: true });
  });

  it("fails at tls/tls_unavailable when the server answers N to SSLRequest — pg's own message, turned into the code", async () => {
    const stub = await sslRefusingServer();
    stubs.push(stub);
    const failure = await failureOf(transport({ port: stub.port }).query(sql`SELECT 1`));
    expect(failure).toMatchObject({ stage: "tls", code: "tls_unavailable" });
  });

  it("fails at auth/connection_lost when the server hangs up during startup, known from the adapter's state", async () => {
    // pg says only "Connection terminated unexpectedly"; the code comes from the connection's `'end'`.
    const stub = await hangingUpServer();
    stubs.push(stub);
    const failure = await failureOf(transport({ port: stub.port }).query(sql`SELECT 1`));
    expect(failure).toMatchObject({ stage: "auth", code: "connection_lost", connectionLost: true });
  });

  it("fails at guard, before any socket, for a name or an address the rule refuses", async () => {
    expect(await failureOf(transport({ host: "localhost" }).query(sql`SELECT 1`))).toMatchObject({ stage: "guard", code: "refused" });
    expect(await failureOf(transport({ host: "10.1.2.3" }).query(sql`SELECT 1`))).toMatchObject({ stage: "guard", code: "refused" });
  });

  describe("TLS against real certificates, from a stub that completes the handshake [§5.1]", () => {
    const authority = mintCertificateAuthority("Stub Test CA");
    const ipCertificate = authority.issue({ commonName: "127.0.0.1", subjectAltNames: ["IP:127.0.0.1"] });
    // The certificate a real server cannot present beside its own: trusted, and issued for `localhost`.
    const localhostCertificate = authority.issue({ commonName: "localhost", subjectAltNames: ["DNS:localhost"] });
    const namedCertificate = authority.issue({ commonName: STUB_NAME, subjectAltNames: [`DNS:${STUB_NAME}`] });
    const byName = createOutboundAddressGuard({ allow: ["127.0.0.0/8"], resolver: customerResolver({ [STUB_NAME]: ["127.0.0.1"] }) });

    /** One startup against a stub presenting `certificate`: accepted when the stub read our startup packet. */
    async function handshake(
      certificate: { certificate: string; privateKey: string },
      overrides: Partial<DirectConnDocument>,
      options: { guard?: OutboundAddressGuard } = {},
    ): Promise<{ accepted: boolean; failure: SqlFailure; servername: Promise<string | false> }> {
      const stub = await startupCapturingServer(certificate);
      stubs.push(stub);
      const failure = await failureOf(transport({ port: stub.port, ...overrides }, {}, options.guard).query(sql`SELECT 1`));
      return { accepted: stub.accepted(), failure, servername: stub.servername };
    }

    it("a typed IP on verify-full: the certificate with that IP SAN is accepted, the trusted localhost certificate refused", async () => {
      const tls = { mode: "verify-full", ca: authority.certificate } as const;
      expect((await handshake(ipCertificate, { host: "127.0.0.1", tls })).accepted).toBe(true);

      const localhost = await handshake(localhostCertificate, { host: "127.0.0.1", tls });
      expect(localhost.accepted).toBe(false);
      expect(localhost.failure).toMatchObject({ stage: "tls", code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    });

    it("a typed IP on verify-ca checks the chain and not the name, as its label says — both certificates pass", async () => {
      const tls = { mode: "verify-ca", ca: authority.certificate } as const;
      expect((await handshake(ipCertificate, { host: "127.0.0.1", tls })).accepted).toBe(true);
      expect((await handshake(localhostCertificate, { host: "127.0.0.1", tls })).accepted).toBe(true);

      const stranger = mintCertificateAuthority("Stranger Test CA").issue({ commonName: "127.0.0.1", subjectAltNames: ["IP:127.0.0.1"] });
      expect((await handshake(stranger, { host: "127.0.0.1", tls })).failure).toMatchObject({
        stage: "tls",
        code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      });
    });

    it("sends the typed name as SNI on verify-full, verify-ca and encrypt, and none for a typed IP", async () => {
      for (const tls of [
        { mode: "verify-full", ca: authority.certificate },
        { mode: "verify-ca", ca: authority.certificate },
        { mode: "encrypt" },
      ] as const) {
        const named = await handshake(namedCertificate, { host: STUB_NAME, tls }, { guard: byName });
        expect(named.accepted, tls.mode).toBe(true);
        expect(await named.servername, tls.mode).toBe(STUB_NAME);
      }
      expect(await (await handshake(ipCertificate, { host: "127.0.0.1", tls: { mode: "encrypt" } })).servername).toBe(false);
    });

    it("a name the certificate does not carry is refused on verify-full, and passes verify-ca", async () => {
      const elsewhere = createOutboundAddressGuard({ allow: ["127.0.0.0/8"], resolver: customerResolver({ "elsewhere.stub.test": ["127.0.0.1"] }) });
      const refused = await handshake(namedCertificate, { host: "elsewhere.stub.test", tls: { mode: "verify-full", ca: authority.certificate } }, { guard: elsewhere });
      expect(refused.failure).toMatchObject({ stage: "tls", code: "ERR_TLS_CERT_ALTNAME_INVALID" });
      const passed = await handshake(namedCertificate, { host: "elsewhere.stub.test", tls: { mode: "verify-ca", ca: authority.certificate } }, { guard: elsewhere });
      expect(passed.accepted).toBe(true);
    });

    it("NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment weakens no verifying mode", async () => {
      vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
      try {
        // No CA pasted: Node's store, which never signed the stub's CA.
        const untrusted = await handshake(ipCertificate, { host: "127.0.0.1", tls: { mode: "verify-full" } });
        expect(untrusted.accepted).toBe(false);
        expect(untrusted.failure).toMatchObject({ stage: "tls", code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });

        const localhost = await handshake(localhostCertificate, { host: "127.0.0.1", tls: { mode: "verify-full", ca: authority.certificate } });
        expect(localhost.failure).toMatchObject({ stage: "tls", code: "ERR_TLS_CERT_ALTNAME_INVALID" });

        const stranger = mintCertificateAuthority("Stranger Test CA").issue({ commonName: "127.0.0.1", subjectAltNames: ["IP:127.0.0.1"] });
        expect((await handshake(stranger, { host: "127.0.0.1", tls: { mode: "verify-ca", ca: authority.certificate } })).accepted).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe("through an SSH tunnel [§6.6, §4]", () => {
    const hostKey = testKeyPair();
    const ours = testKeyPair();
    /** A name nobody resolves: through a tunnel `pg` carries it for TLS and never dials it. */
    const BEHIND = "db.behind-bastion.test";
    const authority = mintCertificateAuthority("Tunnel Test CA");
    const behindCertificate = authority.issue({ commonName: BEHIND, subjectAltNames: [`DNS:${BEHIND}`] });
    const bastions: FakeBastion[] = [];

    afterEach(async () => {
      for (const bastion of bastions.splice(0)) await bastion.close();
    });

    async function throughBastion(databasePort: number, tls: DirectConnDocument["tls"], limits: Partial<SqlLimits> = {}) {
      const bastion = await startFakeBastion({ hostKey: hostKey.privateKey, accepts: [ours.publicKey] });
      bastions.push(bastion);
      const tunnel = new SshTunnelOpeners({
        open: async () => [{ slot: "current" as const, fingerprint: keyFacts(ours.publicKey).fingerprint, privateKey: ours.privateKey }],
      }).forSession(vaultScopeForTest());
      const ssh = { host: "127.0.0.1", port: bastion.port, user: "moat8", hostKeys: [keyFacts(hostKey.publicKey)] };
      return transport({ host: BEHIND, port: databasePort, tls, ssh }, limits, guard, tunnel);
    }

    it("runs the startup and TLS over the channel, the typed database host as SNI and never dialled", async () => {
      const stub = await startupCapturingServer(behindCertificate);
      stubs.push(stub);

      await failureOf((await throughBastion(stub.port, { mode: "verify-full", ca: authority.certificate })).query(sql`SELECT 1`));

      expect(stub.accepted()).toBe(true);
      expect(await stub.servername).toBe(BEHIND);
      expect(Object.keys(await stub.startup)).toEqual(["user", "database", "application_name", "client_encoding"]);
    });

    it("answers a wrong CA through the tunnel at tls with the certificate's code, not as a lost connection", async () => {
      const stub = await startupCapturingServer(behindCertificate);
      stubs.push(stub);
      const stranger = mintCertificateAuthority("Stranger Tunnel CA");

      const failure = await failureOf((await throughBastion(stub.port, { mode: "verify-full", ca: stranger.certificate })).query(sql`SELECT 1`));

      expect(failure).toMatchObject({ stage: "tls", code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
    });

    it("fails at auth/connect_timeout when the channel is up and the server behind it says nothing", async () => {
      const stub = await silentServer();
      stubs.push(stub);

      const failure = await failureOf((await throughBastion(stub.port, { mode: "encrypt" }, { connectDeadlineMs: 1_000 })).query(sql`SELECT 1`));

      expect(failure).toMatchObject({ stage: "auth", code: "connect_timeout", connectionLost: true });
    });

    it("passes the tunnel's own failure through: first contact is stage ssh with the host key", async () => {
      const bastion = await startFakeBastion({ hostKey: hostKey.privateKey, accepts: [ours.publicKey] });
      bastions.push(bastion);
      const tunnel = new SshTunnelOpeners({ open: async () => [] }).forSession(vaultScopeForTest());
      const ssh = { host: "127.0.0.1", port: bastion.port, user: "moat8", hostKeys: [] };

      const failure = await failureOf(transport({ host: BEHIND, ssh }, {}, guard, tunnel).query(sql`SELECT 1`));

      expect(failure).toMatchObject({ stage: "ssh", code: "host_key_unconfirmed", hostKey: keyFacts(hostKey.publicKey) });
    });
  });
});
