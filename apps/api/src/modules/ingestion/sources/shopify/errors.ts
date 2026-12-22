import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { ShopifyGraphqlError, ShopifyResponseUnreadable, throttleWaitMs } from "./shopify-api.js";

/**
 * **What can go wrong reading Shopify, and what the runtime does about it**. `fatal` is read-wide
 * (trap 1): only the states of the whole store are `fatal` here, never one object.
 */

/** The app's version is short of a scope this Source reads — `409 token_missing_scopes` at the probe [D5]. */
export class ShopifyMissingScopes extends Error {
  readonly missing: readonly string[];

  constructor(missing: readonly string[]) {
    super(`the Shopify app is not granted ${missing.join(", ")}`);
    this.name = "ShopifyMissingScopes";
    this.missing = missing;
  }
}

/** An object Shopify answers `null` for — `itemGone`. */
export class ShopifyObjectGone extends Error {
  constructor(sourceObjectId: string) {
    super(`the Shopify object ${sourceObjectId} is gone`);
    this.name = "ShopifyObjectGone";
  }
}

/** An object with no usable date to file it under — skipped and asked again, never `fatal` (traps 1, 4). */
export class ShopifyObjectUnaddressable extends Error {
  constructor(reason: string) {
    super(`a Shopify object cannot be placed: ${reason}`);
    this.name = "ShopifyObjectUnaddressable";
  }
}

/**
 * One object Shopify refuses this app (`ACCESS_DENIED`) while the same token still reads the store's
 * identity — a refusal of that object alone, so it is skipped and asked again, never `fatal` (trap 2).
 */
export class ShopifyObjectRefused extends Error {
  constructor(sourceObjectId: string, code: string) {
    super(`Shopify refuses the object ${sourceObjectId} to this app (${code}), though the app still reads the store`);
    this.name = "ShopifyObjectRefused";
  }
}

/** A read with no origin, path name or store id cannot say whose store it is reading — refused, never invented. */
export class ShopifyConnectionUnidentified extends Error {
  constructor(connectionId: string, missing: string) {
    super(`connection ${connectionId} has no ${missing}, so this read cannot place the store's files`);
    this.name = "ShopifyConnectionUnidentified";
  }
}

/** HTTP statuses that describe the store itself. */
const STORE_STATE: Readonly<Record<number, string>> = { 402: "the store is frozen", 404: "the store is gone", 423: "the store is locked" };

/** `THROTTLED` waits out the missing points at the restore rate [D18]; a server fault is retried; the rest is the query's own. */
function classifyGraphqlError(error: ShopifyGraphqlError): SourceOutcome {
  if (error.code === "THROTTLED") {
    const wait = throttleWaitMs(error.throttle);
    return wait === undefined ? { kind: "throttled", reason: error.message } : { kind: "throttled", reason: error.message, retryAfterMs: wait };
  }
  return { kind: error.code === "INTERNAL_SERVER_ERROR" ? "retry" : "fatal", reason: error.message };
}

/** **The classifier.** It may not throw — it runs inside the runtime's own `catch`. Idempotent over `ObjectReadFailure`. */
export function classifyShopifyError(error: unknown): SourceOutcome {
  if (error instanceof ObjectReadFailure) return classifyShopifyError(error.failure);
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  if (error instanceof ShopifyMissingScopes) return { kind: "forbidden", reason: error.message };
  if (error instanceof ShopifyObjectGone) return { kind: "itemGone", reason: error.message };
  if (error instanceof ShopifyObjectUnaddressable || error instanceof ShopifyObjectRefused) {
    return { kind: "forbidden", reason: error.message };
  }
  if (error instanceof ShopifyResponseUnreadable) return { kind: "retry", reason: error.message };
  if (error instanceof ShopifyGraphqlError) return classifyGraphqlError(error);

  if (error instanceof HttpResponseError) {
    const { status } = error.response;
    // Shopify documents a 401 as an expired or revoked token (§9.1), and renewal hangs on it [D14].
    if (status === 401) return { kind: "credentialStale", reason: error.message };
    if (status === 403 || status >= 500) return { kind: "retry", reason: error.message };
    if (status === 429) return { kind: "throttled", reason: error.message };
    const state = STORE_STATE[status];
    return { kind: "fatal", reason: state === undefined ? error.message : `${error.message} (${state})` };
  }
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: `Shopify could not be reached: ${error.message}` };

  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}
