import {
  connectionRefusalReasonSchema,
  connectionLimitReachedDetailsSchema,
  errorEnvelopeSchema,
  horizonNarrowingDetailsSchema,
  missingGrantsDetailsSchema,
  sshHostKeyUnconfirmedDetailsSchema,
  stepUpRequiredDetailsSchema,
  webhookTakeoverDetailsSchema,
  type ApiErrorCode,
  type ConnectionRefusalReason,
  type SshHostKeyUnconfirmedDetails,
  type StepUpRequiredDetails,
} from "@moat8/contract";

/**
 * **What a failed request is, to the rest of this app**.
 *
 * Two shapes and no third. In which case
 * the app holds a **closed** `error` code and whatever `details` keys that code declares. or the
 * request never produced one, which is the offline/unreachable case.
 *
 * "carries no internals" is a much
 * weaker property than "useful to this person", so the SPA maps `error` to its own copy and the
 * server's sentence stops at the development console. It is deliberately awkward to render — there
 * is no field to reach for.
 */

/** A failure the server described. `error` is the closed union; the screens map it to copy (§12). */
export class ApiFailure extends Error {
  readonly status: number;
  readonly error: ApiErrorCode;
  /**
   * The envelope's `details`, raw and **never rendered**. A sentence interpolates from
   * *declared* keys only, which is what `stepUpDetails()`, `refusalReason()`, `narrowingWarning()`,
   * `missingGrants()`, `takeoverWarning()` and `hostKeyToConfirm()` below are: the declared readers,
   * each with a contract schema behind it, and nothing reaches into this object without one.
   */
  readonly details: Record<string, unknown> | undefined;

  constructor(init: { status: number; error: ApiErrorCode; details?: Record<string, unknown> | undefined }) {
    // The `Error`'s own message is for a stack trace in the development console and nothing else;
    // no screen reads it. It carries the code rather than the server's sentence for the same reason.
    super(`request failed: ${init.error} (${init.status})`);
    this.name = "ApiFailure";
    this.status = init.status;
    this.error = init.error;
    this.details = init.details;
  }

  /**
   * `details.step_up_path`, parsed by the contract's own schema, or `null` when this is not a
   * step-up refusal. **Branch on `error === "step_up_required"`, never on the presence of a key** — this accessor exists so the path arrives typed once the branch is taken.
   */
  stepUpDetails(): StepUpRequiredDetails | null {
    if (this.error !== "step_up_required") return null;
    const parsed = stepUpRequiredDetailsSchema.safeParse(this.details);
    return parsed.success ? parsed.data : null;
  }

  connectionLimitDetails() {
    if (this.error !== "connection_limit_reached") return null;
    const parsed = connectionLimitReachedDetailsSchema.safeParse(this.details);
    return parsed.success ? parsed.data : null;
  }

  /**
   * `details.reason` for a `409` from the connect path, parsed by the contract's own union — or
   * `null`, which is every other case.
   *
   * **The second and last declared reader of `details`**, and it exists for the same reason the
   * first does. Including for a fourth
   * member a newer server invents, which is the case a hand-written `details.reason as string` would
   * have rendered as an unmapped code.
   *
   * The branch is the **status** rather than `error`, unlike `stepUpDetails()`, because
   * `ConnectService.refusal` answers `409` with `error: "request_failed"` — the transport-level
   * vocabulary stays what it is and the domain fact travels in `details`.
   */
  refusalReason(): ConnectionRefusalReason | null {
    if (this.status !== 409) return null;
    const parsed = connectionRefusalReasonSchema.safeParse(
      (this.details as { readonly reason?: unknown } | undefined)?.reason,
    );
    return parsed.success ? parsed.data : null;
  }

  /**
   * ⚠⚠ **The server's own warning about a horizon narrowing, and the one sentence this app renders
   * word for word**.
   *
   * The server's `message` never leaves the development console
   * and the SPA writes its own sentence per code. which is why `message` is not even a field on
   * this class. This is the deliberate exception, and it is narrow in three ways at once: it is one
   * refusal reason, the text arrives through a *declared* `details` key with a contract schema
   * behind it, and it is `null` for everything else.
   *
   * The exception is bought by what the sentence is about. The write it refuses would delete files
   * that cannot be brought back, the route is what enforces that, and a second author is a second
   * wording — so *"one author, and it is the route"* is the whole property the confirmation was
   * kept for. A screen that could not render it would have to invent the warning, which is exactly
   * the thing this returns instead.
   */
  narrowingWarning(): string | null {
    if (this.refusalReason() !== "horizon_narrowing_requires_confirmation") return null;
    const parsed = horizonNarrowingDetailsSchema.safeParse(this.details);
    return parsed.success ? parsed.data.narrowing_warning : null;
  }

  /**
   * **What the install did not grant, in the Source's own words** — `null` unless this is a
   * `token_missing_scopes` refusal.
   *
   * The same narrow exception `narrowingWarning()` takes, read from the other end: there the SPA
   * *must not* author the sentence, here it **cannot**. The names are the provider's, and a screen
   * that knew them would be `apps/web` learning what one provider is — the boundary `connect_via`
   * exists to keep. So the sentence above the list stays the SPA's and the list itself is served.
   */
  missingGrants(): string | null {
    if (this.refusalReason() !== "token_missing_scopes") return null;
    const parsed = missingGrantsDetailsSchema.safeParse(this.details);
    return parsed.success ? parsed.data.missing : null;
  }

  /**
   * ⚠⚠ **The server's own warning about taking a provider's delivery from another service** — `null`
   * unless this is a `webhook_in_use_requires_confirmation` refusal whose warning parses.
   *
   * `narrowingWarning()`'s exception again, for its reason: connecting takes every delivery away from
   * that service, the route is what enforces the confirmation, so the route is the one author of the
   * sentence and the screen renders it word for word beside *Connect anyway*.
   */
  takeoverWarning(): string | null {
    if (this.refusalReason() !== "webhook_in_use_requires_confirmation") return null;
    const parsed = webhookTakeoverDetailsSchema.safeParse(this.details);
    return parsed.success ? parsed.data.takeover_warning : null;
  }

  /**
   * **The bastion's host key, to show and confirm** — `null` unless this is a `ssh_host_key_unconfirmed`
   * refusal whose details parse. The fingerprint and the key type
   * are the bastion's, not sentences: the database form draws them in its own words with *Trust and
   * connect*, which re-sends the login with that fingerprint.
   */
  hostKeyToConfirm(): SshHostKeyUnconfirmedDetails | null {
    if (this.refusalReason() !== "ssh_host_key_unconfirmed") return null;
    const parsed = sshHostKeyUnconfirmedDetailsSchema.safeParse(this.details);
    return parsed.success ? parsed.data : null;
  }
}

/**
 * The request never reached a server that could answer, or the answer was not an envelope this
 * build understands. Retrying is
 * only worth offering where retrying differs from repeating.
 */
export class NetworkFailure extends Error {
  constructor(cause?: unknown) {
    super("request did not reach the server");
    this.name = "NetworkFailure";
    this.cause = cause;
  }
}

/**
 * The server answered `2xx` with a body its own contract schema rejects.
 *
 * Every response is *parsed*, so a server
 * that changes shape fails **here**, loudly, rather than three components in as `undefined.map is
 * not a function`. It is not an `ApiFailure`. *something went wrong on our side*.
 */
export class ContractViolation extends Error {
  readonly path: string;

  constructor(path: string, cause: unknown) {
    super(`response did not match its contract schema: ${path}`);
    this.name = "ContractViolation";
    this.path = path;
    this.cause = cause;
  }
}

export function isApiFailure(value: unknown): value is ApiFailure {
  return value instanceof ApiFailure;
}

export function isNetworkFailure(value: unknown): value is NetworkFailure {
  return value instanceof NetworkFailure;
}

/**
 * Turns a non-2xx `Response` into an `ApiFailure`.
 *
 * A body that is not the envelope. a proxy's HTML error page, a gateway's plain text. This is also the one place the
 * server's `message` is allowed to exist, and it goes to the development console.
 */
export async function failureFrom(response: Response): Promise<ApiFailure> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }

  const envelope = errorEnvelopeSchema.safeParse(body);
  if (!envelope.success) {
    return new ApiFailure({
      status: response.status,
      error: response.status >= 500 ? "internal_error" : "request_failed",
    });
  }

  if (import.meta.env.DEV) {
    // Not `console.error` — an expected refusal is not a defect,
    // and a red line in the console teaches a developer to ignore the console.
    console.info(`[api] ${response.status} ${envelope.data.error}: ${envelope.data.message}`);
  }

  return new ApiFailure({
    status: response.status,
    error: envelope.data.error,
    details: envelope.data.details,
  });
}
