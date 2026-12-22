import type { Duplex } from "node:stream";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import type { OutboundAddressGuard } from "../../platform/net/outbound-address-guard.js";
import { SqlFailure } from "./sql-failure.js";

/**
 * **The SSH tunnel opener's seam**. The SQL opener takes one as
 * a collaborator at call time; the runtime builds one **per session**, bound to the Vault whose key it
 * dials with. Its first `open` dials the bastion and logs in; every `open` — the first and each
 * reopen after a lost connection or a cut — returns a fresh `forwardOut` channel on that one SSH
 * connection, redialling only when the connection itself is gone. The session's end closes it.
 *
 * The tunnel itself is `ssh-tunnel.ts`, on the Vault's key. Nothing here holds or names a
 * private key — the tunnel reads the Vault's key itself, when it dials — and the type walk in
 * `test/extractor-cannot-reach-a-secret.test.ts` holds these types as roots.
 */

/** A host key the bastion announced, as the probe shows it and the document pins it. */
export interface SshHostKey {
  readonly type: string;
  readonly fingerprint: string;
}

/**
 * Where the probe learns the bastion's keys to pin (§6.5): called with the negotiated key at login, and
 * again with it and every key the bastion announces (`hostkeys-00@openssh.com`) when they arrive — the
 * last call is the set. Reads, browse and Prepare pass none.
 */
export type HostKeySink = (announced: readonly SshHostKey[]) => void;

/** The bastion as the credential document holds it: where, as whom, and the pinned host keys (§8.1). */
export interface SshRoute {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly hostKeys: readonly SshHostKey[];
}

/**
 * **What the probe brings to a tunnelled dial about the bastion's host key** [§6.5]. Reads, browse and
 * Prepare bring neither: the pinned set in the document decides.
 */
export interface HostKeyTrust {
  /** Where to hand the keys the bastion shows. */
  readonly onHostKeys?: HostKeySink | undefined;
  /**
   * **The fingerprint the person confirmed** after a `host_key_unconfirmed` refusal: the verifier accepts
   * exactly that key, whatever is pinned, on an un-narrowed dial. Absent, the pinned set decides; with
   * nothing pinned it is first contact, which refuses before our key is offered.
   */
  readonly confirmedHostKey?: string | undefined;
}

export interface TunnelRequest extends HostKeyTrust {
  readonly ssh: SshRoute;
  /** Resolved and dialled by the bastion, never by us (§3.3); passed to `forwardOut` verbatim. */
  readonly database: { readonly host: string; readonly port: number };
  readonly guard: OutboundAddressGuard;
  readonly signal: AbortSignal;
}

export interface TunnelOpener {
  /** A fresh channel to the database through the bastion — `pg`'s `stream`. Fails with `SqlFailure { stage: "ssh" }`. */
  open(request: TunnelRequest): Promise<Duplex>;
  /** Ends the SSH connection. Idempotent. */
  close(): void;
}

/** Builds the per-session tunnel opener, bound to the Vault whose key it dials with. */
export interface TunnelOpeners {
  forSession(scope: VaultScope): TunnelOpener;
}

export const TUNNEL_OPENERS = Symbol.for("moat8:TunnelOpeners");

/**
 * A tunnel opener that refuses every tunnelled route at `stage: ssh`, before a socket opens — for a
 * runtime built without the Nest graph (a unit test's), where no Vault key can be read.
 */
export const refusingTunnelOpeners: TunnelOpeners = {
  forSession: () => ({
    open: () => Promise.reject(new SqlFailure({ stage: "ssh" })),
    close: () => undefined,
  }),
};
