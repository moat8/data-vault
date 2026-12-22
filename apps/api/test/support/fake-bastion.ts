import { createHash, timingSafeEqual } from "node:crypto";
import { type Server as NetServer, type Socket, connect, createServer } from "node:net";
import { type AuthContext, type Connection, type ParsedKey, Server, utils } from "ssh2";

/**
 * **An SSH server in the test process, for the tunnel's moments a real bastion will not produce on
 * demand**: how many keys we offered and
 * in which order, whether a key was offered at all before the host key was judged, a server that hangs
 * up before its banner (OpenSSH ≥ 9.8's penalty), one that never answers a channel open, and how many
 * SSH connections and channels one session made.
 *
 * `ssh2`'s own `Server`, on loopback. What it cannot prove: anything about OpenSSH — the suggested
 * `authorized_keys` line, `permitopen`, the announced host-key set (`ssh2`'s server announces none),
 * reason 1 as OpenSSH sends it. Those are `test/integration/database-bastion.test.ts`'s, against the
 * OpenSSH bastion in `docker-compose.dev.yml`.
 */

export interface FakeBastionOptions {
  /** The host key it presents: an OpenSSH private key — or several, of different types. */
  readonly hostKey: string | readonly string[];
  /** The public halves (`authorized_keys` bodies) it lets in. */
  readonly accepts: readonly string[];
  /**
   * What a `direct-tcpip` open meets: `forward` pipes to `127.0.0.1:<port asked>`, `reject` answers
   * reason 2 (*connect failed*), `prohibit` reason 1 (no handler: *administratively prohibited*),
   * `hang` never answers.
   */
  readonly channels?: "forward" | "reject" | "prohibit" | "hang";
}

export interface FakeBastion {
  readonly port: number;
  /** Every public key offered, in order, as the `SHA256:` fingerprint of its blob. */
  readonly offered: string[];
  /** SSH connections accepted (after the TCP accept). */
  connections(): number;
  /** `direct-tcpip` channels asked for. */
  channels(): number;
  /** Ends every live SSH connection, as a restart or a lost link would. */
  dropConnections(): void;
  close(): Promise<void>;
}

/** An OpenSSH key pair, fast: ed25519 (the Vault's real key is RSA-4096, the integration suite's). */
export function testKeyPair(type: "ed25519" | "ecdsa" | "rsa" = "ed25519"): { readonly privateKey: string; readonly publicKey: string } {
  // shortcut: reject ssh2 1.17's ED25519 leading-zero corruption; remove once its generator is fixed upstream.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const pair =
      type === "rsa"
        ? utils.generateKeyPairSync("rsa", { bits: 2048 })
        : type === "ecdsa"
          ? utils.generateKeyPairSync("ecdsa", { bits: 256 })
          : utils.generateKeyPairSync("ed25519");
    if (utils.parseKey(pair.private) instanceof Error || utils.parseKey(pair.public) instanceof Error) continue;
    return { privateKey: pair.private, publicKey: pair.public.trim() };
  }
  throw new Error("ssh2 generated no valid fixture key pair in eight attempts");
}

/** `SHA256:` over a key blob, base64 without padding — as `ssh-keygen -l` prints it. */
export function blobFingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** The fingerprint and SSH type of a public key line or an OpenSSH private key. */
export function keyFacts(key: string): { readonly type: string; readonly fingerprint: string } {
  const parsed = utils.parseKey(key);
  if (parsed instanceof Error) throw parsed;
  const one = (Array.isArray(parsed) ? parsed[0] : parsed) as ParsedKey;
  return { type: one.type, fingerprint: blobFingerprint(one.getPublicSSH()) };
}

function publicKeyOf(line: string): ParsedKey {
  const parsed = utils.parseKey(line);
  if (parsed instanceof Error) throw parsed;
  return (Array.isArray(parsed) ? parsed[0] : parsed) as ParsedKey;
}

export async function startFakeBastion(options: FakeBastionOptions): Promise<FakeBastion> {
  const allowed = options.accepts.map(publicKeyOf);
  const offered: string[] = [];
  const live = new Set<Connection>();
  let connections = 0;
  let channels = 0;

  const authenticate = (context: AuthContext): void => {
    if (context.method !== "publickey") {
      context.reject(["publickey"]);
      return;
    }
    const blob = context.key.data;
    // Recorded once per key: the query and the signed attempt carry the same blob.
    const fingerprint = blobFingerprint(blob);
    if (context.signature === undefined) offered.push(fingerprint);
    const match = allowed.find((key) => {
      const own = key.getPublicSSH();
      return own.length === blob.length && timingSafeEqual(own, blob);
    });
    if (match === undefined) {
      context.reject(["publickey"]);
      return;
    }
    if (context.signature !== undefined && match.verify(context.blob!, context.signature, context.hashAlgo) !== true) {
      context.reject(["publickey"]);
      return;
    }
    context.accept();
  };

  const server = new Server({ hostKeys: typeof options.hostKey === "string" ? [options.hostKey] : [...options.hostKey] }, (client) => {
    connections += 1;
    live.add(client);
    client.on("error", () => undefined);
    client.on("close", () => live.delete(client));
    client.on("authentication", authenticate);
    client.on("ready", () => {
      if (options.channels === "prohibit") return;
      client.on("tcpip", (accept, reject, info) => {
        channels += 1;
        if (options.channels === "reject") {
          reject();
          return;
        }
        if (options.channels === "hang") return;
        const upstream: Socket = connect({ host: "127.0.0.1", port: info.destPort });
        upstream.on("error", () => reject());
        upstream.once("connect", () => {
          const channel = accept();
          channel.on("error", () => upstream.destroy());
          upstream.pipe(channel).pipe(upstream);
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  return {
    port,
    offered,
    connections: () => connections,
    channels: () => channels,
    dropConnections: () => {
      for (const client of live) client.end();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of live) client.end();
        server.close(() => resolve());
      }),
  };
}

/** A TCP server that accepts and hangs up at once — no banner: OpenSSH ≥ 9.8 penalising our address. */
export async function hangUpBeforeBanner(): Promise<{ readonly port: number; close(): Promise<void> }> {
  const server: NetServer = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * What OpenSSH ≥ 9.8 actually does to a penalised address: it writes the one line `Not allowed at this
 * time` (26 bytes) and closes, never identifying itself as SSH — so `ssh2` reports `protocol`/"Connection
 * lost before handshake" with bytes read.
 */
export async function notAllowedAtThisTime(): Promise<{ readonly port: number; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server: NetServer = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.end("Not allowed at this time\r\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A TCP server that accepts and says nothing, ever — a bastion whose sshd never answers. */
export async function silentBastion(): Promise<{ readonly port: number; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server: NetServer = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A TCP echo server, the far end of a forwarded channel. */
export async function echoServer(): Promise<{ readonly port: number; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server: NetServer = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
