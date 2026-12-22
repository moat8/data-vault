import { randomBytes } from "node:crypto";
import { type Server, type Socket, createServer } from "node:net";
import { Client } from "ssh2";
import { keyFacts } from "./fake-bastion.js";

/**
 * **The customer's OpenSSH bastion**  —
 * `docker-compose.dev.yml`'s `bastion`, which a tunnelled PostgreSQL Source dials at `127.0.0.1:2225`
 * (admitted by the guard's allowlist, as the customer server is). On the compose network it reaches the
 * customer PostgreSQL as {@link BASTION_CUSTOMER_DATABASE} and the compose Postgres as
 * {@link BASTION_PLAIN_DATABASE}; those names are resolved by the bastion, never by us.
 *
 * The tests change the bastion only through **state each one owns**, so runs at once never collide:
 *
 * - {@link createBastionUser}: a login user of its own, whose `authorized_keys` the test writes;
 * - {@link startBastionInstance}: a throwaway `sshd` inside the container with host keys of its own,
 *   reached through a forward on the admin's SSH connection — the one to re-key, since re-keying the
 *   bastion itself would change every other test's pinned keys.
 *
 * Both go through `bastion-admin`, root's forced command (`test/fixtures/bastion/`), logged into with
 * the fixture's password. What it cannot prove: OpenSSH 7.x, a FIPS kernel, another sshd.
 */

const BASTION_ENV = "MOAT8_BASTION";

/** Where the bastion listens: `host:port`, loopback. */
export function bastionAddress(): { readonly host: string; readonly port: number } {
  const [host, port] = (process.env.BASTION_ADDRESS ?? "127.0.0.1:2225").split(":");
  return { host: host ?? "127.0.0.1", port: Number(port ?? "2225") };
}

/** The customer PostgreSQL as the bastion reaches it: the compose service name, TLS on. */
export const BASTION_CUSTOMER_DATABASE = { host: "customer-postgres", port: 5432 } as const;
/** Our own store's server as the bastion reaches it: plaintext (`ssl = off`), for *No TLS* and `N`. */
export const BASTION_PLAIN_DATABASE = { host: "postgres", port: 5432 } as const;

const ADMIN_PASSWORD = process.env.BASTION_ADMIN_PASSWORD ?? "bastion-admin";

/** An admin session: one SSH connection as root, whose forced command is `bastion-admin`. */
async function admin(): Promise<Client> {
  const { host, port } = bastionAddress();
  const client = new Client();
  await new Promise<void>((resolve, reject) => {
    client.once("ready", () => resolve());
    client.once("error", reject);
    // The fixture's own keys are not what is under test here.
    client.connect({ host, port, username: "root", password: ADMIN_PASSWORD, readyTimeout: 10_000, hostVerifier: () => true });
  });
  client.on("error", () => undefined);
  return client;
}

/** Runs one `bastion-admin` operation; `stdin` is written to it. Answers its standard output. */
async function run(client: Client, operation: string, stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    client.exec(operation, (error, channel) => {
      if (error) {
        reject(error);
        return;
      }
      let out = "";
      let err = "";
      channel.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
      channel.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
      channel.on("close", (code: number | null) => {
        if (code === 0) resolve(out);
        else reject(new Error(`bastion-admin ${operation.split(" ")[0]} failed (${code}): ${err.trim()}`));
      });
      channel.end(stdin ?? "");
    });
  });
}

async function once<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = await admin();
  try {
    return await work(client);
  } finally {
    client.end();
  }
}

/** Whether the bastion answers its admin login — the global setup's check. */
export async function bastionReachable(): Promise<boolean> {
  try {
    await once(async (client) => run(client, "host-keys"));
    return true;
  } catch {
    return false;
  }
}

export function publishBastion(): void {
  process.env[BASTION_ENV] = "1";
}

export function hasBastion(): boolean {
  return process.env[BASTION_ENV] === "1";
}

/** Public key lines as `{ type, fingerprint }`, in the order given. */
function factsOf(lines: string): { readonly type: string; readonly fingerprint: string }[] {
  return lines
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => keyFacts(line));
}

/** The bastion's host keys, as the document pins them. */
export function bastionHostKeys(): Promise<{ readonly type: string; readonly fingerprint: string }[]> {
  return once(async (client) => factsOf(await run(client, "host-keys")));
}

export interface BastionUser {
  readonly name: string;
  /** Replaces the user's `authorized_keys` with these lines. */
  authorize(lines: readonly string[]): Promise<void>;
  /**
   * The bastion's own log lines naming this user (`LogLevel VERBOSE`): every key it was offered
   * (`Failed publickey`) and let in with (`Accepted publickey`). A user name is sent only once the
   * host key is accepted, so a dial refused at the host key leaves no line at all.
   */
  authLog(): Promise<string>;
  drop(): Promise<void>;
}

/** A login user only this test knows, with an empty `authorized_keys`. */
export async function createBastionUser(): Promise<BastionUser> {
  const name = `t${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  await once((client) => run(client, `user-add ${name}`));
  return {
    name,
    authorize: (lines) => once((client) => run(client, `user-keys ${name}`, lines.map((line) => `${line}\n`).join(""))).then(() => undefined),
    authLog: () => once((client) => run(client, `auth-log ${name}`)),
    drop: () => once((client) => run(client, `user-del ${name}`)).then(() => undefined),
  };
}

export interface BastionInstance {
  /** Where a tunnel dials it: a loopback port of this process, forwarded to the instance. */
  readonly host: "127.0.0.1";
  readonly port: number;
  hostKeys(): Promise<{ readonly type: string; readonly fingerprint: string }[]>;
  /** New host keys; the instance restarts on the same port, so the route is unchanged. */
  rekey(): Promise<void>;
  close(): Promise<void>;
}

/**
 * **A throwaway sshd inside the bastion's container**, with host keys of its own, reached through a
 * loopback listener in this process that forwards each connection over the admin's SSH connection —
 * so no port beyond the bastion's own is published. Its users are the bastion's.
 */
export async function startBastionInstance(): Promise<BastionInstance> {
  const client = await admin();
  const inner = Number((await run(client, "instance-start")).trim());
  const sockets = new Set<Socket>();
  const listener: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    client.forwardOut("127.0.0.1", 0, "127.0.0.1", inner, (error, channel) => {
      if (error) {
        socket.destroy();
        return;
      }
      channel.on("error", () => socket.destroy());
      socket.pipe(channel).pipe(socket);
    });
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as { port: number }).port;
  return {
    host: "127.0.0.1",
    port,
    hostKeys: async () => factsOf(await run(client, `instance-host-keys ${inner}`)),
    rekey: async () => {
      for (const socket of sockets) socket.destroy();
      await run(client, `instance-rekey ${inner}`);
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await run(client, `instance-stop ${inner}`).catch(() => undefined);
      client.end();
    },
  };
}
