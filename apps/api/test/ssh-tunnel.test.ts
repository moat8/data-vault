import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { vaultScopeForTest } from "../src/platform/db/scope/vault-scope.testing.js";
import { createOutboundAddressGuard } from "../src/platform/net/outbound-address-guard.js";
import type { OpenedVaultSshKey } from "../src/modules/connections/vault-ssh-key-opener.js";
import { SshTunnelOpeners, serverHostKeyAlgorithms } from "../src/modules/ingestion/ssh-tunnel.js";
import { SqlFailure } from "../src/modules/ingestion/sql-failure.js";
import type { SshHostKey, TunnelOpener, TunnelRequest } from "../src/modules/ingestion/tunnel-opener.js";
import {
  type FakeBastion,
  echoServer,
  hangUpBeforeBanner,
  keyFacts,
  notAllowedAtThisTime,
  silentBastion,
  startFakeBastion,
  testKeyPair,
} from "./support/fake-bastion.js";

/**
 * **The SSH tunnel opener**  — against
 * an `ssh2` server in this process (`support/fake-bastion.ts`), for what an OpenSSH bastion will not
 * show on demand: whether our key was offered before the host key was judged, the order the keys went
 * in, how many SSH connections and channels one session made, and each way a dial fails. Everything
 * about OpenSSH itself is `integration/database-bastion.test.ts`'s.
 */

const HOST_KEY = testKeyPair("ed25519");
const CURRENT = testKeyPair("ed25519");
const PREVIOUS = testKeyPair("ed25519");

const opened = (slot: "current" | "previous", pair: { privateKey: string; publicKey: string }): OpenedVaultSshKey => ({
  slot,
  fingerprint: keyFacts(pair.publicKey).fingerprint,
  privateKey: pair.privateKey,
});

describe("the SSH tunnel opener", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  const guard = createOutboundAddressGuard({ allow: ["127.0.0.0/8"] });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function bastion(options: Parameters<typeof startFakeBastion>[0]): Promise<FakeBastion> {
    const started = await startFakeBastion(options);
    cleanups.push(() => started.close());
    return started;
  }

  function opener(keys: readonly OpenedVaultSshKey[] = [opened("current", CURRENT)]): TunnelOpener {
    const tunnel = new SshTunnelOpeners({ open: async () => keys }).forSession(vaultScopeForTest());
    cleanups.push(() => tunnel.close());
    return tunnel;
  }

  function request(port: number, overrides: Partial<TunnelRequest> = {}, hostKeys: readonly SshHostKey[] = []): TunnelRequest {
    return {
      ssh: { host: "127.0.0.1", port, user: "moat8", hostKeys },
      database: { host: "127.0.0.1", port: 1 },
      guard,
      signal: new AbortController().signal,
      ...overrides,
    };
  }

  async function failureOf(work: Promise<unknown>): Promise<SqlFailure> {
    const thrown = await work.then(
      (value) => {
        (value as Duplex | undefined)?.destroy?.();
        return undefined;
      },
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(SqlFailure);
    return thrown as SqlFailure;
  }

  it("refuses at first contact before our key is offered, and reports the host key it was shown", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey] });

    const failure = await failureOf(opener().open(request(fake.port)));

    expect(failure).toMatchObject({ stage: "ssh", code: "host_key_unconfirmed", connectionLost: true });
    expect(failure.hostKey).toEqual(keyFacts(HOST_KEY.publicKey));
    expect(fake.offered).toEqual([]);
  });

  it("logs in on the confirmed repeat, hands the negotiated key to the sink, and forwards to the database", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey] });
    const echo = await echoServer();
    cleanups.push(() => echo.close());
    const sunk: (readonly SshHostKey[])[] = [];

    const channel = await opener().open(
      request(fake.port, {
        database: { host: "127.0.0.1", port: echo.port },
        confirmedHostKey: keyFacts(HOST_KEY.publicKey).fingerprint,
        onHostKeys: (keys) => sunk.push(keys),
      }),
    );

    expect(await roundTrip(channel, "SELECT 1")).toBe("SELECT 1");
    expect(sunk.at(-1)).toEqual([keyFacts(HOST_KEY.publicKey)]);
    expect(fake.offered).toEqual([keyFacts(CURRENT.publicKey).fingerprint]);
  });

  it("refuses a confirmed fingerprint the bastion no longer shows, and reports the key it shows now", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey] });
    const other = keyFacts(testKeyPair().publicKey).fingerprint;

    const failure = await failureOf(opener().open(request(fake.port, { confirmedHostKey: other })));

    expect(failure).toMatchObject({ stage: "ssh", code: "host_key_unconfirmed" });
    expect(failure.hostKey).toEqual(keyFacts(HOST_KEY.publicKey));
    expect(fake.offered).toEqual([]);
  });

  it("dials on the pinned set, and answers host_key_changed for a key outside it before our key is offered", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey] });
    const echo = await echoServer();
    cleanups.push(() => echo.close());

    const channel = await opener().open(request(fake.port, { database: { host: "127.0.0.1", port: echo.port } }, [keyFacts(HOST_KEY.publicKey)]));
    expect(await roundTrip(channel, "pinned")).toBe("pinned");

    const rekeyed = [{ type: "ssh-ed25519", fingerprint: keyFacts(testKeyPair().publicKey).fingerprint }];
    const before = fake.offered.length;
    const failure = await failureOf(opener().open(request(fake.port, {}, rekeyed)));
    expect(failure).toMatchObject({ stage: "ssh", code: "host_key_changed", connectionLost: true });
    expect(failure.hostKey).toBeUndefined();
    expect(fake.offered.length).toBe(before);
  });

  it("answers host_key_changed when the bastion offers none of the pinned types any more", async () => {
    // Pinned: an ECDSA key. Offered now: ED25519 only — *no matching host key format*, never the verifier.
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey] });
    const ecdsa = keyFacts(testKeyPair("ecdsa").publicKey);

    const failure = await failureOf(opener().open(request(fake.port, {}, [ecdsa])));

    expect(failure).toMatchObject({ stage: "ssh", code: "host_key_changed" });
    expect(fake.offered).toEqual([]);
  });

  it("narrows the dial to the pinned types, so a bastion holding several keys negotiates a pinned one", async () => {
    // Offered: ED25519, which ssh2 prefers, and ECDSA. Pinned: the ECDSA key alone — as after a FIPS switch.
    const ecdsaHostKey = testKeyPair("ecdsa");
    const fake = await bastion({ hostKey: [HOST_KEY.privateKey, ecdsaHostKey.privateKey], accepts: [CURRENT.publicKey] });
    const echo = await echoServer();
    cleanups.push(() => echo.close());

    const channel = await opener().open(request(fake.port, { database: { host: "127.0.0.1", port: echo.port } }, [keyFacts(ecdsaHostKey.publicKey)]));

    expect(await roundTrip(channel, "narrowed")).toBe("narrowed");
  });

  it("maps pinned key types to host key algorithms: RSA as rsa-sha2-*, never ssh-rsa; DSA dropped", () => {
    expect(
      serverHostKeyAlgorithms([
        { type: "ssh-rsa", fingerprint: "SHA256:a" },
        { type: "ssh-ed25519", fingerprint: "SHA256:b" },
        { type: "ecdsa-sha2-nistp384", fingerprint: "SHA256:c" },
        { type: "ssh-dss", fingerprint: "SHA256:d" },
        { type: "ssh-rsa", fingerprint: "SHA256:e" },
      ]),
    ).toEqual(["rsa-sha2-512", "rsa-sha2-256", "ssh-ed25519", "ecdsa-sha2-nistp384"]);
    expect(serverHostKeyAlgorithms([{ type: "ssh-dss", fingerprint: "SHA256:d" }])).toEqual([]);
  });

  it("offers the Vault's current key, then the previous one", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [PREVIOUS.publicKey] });
    const echo = await echoServer();
    cleanups.push(() => echo.close());

    const channel = await opener([opened("current", CURRENT), opened("previous", PREVIOUS)]).open(
      request(fake.port, { database: { host: "127.0.0.1", port: echo.port } }, [keyFacts(HOST_KEY.publicKey)]),
    );

    expect(await roundTrip(channel, "rotated")).toBe("rotated");
    expect(fake.offered).toEqual([keyFacts(CURRENT.publicKey).fingerprint, keyFacts(PREVIOUS.publicKey).fingerprint]);
  });

  it("answers auth_refused when the bastion takes none of the Vault's keys, after offering each once", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [testKeyPair().publicKey] });

    const failure = await failureOf(
      opener([opened("current", CURRENT), opened("previous", PREVIOUS)]).open(request(fake.port, {}, [keyFacts(HOST_KEY.publicKey)])),
    );

    expect(failure).toMatchObject({ stage: "ssh", code: "auth_refused", connectionLost: true });
    expect(fake.offered).toEqual([keyFacts(CURRENT.publicKey).fingerprint, keyFacts(PREVIOUS.publicKey).fingerprint]);
  });

  it("answers auth_refused when the Vault has no key at all", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey] });

    const failure = await failureOf(opener([]).open(request(fake.port, {}, [keyFacts(HOST_KEY.publicKey)])));

    expect(failure).toMatchObject({ stage: "ssh", code: "auth_refused" });
  });

  it("answers forward_denied for a channel refused with reason 1 and target_unreachable for reason 2", async () => {
    const pinned = [keyFacts(HOST_KEY.publicKey)];
    const prohibiting = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey], channels: "prohibit" });
    const rejecting = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey], channels: "reject" });

    expect(await failureOf(opener().open(request(prohibiting.port, {}, pinned)))).toMatchObject({ stage: "ssh", code: "forward_denied" });
    expect(await failureOf(opener().open(request(rejecting.port, {}, pinned)))).toMatchObject({ stage: "ssh", code: "target_unreachable" });
  });

  it("answers target_unreachable when the deadline fires while the bastion has not answered the channel open", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey], channels: "hang" });
    const deadline = new AbortController();
    const tunnel = opener();
    // Logged in first, so the deadline meets `forwardOut` and nothing before it.
    const pinned = [keyFacts(HOST_KEY.publicKey)];
    const attempt = tunnel.open(request(fake.port, { signal: deadline.signal }, pinned));
    await until(() => fake.channels() === 1);
    deadline.abort();

    expect(await failureOf(attempt)).toMatchObject({ stage: "ssh", code: "target_unreachable" });
  });

  it("answers unreachable for a bastion port nothing listens on", async () => {
    const closed = await startFakeBastion({ hostKey: HOST_KEY.privateKey, accepts: [] });
    await closed.close();

    expect(await failureOf(opener().open(request(closed.port)))).toMatchObject({ stage: "ssh", code: "unreachable", connectionLost: true });
  });

  it("answers timeout when the deadline fires before the login ends", async () => {
    const silent = await silentBastion();
    cleanups.push(() => silent.close());
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), 200);

    expect(await failureOf(opener().open(request(silent.port, { signal: deadline.signal })))).toMatchObject({ stage: "ssh", code: "timeout" });
  });

  it("answers penalised for a bastion that hangs up before its banner", async () => {
    const hangingUp = await hangUpBeforeBanner();
    cleanups.push(() => hangingUp.close());

    expect(await failureOf(opener().open(request(hangingUp.port)))).toMatchObject({ stage: "ssh", code: "penalised" });
  });

  it("answers penalised for OpenSSH's own penalty drop: one line, then closed before it identifies as SSH", async () => {
    // A real OpenSSH 10.3 writes `Not allowed at this time` (26 bytes) and closes.
    // `bytesRead === 0` alone missed it — the probe answered a reasonless 503 and a read never reached
    // §12.1's `throttled` row.
    const penalising = await notAllowedAtThisTime();
    cleanups.push(() => penalising.close());

    expect(await failureOf(opener().open(request(penalising.port)))).toMatchObject({ stage: "ssh", code: "penalised" });
  });

  it("refuses a bastion the guard refuses, before any socket", async () => {
    const strict = createOutboundAddressGuard();

    expect(await failureOf(opener().open(request(22, { guard: strict })))).toMatchObject({ stage: "guard", code: "refused" });
  });

  it("keeps one SSH connection for the session and opens a channel per call, redialling only once it is gone", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey] });
    const echo = await echoServer();
    cleanups.push(() => echo.close());
    const tunnel = opener();
    const to = request(fake.port, { database: { host: "127.0.0.1", port: echo.port } }, [keyFacts(HOST_KEY.publicKey)]);

    const first = await tunnel.open(to);
    const second = await tunnel.open(to);
    expect(await roundTrip(first, "a")).toBe("a");
    expect(await roundTrip(second, "b")).toBe("b");
    expect({ connections: fake.connections(), channels: fake.channels() }).toEqual({ connections: 1, channels: 2 });

    fake.dropConnections();
    await until(() => first.destroyed || first.readableEnded);
    const third = await tunnel.open(to);
    expect(await roundTrip(third, "c")).toBe("c");
    expect(fake.connections()).toBe(2);
  });

  it("closes the SSH connection when the session closes it, and opens nothing after", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey] });
    const echo = await echoServer();
    cleanups.push(() => echo.close());
    const tunnel = opener();
    const to = request(fake.port, { database: { host: "127.0.0.1", port: echo.port } }, [keyFacts(HOST_KEY.publicKey)]);
    const channel = await tunnel.open(to);
    // Read, as `pg` always is: an ended channel says so once its end is consumed.
    channel.resume();

    tunnel.close();

    await until(() => channel.destroyed || channel.readableEnded);
    expect(await failureOf(tunnel.open(to))).toMatchObject({ stage: "ssh" });
    expect(fake.connections()).toBe(1);
  });

  it("carries none of ssh2's texts — no host, port, user or key — on any failure it builds", async () => {
    // Each one is a real `ssh2` error underneath (`connect ECONNREFUSED 127.0.0.1:<port>`, *All
    // configured authentication methods failed*, *(SSH) Channel open failure: …*), and none reaches the
    // failure: a stage, a code from the closed set, and the one host key the box shows.
    const pinned = [keyFacts(HOST_KEY.publicKey)];
    const refusing = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [testKeyPair().publicKey] });
    const prohibiting = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey], channels: "prohibit" });
    const rejecting = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey], channels: "reject" });
    const hangingUp = await hangUpBeforeBanner();
    cleanups.push(() => hangingUp.close());
    const closed = await startFakeBastion({ hostKey: HOST_KEY.privateKey, accepts: [] });
    await closed.close();

    const failures = [
      await failureOf(opener().open(request(refusing.port))),
      await failureOf(opener().open(request(refusing.port, {}, pinned))),
      await failureOf(opener().open(request(prohibiting.port, {}, pinned))),
      await failureOf(opener().open(request(rejecting.port, {}, pinned))),
      await failureOf(opener().open(request(hangingUp.port))),
      await failureOf(opener().open(request(closed.port))),
    ];

    expect(failures.map((failure) => failure.code)).toEqual([
      "host_key_unconfirmed",
      "auth_refused",
      "forward_denied",
      "target_unreachable",
      "penalised",
      "unreachable",
    ]);
    for (const failure of failures) {
      expect(failure.message).toMatch(/^ssh: [a-z_]+$/);
      const carried = JSON.stringify({ ...failure, message: failure.message });
      for (const leak of ["127.0.0.1", String(refusing.port), String(closed.port), "moat8", "ECONNREFUSED", "Channel open failure", "authentication"]) {
        expect(carried).not.toContain(leak);
      }
    }
  });

  it("hands pg a stream that says it connected and takes pg's socket calls", async () => {
    const fake = await bastion({ hostKey: HOST_KEY.privateKey, accepts: [CURRENT.publicKey] });
    const echo = await echoServer();
    cleanups.push(() => echo.close());
    const stream = (await opener().open(
      request(fake.port, { database: { host: "127.0.0.1", port: echo.port } }, [keyFacts(HOST_KEY.publicKey)]),
    )) as Duplex & { connect(port: number, host: string): unknown; setNoDelay(on: boolean): unknown; setKeepAlive(on: boolean, delay: number): unknown };

    const connected = new Promise<void>((resolve) => stream.once("connect", () => resolve()));
    stream.setNoDelay(true);
    stream.setKeepAlive(true, 0);
    stream.connect(5432, "db.never-dialled.test");
    await connected;
    expect(await roundTrip(stream, "shim")).toBe("shim");
  });
});

/** Writes `text` down the channel and reads the echo back. */
function roundTrip(channel: Duplex, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = "";
    const onData = (chunk: Buffer): void => {
      received += chunk.toString("utf8");
      if (received.length >= text.length) {
        channel.off("data", onData);
        resolve(received);
      }
    };
    channel.on("data", onData);
    channel.once("error", reject);
    channel.write(text);
  });
}

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
