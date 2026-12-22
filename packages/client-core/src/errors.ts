/**
 * Every failure the engine has to *decide* about gets a type. In particular the engine
 * must tell "the server is busy, this will heal" from "this will never work" without
 * knowing anything about HTTP — that is what `BackendError.retryable` carries across the
 * port boundary.
 */

export interface BackendErrorOptions {
  /** HTTP status, when the adapter had one. Diagnostics only. */
  status?: number | undefined;
  /** True for transient failures (429/5xx, network) worth a retry or a repair pass. */
  retryable?: boolean;
  /**
   * The `error` code out of the server's envelope, when it sent one.
   *
   * This is what an adapter branches on, never the bare status: `426` is also what an unrelated
   * proxy answers, and an unrecognised code degrades by status class alone — which is what lets the
   * server add a code without a client release.
   */
  code?: string | null;
  /** The envelope's `details`. Anything extra lives here and never beside `error`. */
  details?: Record<string, unknown> | null;
  cause?: unknown;
}

export class BackendError extends Error {
  override readonly name: string = "BackendError";
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly code: string | null;
  readonly details: Record<string, unknown> | null;

  constructor(message: string, options: BackendErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.code = options.code ?? null;
    this.details = options.details ?? null;
  }
}

/**
 * Why a Vault stopped. Both are the server refusing this *caller* rather than this *request*.
 *
 * Below the floor the banner waits for a click and Sync keeps
 *   running, so a user who ignores it calls the old API forever. This is the half that enforces.
 * - `enrollment-rejected` — `401`. Revoked, mistyped and unknown Device tokens are one answer on
 *   the wire, on purpose, so "enroll this Vault again" is the only honest thing a client can say.
 */
export type FatalBackendReason = "client-too-old" | "enrollment-rejected";

/**
 * A refusal no retry, no backoff and no later pass can fix — the loop **stops** rather than
 * settling into a quiet exponential backoff against a server that has already given its answer.
 *
 * It extends `BackendError` so every existing `instanceof` and every `retryable` read keeps
 * working; what is added is a reason a frontend can act on, and it is always non-retryable.
 */
export class FatalBackendError extends BackendError {
  override readonly name = "FatalBackendError";
  readonly reason: FatalBackendReason;
  /** The floor the server named, on `client-too-old`, when its `details` carried one. */
  readonly minimumVersion: string | null;

  constructor(
    message: string,
    options: BackendErrorOptions & { reason: FatalBackendReason; minimumVersion?: string | null },
  ) {
    super(message, { ...options, retryable: false });
    this.reason = options.reason;
    this.minimumVersion = options.minimumVersion ?? null;
  }
}

/** An explicit owner request, never inferred from an ordinary authorization failure. */
export class DeviceCleanupRequiredError extends FatalBackendError {
  constructor() {
    super("This Device was disconnected and its local data must be deleted", {reason: "enrollment-rejected", status: 401, code: "device_cleanup_required"});
  }
}

/** Access can recover while this Device keeps its enrollment and control polling. */
export class AccountAccessSuspendedError extends BackendError {
  override readonly name = "AccountAccessSuspendedError";
  readonly reason: string;
  readonly settingsUrl: string;
  readonly retryAfterSeconds = 60;

  constructor(reason: string, settingsUrl: string, options: BackendErrorOptions = {}) {
    super(`Platform access suspended (${reason}). Manage subscription: ${settingsUrl}`, {
      ...options, status: 402, code: "platform_access_required", retryable: false,
    });
    this.reason = reason;
    this.settingsUrl = settingsUrl;
  }
}

/**
 * A folder is claimed by exactly one (install, Vault) pair, for its whole life. There is
 * no takeover path — re-homing is delete, re-init, resync.
 */
export class LocalVaultClaimError extends Error {
  override readonly name = "LocalVaultClaimError";
  /** A sentence fit to print straight to a terminal or a dialog. */
  readonly reason: string;
  readonly path: string;

  constructor(path: string, reason: string) {
    super(`${path}: ${reason}`);
    this.path = path;
    this.reason = reason;
  }
}

/** Another syncer holds this Local Vault's lock. The caller skips; it never waits. */
export class VaultLockBusyError extends Error {
  override readonly name = "VaultLockBusyError";
  readonly path: string;

  constructor(path: string, message?: string) {
    super(message ?? `another sync is already running in ${path}`);
    this.path = path;
  }
}

/** Enrollment failed — a bad, expired or already-redeemed Setup code all look alike. */
export class EnrollmentError extends Error {
  override readonly name = "EnrollmentError";

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}
