import { SourceReadAborted, type SourceOutcome } from "../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../transport.js";
import { retryAfterMsOf } from "./worker-channel.js";
import { ConverterUnavailable } from "../../../platform/converter/index.js";

/**
 * **A failure of a vendored read, in the runtime's own vocabulary**.
 *
 * One classifier for every vendored Source, named by the provider it speaks about — nothing in it is
 * any provider's but the name.
 *
 * ⚠ **Most of what could go wrong has already been named by the time it arrives here**, and that is
 * the shape of a vendored Source rather than a gap in this file. The worker reports a failure as a
 * *named outcome* — never a stack trace crossing a process boundary — and the channel parses it into
 * this same vocabulary before throwing [`worker-protocol.ts`, `outcomeFromWire`]. So the first arm
 * below passes that verdict through: a second classification here would be a second opinion about a
 * decision already made, in a file that can no longer see the provider's response.
 *
 * ⚠ **Translating the *vendor's* exception types happens in the worker, and it landed**. A `SourceRateLimitError` arrives as `throttled`
 * carrying the provider's own reset, a `SourceAuthError` as `credentialStale`, a
 * `SourceEntityForbiddenError` as `forbidden`; their retry ladder is switched off in one file of
 * the fork so ours does the waiting. A vendored failure that nothing on either side can name is
 * still `fatal`, which is the honest answer for *we do not understand this*.
 *
 * ⚠ **And the runtime now reacts to what arrives here rather than failing on it**
 * [`source-runtime.ts`]: the same `SourceOutcome` this arm returns is the one that pauses the
 * bucket, renews the credential or moves the Connection. Passing the worker's verdict through is
 * therefore no longer a formality — it is the whole path.
 *
 * The remaining arms are for the calls this Source makes **on our own side of the wire** — the
 * `providerAccount` slot's one identity request — plus the transport error every plugin owes an answer
 * for.
 */
export function vendoredErrorClassifier(provider: string): (error: unknown) => SourceOutcome {
  return (error) => classify(provider, error);
}

function classify(provider: string, error: unknown): SourceOutcome {
  // The worker already spoke; carry its sentence rather than paraphrasing it.
  if (error instanceof SourceReadAborted) return error.outcome;
  if (error instanceof ConverterUnavailable) return { kind: "retry", reason: "the Converter is unavailable" };
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: "the provider transport could not complete" };

  if (error instanceof ResponseTooLarge) {
    // Required of every Source that can reach a host [`source-registry.ts`]: the object exists, its
    // content will not fit through this Source at any point in the future, and its absence from a
    // read is not evidence anybody may delete on.
    return {
      kind: "unretrievable",
      reason: `a ${provider} response was larger than this runtime will carry`,
      code: "too_large",
    };
  }

  if (error instanceof HttpResponseError) {
    const { status, headers } = error.response;
    if (status === 401) return { kind: "credentialStale", reason: `${provider} refused the token (401)` };
    if (status === 403) return { kind: "forbidden", reason: `${provider} refused access to this object (403)` };
    if (status === 404) return { kind: "itemGone", reason: `${provider} no longer has this object (404)` };
    if (status === 429) {
      // ⚠ A positive, finite duration or nothing — `Number("") === 0` turned a provider's *stop*
      // into a hot retry once already.
      const seconds = Number(headers["retry-after"]);
      const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : undefined;
      const reason = `${provider} is rate limiting this account (429)`;
      return retryAfterMs === undefined ? { kind: "throttled", reason } : { kind: "throttled", reason, retryAfterMs };
    }
    if (status >= 500 || status === 408) {
      const retryAfterMs = retryAfterMsOf(headers["retry-after"], Date.now());
      return { kind: "retry", reason: `${provider} answered ${status}`, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
    }
    return { kind: "fatal", reason: `${provider} answered ${status}` };
  }

  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}
