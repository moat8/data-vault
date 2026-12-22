import type { EventSink } from "../runtime.js";
import type {
  ClientInfo,
  InstructionsSnapshot,
  DownloadResult,
  ManifestPage,
  PrepareReport,
  PulseResult,
} from "../types.js";
import type { DeliveryReport } from "../vault/state.js";

/**
 * The port the client talks to a Moat8 backend through.
 *
 * It is shaped by client *intent* — "give me the manifest", "here is what I could not fetch" — not
 * by HTTP paths, so a backend is an adapter and the sync engine never learns which one it has.
 * One instance exists **per connected Vault**: it closes over base URL, Device token and vault id.
 *
 * **The shape is `apps/api`'s.** It was once shaped that way while a second adapter for the
 * prototype still translated down to it; that adapter is gone (the prototype is no longer a server
 * this client speaks to), and what the choice bought stays: `prepare` takes the paths a pass missed
 * and answers per path, rather than carrying a server's policy flag into the engine. A future
 * backend is a new adapter here, not an `if` in the engine.
 *
 * Every call that goes to the network takes {@link CallOptions}, so a stop reaches the request it
 * lands on — `revokeSelf` aside, which makes one attempt and is already bounded.
 */
export interface VaultBackend {
  /**
   * The demand signal and the change poll in one call. Implementations must resolve with
   * `supported: false` rather than throw when the server has no pulse endpoint.
   */
  pulse(input: {
    manifestVersion: string | null;
    /**
     * What the Device wrote in its last pass, if a report is waiting [T6]. Optional on the wire and
     * optional here: a server that predates the field ignores it, and a client that has nothing to
     * report simply omits it — which the board reads as "not confirmed", not as zero delivered.
     */
    lastSync?: DeliveryReport;
  }, options?: CallOptions): Promise<PulseResult>;

  /** Absent on backends that do not support generated guides. */
  fetchInstructions?(options?: CallOptions): Promise<InstructionsSnapshot>;

  /**
   * One page of the Manifest. **No page size is asked for** — the server names its own default, and
   * a client that asks for exactly today's maximum is a client one lowered ceiling would brick
   * (the server refuses an over-large `limit` rather than clamping it).
   */
  fetchManifest(input: { cursor?: string | undefined }, options?: CallOptions): Promise<ManifestPage>;

  /**
   * Report the paths this pass could not fetch, and be told what each one costs.
   *
   * This is a set of **facts**, not a policy: the granularity of the read that follows is the
   * server's decision, because the client does not know what one costs. The list is capped — see
   * `MAX_PREPARE_PATHS` in `@moat8/contract` — and a caller with more sends several calls.
   */
  prepare(input: { paths: readonly string[] }, options?: CallOptions): Promise<PrepareReport>;

  /**
   * Ask for a file's bytes. Three of its four outcomes are normal, not failures.
   *
   * `signal` covers the **whole** download, the streamed body included: once it aborts, the call —
   * or the reading of a stream it already returned — rejects promptly rather than waiting on a
   * server that stopped sending. That is what lets a stop finish while a download has stalled.
   */
  downloadFile(path: string, options?: CallOptions): Promise<DownloadResult>;

  /**
   * Destroy this Device's own credential, using that credential.
   *
   * Best effort by contract: a caller disconnecting a Vault has already decided to stop, and a
   * server that cannot be reached must not be able to prevent that. Implementations report failure
   * by resolving quietly, never by throwing.
   */
  revokeSelf(): Promise<void>;
}

/**
 * How the caller controls one call, as opposed to what it asks for.
 *
 * `signal` is the running loop's stop. When it aborts, the call rejects promptly — an in-flight
 * request and a wait before a retry alike — with the signal's own reason, **never** with a
 * `BackendError`: a stop is not a fault of the server's, and nothing downstream may count it as one.
 */
export interface CallOptions {
  signal?: AbortSignal | undefined;
}

export interface EnrollResult {
  /** Show-once secret. The frontend persists it; core never stores it. */
  deviceToken: string;
  vaultId: string;
}

export interface ConnectOptions {
  baseUrl: string;
  token: string;
  vaultId: string;
  client: ClientInfo;
  /**
   * Where this Vault's transport-level events go (`http:retry`). One backend exists per
   * connected Vault, so the frontend closes over that Vault's label here and retries arrive
   * already attributed — the engine never has to route them.
   */
  onEvent?: EventSink;
}

export interface VaultBackendFactory {
  enroll(setupCode: string, client: ClientInfo): Promise<EnrollResult>;
  connect(options: ConnectOptions): VaultBackend;
}
