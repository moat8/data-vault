import { createHash } from "node:crypto";
import { type Socket, connect } from "node:net";
import type { Duplex } from "node:stream";
import { Inject, Injectable } from "@nestjs/common";
import ssh2, { type AnyAuthMethod, type Client, type ClientChannel, type ParsedKey } from "ssh2";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { OutboundGuardFailure } from "../../platform/net/outbound-address-guard.js";
import { type OpenedVaultSshKey, VaultSshKeyOpener } from "../connections/vault-ssh-key-opener.js";
import { type SqlFailureCode, SqlFailure } from "./sql-failure.js";
import type { SshHostKey, TunnelOpener, TunnelOpeners, TunnelRequest } from "./tunnel-opener.js";

/**
 * **The SSH tunnel: one connection per SQL session, one channel per `pg.Client`, our Vault's key**.
 *
 * ## ⚠⚠ The one file that holds a Vault's private key in the clear
 *
 * `VaultSshKeyOpener` (`connections/vault-ssh-key-opener.ts`) is the one file that seals or opens a
 * Vault's key, and this is the one file that calls its `open` — `test/vault-ssh-key-opener.test.ts` pins
 * the importer list. The keys are opened when a tunnel is dialled and live only inside that dial's
 * `authHandler` closure; no field, no exported type and no failure carries them.
 *
 * ## The dial
 *
 * The guard judges the **SSH host** and the tunnel dials the judged address itself —
 * `net.connect({ noDelay: true })`, handed to `ssh2` as `sock`: `ssh2` never sets `TCP_NODELAY`, and
 * without it every exchange waited on Nagle (a probe of 460 ms instead of 40). The database host is
 * never looked up here: it goes to `forwardOut` verbatim and the bastion resolves it.
 *
 * - **Host key**: with a confirmed fingerprint the verifier accepts exactly that key; with a
 *   pinned set, `serverHostKey` is narrowed to the pinned types ({@link serverHostKeyAlgorithms}) and a
 *   key outside the set — or *no matching host key format* — is `host_key_changed`; with neither it is
 *   first contact, which **refuses before our key is ever offered** and reports the key it was shown.
 * - **Auth**: `authHandler` offers the Vault's `current` key, then `previous`. No password, no agent,
 *   no keyboard-interactive, and never a second round by itself.
 * - **Keepalive** 15 s × 3, so a tunnel that died under a long COPY fails within about a minute.
 * - **No timer of its own**: the SQL opener's one 20 s deadline arrives as the request's signal and
 *   covers the handshake, the login and `forwardOut` (which has no timeout at all in `ssh2`). Expiry
 *   before login is `timeout`; while `forwardOut` is pending, `target_unreachable`.
 *
 * ## What `pg` is handed
 *
 * The `forwardOut` channel itself, with `connect(port, host)` shimmed to emit `connect` on the next tick
 * (the host ignored: `pg` never dials) and `setNoDelay`/`setKeepAlive` forwarded to the SSH socket. No
 * wrapping Duplex — it closed before a TLS error arrived, and a tunnelled TLS failure read as a lost
 * connection — and no local `net.Server`, which any process in the container could reach [13→04.3].
 *
 * ## Every failure is a `SqlFailure`
 *
 * `stage: "ssh"` with a code from the closed set, or none; never `ssh2`'s text, which quotes the
 * host and our address. Which code comes from how far the dial got, not from a message: TCP never up
 * is `unreachable`; up and closed before the server identified itself as SSH is `penalised` (OpenSSH
 * ≥ 9.8 dropping our address after failed logins writes `Not allowed at this time` and closes, which
 * `ssh2` reports as `protocol`/"Connection lost before handshake"; not one byte read is the same signal
 * ); the verifier's own verdict; `client-authentication` is `auth_refused`;
 * a channel refused with reason 1 is `forward_denied` and reason 2 `target_unreachable`. Reason 2's
 * description is not read.
 */

const KEEPALIVE_INTERVAL_MS = 15_000;
const KEEPALIVE_COUNT_MAX = 3;
/** The originator address a `direct-tcpip` open names; sshd logs it and nothing checks it. */
const ORIGINATOR = { address: "127.0.0.1", port: 0 } as const;

/** What the tunnel needs of the Vault's keys: `VaultSshKeyOpener`'s one method, `current` first. */
export interface VaultSshKeys {
  open(scope: VaultScope): Promise<readonly OpenedVaultSshKey[]>;
}

/**
 * **The pinned types as `serverHostKey` algorithms** [§6.5, 13→08.5]. `utils.parseKey` names an RSA
 * key `ssh-rsa`, which as an *algorithm* means SHA-1 signatures and is refused by OpenSSH 9.2+ — so an
 * RSA pin becomes `rsa-sha2-512`, `rsa-sha2-256`. ED25519 and ECDSA stay as they are; `ssh-dss` (which
 * 7.2 announces and `ssh2` does not negotiate) and anything unknown are dropped.
 */
export function serverHostKeyAlgorithms(pinned: readonly SshHostKey[]): string[] {
  const algorithms: string[] = [];
  for (const { type } of pinned) {
    const mapped = type === "ssh-rsa" ? ["rsa-sha2-512", "rsa-sha2-256"] : type === "ssh-ed25519" || /^ecdsa-sha2-nistp\d+$/.test(type) ? [type] : [];
    for (const algorithm of mapped) if (!algorithms.includes(algorithm)) algorithms.push(algorithm);
  }
  return algorithms;
}

/** A key blob as the probe shows it and the document pins it: its SSH type and `SHA256:` fingerprint. */
function hostKeyOf(key: ParsedKey): SshHostKey {
  const fingerprint = createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
  return { type: key.type, fingerprint: `SHA256:${fingerprint}` };
}

function parsedHostKey(blob: Buffer): ParsedKey | undefined {
  const parsed = ssh2.utils.parseKey(blob);
  if (parsed instanceof Error) return undefined;
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

function sshFailure(code: SqlFailureCode | undefined, hostKey?: SshHostKey): SqlFailure {
  return new SqlFailure({ stage: "ssh", code, connectionLost: true, hostKey });
}

/** The socket codes a dial may carry through as themselves once TCP was up (§12.1: `retry`). */
const SOCKET_CODES: ReadonlySet<string> = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"]);

/** How far a dial got, which is what names its failure. */
interface DialState {
  tcpUp: boolean;
  /** Set by the host verifier when it refuses: its own verdict outranks what `ssh2` says next. */
  verdict: SqlFailure | undefined;
  /** The verifier was reached — so a handshake failure after it is not about the host key format. */
  hostKeySeen: boolean;
}

function dialFailureOf(error: unknown, state: DialState, narrowed: boolean, socket: Socket): SqlFailure {
  if (state.verdict !== undefined) return state.verdict;
  if (!state.tcpUp) return sshFailure("unreachable");
  const level = (error as { level?: unknown } | undefined)?.level;
  if (level === "client-authentication") return sshFailure("auth_refused");
  // *No matching host key format*: on a narrowed dial the bastion offers none of the pinned types any
  // more — changed, as a key outside the set is (13→08.5). The verifier is never reached for it.
  if (level === "handshake" && narrowed && !state.hostKeySeen) return sshFailure("host_key_changed");
  // TCP up, then closed before the server identified itself as SSH: OpenSSH ≥ 9.8's per-source penalty.
  // A real sshd writes `Not allowed at this time` (26 bytes) and closes — `ssh2` raises `protocol`,
  // "Connection lost before handshake", only when no SSH identification was ever parsed — and a server
  // that hangs up at once reads not one byte. Both come before `hostKeySeen`. `bytesRead === 0` alone missed the real penalty. The accepted cost: a port that is not an sshd and
  // closes the same way reads as the penalty too (`throttled`, tried again), rather than being named by
  // the bytes it sent — a classifier reads no server or driver text.
  if (!state.hostKeySeen && (socket.bytesRead === 0 || level === "protocol")) return sshFailure("penalised");
  const code = (error as { code?: unknown } | undefined)?.code;
  return sshFailure(typeof code === "string" && SOCKET_CODES.has(code) ? (code as SqlFailureCode) : undefined);
}

/** `pg`'s `stream`: the channel itself, with the three socket calls `pg` makes answered (see the header). */
function pgStream(channel: ClientChannel, socket: Socket): Duplex {
  const shimmed = channel as ClientChannel & {
    connect: (port?: number, host?: string) => ClientChannel;
    setNoDelay: (noDelay?: boolean) => ClientChannel;
    setKeepAlive: (enable?: boolean, initialDelay?: number) => ClientChannel;
    ref: () => ClientChannel;
    unref: () => ClientChannel;
  };
  shimmed.connect = () => {
    process.nextTick(() => channel.emit("connect"));
    return channel;
  };
  shimmed.setNoDelay = (noDelay) => {
    socket.setNoDelay(noDelay);
    return channel;
  };
  shimmed.setKeepAlive = (enable, initialDelay) => {
    socket.setKeepAlive(enable, initialDelay);
    return channel;
  };
  shimmed.ref = () => channel;
  shimmed.unref = () => channel;
  return shimmed;
}

/** One live SSH connection and the socket under it. */
interface SshConnection {
  readonly client: Client;
  readonly socket: Socket;
  gone: boolean;
}

class SshTunnelOpener implements TunnelOpener {
  readonly #keys: VaultSshKeys;
  readonly #scope: VaultScope;
  #connection: SshConnection | undefined;
  #closed = false;

  constructor(keys: VaultSshKeys, scope: VaultScope) {
    this.#keys = keys;
    this.#scope = scope;
  }

  async open(request: TunnelRequest): Promise<Duplex> {
    if (this.#closed) throw sshFailure("connection_lost");
    let connection = this.#connection;
    if (connection === undefined || connection.gone) {
      connection = await this.#dial(request);
      if (this.#closed) {
        this.#end(connection);
        throw sshFailure("connection_lost");
      }
      this.#connection = connection;
    }
    return this.#forward(connection, request);
  }

  close(): void {
    this.#closed = true;
    if (this.#connection !== undefined) this.#end(this.#connection);
    this.#connection = undefined;
  }

  #end(connection: SshConnection): void {
    connection.gone = true;
    connection.client.end();
    connection.socket.destroy();
  }

  async #dial(request: TunnelRequest): Promise<SshConnection> {
    const { ssh, signal } = request;
    let address: string;
    try {
      address = (await request.guard.resolve(ssh.host, signal)).address;
    } catch (thrown) {
      if (thrown instanceof OutboundGuardFailure) throw new SqlFailure({ stage: thrown.stage, code: thrown.code });
      throw thrown;
    }
    if (signal.aborted) throw sshFailure("timeout");
    const keys = await this.#keys.open(this.#scope);

    const confirmed = request.confirmedHostKey;
    const pinned = confirmed === undefined ? ssh.hostKeys : [];
    const narrowing = serverHostKeyAlgorithms(pinned);
    const narrowed = narrowing.length > 0;

    return new Promise<SshConnection>((resolve, reject) => {
      const socket = connect({ host: address, port: ssh.port, noDelay: true });
      const client = new ssh2.Client();
      const connection: SshConnection = { client, socket, gone: false };
      const state: DialState = { tcpUp: false, verdict: undefined, hostKeySeen: false };
      let negotiated: SshHostKey | undefined;
      let settled = false;

      const fail = (failure: SqlFailure): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        this.#end(connection);
        reject(failure);
      };
      const onAbort = (): void => fail(sshFailure("timeout"));

      socket.once("connect", () => {
        state.tcpUp = true;
      });
      // Before `connect`, always: an unhandled `'error'` crashes the process (§2.5).
      client.on("error", (error: unknown) => {
        if (!settled) fail(dialFailureOf(error, state, narrowed, socket));
        else connection.gone = true;
      });
      client.on("close", () => {
        connection.gone = true;
        if (!settled) fail(dialFailureOf(undefined, state, narrowed, socket));
      });
      client.on("ready", () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (negotiated !== undefined) request.onHostKeys?.([negotiated]);
        resolve(connection);
      });
      client.on("hostkeys", (announced: ParsedKey[]) => {
        if (negotiated === undefined) return;
        const set = [negotiated];
        for (const key of announced.map(hostKeyOf)) {
          if (!set.some((one) => one.fingerprint === key.fingerprint)) set.push(key);
        }
        request.onHostKeys?.(set);
      });

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

      const offers: AnyAuthMethod[] = keys.map((key) => ({ type: "publickey", username: ssh.user, key: key.privateKey }));
      client.connect({
        sock: socket,
        username: ssh.user,
        // The SQL opener's one deadline governs, through `signal`; `ssh2`'s own would stop at login.
        readyTimeout: 0,
        keepaliveInterval: KEEPALIVE_INTERVAL_MS,
        keepaliveCountMax: KEEPALIVE_COUNT_MAX,
        ...(narrowed ? { algorithms: { serverHostKey: narrowing as never } } : {}),
        hostVerifier: (blob: Buffer): boolean => {
          state.hostKeySeen = true;
          const parsed = parsedHostKey(blob);
          if (parsed === undefined) {
            state.verdict = sshFailure(undefined);
            return false;
          }
          const shown = hostKeyOf(parsed);
          negotiated = shown;
          if (confirmed !== undefined) {
            if (shown.fingerprint === confirmed) return true;
            state.verdict = sshFailure("host_key_unconfirmed", shown);
            return false;
          }
          if (pinned.length > 0) {
            if (pinned.some((key) => key.fingerprint === shown.fingerprint)) return true;
            state.verdict = sshFailure("host_key_changed");
            return false;
          }
          // First contact: refused here, before `authHandler` has offered anything.
          state.verdict = sshFailure("host_key_unconfirmed", shown);
          return false;
        },
        authHandler: (_methodsLeft, _partialSuccess, next) => {
          const offer = offers.shift();
          next(offer ?? (false as never));
        },
      });
    });
  }

  #forward(connection: SshConnection, request: TunnelRequest): Promise<Duplex> {
    const { signal } = request;
    return new Promise<Duplex>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        reject(sshFailure("target_unreachable"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      connection.client.forwardOut(ORIGINATOR.address, ORIGINATOR.port, request.database.host, request.database.port, (error, channel) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) {
          channel?.destroy();
          return;
        }
        settled = true;
        if (error) {
          const reason = (error as { reason?: unknown }).reason;
          if (reason === 1) reject(sshFailure("forward_denied"));
          else if (reason === 2) reject(sshFailure("target_unreachable"));
          else if (connection.gone) reject(sshFailure("connection_lost"));
          else reject(sshFailure(undefined));
          return;
        }
        resolve(pgStream(channel, connection.socket));
      });
    });
  }
}

/**
 * **The runtime's tunnel openers**, bound to the Vault's keys: one {@link TunnelOpener} per SQL
 * session (§6.6). Bound as `TUNNEL_OPENERS` in `ingestion.module.ts`.
 */
@Injectable()
export class SshTunnelOpeners implements TunnelOpeners {
  readonly #keys: VaultSshKeys;

  constructor(@Inject(VaultSshKeyOpener) keys: VaultSshKeys) {
    this.#keys = keys;
  }

  forSession(scope: VaultScope): TunnelOpener {
    return new SshTunnelOpener(this.#keys, scope);
  }
}
