import { type ChildProcess, spawn } from "node:child_process";
import { type Server, type Socket, connect, createServer } from "node:net";
import { TLSSocket } from "node:tls";

/**
 * **In-process stand-ins for the moments a real PostgreSQL will not produce on demand**. Each speaks only as much of the protocol as its
 * moment needs; none of them is a database, and none proves anything about one.
 *
 * - {@link unansweredEndpoint} — an address whose SYNs nobody answers: the deadline fires *before*
 *   TCP connects. A blackhole route is not portable (a VPN answered every address on the machine this
 *   was written on), so this is a listener in a child process whose event loop is blocked and whose
 *   accept backlog is then filled: the kernel drops every further SYN, on Linux and macOS alike.
 * - {@link silentServer} — accepts the socket and never writes: the deadline fires *after* TCP.
 * - {@link hangingUpServer} — reads the first message and closes: a loss with no SQLSTATE and no code.
 * - {@link sslRefusingServer} — answers `N` to `SSLRequest`, as a server with `ssl = off` does.
 * - {@link switchingProxy} — a loopback port in front of a real server that can be pointed elsewhere, made
 *   to reset every connection, or closed: the same route that connected cleanly, meeting a refused host,
 *   a reset during startup or a certificate its CA does not trust on the next read.
 * - {@link startupCapturingServer} — answers `S`, completes TLS with the certificate it is given, and
 *   hands back the SNI the client sent and the startup packet's parameters; then drops the connection.
 *   A client that refused the certificate never sends the packet, so the stub also says whether the
 *   handshake was accepted — the one place a trusted certificate for `localhost` can be presented.
 */

const SSL_REQUEST_CODE = 80877103;
/** Protocol 3.0, the startup packet's version field. */
const PROTOCOL_3 = 196608;

export interface Stub {
  readonly port: number;
  close(): Promise<void>;
}

async function listening(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

function stubOf(server: Server, port: number, sockets: Set<Socket>): Stub {
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function tracked(onSocket: (socket: Socket) => void): { server: Server; sockets: Set<Socket> } {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    onSocket(socket);
  });
  return { server, sockets };
}

export async function silentServer(): Promise<Stub> {
  const { server, sockets } = tracked(() => undefined);
  return stubOf(server, await listening(server), sockets);
}

/** Reads the first message and closes cleanly, as a server that dies during startup looks to a client. */
export async function hangingUpServer(): Promise<Stub> {
  const { server, sockets } = tracked((socket) => socket.once("data", () => socket.end()));
  return stubOf(server, await listening(server), sockets);
}

export async function sslRefusingServer(): Promise<Stub> {
  const { server, sockets } = tracked((socket) => socket.once("data", () => socket.write("N")));
  return stubOf(server, await listening(server), sockets);
}

export interface SwitchingProxy extends Stub {
  /** Every connection from now on goes to `port` on `127.0.0.1`; open ones stay where they were. */
  forwardTo(port: number): void;
  /**
   * Every connection from now on is reset on its first byte, before one is answered. Not on accept: a
   * reset that beats the client's own `connect` reads as a refused dial, and which one wins is load.
   */
  resetEach(): void;
}

/**
 * A loopback port that forwards each new connection to `127.0.0.1:<target>` — or resets it. `close()`
 * frees the port, so the next dial is refused. The route a Connection stores is this port, so a test
 * changes what that route answers without touching the server behind it.
 */
export async function switchingProxy(target: number): Promise<SwitchingProxy> {
  let forward: number | "reset" = target;
  const { server, sockets } = tracked((socket) => {
    if (forward === "reset") {
      socket.once("data", () => socket.resetAndDestroy());
      return;
    }
    const upstream = connect({ host: "127.0.0.1", port: forward });
    sockets.add(upstream);
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => {
      sockets.delete(upstream);
      socket.destroy();
    });
    socket.on("close", () => upstream.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  return {
    ...stubOf(server, await listening(server), sockets),
    forwardTo: (port) => {
      forward = port;
    },
    resetEach: () => {
      forward = "reset";
    },
  };
}

/** Reads one length-prefixed message (the startup packet has no type byte). */
function readStartup(socket: TLSSocket): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    socket.on("error", reject);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 4 || buffered.length < buffered.readInt32BE(0)) return;
      if (buffered.readInt32BE(4) !== PROTOCOL_3) {
        reject(new Error("not a protocol 3.0 startup packet"));
        return;
      }
      const fields = buffered.subarray(8, buffered.readInt32BE(0) - 1).toString("utf8").split("\0");
      const parameters: Record<string, string> = {};
      for (let at = 0; at + 1 < fields.length; at += 2) parameters[fields[at]!] = fields[at + 1]!;
      resolve(parameters);
    });
  });
}

export interface StartupCapture extends Stub {
  /** The parameters of the first startup packet received, in the order they were sent. */
  readonly startup: Promise<Record<string, string>>;
  /**
   * The server name the client sent in its TLS `ClientHello` (SNI) on the first handshake that
   * finished, or `false` when it sent none — read on the server's side of the handshake.
   */
  readonly servername: Promise<string | false>;
  /** Whether a client finished a handshake and sent its startup packet — i.e. it accepted the certificate. */
  accepted(): boolean;
}

export async function startupCapturingServer(tls: { certificate: string; privateKey: string }): Promise<StartupCapture> {
  let captured: (parameters: Record<string, string>) => void = () => undefined;
  let named: (servername: string | false) => void = () => undefined;
  let accepted = false;
  const startup = new Promise<Record<string, string>>((resolve) => {
    captured = resolve;
  });
  const servername = new Promise<string | false>((resolve) => {
    named = resolve;
  });
  const { server, sockets } = tracked((socket) => {
    socket.once("data", (request: Buffer) => {
      if (request.length !== 8 || request.readInt32BE(4) !== SSL_REQUEST_CODE) {
        socket.destroy();
        return;
      }
      socket.write("S");
      const secure = new TLSSocket(socket, { isServer: true, cert: tls.certificate, key: tls.privateKey });
      secure.once("secure", () => named(secure.servername ?? false));
      void readStartup(secure).then(
        (parameters) => {
          accepted = true;
          captured(parameters);
          secure.destroy();
        },
        () => secure.destroy(),
      );
    });
  });
  return { ...stubOf(server, await listening(server), sockets), startup, servername, accepted: () => accepted };
}

/**
 * A port on `127.0.0.1` that answers no SYN. The child listens with a backlog of one and blocks its
 * own event loop, so it never accepts; the parent then connects until a connect stays pending — the
 * queue is full, and from then on the kernel drops every SYN to that port.
 */
export async function unansweredEndpoint(): Promise<Stub> {
  const child: ChildProcess = spawn(
    process.execPath,
    [
      "-e",
      `const s = require("node:net").createServer();
       s.listen({ port: 0, host: "127.0.0.1", backlog: 1 }, () => {
         process.stdout.write(String(s.address().port) + "\\n");
         setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0), 50);
       });`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout!.once("data", (line: Buffer) => resolve(Number(line.toString().trim())));
    child.once("exit", () => reject(new Error("the unanswered-endpoint child exited before listening")));
  });
  await new Promise((resolve) => setTimeout(resolve, 150));

  const fillers: Socket[] = [];
  for (let attempt = 0; attempt < 64; attempt++) {
    const socket = connect({ host: "127.0.0.1", port });
    socket.on("error", () => undefined);
    fillers.push(socket);
    const connected = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 250);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!connected) {
      return {
        port,
        close: async () => {
          for (const filler of fillers) filler.destroy();
          child.kill("SIGKILL");
        },
      };
    }
  }
  child.kill("SIGKILL");
  throw new Error("could not fill the listen backlog of the unanswered endpoint");
}
